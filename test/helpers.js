// Shared test setup. Not a test file: `npm test` only runs *.test.js.
import { after } from "node:test";

process.env.AUTH_RATE_LIMIT = "1000";

const { app } = await import("../src/app.js");
const { config } = await import("../src/config.js");
export const { pool, query } = await import("../src/db.js");

if (!config.db.database.endsWith("_test")) {
  throw new Error(`Refusing to run tests on "${config.db.database}" (name must end in _test)`);
}

// Started while this file loads, so every hook and test can already use it.
const server = app.listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}/api`;

after(async () => {
  server.close();
  await pool.end();
});

// A tiny browser: keeps its own session cookie and CSRF token.
export function client() {
  const c = { cookie: null, csrf: null, setCookie: null };
  c.api = async (path, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(c.cookie && { Cookie: c.cookie }),
        ...(c.csrf && method !== "GET" && { "X-CSRF-Token": c.csrf }),
        ...headers,
      },
      body: typeof body === "string" ? body : body && JSON.stringify(body),
    });
    const [setCookie] = res.headers.getSetCookie();
    if (setCookie) {
      c.setCookie = setCookie;
      const pair = setCookie.split(";")[0];
      c.cookie = pair.endsWith("=") ? null : pair;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json?.csrfToken) c.csrf = json.csrfToken;
    return { status: res.status, body: json, headers: res.headers };
  };
  c.post = (path, body, opts) => c.api(path, { method: "POST", body, ...opts });
  c.put = (path, body) => c.api(path, { method: "PUT", body });
  c.patch = (path, body) => c.api(path, { method: "PATCH", body });
  c.del = (path) => c.api(path, { method: "DELETE" });
  return c;
}

export const PASSWORD = "Sturdy-pass-9021";
let counter = 0;
export const uniq = (prefix) => `${prefix}${Date.now()}${++counter}`;

export async function signup() {
  const c = client();
  c.email = `${uniq("u")}@example.com`;
  const res = await c.post("/auth/register", { name: "Tester", email: c.email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  c.id = res.body.user.id;
  return c;
}

// Only the very first super admin is made directly in the database.
export async function superAdmin() {
  const c = await signup();
  await query(
    "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'super_admin'",
    [c.id]
  );
  return c;
}

export async function login(email, password = PASSWORD) {
  const c = client();
  const res = await c.post("/auth/login", { email, password });
  return Object.assign(c, { status: res.status, body: res.body, email });
}

/* ------------------------------------------------------------ POS helpers */
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

export const uuid = randomUUID;

export const POS_BASIC = [
  "pos.sell", "pos.discount", "pos.shift", "customers.view", "customers.manage", "expenses.create",
];

// Stock set by a test must still go through the ledger, or the books would not add up.
export async function setStock(productId, quantity) {
  const [{ stock }] = await query("SELECT stock FROM products WHERE id = ?", [productId]);
  if (stock === quantity) return;
  await query("UPDATE products SET stock = ? WHERE id = ?", [quantity, productId]);
  await query(
    `INSERT INTO stock_movements (product_id, qty_change, balance_after, reason, ref_type, note)
     VALUES (?, ?, ?, 'adjustment', 'test', 'test setup')`,
    [productId, quantity - stock, quantity]
  );
}

export async function makeRole(admin, permissions) {
  const res = await admin.post("/admin/roles", { name: uniq("role_"), permissions });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

export async function staffWith(admin, permissions) {
  const role = await makeRole(admin, permissions);
  const user = await signup();
  const res = await admin.put(`/admin/users/${user.id}/roles`, { roleIds: [role.id] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return Object.assign(user, { role });
}

export async function newRegister() {
  const res = await query("INSERT INTO registers (name) VALUES (?)", [uniq("Test counter ")]);
  return res.insertId;
}

// A cashier with an open shift on a counter of their own.
export async function cashierWith(admin, permissions = POS_BASIC, openingCash = 1000) {
  const cashier = await staffWith(admin, permissions);
  cashier.registerId = await newRegister();
  const res = await cashier.post("/pos/shift/open", { registerId: cashier.registerId, openingCash });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  cashier.shiftId = res.body.data.id;
  return cashier;
}

export const saleBody = (items, payments, extra = {}) => ({ idempotencyKey: uuid(), items, payments, ...extra });

export const cash = async () => (await query("SELECT balance FROM accounts WHERE code = 'cash'"))[0].balance;
export const balanceOf = async (code) => (await query("SELECT balance FROM accounts WHERE code = ?", [code]))[0].balance;
export const stockNow = async (id) => (await query("SELECT stock FROM products WHERE id = ?", [id]))[0].stock;
export const todayPos = async (field) =>
  Number((await query(`SELECT COALESCE(SUM(${field}), 0) AS v FROM daily_sales WHERE sale_date = CURDATE() AND channel = 'pos'`))[0].v);
export const near = (a, b) => assert.ok(Math.abs(a - b) < 0.005, `${a} should be ${b}`);

// The books must always add up. A failure here means money or stock leaked.
export async function booksBalance() {
  const stock = await query(
    `SELECT p.id FROM products p
     LEFT JOIN (SELECT product_id, SUM(qty_change) AS s FROM stock_movements GROUP BY product_id) m ON m.product_id = p.id
     WHERE p.stock <> COALESCE(m.s, 0)`
  );
  assert.deepEqual(stock, [], "stock ledger does not match products.stock");
  const accounts = await query(
    `SELECT a.id FROM accounts a
     LEFT JOIN (SELECT account_id, SUM(amount) AS s FROM money_ledger GROUP BY account_id) m ON m.account_id = a.id
     WHERE a.balance <> COALESCE(m.s, 0)`
  );
  assert.deepEqual(accounts, [], "money ledger does not match account balances");
  const customers = await query(
    `SELECT c.id FROM customers c
     LEFT JOIN (SELECT customer_id, SUM(amount) AS s FROM customer_ledger GROUP BY customer_id) m ON m.customer_id = c.id
     WHERE c.due_balance <> COALESCE(m.s, 0)`
  );
  assert.deepEqual(customers, [], "customer ledger does not match due balances");
  const sales = await query(
    `SELECT d.sale_date, d.channel FROM daily_sales d
     LEFT JOIN (SELECT DATE(created_at) AS dt, channel, SUM(total) AS t, COUNT(*) AS n
                FROM orders WHERE status <> 'cancelled' GROUP BY dt, channel) o
       ON o.dt = d.sale_date AND o.channel = d.channel
     WHERE d.net <> COALESCE(o.t, 0) OR d.orders <> COALESCE(o.n, 0)`
  );
  assert.deepEqual(sales, [], "daily_sales does not match the orders");
  const payments = await query(
    `SELECT d.pay_date, d.method_code FROM daily_payments d
     LEFT JOIN (SELECT DATE(created_at) AS dt, method_code,
                       SUM(IF(amount > 0, amount, 0)) AS r, SUM(IF(amount < 0, -amount, 0)) AS f
                FROM payments GROUP BY dt, method_code) p
       ON p.dt = d.pay_date AND p.method_code = d.method_code
     WHERE d.received <> COALESCE(p.r, 0) OR d.refunded <> COALESCE(p.f, 0)`
  );
  assert.deepEqual(payments, [], "daily_payments does not match the payments");
}