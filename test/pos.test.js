// POS, stock ledger, money ledger, customers, shifts, returns, summaries.
// The last test checks that every ledger still adds up to its cached number.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  POS_BASIC, balanceOf, booksBalance, cash, cashierWith, client, near, newRegister, pool, query, saleBody,
  setStock, staffWith, stockNow, superAdmin, todayPos, uniq, uuid,
} from "./helpers.js";

let admin;
let seq = 0;
const phone = () => `017${String(Date.now() + ++seq).slice(-8)}`;
const barcode = () => `88${String(Date.now() + ++seq).slice(-11)}`;

before(async () => {
  admin = await superAdmin();
  // Known stock for the products the tests sell.
  for (const id of [1, 2, 4, 7, 21]) await setStock(id, 100);
});

// Makes a sale look older. The daily summary is moved with it, as it would have
// been if the sale had really happened that day.
async function backdate(orderNo, days) {
  const [o] = await query("SELECT id, subtotal, discount_total, total FROM orders WHERE order_no = ?", [orderNo]);
  const [i] = await query("SELECT SUM(qty) AS qty, SUM(cost_price * qty) AS cost FROM order_items WHERE order_id = ?", [o.id]);
  await query("UPDATE orders SET created_at = NOW() - INTERVAL ? DAY WHERE id = ?", [days, o.id]);
  const move = async (day, sign) =>
    query(
      `INSERT INTO daily_sales (sale_date, store_id, channel, orders, items_qty, gross, discount, net, cost)
       VALUES (${day}, 1, 'pos', ?, ?, ?, ?, ?, ?) AS n
       ON DUPLICATE KEY UPDATE orders = daily_sales.orders + n.orders, items_qty = daily_sales.items_qty + n.items_qty,
         gross = daily_sales.gross + n.gross, discount = daily_sales.discount + n.discount,
         net = daily_sales.net + n.net, cost = daily_sales.cost + n.cost`,
      [sign, sign * i.qty, sign * o.subtotal, sign * o.discount_total, sign * o.total, sign * i.cost]
    );
  await move("CURDATE()", -1);
  await move(`DATE_SUB(CURDATE(), INTERVAL ${Number(days)} DAY)`, 1);
}
test("only people with pos.sell can use the counter", async () => {
  const nobody = await client().api("/pos/catalog");
  assert.equal(nobody.status, 401);
  const staff = await staffWith(admin, ["orders.view"]);
  assert.equal((await staff.api("/pos/catalog")).status, 403);
  assert.equal((await staff.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], []))).status, 403);
});

test("the catalog is sent once, then only what changed", async () => {
  const cashier = await cashierWith(admin);
  const full = await cashier.api("/pos/catalog");
  assert.equal(full.status, 200);
  assert.ok(full.body.data.length >= 21);
  const first = full.body.data.find((p) => p.id === "1");
  assert.equal(first.price, 1550);
  assert.ok(first.sku.startsWith("MH-"));
  assert.ok(Array.isArray(first.barcodes));
  assert.equal(first.cost, undefined, "cost price must never reach the counter");

  const since = full.body.serverTime;
  assert.equal((await cashier.api(`/pos/changes?since=${encodeURIComponent(since)}`)).status, 200);
  await new Promise((r) => setTimeout(r, 1200));
  await query("UPDATE products SET price = 1551 WHERE id = 1");
  const changes = await cashier.api(`/pos/changes?since=${encodeURIComponent(since)}`);
  assert.ok(changes.body.data.some((p) => p.id === "1" && p.price === 1551));
  await query("UPDATE products SET price = 1550 WHERE id = 1");
  assert.equal((await cashier.api("/pos/changes?since=yesterday")).status, 400);
});

