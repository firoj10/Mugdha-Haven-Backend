import { Router } from "express";
import { z } from "zod";
import { query, transaction } from "../db.js";
import { audit } from "../lib/audit.js";
import { clearCache } from "../lib/cache.js";
import { HttpError, parse } from "../lib/http.js";
import { findOrders, updateOrderStatus } from "../lib/orders.js";
import { applyStock } from "../lib/pos/core.js";
import { searchText, toProduct } from "../lib/products.js";
import { assertPermission } from "../lib/rbac.js";
import { intId, paging } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const admin = Router();

const STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled"];

const fields = {
  slug: z.string().trim().max(160).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase-with-dashes"),
  sku: z.string().trim().regex(/^[A-Za-z0-9._-]{1,40}$/, "Letters, numbers, . _ - only").nullable(),
  barcodes: z.array(z.string().trim().regex(/^[A-Za-z0-9._-]{4,64}$/, "Invalid barcode")).max(10),
  name: z.string().trim().min(2).max(200),
  brand: z.string().trim().min(1).max(100),
  category: z.string().trim().min(1).max(100),
  price: z.number().min(0).max(99999999),
  costPrice: z.number().min(0).max(99999999),
  compareAt: z.number().min(0).max(99999999).nullable(),
  rating: z.number().min(0).max(5),
  featured: z.boolean(),
  active: z.boolean(),
  stock: z.number().int().min(0).max(1000000),
  reorderLevel: z.number().int().min(0).max(1000000),
  description_en: z.string().trim().min(1).max(5000),
  description_bn: z.string().trim().min(1).max(5000),
  image: z.string().trim().max(500).nullable(),
};

const createSchema = z.object({
  ...fields,
  sku: fields.sku.default(null),
  barcodes: fields.barcodes.default([]),
  costPrice: fields.costPrice.default(0),
  compareAt: fields.compareAt.default(null),
  rating: fields.rating.default(0),
  featured: fields.featured.default(false),
  active: fields.active.default(true),
  stock: fields.stock.default(0),
  reorderLevel: fields.reorderLevel.default(5),
  image: fields.image.default(null),
});
const updateSchema = z.object(fields).partial();

// Plain columns. `stock` and `barcodes` are handled separately: stock changes
// must go through the stock ledger, and barcodes live in their own table.
const COLUMNS = {
  slug: "slug",
  sku: "sku",
  name: "name",
  price: "price",
  costPrice: "cost_price",
  compareAt: "compare_at",
  rating: "rating",
  featured: "is_featured",
  active: "is_active",
  reorderLevel: "reorder_level",
  description_en: "description_en",
  description_bn: "description_bn",
  image: "image",
};

const ADMIN_SELECT = `
  SELECT p.id, p.slug, p.sku, p.name, b.name AS brand, c.name AS category, p.price, p.cost_price,
         p.compare_at, p.rating, p.is_featured, p.stock, p.reorder_level, p.is_active,
         p.description_en, p.description_bn, p.image
  FROM products p
  JOIN brands b     ON b.id = p.brand_id
  JOIN categories c ON c.id = p.category_id`;

