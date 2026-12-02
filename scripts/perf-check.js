// Fills a throwaway database with a LARGE shop (20,000 products, 200,000 sales)
// and times the hot paths against it. Never run it on the real database.
//   DB_NAME=mugdha_perf npm run db:setup && DB_NAME=mugdha_perf npm run perf
import { config } from "../src/config.js";

if (!config.db.database.endsWith("_perf")) throw new Error('DB_NAME must end in "_perf"');
process.env.AUTH_RATE_LIMIT = "100000";

const { app } = await import("../src/app.js");
const { pool, query } = await import("../src/db.js");

const PRODUCTS = 20_000;
const ORDERS = 200_000;
const ITEMS_PER_ORDER = 3;

async function timed(label, work) {
  const start = performance.now();
  const result = await work();
  console.log(`  ${label.padEnd(44)} ${(performance.now() - start).toFixed(0).padStart(6)} ms`);
  return result;
}

const conn = await pool.getConnection();
await conn.query("SET SESSION cte_max_recursion_depth = 1000000");

const [{ have }] = await query("SELECT COUNT(*) AS have FROM orders WHERE order_no LIKE 'P0%'");
const FILLED = have >= ORDERS;
if (FILLED) console.log("The data is already there: skipping the fill.");
else console.log("Filling the database (this takes a minute)...");
await (FILLED ? null : timed(`${PRODUCTS} products + barcodes`, async () => {
  await conn.query(
    `INSERT IGNORE INTO brands (name)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) SELECT CONCAT('PerfBrand ', i) FROM n`
  );
  await conn.query(
    `INSERT IGNORE INTO categories (name)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 7) SELECT CONCAT('PerfCategory ', i) FROM n`
  );
  await conn.query(
    `INSERT INTO products (slug, sku, name, brand_id, category_id, price, cost_price, stock, reorder_level,
                           description_en, description_bn, search_text)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${PRODUCTS})
     SELECT CONCAT('perf-', i), CONCAT('PF-', LPAD(i, 6, '0')), CONCAT('Perf product ', i),
            (SELECT MIN(id) FROM brands WHERE name LIKE 'PerfBrand%') + i % 10, (SELECT MIN(id) FROM categories WHERE name LIKE 'PerfCategory%') + i % 7, 100 + i % 3000, 60 + i % 2000, 200, 5, 'd', 'd', CONCAT('Brand Perf product ', i)
     FROM n`
  );
  await conn.query(
    `INSERT INTO product_barcodes (barcode, product_id)
     SELECT CONCAT('88', LPAD(id, 11, '0')), id FROM products WHERE slug LIKE 'perf-%'`
  );
}));