test("scanning: barcode and SKU find a product; the database refuses duplicates", async () => {
  const code = barcode();
  const created = await admin.post("/admin/products", {
    slug: uniq("scan-test-"), name: "Scan test product", brand: "TestBrand", category: "Cream",
    price: 250, costPrice: 120, stock: 10, reorderLevel: 3, barcodes: [code],
    description_en: "x", description_bn: "x",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const product = created.body.data;
  assert.equal(product.stock, 10);
  assert.equal(product.costPrice, 120);
  assert.match(product.sku, /^MH-\d{5}$/);
  assert.deepEqual(product.barcodes, [code]);

  const opening = await query("SELECT qty_change, balance_after, reason FROM stock_movements WHERE product_id = ?", [Number(product.id)]);
  assert.deepEqual(opening.map((m) => [m.qty_change, m.balance_after, m.reason]), [[10, 10, "opening"]]);

  const cashier = await cashierWith(admin);
  const byCode = await cashier.api(`/pos/lookup?code=${code}`);
  assert.equal(byCode.body.data.id, product.id);
  assert.equal((await cashier.api(`/pos/lookup?code=${product.sku}`)).body.data.id, product.id);
  assert.equal((await cashier.api("/pos/lookup?code=0000000")).status, 404);

  const twin = await admin.post("/admin/products", {
    slug: uniq("scan-twin-"), name: "Twin", brand: "TestBrand", category: "Cream", price: 1, barcodes: [code],
    description_en: "x", description_bn: "x",
  });
  assert.equal(twin.status, 409);

  // stock and cost are guarded by their own permissions
  const editor = await staffWith(admin, ["products.create", "products.update"]);
  const body = (extra) => ({ slug: uniq("perm-"), name: "Perm test", brand: "B", category: "Cream", price: 5, description_en: "x", description_bn: "x", ...extra });
  assert.equal((await editor.post("/admin/products", body({ stock: 5 }))).status, 403);
  assert.equal((await editor.post("/admin/products", body({ costPrice: 3 }))).status, 403);
  assert.equal((await editor.post("/admin/products", body({}))).status, 201);
  const edited = await admin.patch(`/admin/products/${product.id}`, { stock: 14 });
  assert.equal(edited.body.data.stock, 14);
  const ledger = await query("SELECT qty_change, reason FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT 1", [Number(product.id)]);
  assert.deepEqual([ledger[0].qty_change, ledger[0].reason], [4, "adjustment"]);
});

test("a sale needs an open shift, and a counter or cashier can have only one", async () => {
  const cashier = await staffWith(admin, POS_BASIC);
  const refused = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "cash", amount: 1550 }]));
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /shift/i);

  const register = await newRegister();
  assert.equal((await cashier.post("/pos/shift/open", { registerId: register, openingCash: 500 })).status, 201);
  assert.equal((await cashier.post("/pos/shift/open", { registerId: await newRegister(), openingCash: 0 })).status, 409);

  const other = await staffWith(admin, POS_BASIC);
  const busy = await other.post("/pos/shift/open", { registerId: register, openingCash: 0 });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /counter/i);
  const noPermission = await staffWith(admin, ["pos.sell"]);
  assert.equal((await noPermission.post("/pos/shift/open", { registerId: await newRegister(), openingCash: 0 })).status, 403);
});