// Returns the id of a brand/category, creating the row if it is new.
// `table` is always a literal from this file.
async function upsertId(conn, table, name) {
  const [result] = await conn.execute(
    `INSERT INTO ${table} (name) VALUES (?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [name]
  );
  return result.insertId;
}

async function barcodesOf(ids) {
  if (!ids.length) return new Map();
  const rows = await query(
    `SELECT product_id, barcode FROM product_barcodes WHERE product_id IN (${ids.map(() => "?").join(",")}) ORDER BY barcode`,
    ids
  );
  return Map.groupBy(rows, (r) => r.product_id);
}

const showCost = (access) => access.isSuper || access.permissions.has("reports.profit");

function toAdminProduct(row, barcodes, access) {
  const { costPrice: _cost, ...rest } = {
    ...toProduct(row),
    sku: row.sku ?? undefined,
    stock: row.stock,
    reorderLevel: row.reorder_level,
    active: Boolean(row.is_active),
    barcodes: (barcodes.get(row.id) ?? []).map((b) => b.barcode),
    costPrice: row.cost_price,
  };
  return showCost(access) ? { ...rest, costPrice: row.cost_price } : rest;
}

async function sendProduct(req, res, id, status = 200) {
  const [row] = await query(`${ADMIN_SELECT} WHERE p.id = ?`, [id]);
  res.status(status).json({ data: toAdminProduct(row, await barcodesOf([row.id]), req.access) });
}

// One message per unique key, so the cashier knows exactly what clashed.
const duplicate = (err) => {
  if (err.code === "ER_DUP_ENTRY") {
    if (/product_barcodes/.test(err.message)) throw new HttpError(409, "That barcode is already used by another product");
    if (/uq_products_sku/.test(err.message)) throw new HttpError(409, "That SKU is already used");
    throw new HttpError(409, "Slug already exists");
  }
  throw err;
};

async function setBarcodes(conn, productId, barcodes) {
  await conn.execute("DELETE FROM product_barcodes WHERE product_id = ?", [productId]);
  const unique = [...new Set(barcodes)];
  if (unique.length) {
    await conn.query("INSERT INTO product_barcodes (barcode, product_id) VALUES ?", [unique.map((b) => [b, productId])]);
  }
  // Tells the POS screens to fetch this product again.
  await conn.execute("UPDATE products SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [productId]);
}

const productId = (req) => parse(intId, req.params.id);

// Dashboard numbers. Everything comes from summary tables or index-only counts,
// so this page costs the same with ten sales or ten million.
admin.get("/stats", requirePermission(), async (req, res) => {
  const { isSuper, roles, permissions } = req.access;
  if (!roles.length) throw new HttpError(403, "You do not have permission");
  const can = (key) => isSuper || permissions.has(key);
  const data = {};

  if (can("reports.sales")) {
    const rows = await query(
      `SELECT sale_date = CURDATE() AS today, SUM(orders) AS orders, SUM(net) AS net, SUM(refunds) AS refunds,
              SUM(delivery) AS delivery, SUM(cost) AS cost
       FROM daily_sales
       WHERE store_id = 1 AND sale_date BETWEEN DATE_FORMAT(CURDATE(), '%Y-%m-01') AND CURDATE()
       GROUP BY today`
    );
    const shape = (r) => ({
      orders: Number(r?.orders ?? 0),
      revenue: Math.round(((r?.net ?? 0) - (r?.refunds ?? 0)) * 100) / 100,
      ...(can("reports.profit") && {
        profit: Math.round(((r?.net ?? 0) - (r?.delivery ?? 0) - (r?.refunds ?? 0) - (r?.cost ?? 0)) * 100) / 100,
      }),
    });
    const today = rows.find((r) => r.today);
    const month = rows.reduce(
      (a, r) => ({ orders: a.orders + Number(r.orders), net: a.net + r.net, refunds: a.refunds + r.refunds, delivery: a.delivery + r.delivery, cost: a.cost + r.cost }),
      { orders: 0, net: 0, refunds: 0, delivery: 0, cost: 0 }
    );
    data.sales = { today: shape(today), month: shape(month) };
  }
  if (can("orders.view")) {
    const [{ pending }] = await query("SELECT COUNT(*) AS pending FROM orders WHERE status = 'pending'");
    data.orders = { pending };
    data.recentOrders = await findOrders("WHERE channel = 'online'", [], { limit: 5 });
  }
  if (can("products.view") || can("inventory.view")) {
    const [row] = await query(
      `SELECT COUNT(*) AS total, CAST(COALESCE(SUM(stock_gap <= 0), 0) AS UNSIGNED) AS lowStock
       FROM products WHERE is_active = 1`
    );
    data.products = row;
  }
  if (can("users.view")) {
    const [row] = await query("SELECT COUNT(*) AS total FROM users");
    data.users = row;
  }
  if (can("accounts.view")) {
    data.accounts = await query("SELECT id, name, kind, balance FROM accounts WHERE is_active = 1 ORDER BY id");
  }
  if (can("pos.shift") || can("reports.sales")) {
    data.openShifts = await query(
      `SELECT s.id, u.name AS cashier, r.name AS register, s.opened_at AS openedAt
       FROM shifts s JOIN users u ON u.id = s.cashier_id JOIN registers r ON r.id = s.register_id
       WHERE s.open_register IS NOT NULL ORDER BY s.id`
    );
  }
  res.json({ data });
});

// Includes hidden products and exact stock, unlike the public catalog.
admin.get("/products", requirePermission("products.view"), async (req, res) => {
  const f = parse(z.object(paging), req.query);
  const rows = await query(`${ADMIN_SELECT} ORDER BY p.id DESC LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`);
  const barcodes = await barcodesOf(rows.map((r) => r.id));
  res.json({ data: rows.map((r) => toAdminProduct(r, barcodes, req.access)) });
});

admin.post("/products", requirePermission("products.create"), async (req, res) => {
  const body = parse(createSchema, req.body);
  if (body.costPrice > 0) assertPermission(req.access, "reports.profit");
  if (body.stock > 0) assertPermission(req.access, "inventory.adjust");

  const id = await transaction(async (conn) => {
    const data = {
      brand_id: await upsertId(conn, "brands", body.brand),
      category_id: await upsertId(conn, "categories", body.category),
      search_text: searchText(body),
    };
    for (const [key, column] of Object.entries(COLUMNS)) data[column] = body[key];
    const columns = Object.keys(data);
    const [result] = await conn.execute(
      `INSERT INTO products (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      Object.values(data)
    );
    const newId = result.insertId;
    if (!body.sku) {
      await conn.execute("UPDATE products SET sku = CONCAT('MH-', LPAD(id, 5, '0')) WHERE id = ?", [newId]);
    }
    if (body.barcodes.length) await setBarcodes(conn, newId, body.barcodes);
    if (body.stock > 0) {
      await applyStock(conn, [{ productId: newId, delta: body.stock, name: body.name }], {
        reason: "opening", refType: "manual", refId: null, userId: req.user.id, note: "Opening stock",
      });
    }
    await audit(req, "product.create", { type: "product", id: newId, details: body, db: conn });
    return newId;
  }).catch(duplicate);

  clearCache();
  await sendProduct(req, res, id, 201);
});

