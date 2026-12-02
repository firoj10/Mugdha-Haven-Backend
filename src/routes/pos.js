// The counter: catalog sync, scanning, shifts, sales, returns, held bills.
import { Router } from "express";
import { z } from "zod";
import { pool, query } from "../db.js";
import { HttpError, parse } from "../lib/http.js";
import { discountInput, money } from "../lib/money.js";
import { assertPermission } from "../lib/rbac.js";
import { intId, keyset } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";
import { createReturn } from "../lib/pos/returns.js";
import { createSale, getReceipt } from "../lib/pos/sales.js";
import { cashMovement, closeShift, currentShift, openShift, shiftSummary } from "../lib/pos/shifts.js";

export const pos = Router();

const PRODUCT_FIELDS = `p.id, p.sku, p.name, b.name AS brand, c.name AS category,
  p.price, p.stock, p.image, p.is_active`;
const PRODUCT_JOINS = `FROM products p JOIN brands b ON b.id = p.brand_id JOIN categories c ON c.id = p.category_id`;

function toCatalogItem(row, barcodes) {
  return {
    id: String(row.id),
    sku: row.sku ?? undefined,
    name: row.name,
    brand: row.brand,
    category: row.category,
    price: row.price,
    stock: row.stock,
    image: row.image ?? undefined,
    barcodes: barcodes.get(row.id) ?? [],
    active: Boolean(row.is_active),
  };
}

async function barcodesOf(ids) {
  const where = ids ? `WHERE product_id IN (${ids.map(() => "?").join(",")})` : "";
  const rows = ids && !ids.length ? [] : await query(`SELECT barcode, product_id FROM product_barcodes ${where}`, ids ?? []);
  const map = new Map();
  for (const r of rows) map.set(r.product_id, [...(map.get(r.product_id) ?? []), r.barcode]);
  return map;
}

async function serverTime() {
  const [row] = await query("SELECT NOW(3) AS now");
  return row.now.toISOString();
}

// ---- Catalog. The whole catalog goes to the browser ONCE; searching then costs
// nothing, because it happens there. After that only what changed is fetched.
pos.get("/catalog", requirePermission("pos.sell"), async (_req, res) => {
  const [rows, barcodes, now] = await Promise.all([
    query(`SELECT ${PRODUCT_FIELDS} ${PRODUCT_JOINS} WHERE p.is_active = 1 ORDER BY p.name`),
    barcodesOf(null),
    serverTime(),
  ]);
  res.json({ serverTime: now, data: rows.map((r) => toCatalogItem(r, barcodes)) });
});

// Products changed since a moment (uses idx_products_updated). Two seconds of
// overlap make a missed update impossible; applying one twice is harmless.
pos.get("/changes", requirePermission("pos.sell"), async (req, res) => {
  const { since } = parse(z.object({ since: z.iso.datetime() }), req.query);
  const from = new Date(new Date(since).getTime() - 2000);
  const [rows, now] = await Promise.all([
    query(`SELECT ${PRODUCT_FIELDS} ${PRODUCT_JOINS} WHERE p.updated_at > ? ORDER BY p.id LIMIT 2000`, [from]),
    serverTime(),
  ]);
  const barcodes = await barcodesOf(rows.map((r) => r.id));
  res.json({ serverTime: now, data: rows.map((r) => toCatalogItem(r, barcodes)) });
});

// One authoritative lookup, for a barcode the browser does not know yet.
pos.get("/lookup", requirePermission("pos.sell"), async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().min(1).max(64) }), req.query);
  const [row] = await query(
    `SELECT ${PRODUCT_FIELDS}
     FROM (SELECT product_id AS id FROM product_barcodes WHERE barcode = ?
           UNION ALL SELECT id FROM products WHERE sku = ?) hit
     JOIN products p ON p.id = hit.id JOIN brands b ON b.id = p.brand_id JOIN categories c ON c.id = p.category_id
     WHERE p.is_active = 1 LIMIT 1`,
    [code, code]
  );
  if (!row) throw new HttpError(404, "No product with this code");
  res.json({ data: toCatalogItem(row, await barcodesOf([row.id])) });
});

pos.get("/payment-methods", requirePermission("pos.sell"), async (_req, res) => {
  const rows = await query(
    "SELECT code, name, kind, requires_ref FROM payment_methods WHERE is_active = 1 ORDER BY sort_order"
  );
  res.json({ data: rows.map((m) => ({ code: m.code, name: m.name, kind: m.kind, requiresRef: Boolean(m.requires_ref) })) });
});

pos.get("/expense-categories", requirePermission("pos.sell"), async (_req, res) => {
  res.json({ data: await query("SELECT id, name FROM expense_categories ORDER BY name") });
});

// ---- Shifts
pos.get("/shift", requirePermission("pos.sell"), async (req, res) => {
  res.json({ data: await currentShift(req.user.id) });
});

pos.post("/shift/open", requirePermission("pos.shift"), async (req, res) => {
  const body = parse(z.object({ registerId: intId.default(1), openingCash: money.default(0) }), req.body);
  const id = await openShift(body, req);
  res.status(201).json({ data: await shiftSummary(id) });
});