test("a sale paid in two ways updates stock, ledgers and the summary together", async () => {
  const cashier = await cashierWith(admin);
  const before = { stock: await stockNow(1), cash: await cash(), bkash: await balanceOf("bkash"), net: await todayPos("net"), orders: await todayPos("orders") };
  const res = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 2 }], [
    { method: "cash", amount: 2000 },
    { method: "bkash", amount: 1100, reference: "TRX123" },
  ]));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const receipt = res.body.data;
  assert.match(receipt.orderNo, /^S\d{6}-\d{4}$/);
  assert.equal(receipt.total, 3100);
  assert.equal(receipt.paid, 3100);
  assert.equal(receipt.change, 0);
  assert.equal(receipt.due, 0);
  assert.deepEqual(receipt.payments.map((p) => [p.method, p.amount]), [["cash", 2000], ["bkash", 1100]]);

  assert.equal(await stockNow(1), before.stock - 2);
  near(await cash(), before.cash + 2000);
  near(await balanceOf("bkash"), before.bkash + 1100);
  near(await todayPos("net"), before.net + 3100);
  assert.equal(await todayPos("orders"), before.orders + 1);
  const moved = await query("SELECT qty_change, balance_after, reason FROM stock_movements WHERE ref_type = 'order' AND ref_id = (SELECT id FROM orders WHERE order_no = ?)", [receipt.orderNo]);
  assert.deepEqual(moved.map((m) => [m.qty_change, m.balance_after, m.reason]), [[-2, before.stock - 2, "sale"]]);

  // mobile money without a transaction id is refused
  const noRef = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "bkash", amount: 1550 }]));
  assert.equal(noRef.status, 422);
  // prices cannot be chosen by the browser
  const cheat = await cashier.post("/pos/sales", { ...saleBody([{ productId: 1, qty: 1, price: 1 }], [{ method: "cash", amount: 1 }]) });
  assert.equal(cheat.status, 422); // short payment, and no customer to put the rest on credit
});

test("change comes out of the cash; only cash can be given back", async () => {
  const cashier = await cashierWith(admin);
  const before = await cash();
  const res = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "cash", amount: 2000 }]));
  assert.equal(res.status, 201);
  assert.equal(res.body.data.change, 450);
  assert.equal(res.body.data.paid, 1550);
  near(await cash(), before + 1550);
  const over = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "bkash", amount: 2000, reference: "T1" }]));
  assert.equal(over.status, 422);
});

test("the same sale sent twice, even at the same moment, is made only once", async () => {
  const cashier = await cashierWith(admin);
  const key = uuid();
  const body = { idempotencyKey: key, items: [{ productId: 4, qty: 1 }], payments: [{ method: "cash", amount: 1000 }] };
  const before = await stockNow(4);
  const replies = await Promise.all(Array.from({ length: 5 }, () => cashier.post("/pos/sales", body)));
  assert.ok(replies.every((r) => r.status === 200 || r.status === 201), JSON.stringify(replies.map((r) => r.body)));
  assert.equal(new Set(replies.map((r) => r.body.data.orderNo)).size, 1);
  assert.equal(replies.filter((r) => r.status === 201).length, 1);
  assert.equal(await stockNow(4), before - 1);
  assert.equal((await query("SELECT COUNT(*) AS n FROM orders WHERE idempotency_key = ?", [key]))[0].n, 1);
  const again = await cashier.post("/pos/sales", body);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
});

test("discounts are shared across lines and limited by permission", async () => {
  const cashier = await cashierWith(admin);
  const ok = await cashier.post("/pos/sales", saleBody(
    [{ productId: 1, qty: 2, discount: { type: "percent", value: 5 } }],
    [{ method: "cash", amount: 2900 }],
    { discount: { type: "amount", value: 45 } }
  ));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.data.discountTotal, 200);
  assert.equal(ok.body.data.total, 2900);
  const lineSum = ok.body.data.items.reduce((s, i) => s + i.discount, 0);
  near(lineSum, 200);

  const tooMuch = await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1, discount: { type: "percent", value: 50 } }], [{ method: "cash", amount: 775 }]));
  assert.equal(tooMuch.status, 403);
  const boss = await cashierWith(admin, [...POS_BASIC, "pos.discount_unlimited"]);
  assert.equal((await boss.post("/pos/sales", saleBody([{ productId: 1, qty: 1, discount: { type: "percent", value: 50 } }], [{ method: "cash", amount: 775 }]))).status, 201);
  const noDiscount = await cashierWith(admin, ["pos.sell", "pos.shift"]);
  assert.equal((await noDiscount.post("/pos/sales", saleBody([{ productId: 1, qty: 1, discount: { type: "amount", value: 1 } }], [{ method: "cash", amount: 1549 }]))).status, 403);
  assert.equal((await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1, discount: { type: "percent", value: 101 } }], []))).status, 400);
});

