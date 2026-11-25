import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { query, transaction } from "../db.js";
import { clearCache } from "./cache.js";
import { HttpError } from "./http.js";

const placeholders = (n) => Array(n).fill("?").join(",");

const newOrderNo = () => `MH-${randomBytes(5).toString("hex").toUpperCase()}`;

export async function createOrder(input, userId) {
  // Merge duplicate lines, then sort so every transaction locks rows in the
  // same order (this prevents most deadlocks).
  const wanted = new Map();
  for (const { productId, qty } of input.items) {
    wanted.set(productId, (wanted.get(productId) ?? 0) + qty);
  }
  const ids = [...wanted.keys()].sort((a, b) => a - b);

  const order = await transaction(async (conn) => {
    // FOR UPDATE: two buyers cannot both take the last item.
    const [products] = await conn.execute(
      `SELECT id, name, price, stock FROM products
       WHERE id IN (${placeholders(ids.length)}) AND is_active = 1
       ORDER BY id FOR UPDATE`,
      ids
    );
    if (products.length !== ids.length) {
      const found = new Set(products.map((p) => p.id));
      throw new HttpError(
        422,
        "Some products are no longer available",
        ids.filter((id) => !found.has(id)).map((id) => ({ productId: String(id) }))
      );
    }
    const short = products.filter((p) => p.stock < wanted.get(p.id));
    if (short.length) {
      throw new HttpError(
        409,
        "Not enough stock",
        short.map((p) => ({ productId: String(p.id), name: p.name, available: p.stock }))
      );
    }

    // Prices come from the database only; whatever the client sends is ignored.
    // Add in paisa to avoid floating point drift.
    const subtotalPaisa = products.reduce(
      (sum, p) => sum + Math.round(p.price * 100) * wanted.get(p.id),
      0
    );
    const subtotal = subtotalPaisa / 100;
    const total = (subtotalPaisa + Math.round(config.deliveryFee * 100)) / 100;
    const orderNo = newOrderNo();

    const [{ insertId }] = await conn.execute(
      `INSERT INTO orders
         (order_no, user_id, customer_name, phone, address, city, note,
          subtotal, delivery_fee, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderNo,
        userId,
        input.customerName,
        input.phone,
        input.address,
        input.city,
        input.note ?? null,
        subtotal,
        config.deliveryFee,
        total,
      ]
    );

    // All lines in one INSERT, all stock changes in one UPDATE.
    await conn.query(
      "INSERT INTO order_items (order_id, product_id, product_name, unit_price, qty) VALUES ?",
      [products.map((p) => [insertId, p.id, p.name, p.price, wanted.get(p.id)])]
    );
    await conn.execute(
      `UPDATE products
       SET stock = stock - CASE id ${ids.map(() => "WHEN ? THEN ?").join(" ")} END
       WHERE id IN (${placeholders(ids.length)})`,
      [...ids.flatMap((id) => [id, wanted.get(id)]), ...ids]
    );

    return { orderNo, status: "pending", subtotal, deliveryFee: config.deliveryFee, total };
  });

  clearCache(); // stock changed
  return order;
}

const ORDER_COLUMNS = `
  id, order_no, customer_name, phone, address, city, note, status,
  subtotal, delivery_fee, total, created_at`;

// Loads the items of many orders with ONE extra query, whatever the page size.
async function withItems(orders) {
  if (!orders.length) return [];
  const items = await query(
    `SELECT i.order_id, i.product_id, i.product_name, i.unit_price, i.qty,
            p.slug, p.image
     FROM order_items i
     JOIN products p ON p.id = i.product_id
     WHERE i.order_id IN (${placeholders(orders.length)})
     ORDER BY i.order_id, i.product_id`,
    orders.map((o) => o.id)
  );
  const byOrder = Map.groupBy(items, (i) => i.order_id);

  return orders.map((o) => ({
    orderNo: o.order_no,
    status: o.status,
    customerName: o.customer_name,
    phone: o.phone,
    address: o.address,
    city: o.city,
    note: o.note ?? undefined,
    subtotal: o.subtotal,
    deliveryFee: o.delivery_fee,
    total: o.total,
    createdAt: o.created_at,
    items: (byOrder.get(o.id) ?? []).map((i) => ({
      productId: String(i.product_id),
      slug: i.slug,
      name: i.product_name,
      image: i.image ?? undefined,
      unitPrice: i.unit_price,
      qty: i.qty,
    })),
  }));
}

export async function findOrders(whereSql, params, { page = 1, limit = 20 } = {}) {
  const rows = await query(
    `SELECT ${ORDER_COLUMNS} FROM orders ${whereSql}
     ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    params
  );
  return withItems(rows);
}

const NEXT_STATUS = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["shipped", "cancelled"],
  shipped: ["delivered", "cancelled"],
  delivered: [],
  cancelled: [],
};

export async function updateOrderStatus(orderNo, status, onChange) {
  await transaction(async (conn) => {
    const [[order]] = await conn.execute(
      "SELECT id, status FROM orders WHERE order_no = ? FOR UPDATE",
      [orderNo]
    );
    if (!order) throw new HttpError(404, "Order not found");
    if (!NEXT_STATUS[order.status].includes(status)) {
      throw new HttpError(409, `Cannot change status from ${order.status} to ${status}`);
    }
    await conn.execute("UPDATE orders SET status = ? WHERE id = ?", [status, order.id]);
    await onChange?.(conn, order.status);

    if (status === "cancelled") {
      await conn.execute(
        `UPDATE products p
         JOIN order_items i ON i.product_id = p.id AND i.order_id = ?
         SET p.stock = p.stock + i.qty`,
        [order.id]
      );
    }
  });
  if (status === "cancelled") clearCache();
}
