// Orders, wishlist and newsletter.
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { query } from "../db.js";
import { HttpError, parse } from "../lib/http.js";
import { createOrder, findOrders } from "../lib/orders.js";
import { PRODUCT_SELECT, toProduct } from "../lib/products.js";
import { requireAuth } from "../middleware/auth.js";

export const shop = Router();

const limit = (max) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests, try again later" },
  });

const id = z.coerce.number().int().positive().max(4294967295);
// Bangladeshi mobile number; stored without +88.
const phone = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, "").replace(/^\+?88/, ""))
  .pipe(z.string().regex(/^01[3-9]\d{8}$/, "Invalid Bangladeshi mobile number"));

const orderSchema = z.object({
  customerName: z.string().trim().min(2).max(100),
  phone,
  address: z.string().trim().min(5).max(500),
  city: z.string().trim().min(2).max(100),
  note: z.string().trim().max(500).optional(),
  items: z
    .array(z.object({ productId: id, qty: z.number().int().min(1).max(99) }))
    .min(1)
    .max(50),
});

shop.post("/orders", limit(20), async (req, res) => {
  const body = parse(orderSchema, req.body);
  res.status(201).json({ data: await createOrder(body, req.user?.id ?? null) });
});

// Guest order tracking: needs both the order number and the phone used. POST
// keeps the phone number out of URLs and access logs.
shop.post("/orders/track", limit(30), async (req, res) => {
  const body = parse(z.object({ orderNo: z.string().trim().max(20), phone }), req.body);
  const [order] = await findOrders("WHERE order_no = ? AND phone = ?", [body.orderNo, body.phone]);
  if (!order) throw new HttpError(404, "Order not found");
  res.json({ data: order });
});

shop.get("/me/orders", requireAuth, async (req, res) => {
  const paging = parse(
    z.object({
      page: z.coerce.number().int().min(1).max(10000).default(1),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
    req.query
  );
  res.json({ data: await findOrders("WHERE user_id = ?", [req.user.id], paging) });
});

shop.get("/me/wishlist", requireAuth, async (req, res) => {
  const rows = await query(
    `${PRODUCT_SELECT}
     JOIN wishlists w ON w.product_id = p.id
     WHERE w.user_id = ? AND p.is_active = 1
     ORDER BY w.created_at, p.id`,
    [req.user.id]
  );
  res.json({ data: rows.map(toProduct) });
});

shop.put("/me/wishlist/:productId", requireAuth, async (req, res) => {
  const productId = parse(id, req.params.productId);
  const [product] = await query("SELECT id FROM products WHERE id = ? AND is_active = 1", [
    productId,
  ]);
  if (!product) throw new HttpError(404, "Product not found");
  await query(
    "INSERT INTO wishlists (user_id, product_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE user_id = user_id",
    [req.user.id, productId]
  );
  res.status(204).end();
});

shop.delete("/me/wishlist/:productId", requireAuth, async (req, res) => {
  const productId = parse(id, req.params.productId);
  await query("DELETE FROM wishlists WHERE user_id = ? AND product_id = ?", [
    req.user.id,
    productId,
  ]);
  res.status(204).end();
});

shop.post("/newsletter", limit(10), async (req, res) => {
  const { email } = parse(
    z.object({ email: z.string().trim().toLowerCase().pipe(z.email().max(190)) }),
    req.body
  );
  await query(
    "INSERT INTO newsletter_subscribers (email) VALUES (?) ON DUPLICATE KEY UPDATE id = id",
    [email]
  );
  res.status(201).json({ ok: true });
});