test("a sale that cannot be completed changes nothing at all", async () => {
  const cashier = await cashierWith(admin);
  const [a, b] = [await stockNow(2), await stockNow(21)];
  await setStock(21, 1);
  const counts = async () => ({
    orders: (await query("SELECT COUNT(*) AS n FROM orders"))[0].n,
    moves: (await query("SELECT COUNT(*) AS n FROM stock_movements"))[0].n,
    money: (await query("SELECT COUNT(*) AS n FROM money_ledger"))[0].n,
    cash: await cash(),
  });
  const before = await counts();
  const key = uuid();
  const res = await cashier.post("/pos/sales", { idempotencyKey: key, items: [{ productId: 2, qty: 1 }, { productId: 21, qty: 5 }], payments: [{ method: "cash", amount: 5000 }] });
  assert.equal(res.status, 409);
  assert.equal(res.body.details[0].available, 1);
  assert.deepEqual(await counts(), before);
  assert.equal(await stockNow(2), a);
  assert.equal((await query("SELECT COUNT(*) AS n FROM orders WHERE idempotency_key = ?", [key]))[0].n, 0);
  await setStock(21, 100);
  assert.equal(b >= 0, true);
});

test("the last items cannot be sold twice, even by the counter and the website at once", async () => {
  await setStock(7, 3);
  const cashiers = await Promise.all(Array.from({ length: 4 }, () => cashierWith(admin)));
  const web = () => client().post("/orders", {
    customerName: "Web Buyer", phone: "01712345678", address: "House 1, Road 2", city: "Dhaka",
    items: [{ productId: 7, qty: 1 }],
  });
  const results = await Promise.all([
    ...cashiers.map((c) => c.post("/pos/sales", saleBody([{ productId: 7, qty: 1 }], [{ method: "cash", amount: 1100 }]))),
    web(), web(), web(), web(),
  ]);
  assert.equal(results.filter((r) => r.status === 201).length, 3, JSON.stringify(results.map((r) => r.status)));
  assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 409));
  assert.equal(await stockNow(7), 0);
  await setStock(7, 100);
});

