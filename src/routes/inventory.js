import { Router } from "express";
import { z } from "zod";
import { query, transaction } from "../db.js";
import { audit } from "../lib/audit.js";
import { clearCache } from "../lib/cache.js";
import { HttpError, parse } from "../lib/http.js";
import { applyStock } from "../lib/pos/core.js";
import { intId, keyset } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const inventory = Router();

// Counts and value in one pass over the product list.
inventory.get("/summary", requirePermission("inventory.view"), async (req, res) => {
  const [row] = await query(
    `SELECT COUNT(*) AS products,
            CAST(COALESCE(SUM(stock_gap <= 0), 0) AS UNSIGNED) AS low,
            CAST(COALESCE(SUM(stock = 0), 0) AS UNSIGNED) AS out_of_stock,
            COALESCE(SUM(stock * price), 0) AS retail_value,
            COALESCE(SUM(stock * cost_price), 0) AS cost_value
     FROM products WHERE is_active = 1`
  );
  const canSeeCost = req.access.isSuper || req.access.permissions.has("reports.profit");
  res.json({
    data: {
      products: row.products,
      low: row.low,
      outOfStock: row.out_of_stock,
      retailValue: row.retail_value,
      ...(canSeeCost && { costValue: row.cost_value }),
    },
  });
});

// Uses the generated stock_gap column: a range scan, not a full table scan.
inventory.get("/low", requirePermission("inventory.view"), async (_req, res) => {
  const rows = await query(
    `SELECT p.id, p.sku, p.name, p.stock, p.reorder_level, b.name AS brand
     FROM products p JOIN brands b ON b.id = p.brand_id
     WHERE p.is_active = 1 AND p.stock_gap <= 0
     ORDER BY p.stock_gap, p.id LIMIT 200`
  );
  res.json({
    data: rows.map((r) => ({ id: String(r.id), sku: r.sku ?? undefined, name: r.name, brand: r.brand, stock: r.stock, reorderLevel: r.reorder_level })),
  });
});

// Every change to a product's stock, newest first. Keyset: the next page starts
// right after the last id, so page 1000 is as fast as page 1.
inventory.get("/movements", requirePermission("inventory.view"), async (req, res) => {
  const f = parse(z.object({ ...keyset, productId: intId.optional() }), req.query);
  const where = [];
  const params = [];
  if (f.productId) {
    where.push("product_id = ?");
    params.push(f.productId);
  }
  if (f.before) {
    where.push("id < ?");
    params.push(f.before);
  }
  // Cut the page first, then add names (see accounts ledger for why).
  const rows = await query(
    `SELECT m.id, m.product_id, p.name, m.qty_change, m.balance_after, m.reason, m.ref_type, m.ref_id,
            m.note, m.created_at, u.name AS user
     FROM (SELECT * FROM stock_movements ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY id DESC LIMIT ${f.limit + 1}) m
     JOIN products p ON p.id = m.product_id
     LEFT JOIN users u ON u.id = m.created_by
     ORDER BY m.id DESC`,
    params
  );
  const page = rows.slice(0, f.limit);
  res.json({
    data: page.map((m) => ({
      id: m.id, productId: String(m.product_id), product: m.name, change: m.qty_change, balance: m.balance_after,
      reason: m.reason, refType: m.ref_type ?? undefined, refId: m.ref_id ?? undefined, note: m.note ?? undefined,
      createdAt: m.created_at, user: m.user ?? undefined,
    })),
    next: rows.length > f.limit ? page[page.length - 1].id : null,
  });
});

// The only way to change stock by hand, and it always leaves a record.
const adjustSchema = z.object({
  productId: intId,
  mode: z.enum(["set", "add", "remove"]),
  quantity: z.number().int().min(0).max(1_000_000),
  reason: z.enum(["adjustment", "damage", "stock_take"]),
  note: z.string().trim().min(3, "Write a short reason").max(255),
});

inventory.post("/adjust", requirePermission("inventory.adjust"), async (req, res) => {
  const body = parse(adjustSchema, req.body);
  if (body.reason === "damage" && body.mode !== "remove") throw new HttpError(422, "Damage can only remove stock");
  if (body.mode !== "set" && body.quantity === 0) throw new HttpError(422, "Enter a quantity");

  const result = await transaction(async (conn) => {
    const [[p]] = await conn.execute("SELECT id, name, stock FROM products WHERE id = ? FOR UPDATE", [body.productId]);
    if (!p) throw new HttpError(404, "Product not found");
    const delta = body.mode === "set" ? body.quantity - p.stock : body.mode === "add" ? body.quantity : -body.quantity;
    if (delta === 0) throw new HttpError(422, "The stock is already that number");
    await applyStock(conn, [{ productId: p.id, delta, name: p.name }], {
      reason: body.reason, refType: "manual", refId: null, userId: req.user.id, note: body.note,
    });
    await audit(req, "inventory.adjust", { type: "product", id: p.id, db: conn, details: { from: p.stock, delta, reason: body.reason, note: body.note } });
    return { productId: String(p.id), before: p.stock, after: p.stock + delta };
  });
  clearCache();
  res.json({ data: result });
});