await (FILLED ? null : timed(`${ORDERS} sales over 365 days`, async () => {
  await conn.query(
    `INSERT INTO users (name, email, password_hash) VALUES ('Perf cashier', 'perf@example.com', 'x')
     ON DUPLICATE KEY UPDATE id = id`
  );
  const [[{ uid }]] = await conn.query("SELECT id AS uid FROM users WHERE email = 'perf@example.com'");
  await conn.query(
    `INSERT INTO shifts (register_id, cashier_id, closed_at, opening_cash, expected_cash, counted_cash, difference)
     VALUES (1, ?, NOW(), 0, 0, 0, 0)`,
    [uid]
  );
  const [[{ sid }]] = await conn.query("SELECT MAX(id) AS sid FROM shifts");
  await conn.query(
    `INSERT INTO orders (order_no, channel, cashier_id, shift_id, customer_name, status, subtotal, total, paid_total, created_at)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ORDERS})
     SELECT CONCAT('P', LPAD(i, 8, '0')), 'pos', ?, ?, 'Walk-in', 'completed',
            300 + i % 900, 300 + i % 900, 300 + i % 900, NOW() - INTERVAL (i % 365) DAY - INTERVAL (i % 86400) SECOND
     FROM n`,
    [uid, sid]
  );
}));
await (FILLED ? null : timed(`${ORDERS * ITEMS_PER_ORDER} order items, payments, ledgers`, async () => {
  await conn.query(
    `INSERT INTO order_items (order_id, product_id, product_name, unit_price, qty, cost_price)
     SELECT o.id, (SELECT MIN(id) FROM products WHERE slug LIKE 'perf-%') + (o.id * k.k) % ${PRODUCTS}, 'Perf product', 100, 1, 60
     FROM orders o JOIN (SELECT 1 AS k UNION SELECT 7 UNION SELECT 13) k WHERE o.order_no LIKE 'P0%'
     ON DUPLICATE KEY UPDATE qty = qty`
  );
  await conn.query(
    `INSERT INTO payments (kind, order_id, method_code, account_id, amount, shift_id, created_at)
     SELECT 'sale', id, 'cash', 1, total, shift_id, created_at FROM orders WHERE order_no LIKE 'P0%'`
  );
  await conn.query(
    `INSERT INTO money_ledger (account_id, amount, source_type, source_id, shift_id, occurred_at)
     SELECT 1, total, 'sale', id, shift_id, created_at FROM orders WHERE order_no LIKE 'P0%'`
  );
  await conn.query(
    `INSERT INTO stock_movements (product_id, qty_change, balance_after, reason, ref_type, ref_id, created_at)
     SELECT product_id, -1, 100, 'sale', 'order', order_id, NOW() FROM order_items WHERE product_name = 'Perf product'`
  );
  await conn.query(
    `INSERT INTO daily_sales (sale_date, store_id, channel, orders, items_qty, gross, net, cost)
     SELECT DATE(created_at), 1, 'pos', COUNT(*), COUNT(*) * 3, SUM(total), SUM(total), SUM(total) * 0.6
     FROM orders WHERE order_no LIKE 'P0%' GROUP BY DATE(created_at)
     ON DUPLICATE KEY UPDATE orders = daily_sales.orders + VALUES(orders), net = daily_sales.net + VALUES(net)`
  );
}));
conn.release();
await query("ANALYZE TABLE products, orders, order_items, payments, money_ledger, stock_movements, daily_sales, product_barcodes");

const [{ first }] = await query("SELECT MIN(id) AS first FROM products WHERE slug LIKE 'perf-%'");
const counts = await query(
  `SELECT (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM orders) AS orders,
          (SELECT COUNT(*) FROM order_items) AS items, (SELECT COUNT(*) FROM stock_movements) AS movements,
          (SELECT COUNT(*) FROM money_ledger) AS ledger`
);
console.log("Rows:", JSON.stringify(counts[0]));