test("selling on credit, the limit, and collecting what is owed", async () => {
  const cashier = await cashierWith(admin);
  const created = await cashier.post("/customers", { name: "Rina Credit", phone: phone(), creditLimit: 1000 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const customer = created.body.data;
  assert.equal((await cashier.post("/customers", { name: "Dup", phone: customer.phone })).status, 409);

  const credit = (extra) => cashier.post("/pos/sales", saleBody([{ productId: 21, qty: 1 }], [], { customerId: customer.id, ...extra }));
  assert.equal((await cashier.post("/pos/sales", saleBody([{ productId: 21, qty: 1 }], []))).status, 422);
  const first = await credit();
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.due, 500);
  assert.equal((await credit()).status, 201);
  const over = await credit();
  assert.equal(over.status, 409);
  assert.match(over.body.error, /credit limit/i);
  assert.equal((await cashier.api(`/customers/${customer.id}`)).body.data.due, 1000);

  // zero limit = no credit at all
  const strict = (await cashier.post("/customers", { name: "No Credit", phone: phone() })).body.data;
  assert.equal((await cashier.post("/pos/sales", saleBody([{ productId: 21, qty: 1 }], [], { customerId: strict.id }))).status, 409);

  const before = await cash();
  assert.equal((await cashier.post(`/customers/${customer.id}/collect`, { amount: 1200, method: "cash" })).status, 409);
  const paid = await cashier.post(`/customers/${customer.id}/collect`, { amount: 300, method: "cash" });
  assert.equal(paid.body.data.due, 700);
  near(await cash(), before + 300);
  const ledger = (await cashier.api(`/customers/${customer.id}/ledger`)).body.data;
  assert.deepEqual(ledger.map((l) => [l.type, l.amount, l.balance]), [["payment", -300, 700], ["sale_due", 500, 1000], ["sale_due", 500, 500]]);
  assert.equal((await cashier.api(`/customers?q=${customer.phone}`)).body.data[0].id, customer.id);
  const outsider = await staffWith(admin, ["orders.view"]);
  assert.equal((await outsider.api("/customers")).status, 403);
});

test("returns refund exactly what was paid, restock, and cannot be repeated", async () => {
  const seller = await cashierWith(admin, [...POS_BASIC, "pos.refund"], 10000);
  const sold = await seller.post("/pos/sales", saleBody(
    [{ productId: 2, qty: 3, discount: { type: "amount", value: 149 } }],
    [{ method: "cash", amount: 4801 }]
  ));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const orderNo = sold.body.data.orderNo;
  const stock0 = await stockNow(2);
  const refunds0 = await todayPos("refunds");
  const cash0 = await cash();

  const giveBack = (qty, extra = {}) => seller.post(`/pos/sales/${orderNo}/return`, { items: [{ productId: 2, qty }], reason: "Changed mind", ...extra });
  const first = await giveBack(1);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.returnedTotal, 1600.33);
  assert.equal(await stockNow(2), stock0 + 1);
  near(await cash(), cash0 - 1600.33);
  const second = await giveBack(1);
  assert.equal(second.body.data.returnedTotal, 3200.67);
  const third = await giveBack(1);
  assert.equal(third.body.data.returnedTotal, 4801); // the rounding is settled on the last unit
  near(await todayPos("refunds"), refunds0 + 4801);
  assert.equal(await stockNow(2), stock0 + 3);
  assert.equal((await giveBack(1)).status, 409);
  assert.equal(third.body.data.returns.length, 3);

  // damaged goods are refunded but not put back on the shelf
  const again = await seller.post("/pos/sales", saleBody([{ productId: 2, qty: 1 }], [{ method: "cash", amount: 1650 }]));
  const damaged = await seller.post(`/pos/sales/${again.body.data.orderNo}/return`, { items: [{ productId: 2, qty: 1, restock: false }], reason: "Broken seal" });
  assert.equal(damaged.status, 201);
  assert.equal(await stockNow(2), stock0 + 2); // 1 sold, 0 restocked

  // not allowed without the permission, or after the return window
  const plain = await cashierWith(admin);
  assert.equal((await plain.post(`/pos/sales/${orderNo}/return`, { items: [{ productId: 2, qty: 1 }], reason: "No" })).status, 403);
  const old = await seller.post("/pos/sales", saleBody([{ productId: 4, qty: 1 }], [{ method: "cash", amount: 1000 }]));
  await backdate(old.body.data.orderNo, 8);
  const late = await seller.post(`/pos/sales/${old.body.data.orderNo}/return`, { items: [{ productId: 4, qty: 1 }], reason: "Late" });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /days/);
});

test("returning a credit sale lowers what the customer owes before any money goes out", async () => {
  const seller = await cashierWith(admin, [...POS_BASIC, "pos.refund"]);
  const customer = (await seller.post("/customers", { name: "Credit Return", phone: phone(), creditLimit: 5000 })).body.data;
  const sold = await seller.post("/pos/sales", saleBody([{ productId: 21, qty: 2 }], [{ method: "cash", amount: 300 }], { customerId: customer.id }));
  assert.equal(sold.body.data.due, 700);
  const cash0 = await cash();
  const back = await seller.post(`/pos/sales/${sold.body.data.orderNo}/return`, { items: [{ productId: 21, qty: 1 }], reason: "Wrong item" });
  assert.equal(back.status, 201);
  assert.equal((await seller.api(`/customers/${customer.id}`)).body.data.due, 200); // 700 - 500
  near(await cash(), cash0); // nothing was paid back: it came off the debt
  const rest = await seller.post(`/pos/sales/${sold.body.data.orderNo}/return`, { items: [{ productId: 21, qty: 1 }], reason: "Wrong item" });
  assert.equal(rest.status, 201);
  assert.equal((await seller.api(`/customers/${customer.id}`)).body.data.due, 0);
  near(await cash(), cash0 - 300); // the 300 that had been paid is given back
});

