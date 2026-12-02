import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { query, transaction } from "../db.js";
import { clearCache } from "./cache.js";
import { HttpError } from "./http.js";
import { dec, toPaisa } from "./money.js";
import {
  applyStock, bumpDailyPayments, bumpDailySales, paymentMethods, postMoney,
} from "./pos/core.js";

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
    const [products] = await conn.execute(
      `SELECT id, name, price, cost_price, stock FROM products
       WHERE id IN (${placeholders(ids.length)}) AND is_active = 1
       ORDER BY id`,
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
    // A friendly list of everything that is short. The conditional UPDATE below is
    // what really protects the last item from two buyers at once.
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
    const lines = products.map((p) => ({
      productId: p.id,
      name: p.name,
      qty: wanted.get(p.id),
      unitPaisa: toPaisa(p.price),
      costPaisa: toPaisa(p.cost_price),
    }));
    const subtotalPaisa = lines.reduce((sum, l) => sum + l.unitPaisa * l.qty, 0);
    const deliveryPaisa = toPaisa(config.deliveryFee);
    const totalPaisa = subtotalPaisa + deliveryPaisa;
    const orderNo = newOrderNo();

    const [{ insertId }] = await conn.execute(
      `INSERT INTO orders
         (order_no, user_id, customer_name, phone, address, city, note,
          subtotal, delivery_fee, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orderNo, userId, input.customerName, input.phone, input.address, input.city, input.note ?? null,
       dec(subtotalPaisa), dec(deliveryPaisa), dec(totalPaisa)]
    );

    await applyStock(
      conn,
      lines.map((l) => ({ productId: l.productId, delta: -l.qty, name: l.name })),
      { reason: "online_sale", refType: "order", refId: insertId, userId }
    );
    await conn.query(
      "INSERT INTO order_items (order_id, product_id, product_name, unit_price, qty, cost_price) VALUES ?",
      [lines.map((l) => [insertId, l.productId, l.name, dec(l.unitPaisa), l.qty, dec(l.costPaisa)])]
    );
    await bumpDailySales(conn, {
      channel: "online",
      orders: 1,
      itemsQty: lines.reduce((s, l) => s + l.qty, 0),
      gross: subtotalPaisa,
      delivery: deliveryPaisa,
      net: totalPaisa,
      cost: lines.reduce((s, l) => s + l.costPaisa * l.qty, 0),
    });

    return {
      orderNo,
      status: "pending",
      subtotal: subtotalPaisa / 100,
      deliveryFee: deliveryPaisa / 100,
      total: totalPaisa / 100,
    };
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
      `SELECT id, status, channel, subtotal, delivery_fee, total,
              DATE_FORMAT(created_at, '%Y-%m-%d') AS day
       FROM orders WHERE order_no = ? FOR UPDATE`,
      [orderNo]
    );
    if (!order || order.channel !== "online") throw new HttpError(404, "Order not found");
    if (!(NEXT_STATUS[order.status] ?? []).includes(status)) {
      throw new HttpError(409, `Cannot change status from ${order.status} to ${status}`);
    }
    await conn.execute("UPDATE orders SET status = ? WHERE id = ?", [status, order.id]);
    await onChange?.(conn, order.status);

    if (status === "cancelled") {
      const [items] = await conn.execute(
        "SELECT product_id, product_name, qty, cost_price FROM order_items WHERE order_id = ?",
        [order.id]
      );
      await applyStock(
        conn,
        items.map((i) => ({ productId: i.product_id, delta: i.qty, name: i.product_name })),
        { reason: "cancel", refType: "order", refId: order.id }
      );
      // Take the order back out of the day it was counted in.
      await bumpDailySales(conn, {
        date: order.day,
        channel: "online",
        orders: -1,
        itemsQty: -items.reduce((s, i) => s + i.qty, 0),
        gross: -toPaisa(order.subtotal),
        delivery: -toPaisa(order.delivery_fee),
        net: -toPaisa(order.total),
        cost: -items.reduce((s, i) => s + toPaisa(i.cost_price) * i.qty, 0),
      });
    }

    if (status === "delivered") {
      // Cash on delivery: the money is collected now.
      const cash = (await paymentMethods(conn)).get("cash");
      const paisa = toPaisa(order.total);
      if (paisa > 0) {
        await conn.execute(
          "INSERT INTO payments (kind, order_id, method_code, account_id, amount) VALUES ('sale', ?, ?, ?, ?)",
          [order.id, cash.code, cash.account_id, dec(paisa)]
        );
        await postMoney(conn, [{ accountId: cash.account_id, paisa, sourceType: "sale", sourceId: order.id, note: `Cash on delivery ${orderNo}` }]);
        await bumpDailyPayments(conn, { methodCode: cash.code, received: paisa });
      }
      await conn.execute("UPDATE orders SET paid_total = total WHERE id = ?", [order.id]);
    }
  });
  if (status === "cancelled") clearCache();
}