// ---- the real API, with a real session
const server = app.listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}/api`;
let cookie = "";
let csrf = "";
async function call(path, { method = "GET", body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && { "Content-Type": "application/json" }), Cookie: cookie, ...(csrf && method !== "GET" && { "X-CSRF-Token": csrf }) },
    body: body && JSON.stringify(body),
  });
  const set = res.headers.getSetCookie()[0];
  if (set) cookie = set.split(";")[0];
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (json?.csrfToken) csrf = json.csrfToken;
  return { status: res.status, json, bytes: text.length };
}
const reg = await call("/auth/register", { method: "POST", body: { name: "Perf Admin", email: `perfadmin${Date.now()}@example.com`, password: "Perf-Admin-pass-77" } });
await query("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'super_admin'", [reg.json.user.id]);
await call("/pos/shift/open", { method: "POST", body: { registerId: 1, openingCash: 1000 } });

// median of several runs
async function median(label, fn, runs = 15) {
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    last = await fn(i);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const ms = times[Math.floor(times.length / 2)];
  console.log(`  ${label.padEnd(44)} ${ms.toFixed(1).padStart(7)} ms   ${last?.bytes ? `(${(last.bytes / 1024).toFixed(0)} KB)` : ""}`);
  return ms;
}

console.log("\nHot paths (median of 15):");
const results = {};
results.lookup = await median("H1 scan: barcode lookup", (i) => call(`/pos/lookup?code=88${String(first + (i * 997) % PRODUCTS).padStart(11, "0")}`));
results.changes = await median("H1 POS sync: changed products", () => call(`/pos/changes?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`));
results.catalog = await median("H1 POS first load: whole catalog", () => call("/pos/catalog"), 3);
results.sale = await median("H2 complete a sale (3 items, split pay)", (i) =>
  call("/pos/sales", { method: "POST", body: {
    idempotencyKey: crypto.randomUUID(),
    items: [{ productId: first + 10 + i, qty: 1 }, { productId: first + 200 + i, qty: 1 }, { productId: first + 400 + i, qty: 2 }],
    payments: [{ method: "cash", amount: 10000 }, { method: "bkash", amount: 100, reference: `T${i}` }],
  } }), 20);
results.stats = await median("H3 dashboard", () => call("/admin/stats"));
results.low = await median("H5 low stock list", () => call("/inventory/low"));
results.report = await median("H6 sales report, 30 days", () => call("/reports/sales"));
results.report365 = await median("H6 sales report, 365 days", () => call("/reports/sales?from=" + new Date(Date.now() - 364 * 864e5).toISOString().slice(0, 10)));
results.shift = await median("H8 shift summary (X report)", () => call("/pos/shift"));
results.sales = await median("H9 sales list, newest page", () => call("/pos/sales?limit=30"));
const mid = (await query("SELECT id FROM orders ORDER BY id LIMIT 1 OFFSET 100000"))[0].id;
results.deep = await median("H9 sales list, deep page (keyset)", () => call(`/pos/sales?limit=30&before=${mid}`));
results.moves = await median("H9 stock history of one product", () => call(`/inventory/movements?productId=${first + 5}&limit=30`));
results.ledger = await median("H9 account ledger", () => call("/accounts/1/ledger?limit=30"));

console.log("\nQuery plans (the index each uses):");
const plans = [
  ["barcode lookup", "SELECT product_id FROM product_barcodes WHERE barcode = '8800000000005'"],
  ["low stock", "SELECT id FROM products WHERE is_active = 1 AND stock_gap <= 0 ORDER BY stock_gap, id LIMIT 200"],
  ["changed products", "SELECT id FROM products WHERE updated_at > NOW() - INTERVAL 1 MINUTE ORDER BY id LIMIT 2000"],
  ["sales by day", "SELECT * FROM daily_sales WHERE store_id = 1 AND sale_date BETWEEN '2026-01-01' AND '2026-12-31'"],
  ["shift cash", "SELECT SUM(amount) FROM money_ledger WHERE shift_id = 1"],
  ["sales list", "SELECT id FROM orders WHERE channel = 'pos' AND id < 150000 ORDER BY id DESC LIMIT 31"],
  ["cashier's sales", "SELECT id FROM orders WHERE channel = 'pos' AND cashier_id = 1 AND id < 150000 ORDER BY id DESC LIMIT 31"],
  ["stock history", "SELECT id FROM stock_movements WHERE product_id = 5 AND id < 99999999 ORDER BY id DESC LIMIT 31"],
  ["account ledger", "SELECT id FROM money_ledger WHERE account_id = 1 AND id < 99999999 ORDER BY id DESC LIMIT 31"],
  ["pending online orders", "SELECT COUNT(*) FROM orders WHERE status = 'pending'"],
];
let bad = 0;
for (const [name, sql] of plans) {
  const [rows] = await pool.query(`EXPLAIN ${sql}`);
  const row = rows.find((r) => r.table) ?? rows[0];
  const scan = row.type === "ALL";
  if (scan) bad++;
  console.log(`  ${name.padEnd(24)} ${String(row.key ?? "NONE").padEnd(22)} type=${row.type} rows~${row.rows}${scan ? "   <-- FULL SCAN" : ""}`);
}

// ---- budgets (generous, so a slow laptop does not fail it, but a missing index does)
const budget = { lookup: 25, changes: 40, sale: 150, stats: 80, low: 40, report: 40, report365: 80, shift: 40, sales: 40, deep: 60, moves: 40, ledger: 40 };
let slow = 0;
for (const [key, max] of Object.entries(budget)) {
  if (results[key] > max) {
    console.log(`TOO SLOW: ${key} took ${results[key].toFixed(1)} ms (budget ${max} ms)`);
    slow++;
  }
}
server.close();
await pool.end();
if (bad || slow) {
  console.log(`\nFAILED: ${bad} full scans, ${slow} over budget.`);
  process.exit(1);
}
console.log("\nAll hot paths use an index and are within budget.");