test("cash in, cash out and expenses move the drawer, and closing the shift records the gap", async () => {
  const cashier = await cashierWith(admin, POS_BASIC, 1000);
  await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "cash", amount: 1550 }]));
  assert.equal((await cashier.post("/pos/cash", { type: "out", amount: 5000, note: "Too much" })).status, 409);
  assert.equal((await cashier.post("/pos/cash", { type: "out", amount: 300, note: "To the safe" })).status, 201);
  assert.equal((await cashier.post("/pos/cash", { type: "expense", amount: 100, note: "Tea", categoryId: 9, payee: "Shop" })).status, 201);
  assert.equal((await cashier.post("/pos/cash", { type: "in", amount: 50, note: "Float" })).status, 201);
  assert.equal((await cashier.post("/pos/cash", { type: "expense", amount: 10, note: "xx" })).status, 422); // no category

  const open = (await cashier.api("/pos/shift")).body.data;
  assert.equal(open.expectedCash, 2200); // 1000 + 1550 - 300 - 100 + 50
  assert.equal(open.sales.orders, 1);
  assert.equal(open.cashMovements.expense, -100);

  const noExpense = await cashierWith(admin, ["pos.sell", "pos.shift"]);
  assert.equal((await noExpense.post("/pos/cash", { type: "expense", amount: 10, note: "Tea", categoryId: 9 })).status, 403);

  const cash0 = await cash();
  const closed = await cashier.post("/pos/shift/close", { countedCash: 2150, note: "Short by 50" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.data.expectedCash, 2200);
  assert.equal(closed.body.data.difference, -50);
  near(await cash(), cash0 - 50); // the book now matches the real drawer
  const [row] = await query("SELECT closed_at, counted_cash FROM shifts WHERE id = ?", [cashier.shiftId]);
  assert.ok(row.closed_at);
  assert.equal(row.counted_cash, 2150);

  assert.equal((await cashier.post("/pos/sales", saleBody([{ productId: 1, qty: 1 }], [{ method: "cash", amount: 1550 }]))).status, 409);
  assert.equal((await cashier.post("/pos/shift/open", { registerId: cashier.registerId, openingCash: 100 })).status, 201); // a new shift is allowed
});

test("held bills belong to one cashier", async () => {
  const a = await cashierWith(admin);
  const b = await cashierWith(admin);
  const held = await a.post("/pos/held", { label: "Customer in blue", payload: { items: [{ productId: 1, qty: 2 }] } });
  assert.equal(held.status, 201);
  assert.equal((await a.api("/pos/held")).body.data[0].payload.items[0].qty, 2);
  assert.equal((await b.api("/pos/held")).body.data.length, 0);
  await b.del(`/pos/held/${held.body.data.id}`);
  assert.equal((await a.api("/pos/held")).body.data.length, 1);
  await a.del(`/pos/held/${held.body.data.id}`);
  assert.equal((await a.api("/pos/held")).body.data.length, 0);
});

