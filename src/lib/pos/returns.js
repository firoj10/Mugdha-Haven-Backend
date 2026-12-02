import { transaction } from "../../db.js";
import { audit } from "../audit.js";
import { clearCache } from "../cache.js";
import { config } from "../../config.js";
import { HttpError } from "../http.js";
import { dec, toPaisa } from "../money.js";
import {
  applyStock, bumpDailyPayments, bumpDailySales, nextNumber, openShiftOf, paymentMethods,
  postMoney, shiftCash, tempNumber,
} from "./core.js";
import { getReceipt } from "./sales.js";

// Value of the first n units of a line, rounded so that the last unit takes
// whatever is left: returning every unit refunds exactly what was paid.
const refundFor = (netPaisa, qty, n) => Math.round((netPaisa * n) / qty);

export async function createReturn({ orderNo, items, reason, method }, req) {
  const user = req.user;
  const orderId = await transaction(async (conn) => {
    const shift = await openShiftOf(conn, user.id);

    // Locking the order serializes two returns of the same sale.
    const [[order]] = await conn.execute(
      `SELECT id, channel, status, customer_id, due_total, due_reduced,
              created_at >= NOW() - INTERVAL ? DAY AS in_window
       FROM orders WHERE order_no = ? FOR UPDATE`,
      [config.returnDays, orderNo]
    );
    if (!order) throw new HttpError(404, "Sale not found");
    if (order.channel !== "pos" || order.status !== "completed") {
      throw new HttpError(409, "Only completed counter sales can be returned here");
    }
    if (!order.in_window) throw new HttpError(409, `Returns are accepted for ${config.returnDays} days only`);

    const [rows] = await conn.execute(
      "SELECT product_id, product_name, unit_price, qty, discount, cost_price, returned_qty FROM order_items WHERE order_id = ? ORDER BY product_id",
      [order.id]
    );
    const byId = new Map(rows.map((r) => [r.product_id, r]));
    const wanted = [...new Map(items.map((i) => [i.productId, i])).values()].sort((a, b) => a.productId - b.productId);

    let refundTotal = 0;
    let costBack = 0;
    let qtyBack = 0;
    const lines = wanted.map((w) => {
      const row = byId.get(w.productId);
      if (!row) throw new HttpError(422, "That product is not on this sale");
      if (w.qty > row.qty - row.returned_qty) {
        throw new HttpError(409, `${row.product_name}: only ${row.qty - row.returned_qty} can still be returned`);
      }
      const net = toPaisa(row.unit_price) * row.qty - toPaisa(row.discount);
      const refund = refundFor(net, row.qty, row.returned_qty + w.qty) - refundFor(net, row.qty, row.returned_qty);
      refundTotal += refund;
      qtyBack += w.qty;
      if (w.restock) costBack += toPaisa(row.cost_price) * w.qty;
      return { ...w, name: row.product_name, refund };
    });

    for (const l of lines) {
      const [res] = await conn.execute(
        "UPDATE order_items SET returned_qty = returned_qty + ? WHERE order_id = ? AND product_id = ? AND returned_qty + ? <= qty",
        [l.qty, order.id, l.productId, l.qty]
      );
      if (!res.affectedRows) throw new HttpError(409, `${l.name}: already returned`);
    }

    // First the refund reduces what the customer still owes for THIS sale; the rest is paid back.
    let dueReduced = 0;
    let customerDue = 0;
    if (order.customer_id) {
      const [[c]] = await conn.execute("SELECT due_balance FROM customers WHERE id = ? FOR UPDATE", [order.customer_id]);
      customerDue = toPaisa(c.due_balance);
      dueReduced = Math.min(refundTotal, toPaisa(order.due_total) - toPaisa(order.due_reduced), customerDue);
      dueReduced = Math.max(0, dueReduced);
    }
    const paidOut = refundTotal - dueReduced;

    let methodRow = null;
    if (paidOut > 0) {
      methodRow = (await paymentMethods(conn)).get(method ?? "cash");
      if (!methodRow || !methodRow.account_id) throw new HttpError(422, "Choose how the money is paid back");
      if (methodRow.kind === "cash" && paidOut > (await shiftCash(conn, shift.id))) {
        throw new HttpError(409, "There is not enough cash in the drawer for this refund");
      }
    }

    const [ret] = await conn.execute(
      `INSERT INTO sale_returns (return_no, order_id, shift_id, refund_total, due_reduced, paid_out, method_code, reason, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tempNumber(), order.id, shift.id, dec(refundTotal), dec(dueReduced), dec(paidOut), methodRow?.code ?? null, reason ?? null, user.id]
    );
    await conn.query(
      "INSERT INTO sale_return_items (return_id, product_id, qty, refund, restock) VALUES ?",
      [lines.map((l) => [ret.insertId, l.productId, l.qty, dec(l.refund), l.restock ? 1 : 0])]
    );

    const back = lines.filter((l) => l.restock).map((l) => ({ productId: l.productId, delta: l.qty, name: l.name }));
    if (back.length) {
      await applyStock(conn, back, { reason: "return", refType: "return", refId: ret.insertId, userId: user.id });
    }

    if (paidOut > 0) {
      await conn.execute(
        `INSERT INTO payments (kind, order_id, customer_id, method_code, account_id, amount, shift_id, created_by)
         VALUES ('refund', ?, ?, ?, ?, ?, ?, ?)`,
        [order.id, order.customer_id, methodRow.code, methodRow.account_id, dec(-paidOut), shift.id, user.id]
      );
      await postMoney(conn, [{ accountId: methodRow.account_id, paisa: -paidOut, sourceType: "refund", sourceId: ret.insertId, shiftId: shift.id, userId: user.id }]);
      await bumpDailyPayments(conn, { methodCode: methodRow.code, refunded: paidOut });
    }

    if (dueReduced > 0) {
      await conn.execute("UPDATE customers SET due_balance = due_balance - CAST(? AS DECIMAL(12,2)) WHERE id = ?", [dec(dueReduced), order.customer_id]);
      await conn.execute(
        `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, order_id, created_by)
         VALUES (?, 'return_credit', ?, ?, ?, ?)`,
        [order.customer_id, dec(-dueReduced), dec(customerDue - dueReduced), order.id, user.id]
      );
    }

    await conn.execute(
      "UPDATE orders SET returned_total = returned_total + CAST(? AS DECIMAL(12,2)), due_reduced = due_reduced + CAST(? AS DECIMAL(12,2)) WHERE id = ?",
      [dec(refundTotal), dec(dueReduced), order.id]
    );
    await bumpDailySales(conn, { channel: "pos", refunds: refundTotal, refundCount: 1, itemsQty: -qtyBack, cost: -costBack });

    const returnNo = await nextNumber(conn, "return", "R");
    await conn.execute("UPDATE sale_returns SET return_no = ? WHERE id = ?", [returnNo, ret.insertId]);
    await audit(req, "pos.return", { type: "order", id: orderNo, db: conn, details: { returnNo, refund: refundTotal / 100, reason } });
    return order.id;
  });
  clearCache();
  return getReceipt(orderId);
}
