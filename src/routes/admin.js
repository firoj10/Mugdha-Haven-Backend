import { Router } from "express";
import { z } from "zod";
import { query, transaction } from "../db.js";
import { audit } from "../lib/audit.js";
import { clearCache } from "../lib/cache.js";
import { HttpError, parse } from "../lib/http.js";
import { findOrders, updateOrderStatus } from "../lib/orders.js";
import { PRODUCT_SELECT, searchText, toProduct } from "../lib/products.js";
import { assertPermission } from "../lib/rbac.js";
import { intId, paging } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const admin = Router();

const STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled"];

const fields = {
  slug: z.string().trim().max(160).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase-with-dashes"),
  name: z.string().trim().min(2).max(200),
  brand: z.string().trim().min(1).max(100),
  category: z.string().trim().min(1).max(100),
  price: z.number().min(0).max(99999999),
  compareAt: z.number().min(0).max(99999999).nullable(),
  rating: z.number().min(0).max(5),
  featured: z.boolean(),
  active: z.boolean(),
  stock: z.number().int().min(0).max(1000000),
  description_en: z.string().trim().min(1).max(5000),
  description_bn: z.string().trim().min(1).max(5000),
  image: z.string().trim().max(500).nullable(),
};

const createSchema = z.object({
  ...fields,
  compareAt: fields.compareAt.default(null),
  rating: fields.rating.default(0),
  featured: fields.featured.default(false),
  active: fields.active.default(true),
  stock: fields.stock.default(0),
  image: fields.image.default(null),
});
const updateSchema = z.object(fields).partial();

const COLUMNS = {
  slug: "slug",
  name: "name",
  price: "price",
  compareAt: "compare_at",
  rating: "rating",
  featured: "is_featured",
  active: "is_active",
  stock: "stock",
  description_en: "description_en",
  description_bn: "description_bn",
  image: "image",
};

// Returns the id of a brand/category, creating the row if it is new.
// `table` is always a literal from this file.
async function upsertId(conn, table, name) {
  const [result] = await conn.execute(
    `INSERT INTO ${table} (name) VALUES (?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [name]
  );
  return result.insertId;
}

async function sendProduct(res, id, status = 200) {
  const [row] = await query(`${PRODUCT_SELECT} WHERE p.id = ?`, [id]);
  res.status(status).json({ data: { ...toProduct(row), stock: row.stock } });
}

const duplicateSlug = (err) => {
  if (err.code === "ER_DUP_ENTRY") throw new HttpError(409, "Slug already exists");
  throw err;
};

const productId = (req) => parse(intId, req.params.id);

// Dashboard numbers. Each block is included only if the user may see it.
admin.get("/stats", requirePermission(), async (req, res) => {
  const { isSuper, roles, permissions } = req.access;
  if (!roles.length) throw new HttpError(403, "You do not have permission");
  const can = (key) => isSuper || permissions.has(key);
  const data = {};

  if (can("orders.view")) {
    const [totals] = await query(
      `SELECT COUNT(*) AS total,
              CAST(COALESCE(SUM(status = 'pending'), 0) AS UNSIGNED) AS pending,
              COALESCE(SUM(IF(status = 'delivered', total, 0)), 0) AS revenue
       FROM orders`
    );
    data.orders = totals;
    data.recentOrders = await findOrders("", [], { limit: 5 });
  }
  if (can("products.view")) {
    const [totals] = await query(
      `SELECT COUNT(*) AS total,
              CAST(COALESCE(SUM(is_active = 1 AND stock <= 5), 0) AS UNSIGNED) AS lowStock
       FROM products`
    );
    data.products = totals;
  }
  if (can("users.view")) {
    const [totals] = await query("SELECT COUNT(*) AS total FROM users");
    data.users = totals;
  }
  res.json({ data });
});
// Includes hidden products and exact stock, unlike the public catalog.
admin.get("/products", requirePermission("products.view"), async (req, res) => {
  const f = parse(z.object(paging), req.query);
  const rows = await query(
    `${PRODUCT_SELECT.replace("p.stock,", "p.stock, p.is_active,")}
     ORDER BY p.id DESC LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`
  );
  res.json({
    data: rows.map((r) => ({ ...toProduct(r), stock: r.stock, active: Boolean(r.is_active) })),
  });
});

admin.post("/products", requirePermission("products.create"), async (req, res) => {
  const body = parse(createSchema, req.body);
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
    await audit(req, "product.create", { type: "product", id: result.insertId, details: body, db: conn });
    return result.insertId;
  }).catch(duplicateSlug);

  clearCache();
  await sendProduct(res, id, 201);
});

admin.patch("/products/:id", requirePermission("products.update"), async (req, res) => {
  const id = productId(req);
  const body = parse(updateSchema, req.body);
  // Hiding or restoring is the same power as deleting.
  if (body.active !== undefined) assertPermission(req.access, "products.delete");

  await transaction(async (conn) => {
    const [[current]] = await conn.execute(`${PRODUCT_SELECT} WHERE p.id = ? FOR UPDATE`, [id]);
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
    if (!columns.length) return;
    await conn.execute(
      `UPDATE products SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
      [...Object.values(data), id]
    );
    await audit(req, "product.update", { type: "product", id, details: body, db: conn });
  }).catch(duplicateSlug);

  clearCache();
  await sendProduct(res, id);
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
    ? await findOrders("WHERE status = ?", [filters.status], filters)
    : await findOrders("", [], filters);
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