test("stock is corrected through the ledger, with a reason", async () => {
  const keeper = await staffWith(admin, ["inventory.view", "inventory.adjust"]);
  await setStock(21, 20);
  const set = await keeper.post("/inventory/adjust", { productId: 21, mode: "set", quantity: 3, reason: "stock_take", note: "Counted the shelf" });
  assert.deepEqual([set.body.data.before, set.body.data.after], [20, 3]);
  assert.ok((await keeper.api("/inventory/low")).body.data.some((p) => p.id === "21"), "3 is below the reorder level");
  await keeper.post("/inventory/adjust", { productId: 21, mode: "add", quantity: 10, reason: "adjustment", note: "Found a box" });
  assert.equal(await stockNow(21), 13);
  assert.equal((await keeper.post("/inventory/adjust", { productId: 21, mode: "remove", quantity: 99, reason: "damage", note: "Water damage" })).status, 409);
  assert.equal((await keeper.post("/inventory/adjust", { productId: 21, mode: "remove", quantity: 2, reason: "damage", note: "ok" })).status, 400);
  assert.equal((await keeper.post("/inventory/adjust", { productId: 21, mode: "add", quantity: 2, reason: "damage", note: "Not allowed" })).status, 422);
  assert.equal((await keeper.post("/inventory/adjust", { productId: 21, mode: "set", quantity: 13, reason: "adjustment", note: "Same number" })).status, 422);
  assert.equal(await stockNow(21), 13);

  const page1 = await keeper.api("/inventory/movements?productId=21&limit=2");
  assert.equal(page1.body.data.length, 2);
  assert.ok(page1.body.next);
  const page2 = await keeper.api(`/inventory/movements?productId=21&limit=2&before=${page1.body.next}`);
  assert.ok(page2.body.data.every((m) => m.id < page1.body.next));
  assert.equal(page1.body.data[0].note, "Found a box");
  const nobody = await staffWith(admin, ["orders.view"]);
  assert.equal((await nobody.post("/inventory/adjust", { productId: 21, mode: "add", quantity: 1, reason: "adjustment", note: "Nope" })).status, 403);
  await setStock(21, 100);
});

test("online orders use the same ledgers: cancel restores stock, delivery collects the cash", async () => {
  const order = () => client().post("/orders", {
    customerName: "Web Buyer", phone: "01712345678", address: "House 1, Road 2", city: "Dhaka",
    items: [{ productId: 4, qty: 2 }],
  });
  const stock0 = await stockNow(4);
  const cancelled = (await order()).body.data;
  assert.equal(await stockNow(4), stock0 - 2);
  assert.equal((await admin.patch(`/admin/orders/${cancelled.orderNo}`, { status: "cancelled" })).status, 200);
  assert.equal(await stockNow(4), stock0);
  const reasons = await query(
    "SELECT reason FROM stock_movements WHERE ref_type = 'order' AND ref_id = (SELECT id FROM orders WHERE order_no = ?) ORDER BY id",
    [cancelled.orderNo]
  );
  assert.deepEqual(reasons.map((r) => r.reason), ["online_sale", "cancel"]);

  const delivered = (await order()).body.data;
  const cash0 = await cash();
  for (const status of ["confirmed", "shipped", "delivered"]) {
    assert.equal((await admin.patch(`/admin/orders/${delivered.orderNo}`, { status })).status, 200);
  }
  near(await cash(), cash0 + delivered.total);
  const [paid] = await query("SELECT paid_total FROM orders WHERE order_no = ?", [delivered.orderNo]);
  assert.equal(paid.paid_total, delivered.total);
  // counter sales are not part of the website order list
  const sale = await (await cashierWith(admin)).post("/pos/sales", saleBody([{ productId: 4, qty: 1 }], [{ method: "cash", amount: 1000 }]));
  const listed = await admin.api("/admin/orders?limit=100");
  assert.ok(!listed.body.data.some((o) => o.orderNo === sale.body.data?.orderNo));
});

