// Shop and catalog tests against a real MySQL. They write data, so they only run
// on a database whose name ends in "_test".
import assert from "node:assert/strict";
import { test } from "node:test";
import { booksBalance, client, login, query, setStock, signup, superAdmin } from "./helpers.js";

const guest = client();
const api = (path, opts) => guest.api(path, opts);

const stockOf = async (id) => (await query("SELECT stock FROM products WHERE id = ?", [id]))[0].stock;

const customer = {
  customerName: "Test Buyer",
  phone: "+88 01712-345678",
  address: "House 1, Road 2",
  city: "Dhaka",
};

test("lists products in the frontend shape", async () => {
  const { status, body } = await api("/products?limit=5");
  assert.equal(status, 200);
  assert.equal(body.data.length, 5);
  assert.ok(body.meta.total >= 21);
  const [first] = body.data;
  assert.equal(first.id, "1");
  assert.equal(first.brand, "COSRX");
  assert.equal(first.category, "Essence");
  assert.equal(first.price, 1550);
  assert.equal(first.featured, true);
});

test("filters, sorts and searches", async () => {
  const cat = await api("/products?category=Cleanser&sort=price_desc");
  assert.ok(cat.body.data.length >= 2);
  assert.ok(cat.body.data.every((p) => p.category === "Cleanser"));
  const prices = cat.body.data.map((p) => p.price);
  assert.deepEqual(prices, [...prices].sort((a, b) => b - a));

  // brand + partial word, and a two-letter word below the FULLTEXT minimum
  const search = await api(`/products?q=${encodeURIComponent("cosrx clean")}`);
  assert.ok(search.body.data.length >= 2);
  assert.ok(search.body.data.every((p) => p.brand === "COSRX"));
  const short = await api("/products?q=ph");
  assert.ok(short.body.data.some((p) => p.slug === "cosrx-low-ph-good-morning-cleanser"));
});

test("hostile input is rejected or treated as text", async () => {
  // Only the words survive: "OR" and "1" are matched as plain text, so this
  // must not return the whole catalog.
  const injected = await api(`/products?q=${encodeURIComponent("' OR 1=1 --")}`);
  assert.equal(injected.status, 200);
  assert.ok(injected.body.meta.total < 21);
  for (const q of ['+++"((', "%", "'; DROP TABLE products; --"]) {
    const res = await api(`/products?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200, q);
    assert.equal(res.body.data.length, 0, q);
  }
  assert.equal((await api("/products?sort=id;DROP")).status, 400);
  assert.equal((await api("/products?limit=100000")).status, 400);
  assert.equal((await api("/orders", { method: "POST", body: "{bad" })).status, 400);
});

test("product detail, related, categories, 404", async () => {
  const slug = "cosrx-low-ph-good-morning-cleanser";
  assert.equal((await api(`/products/${slug}`)).body.data.compareAt, 1300);
  const related = await api(`/products/${slug}/related`);
  assert.ok(related.body.data.every((p) => p.category === "Cleanser" && p.slug !== slug));
  const categories = (await api("/categories")).body.data;
  assert.ok(categories.some((c) => c.name === "Serum" && c.count > 0));
  assert.equal((await api("/products/nope")).status, 404);
});

test("order uses database prices, reduces stock, and can be tracked", async () => {
  const before = await stockOf(1);
  const res = await api("/orders", {
    method: "POST",
    body: {
      ...customer,
      items: [
        { productId: "1", qty: 1, price: 1 },
        { productId: "1", qty: 1 },
        { productId: "2", qty: 1 },
      ],
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.subtotal, 1550 * 2 + 1650);
  assert.equal(await stockOf(1), before - 2);
  // cached product reads are refreshed after an order
  assert.equal((await api("/products?limit=1")).status, 200);

  const track = await api("/orders/track", {
    method: "POST",
    body: { orderNo: res.body.data.orderNo, phone: "01712345678" },
  });
  assert.equal(track.body.data.items.length, 2);
  const wrong = await api("/orders/track", {
    method: "POST",
    body: { orderNo: res.body.data.orderNo, phone: "01812345678" },
  });
  assert.equal(wrong.status, 404);
});

test("a failed order changes nothing", async () => {
  const before = await stockOf(2);
  await setStock(3, 0);
  const res = await api("/orders", {
    method: "POST",
    body: { ...customer, items: [{ productId: 2, qty: 1 }, { productId: 3, qty: 1 }] },
  });
  assert.equal(res.status, 409);
  assert.equal(await stockOf(2), before);
});

test("concurrent buyers cannot oversell", async () => {
  await setStock(4, 3);
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      api("/orders", { method: "POST", body: { ...customer, items: [{ productId: 4, qty: 1 }] } })
    )
  );
  assert.equal(results.filter((r) => r.status === 201).length, 3);
  assert.equal(results.filter((r) => r.status === 409).length, 5);
  assert.equal(await stockOf(4), 0);
});

test("wishlist and my orders", async () => {
  const buyer = await signup();
  const wrong = await login(buyer.email, "wrong-password-1");
  assert.equal(wrong.status, 401);

  assert.equal((await buyer.put("/me/wishlist/5")).status, 204);
  assert.equal((await buyer.put("/me/wishlist/5")).status, 204);
  assert.equal((await buyer.api("/me/wishlist")).body.data.length, 1);
  assert.equal((await buyer.del("/me/wishlist/5")).status, 204);
  assert.equal((await api("/me/wishlist")).status, 401);

  await buyer.post("/orders", { ...customer, items: [{ productId: 5, qty: 1 }] });
  assert.equal((await buyer.api("/me/orders")).body.data.length, 1);
});
test("admin manages products and cancelling restores stock", async () => {
  const boss = await superAdmin();

  const slug = `zebra-balm-${Date.now()}`;
  const created = await boss.post("/admin/products", {
      slug, name: "Zebra Balm", brand: "Newbrand", category: "Cream", price: 100,
      stock: 5, description_en: "en", description_bn: "বাংলা",
  });
  assert.equal(created.status, 201);
  const id = created.body.data.id;

  const renamed = await boss.patch(`/admin/products/${id}`, { name: "Giraffe Balm" });
  assert.equal(renamed.body.data.name, "Giraffe Balm");
  assert.equal(renamed.body.data.price, 100);
  assert.equal(renamed.body.data.stock, 5);
  assert.ok((await api("/products?q=giraffe")).body.data.some((p) => p.id === id));

  const order = await api("/orders", { method: "POST", body: { ...customer, items: [{ productId: id, qty: 2 }] } });
  assert.equal(await stockOf(id), 3);
  const path = `/admin/orders/${order.body.data.orderNo}`;
  assert.equal((await boss.patch(path, { status: "delivered" })).status, 409);
  assert.equal((await boss.patch(path, { status: "cancelled" })).status, 200);
  assert.equal(await stockOf(id), 5);
  assert.equal((await boss.patch(path, { status: "cancelled" })).status, 409);
  assert.equal(await stockOf(id), 5);

  assert.equal((await boss.del(`/admin/products/${id}`)).status, 204);
  assert.equal((await api(`/products/${slug}`)).status, 404);
});

test("the books add up after all shop activity", async () => {
  await booksBalance();
});