admin.patch("/products/:id", requirePermission("products.update"), async (req, res) => {
  const id = productId(req);
  const body = parse(updateSchema, req.body);
  // Hiding or restoring is the same power as deleting; cost and stock have their own.
  if (body.active !== undefined) assertPermission(req.access, "products.delete");
  if (body.costPrice !== undefined) assertPermission(req.access, "reports.profit");
  if (body.stock !== undefined) assertPermission(req.access, "inventory.adjust");

  await transaction(async (conn) => {
    const [[current]] = await conn.execute(`${ADMIN_SELECT} WHERE p.id = ? FOR UPDATE`, [id]);
    if (!current) throw new HttpError(404, "Product not found");

    const data = {};
    for (const [key, column] of Object.entries(COLUMNS)) {
      if (body[key] !== undefined) data[column] = body[key];
    }
    if (body.brand) data.brand_id = await upsertId(conn, "brands", body.brand);
    if (body.category) data.category_id = await upsertId(conn, "categories", body.category);
    if (body.brand || body.category || body.name) {
      data.search_text = searchText({ ...current, ...body });
    }
    const columns = Object.keys(data);
    if (columns.length) {
      await conn.execute(
        `UPDATE products SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
        [...Object.values(data), id]
      );
    }
    if (body.barcodes) await setBarcodes(conn, id, body.barcodes);
    // A stock edit becomes a recorded adjustment, never a silent overwrite.
    if (body.stock !== undefined && body.stock !== current.stock) {
      await applyStock(conn, [{ productId: id, delta: body.stock - current.stock, name: current.name }], {
        reason: "adjustment", refType: "manual", refId: null, userId: req.user.id, note: "Edited in the product form",
      });
    }
    await audit(req, "product.update", { type: "product", id, details: body, db: conn });
  }).catch(duplicate);

  clearCache();
  await sendProduct(req, res, id);
});

// Soft delete: old orders still point at the product.
admin.delete("/products/:id", requirePermission("products.delete"), async (req, res) => {
  const id = productId(req);
  const result = await query("UPDATE products SET is_active = 0 WHERE id = ?", [id]);
  if (!result.affectedRows) throw new HttpError(404, "Product not found");
  await audit(req, "product.delete", { type: "product", id });
  clearCache();
  res.status(204).end();
});

// Online orders only: counter sales are listed on the POS pages.
admin.get("/orders", requirePermission("orders.view"), async (req, res) => {
  const filters = parse(
    z.object({
      status: z.enum(STATUSES).optional(),
      page: z.coerce.number().int().min(1).max(10000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    }),
    req.query
  );
  const data = filters.status
    ? await findOrders("WHERE channel = 'online' AND status = ?", [filters.status], filters)
    : await findOrders("WHERE channel = 'online'", [], filters);
  res.json({ data });
});

// Cancelling restores stock, so it needs its own permission.
admin.patch("/orders/:orderNo", requirePermission("orders.view"), async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(STATUSES) }), req.body);
  assertPermission(req.access, status === "cancelled" ? "orders.cancel" : "orders.update_status");
  const { orderNo } = req.params;
  await updateOrderStatus(orderNo, status, (conn, from) =>
    audit(req, "order.status", { type: "order", id: orderNo, details: { from, to: status }, db: conn })
  );
  const [order] = await findOrders("WHERE order_no = ?", [orderNo]);
  res.json({ data: order });
});

admin.get("/newsletter", requirePermission("newsletter.view"), async (req, res) => {
  const f = parse(z.object(paging), req.query);
  const rows = await query(
    `SELECT email, created_at AS createdAt FROM newsletter_subscribers
     ORDER BY id DESC LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`
  );
  res.json({ data: rows });
});
