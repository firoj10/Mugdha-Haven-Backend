// Building blocks shared by every transaction that touches stock or money.
// They must be called inside a transaction (they take its connection).
import { HttpError } from "../http.js";
import { dec } from "../money.js";

/**
 * Changes stock and writes the stock ledger, in product-id order.
 *
 * Taking stock out is ONE conditional UPDATE: it succeeds only if enough is
 * there, so two buyers can never both get the last item, and no separate lock
 * or SELECT is needed. LAST_INSERT_ID(expr) hands back the new balance in the
 * same round trip.
 */
export async function applyStock(conn, lines, { reason, refType, refId, userId = null, note = null, storeId = 1 }) {
  const rows = [];
  for (const line of [...lines].sort((a, b) => a.productId - b.productId)) {
    let result;
    if (line.delta < 0) {
      [result] = await conn.execute(
        "UPDATE products SET stock = LAST_INSERT_ID(stock - ?) WHERE id = ? AND stock >= ?",
        [-line.delta, line.productId, -line.delta]
      );
      if (!result.affectedRows) {
        const [[now]] = await conn.execute("SELECT stock FROM products WHERE id = ?", [line.productId]);
        throw new HttpError(409, "Not enough stock", [
          { productId: String(line.productId), name: line.name, available: now?.stock ?? 0 },
        ]);
      }
    } else {
      [result] = await conn.execute(
        "UPDATE products SET stock = LAST_INSERT_ID(stock + ?) WHERE id = ?",
        [line.delta, line.productId]
      );
    }
    rows.push([line.productId, storeId, line.delta, result.insertId, reason, refType, refId, note, userId]);
  }
  if (rows.length) {
    await conn.query(
      `INSERT INTO stock_movements
         (product_id, store_id, qty_change, balance_after, reason, ref_type, ref_id, note, created_by)
       VALUES ?`,
      [rows]
    );
  }
}

/**
 * Writes money_ledger rows and moves the account balances.
 * entries: [{ accountId, paisa (+in / -out), sourceType, sourceId, shiftId, note, userId }]
 */
export async function postMoney(conn, entries, { storeId = 1 } = {}) {
  const real = entries.filter((e) => e.paisa !== 0);
  if (!real.length) return;
  await conn.query(
    `INSERT INTO money_ledger
       (store_id, account_id, amount, source_type, source_id, shift_id, note, created_by)
     VALUES ?`,
    [real.map((e) => [storeId, e.accountId, dec(e.paisa), e.sourceType, e.sourceId ?? null, e.shiftId ?? null, e.note ?? null, e.userId ?? null])]
  );
  const totals = new Map();
  for (const e of real) totals.set(e.accountId, (totals.get(e.accountId) ?? 0) + e.paisa);
  // Account id order again, so two sales never wait on each other in a circle.
  for (const [accountId, paisa] of [...totals].sort((a, b) => a[0] - b[0])) {
    await conn.execute("UPDATE accounts SET balance = balance + CAST(? AS DECIMAL(14,2)) WHERE id = ?", [dec(paisa), accountId]);
  }
}

// Summary rows are written in the same transaction as the sale: a report is then
// a handful of rows, whatever the number of sales.
export async function bumpDailySales(
  conn,
  { date = null, storeId = 1, channel, orders = 0, itemsQty = 0, gross = 0, discount = 0, delivery = 0, net = 0, cost = 0, refunds = 0, refundCount = 0 }
) {
  await conn.execute(
    `INSERT INTO daily_sales
       (sale_date, store_id, channel, orders, items_qty, gross, discount, delivery, net, cost, refunds, refund_count)
     VALUES (COALESCE(CAST(? AS DATE), CURDATE()), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS n
     ON DUPLICATE KEY UPDATE
       orders = daily_sales.orders + n.orders,
       items_qty = daily_sales.items_qty + n.items_qty,
       gross = daily_sales.gross + n.gross,
       discount = daily_sales.discount + n.discount,
       delivery = daily_sales.delivery + n.delivery,
       net = daily_sales.net + n.net,
       cost = daily_sales.cost + n.cost,
       refunds = daily_sales.refunds + n.refunds,
       refund_count = daily_sales.refund_count + n.refund_count`,
    [date, storeId, channel, orders, itemsQty, dec(gross), dec(discount), dec(delivery), dec(net), dec(cost), dec(refunds), refundCount]
  );
}

export async function bumpDailyPayments(conn, { storeId = 1, methodCode, received = 0, refunded = 0 }) {
  await conn.execute(
    `INSERT INTO daily_payments (pay_date, store_id, method_code, received, refunded)
     VALUES (CURDATE(), ?, ?, ?, ?) AS n
     ON DUPLICATE KEY UPDATE
       received = daily_payments.received + n.received,
       refunded = daily_payments.refunded + n.refunded`,
    [storeId, methodCode, dec(received), dec(refunded)]
  );
}

// Gap-free numbers like S241202-0001. Call this LAST in the transaction: the
// counter row stays locked until commit, so the later it is taken the shorter
// other sales wait. If the transaction fails the number is not used up.
export async function nextNumber(conn, kind, prefix) {
  await conn.execute(
    `INSERT INTO number_counters (kind, counter_date, last_no) VALUES (?, CURDATE(), 1)
     ON DUPLICATE KEY UPDATE last_no = last_no + 1`,
    [kind]
  );
  const [[row]] = await conn.execute(
    `SELECT last_no, DATE_FORMAT(CURDATE(), '%y%m%d') AS d
     FROM number_counters WHERE kind = ? AND counter_date = CURDATE()`,
    [kind]
  );
  return `${prefix}${row.d}-${String(row.last_no).padStart(4, "0")}`;
}

export const tempNumber = () => `T${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;

export async function paymentMethods(conn) {
  const [rows] = await conn.execute(
    "SELECT code, name, account_id, kind, requires_ref FROM payment_methods WHERE is_active = 1"
  );
  return new Map(rows.map((m) => [m.code, m]));
}

// Money in the drawer for one shift: opening cash and everything since.
export async function shiftCash(conn, shiftId) {
  const [[row]] = await conn.execute(
    `SELECT COALESCE(SUM(l.amount), 0) AS cash
     FROM money_ledger l JOIN accounts a ON a.id = l.account_id
     WHERE l.shift_id = ? AND a.kind = 'cash'`,
    [shiftId]
  );
  return Math.round(row.cash * 100);
}

export async function openShiftOf(conn, userId) {
  const [[shift]] = await conn.execute(
    "SELECT id, register_id FROM shifts WHERE cashier_id = ? AND closed_at IS NULL",
    [userId]
  );
  if (!shift) throw new HttpError(409, "Open a shift first");
  return shift;
}
