import { pool, query, transaction } from "../../db.js";
import { audit } from "../audit.js";
import { config } from "../../config.js";
import { clearCache } from "../cache.js";
import { HttpError } from "../http.js";
import { dec, discountPaisa, toPaisa } from "../money.js";
import { assertPermission } from "../rbac.js";
import {
  applyStock, bumpDailyPayments, bumpDailySales, nextNumber, openShiftOf, paymentMethods,
  postMoney, tempNumber,
} from "./core.js";

class SaleReplay extends Error {}

/**
 * Completes a POS sale in ONE transaction. Prices come from the database, never
 * from the browser. See docs/02-DATABASE.md section 4 for the order of steps.
 */
export async function createSale(input, req) {
  const user = req.user;
  const ids = input.items.map((i) => i.productId).sort((a, b) => a - b);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "A product appears twice on the bill");

  let saleId;
  try {
    saleId = await transaction(async (conn) => {
      const shift = await openShiftOf(conn, user.id);

      const [products] = await conn.execute(
        `SELECT id, name, price, cost_price FROM products
         WHERE id IN (${ids.map(() => "?").join(",")}) AND is_active = 1`,
        ids
      );
      const byId = new Map(products.map((p) => [p.id, p]));
      const missing = ids.filter((id) => !byId.has(id));
      if (missing.length) {
        throw new HttpError(422, "Some products are no longer available", missing.map((id) => ({ productId: String(id) })));
      }

      // ---- totals, all in paisa
      const lines = input.items.map((item) => {
        const p = byId.get(item.productId);
        const gross = toPaisa(p.price) * item.qty;
        const lineDiscount = discountPaisa(item.discount, gross);
        return { ...item, name: p.name, unitPaisa: toPaisa(p.price), costPaisa: toPaisa(p.cost_price), gross, lineDiscount, net: gross - lineDiscount };
      });
      const subtotal = lines.reduce((s, l) => s + l.gross, 0);
      const lineDiscounts = lines.reduce((s, l) => s + l.lineDiscount, 0);
      const billBase = subtotal - lineDiscounts;
      let billDiscount = discountPaisa(input.discount, billBase);

      // The bill discount is shared between the lines, so a return later refunds
      // exactly what each line really cost.
      let left = billDiscount;
      let shared = 0;
      lines.forEach((l, i) => {
        const share = billBase === 0 ? 0 : i === lines.length - 1 ? left : Math.floor((billDiscount * l.net) / billBase);
        l.billShare = Math.min(share, l.net);
        left -= l.billShare;
        shared += l.billShare;
      });
      billDiscount = shared;
      const discountTotal = lineDiscounts + billDiscount;
      const total = subtotal - discountTotal;

      if (discountTotal > 0) {
        assertPermission(req.access, "pos.discount");
        if ((discountTotal / subtotal) * 100 > config.maxDiscountPercent) {
          assertPermission(req.access, "pos.discount_unlimited");
        }
      }

      // ---- payments: what was handed over, minus the change
      const methods = await paymentMethods(conn);
      let handedOver = 0;
      let cashHanded = 0;
      for (const pay of input.payments) {
        const m = methods.get(pay.method);
        if (!m || !m.account_id) throw new HttpError(422, `Unknown payment method: ${pay.method}`);
        if (m.requires_ref && !pay.reference) throw new HttpError(422, `${m.name} needs a transaction id`);
        handedOver += toPaisa(pay.amount);
        if (m.kind === "cash") cashHanded += toPaisa(pay.amount);
      }
      const change = Math.max(0, handedOver - total);
      if (change > cashHanded) throw new HttpError(422, "Only cash can be given back as change");
      const paid = handedOver - change;
      const due = total - paid;

      let customer = null;
      if (due > 0) {
        if (!input.customerId) throw new HttpError(422, "Choose a customer to sell on credit");
      }
      if (input.customerId) {
        const [[c]] = await conn.execute("SELECT id, name, phone FROM customers WHERE id = ?", [input.customerId]);
        if (!c) throw new HttpError(422, "Customer not found");
        customer = c;
      }

      // ---- the order. The idempotency_key UNIQUE index turns a repeated request
      // (double click, retry after a slow network) into a harmless replay.
      let orderId;
      try {
        const [res] = await conn.execute(
          `INSERT INTO orders
             (order_no, channel, store_id, cashier_id, shift_id, customer_id, idempotency_key,
              customer_name, phone, note, status, subtotal, delivery_fee, total,
              discount_total, paid_total, due_total, change_total)
           VALUES (?, 'pos', 1, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, 0, ?, ?, ?, ?, ?)`,
          [
            tempNumber(), user.id, shift.id, customer?.id ?? null, input.idempotencyKey,
            customer?.name ?? "Walk-in", customer?.phone ?? null, input.note ?? null,
            dec(subtotal), dec(total), dec(discountTotal), dec(paid), dec(due), dec(change),
          ]
        );
        orderId = res.insertId;
      } catch (err) {
        if (err.code === "ER_DUP_ENTRY" && /uq_orders_idem/.test(err.message)) throw new SaleReplay();
        throw err;
      }

      // ---- stock (conditional UPDATE; fails the whole sale if anything is short)
      await applyStock(
        conn,
        lines.map((l) => ({ productId: l.productId, delta: -l.qty, name: l.name })),
        { reason: "sale", refType: "order", refId: orderId, userId: user.id }
      );

      await conn.query(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, qty, cost_price, discount)
         VALUES ?`,
        [lines.map((l) => [orderId, l.productId, l.name, dec(l.unitPaisa), l.qty, dec(l.costPaisa), dec(l.lineDiscount + l.billShare)])]
      );

      // ---- payments and money. Change comes out of the cash that was handed over.
      let changeLeft = change;
      const rows = [];
      for (const pay of input.payments) {
        const m = methods.get(pay.method);
        let amount = toPaisa(pay.amount);
        if (m.kind === "cash" && changeLeft > 0) {
          const take = Math.min(changeLeft, amount);
          amount -= take;
          changeLeft -= take;
        }
        if (amount > 0) rows.push({ pay, m, amount });
      }
      if (rows.length) {
        await conn.query(
          `INSERT INTO payments (kind, order_id, customer_id, method_code, account_id, amount, reference, shift_id, created_by)
           VALUES ?`,
          [rows.map((r) => ["sale", orderId, customer?.id ?? null, r.m.code, r.m.account_id, dec(r.amount), r.pay.reference ?? null, shift.id, user.id])]
        );
        await postMoney(
          conn,
          rows.map((r) => ({ accountId: r.m.account_id, paisa: r.amount, sourceType: "sale", sourceId: orderId, shiftId: shift.id, userId: user.id }))
        );
        const perMethod = new Map();
        for (const r of rows) perMethod.set(r.m.code, (perMethod.get(r.m.code) ?? 0) + r.amount);
        for (const [methodCode, received] of [...perMethod].sort()) {
          await bumpDailyPayments(conn, { methodCode, received });
        }
      }

      // ---- credit: the UPDATE itself refuses to go over the customer's limit
      if (due > 0) {
        const [res] = await conn.execute(
          `UPDATE customers SET due_balance = due_balance + CAST(? AS DECIMAL(12,2))
           WHERE id = ? AND due_balance + CAST(? AS DECIMAL(12,2)) <= credit_limit`,
          [dec(due), customer.id, dec(due)]
        );
        if (!res.affectedRows) throw new HttpError(409, "This customer's credit limit would be exceeded");
        const [[now]] = await conn.execute("SELECT due_balance FROM customers WHERE id = ?", [customer.id]);
        await conn.execute(
          `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, order_id, created_by)
           VALUES (?, 'sale_due', ?, ?, ?, ?)`,
          [customer.id, dec(due), now.due_balance.toFixed(2), orderId, user.id]
        );
      }

      await bumpDailySales(conn, {
        channel: "pos",
        orders: 1,
        itemsQty: lines.reduce((s, l) => s + l.qty, 0),
        gross: subtotal,
        discount: discountTotal,
        net: total,
        cost: lines.reduce((s, l) => s + l.costPaisa * l.qty, 0),
      });

      // ---- the receipt number, last
      const orderNo = await nextNumber(conn, "sale", "S");
      await conn.execute("UPDATE orders SET order_no = ? WHERE id = ?", [orderNo, orderId]);
      await audit(req, "pos.sale", { type: "order", id: orderNo, db: conn, details: { total: total / 100, discount: discountTotal / 100 } });
      return orderId;
    });
  } catch (err) {
    if (!(err instanceof SaleReplay)) throw err;
    const [existing] = await query("SELECT id FROM orders WHERE idempotency_key = ?", [input.idempotencyKey]);
    return { receipt: await getReceipt(existing.id), replayed: true };
  }
  clearCache(); // stock changed: public product lists must not show old numbers
  return { receipt: await getReceipt(saleId), replayed: false };
}

// Everything a printed receipt needs, from the saved rows (so a reprint is exact).
export async function getReceipt(orderIdOrNo) {
  const byId = typeof orderIdOrNo === "number";
  const [order] = await query(
    `SELECT o.id, o.order_no, o.channel, o.created_at, o.status, o.subtotal, o.discount_total, o.total,
            o.paid_total, o.due_total, o.change_total, o.returned_total, o.customer_name, o.phone,
            o.customer_id, o.cashier_id, o.note, u.name AS cashier
     FROM orders o LEFT JOIN users u ON u.id = o.cashier_id
     WHERE ${byId ? "o.id" : "o.order_no"} = ?`,
    [orderIdOrNo]
  );
  if (!order) return null;
  const [items, payments, returns] = await Promise.all([
    query(
      `SELECT product_id, product_name, unit_price, qty, discount, returned_qty
       FROM order_items WHERE order_id = ? ORDER BY product_id`,
      [order.id]
    ),
    query(
      `SELECT p.method_code, m.name, p.amount, p.reference
       FROM payments p JOIN payment_methods m ON m.code = p.method_code
       WHERE p.order_id = ? AND p.kind = 'sale' ORDER BY p.id`,
      [order.id]
    ),
    query("SELECT return_no, refund_total, created_at FROM sale_returns WHERE order_id = ? ORDER BY id", [order.id]),
  ]);
  return {
    orderNo: order.order_no,
    channel: order.channel,
    status: order.status,
    createdAt: order.created_at,
    cashier: order.cashier,
    cashierId: order.cashier_id,
    customer: order.customer_id ? { id: order.customer_id, name: order.customer_name, phone: order.phone } : null,
    note: order.note ?? undefined,
    items: items.map((i) => ({
      productId: String(i.product_id),
      name: i.product_name,
      unitPrice: i.unit_price,
      qty: i.qty,
      discount: i.discount,
      lineTotal: Math.round((i.unit_price * i.qty - i.discount) * 100) / 100,
      returnedQty: i.returned_qty,
    })),
    subtotal: order.subtotal,
    discountTotal: order.discount_total,
    total: order.total,
    paid: order.paid_total,
    due: order.due_total,
    change: order.change_total,
    returnedTotal: order.returned_total,
    payments: payments.map((p) => ({ method: p.method_code, name: p.name, amount: p.amount, reference: p.reference ?? undefined })),
    returns: returns.map((r) => ({ returnNo: r.return_no, refund: r.refund_total, createdAt: r.created_at })),
  };
}