test("the dashboard, reports and accounts show the same numbers as the ledgers", async () => {
  const stats = (await admin.api("/admin/stats")).body.data;
  const [today] = await query("SELECT COALESCE(SUM(net - refunds), 0) AS revenue, COALESCE(SUM(orders), 0) AS orders FROM daily_sales WHERE sale_date = CURDATE()");
  near(stats.sales.today.revenue, today.revenue);
  assert.equal(stats.sales.today.orders, Number(today.orders));
  assert.ok(stats.sales.today.profit !== undefined);
  assert.ok(stats.accounts.length >= 4);
  assert.ok(Array.isArray(stats.openShifts));

  const seller = await cashierWith(admin);
  const limited = (await seller.api("/admin/stats")).body.data;
  assert.equal(limited.sales, undefined);
  assert.equal(limited.accounts, undefined);
  assert.ok(limited.openShifts);

  const report = await admin.api("/reports/sales");
  assert.equal(report.status, 200);
  near(report.body.totals.net, report.body.data.reduce((s, d) => s + d.total.net, 0));
  assert.ok(report.body.totals.profit !== undefined);
  const reporter = await staffWith(admin, ["reports.sales"]);
  const noProfit = (await reporter.api("/reports/sales")).body;
  assert.equal(noProfit.totals.profit, undefined);
  assert.equal(noProfit.totals.cost, undefined);
  assert.equal((await admin.api("/reports/sales?from=2020-01-01&to=2026-12-31")).status, 400);
  assert.equal((await admin.api("/reports/sales?from=2026-12-02&to=2026-01-01")).status, 400);
  assert.equal((await seller.api("/reports/sales")).status, 403);

  const methods = (await admin.api("/reports/payments")).body.data;
  const cashRow = methods.find((m) => m.method === "cash");
  const [sum] = await query("SELECT SUM(received) AS r FROM daily_payments WHERE method_code = 'cash' AND pay_date >= DATE_SUB(CURDATE(), INTERVAL 29 DAY)");
  near(cashRow.received, sum.r);

  assert.equal((await seller.api("/accounts")).status, 403);
  const accountList = (await admin.api("/accounts")).body.data;
  near(accountList.find((a) => a.code === "cash").balance, await cash());
  const ledger = await admin.api("/accounts/1/ledger?limit=3");
  assert.equal(ledger.body.data.length, 3);
  assert.ok(ledger.body.next);
});

test("sales lists are private to the cashier and use keyset paging", async () => {
  const a = await cashierWith(admin);
  const b = await cashierWith(admin);
  for (let i = 0; i < 3; i++) await a.post("/pos/sales", saleBody([{ productId: 21, qty: 1 }], [{ method: "cash", amount: 500 }]));
  const mine = await a.api("/pos/sales?limit=2");
  assert.equal(mine.body.data.length, 2);
  assert.ok(mine.body.next);
  const rest = await a.api(`/pos/sales?limit=2&before=${mine.body.next}`);
  assert.equal(rest.body.data.length, 1);
  assert.equal((await b.api("/pos/sales")).body.data.length, 0);
  assert.equal((await b.api(`/pos/sales/${mine.body.data[0].orderNo}`)).status, 404);
  assert.equal((await a.api(`/pos/sales/${mine.body.data[0].orderNo}`)).status, 200);
  assert.equal((await admin.api(`/pos/sales/${mine.body.data[0].orderNo}`)).status, 200);
});

test("the common lookups use their unique indexes", async () => {
  // EXPLAIN needs real values: a lookup that finds nothing has no plan to show.
  const shelf = barcode();
  await query("INSERT INTO product_barcodes (barcode, product_id) VALUES (?, 1)", [shelf]);
  const [{ phone: knownPhone }] = await query("SELECT phone FROM customers LIMIT 1");
  const [{ idempotency_key: knownKey }] = await query("SELECT idempotency_key FROM orders WHERE idempotency_key IS NOT NULL LIMIT 1");
  const plan = async (sql, params) => (await pool.query(`EXPLAIN ${sql}`, params))[0].find((r) => r.key);
  assert.equal((await plan("SELECT product_id FROM product_barcodes WHERE barcode = ?", [shelf])).key, "PRIMARY");
  assert.equal((await plan("SELECT id FROM customers WHERE phone = ?", [knownPhone])).key, "uq_customers_phone");
  assert.equal((await plan("SELECT id FROM products WHERE sku = ?", ["MH-00001"])).key, "uq_products_sku");
  assert.equal((await plan("SELECT id FROM orders WHERE idempotency_key = ?", [knownKey])).key, "uq_orders_idem");
  await query("DELETE FROM product_barcodes WHERE barcode = ?", [shelf]);
});
test("every ledger still adds up", async () => {
  await booksBalance();
});
