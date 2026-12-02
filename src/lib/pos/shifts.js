import { pool, query, transaction } from "../../db.js";
import { audit } from "../audit.js";
import { HttpError } from "../http.js";
import { dec, toPaisa } from "../money.js";
import { openShiftOf, postMoney, shiftCash } from "./core.js";

const CASH_ACCOUNT = 1; // accounts.id of the cash drawer (see migration 001)

export async function openShift({ registerId, openingCash }, req) {
  const user = req.user;
  try {
    return await transaction(async (conn) => {
      const [[register]] = await conn.execute("SELECT id FROM registers WHERE id = ? AND is_active = 1", [registerId]);
      if (!register) throw new HttpError(404, "Register not found");
      const [res] = await conn.execute(
        "INSERT INTO shifts (register_id, cashier_id, opening_cash) VALUES (?, ?, ?)",
        [registerId, user.id, dec(toPaisa(openingCash))]
      );
      await postMoney(conn, [{
        accountId: CASH_ACCOUNT, paisa: toPaisa(openingCash), sourceType: "opening",
        sourceId: res.insertId, shiftId: res.insertId, note: "Opening cash", userId: user.id,
      }]);
      await audit(req, "shift.open", { type: "shift", id: res.insertId, db: conn, details: { registerId, openingCash } });
      return res.insertId;
    });
  } catch (err) {
    // The database refuses a second open shift (unique generated columns).
    if (err.code === "ER_DUP_ENTRY") {
      throw new HttpError(409, /open_register/.test(err.message) ? "This counter already has an open shift" : "You already have an open shift");
    }
    throw err;
  }
}

// The X-report: everything about a shift so far. The closed shift's Z-report is the same data.
export async function shiftSummary(shiftId) {
  const [shift] = await query(
    `SELECT s.*, u.name AS cashier, r.name AS register
     FROM shifts s JOIN users u ON u.id = s.cashier_id JOIN registers r ON r.id = s.register_id
     WHERE s.id = ?`,
    [shiftId]
  );
  if (!shift) return null;
  const [sales, byMethod, cash] = await Promise.all([
    query(
      `SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS total, COALESCE(SUM(discount_total), 0) AS discount,
              COALESCE(SUM(due_total), 0) AS due
       FROM orders WHERE shift_id = ? AND channel = 'pos'`,
      [shiftId]
    ),
    query(
      `SELECT p.method_code AS method, m.name,
              COALESCE(SUM(IF(p.amount > 0, p.amount, 0)), 0) AS received,
              COALESCE(SUM(IF(p.amount < 0, -p.amount, 0)), 0) AS refunded
       FROM payments p JOIN payment_methods m ON m.code = p.method_code
       WHERE p.shift_id = ? GROUP BY p.method_code, m.name ORDER BY m.name`,
      [shiftId]
    ),
    query(
      `SELECT l.source_type, SUM(l.amount) AS amount FROM money_ledger l
       JOIN accounts a ON a.id = l.account_id
       WHERE l.shift_id = ? AND a.kind = 'cash' AND l.source_type IN ('cash_in','cash_out','expense')
       GROUP BY l.source_type`,
      [shiftId]
    ),
  ]);
  const drawer = await shiftCash(pool, shiftId);
  return {
    id: shift.id,
    register: shift.register,
    registerId: shift.register_id,
    cashier: shift.cashier,
    cashierId: shift.cashier_id,
    openedAt: shift.opened_at,
    closedAt: shift.closed_at,
    openingCash: shift.opening_cash,
    expectedCash: shift.closed_at ? shift.expected_cash : drawer / 100,
    countedCash: shift.counted_cash,
    difference: shift.difference,
    note: shift.note ?? undefined,
    sales: sales[0],
    payments: byMethod,
    cashMovements: Object.fromEntries(cash.map((c) => [c.source_type, c.amount])),
  };
}

export async function currentShift(userId) {
  const [row] = await query("SELECT id FROM shifts WHERE cashier_id = ? AND closed_at IS NULL", [userId]);
  return row ? shiftSummary(row.id) : null;
}

export async function closeShift({ countedCash, note }, req) {
  const user = req.user;
  const shiftId = await transaction(async (conn) => {
    const shift = await openShiftOf(conn, user.id);
    const [[locked]] = await conn.execute("SELECT id FROM shifts WHERE id = ? FOR UPDATE", [shift.id]);
    const expected = await shiftCash(conn, locked.id);
    const counted = toPaisa(countedCash);
    const difference = counted - expected;
    // A short or over drawer is written down as an adjustment, so the cash account
    // matches what is physically there, and the gap stays visible in the ledger.
    await postMoney(conn, [{
      accountId: CASH_ACCOUNT, paisa: difference, sourceType: "shift_adjust",
      sourceId: locked.id, shiftId: locked.id, note: "Counted cash difference", userId: user.id,
    }]);
    await conn.execute(
      `UPDATE shifts SET closed_at = NOW(), expected_cash = ?, counted_cash = ?, difference = ?, note = ?
       WHERE id = ?`,
      [dec(expected), dec(counted), dec(difference), note ?? null, locked.id]
    );
    await audit(req, "shift.close", { type: "shift", id: locked.id, db: conn, details: { expected: expected / 100, counted: counted / 100, difference: difference / 100 } });
    return locked.id;
  });
  return shiftSummary(shiftId);
}

// Money in or out of the drawer in the middle of a shift.
export async function cashMovement({ type, amount, note, categoryId, payee }, req) {
  const user = req.user;
  const paisa = toPaisa(amount);
  return transaction(async (conn) => {
    const shift = await openShiftOf(conn, user.id);
    if (type !== "in") {
      const inDrawer = await shiftCash(conn, shift.id);
      if (paisa > inDrawer) throw new HttpError(409, `Only ৳${(inDrawer / 100).toFixed(2)} is in the drawer`);
    }
    let sourceId = shift.id;
    if (type === "expense") {
      if (!categoryId) throw new HttpError(422, "Choose an expense category");
      const [[cat]] = await conn.execute("SELECT id FROM expense_categories WHERE id = ?", [categoryId]);
      if (!cat) throw new HttpError(422, "Choose an expense category");
      const [res] = await conn.execute(
        `INSERT INTO expenses (category_id, amount, account_id, shift_id, payee, note, expense_date, created_by)
         VALUES (?, ?, ?, ?, ?, ?, CURDATE(), ?)`,
        [categoryId, dec(paisa), CASH_ACCOUNT, shift.id, payee ?? null, note ?? null, user.id]
      );
      sourceId = res.insertId;
    }
    await postMoney(conn, [{
      accountId: CASH_ACCOUNT, paisa: type === "in" ? paisa : -paisa,
      sourceType: type === "in" ? "cash_in" : type === "out" ? "cash_out" : "expense",
      sourceId, shiftId: shift.id, note: note ?? null, userId: user.id,
    }]);
    await audit(req, `cash.${type}`, { type: "shift", id: shift.id, db: conn, details: { amount, note } });
    return { ok: true };
  });
}