pos.post("/shift/close", requirePermission("pos.shift"), async (req, res) => {
  const body = parse(z.object({ countedCash: money, note: z.string().trim().max(255).optional() }), req.body);
  res.json({ data: await closeShift(body, req) });
});

pos.post("/cash", requirePermission("pos.sell"), async (req, res) => {
  const body = parse(
    z.object({
      type: z.enum(["in", "out", "expense"]),
      amount: money.refine((v) => v > 0, "Enter an amount"),
      note: z.string().trim().min(2).max(255),
      categoryId: intId.optional(),
      payee: z.string().trim().max(100).optional(),
    }),
    req.body
  );
  assertPermission(req.access, body.type === "expense" ? "expenses.create" : "pos.shift");
  res.status(201).json({ data: await cashMovement(body, req) });
});

// ---- Sales
const saleSchema = z.object({
  idempotencyKey: z.uuid(),
  items: z
    .array(z.object({ productId: intId, qty: z.number().int().min(1).max(9999), discount: discountInput.optional() }))
    .min(1)
    .max(100),
  discount: discountInput.optional(),
  customerId: intId.optional(),
  payments: z
    .array(z.object({ method: z.string().max(20), amount: money.refine((v) => v > 0, "Enter an amount"), reference: z.string().trim().max(60).optional() }))
    .max(6),
  note: z.string().trim().max(255).optional(),
});

pos.post("/sales", requirePermission("pos.sell"), async (req, res) => {
  const { receipt, replayed } = await createSale(parse(saleSchema, req.body), req);
  res.status(replayed ? 200 : 201).json({ data: receipt, replayed });
});

// Cashiers see their own sales. Whoever may see reports or give refunds sees all.
const seesAll = (access) => access.isSuper || access.permissions.has("reports.sales") || access.permissions.has("pos.refund");

pos.get("/sales", requirePermission("pos.sell"), async (req, res) => {
  const f = parse(z.object(keyset), req.query);
  const where = ["channel = 'pos'"];
  const params = [];
  if (!seesAll(req.access)) {
    where.push("cashier_id = ?");
    params.push(req.user.id);
  }
  if (f.before) {
    where.push("id < ?");
    params.push(f.before);
  }
  const rows = await query(
    `SELECT id, order_no, created_at, total, returned_total, customer_name, cashier_id
     FROM orders WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${f.limit + 1}`,
    params
  );
  const page = rows.slice(0, f.limit);
  res.json({
    data: page.map((o) => ({ orderNo: o.order_no, createdAt: o.created_at, total: o.total, returnedTotal: o.returned_total, customer: o.customer_name })),
    next: rows.length > f.limit ? page[page.length - 1].id : null,
  });
});

pos.get("/sales/:orderNo", requirePermission("pos.sell"), async (req, res) => {
  const receipt = await getReceipt(req.params.orderNo);
  if (!receipt || receipt.channel !== "pos" || (!seesAll(req.access) && receipt.cashierId !== req.user.id)) {
    throw new HttpError(404, "Sale not found");
  }
  res.json({ data: receipt });
});

pos.post("/sales/:orderNo/return", requirePermission("pos.refund"), async (req, res) => {
  const body = parse(
    z.object({
      items: z.array(z.object({ productId: intId, qty: z.number().int().min(1).max(9999), restock: z.boolean().default(true) })).min(1).max(100),
      reason: z.string().trim().min(2).max(255),
      method: z.string().max(20).optional(),
    }),
    req.body
  );
  res.status(201).json({ data: await createReturn({ orderNo: req.params.orderNo, ...body }, req) });
});

// ---- Held bills: a customer is waiting, the cashier serves someone else.
pos.get("/held", requirePermission("pos.sell"), async (req, res) => {
  const rows = await query(
    "SELECT id, label, payload, created_at FROM held_sales WHERE store_id = 1 AND cashier_id = ? ORDER BY id DESC LIMIT 50",
    [req.user.id]
  );
  res.json({ data: rows.map((r) => ({ id: r.id, label: r.label, payload: r.payload, createdAt: r.created_at })) });
});

pos.post("/held", requirePermission("pos.sell"), async (req, res) => {
  const body = parse(z.object({ label: z.string().trim().min(1).max(60), payload: z.record(z.string(), z.unknown()) }), req.body);
  const json = JSON.stringify(body.payload);
  if (json.length > 50_000) throw new HttpError(413, "This bill is too large to hold");
  const [{ n }] = await query("SELECT COUNT(*) AS n FROM held_sales WHERE cashier_id = ?", [req.user.id]);
  if (n >= 20) throw new HttpError(409, "Too many held bills: finish or delete some");
  const result = await query("INSERT INTO held_sales (cashier_id, label, payload) VALUES (?, ?, ?)", [req.user.id, body.label, json]);
  res.status(201).json({ data: { id: result.insertId } });
});

pos.delete("/held/:id", requirePermission("pos.sell"), async (req, res) => {
  await pool.execute("DELETE FROM held_sales WHERE id = ? AND cashier_id = ?", [parse(intId, req.params.id), req.user.id]);
  res.status(204).end();
});
