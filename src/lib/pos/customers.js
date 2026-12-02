import { query, transaction } from "../../db.js";
import { audit } from "../audit.js";
import { HttpError } from "../http.js";
import { dec, toPaisa } from "../money.js";
import { bumpDailyPayments, openShiftOf, paymentMethods, postMoney } from "./core.js";

const toCustomer = (c) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  due: c.due_balance,
  creditLimit: c.credit_limit,
  createdAt: c.created_at,
});

// Phone or name prefix: both use an index.
export async function searchCustomers(q, limit = 20) {
  const prefix = `${q.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await query(
    `SELECT id, name, phone, due_balance, credit_limit, created_at FROM customers
     WHERE phone LIKE ? OR name LIKE ? ORDER BY name LIMIT ${Number(limit)}`,
    [prefix, prefix]
  );
  return rows.map(toCustomer);
}

export async function listCustomers({ before, limit, onlyDue }) {
  const where = [];
  const params = [];
  if (before) {
    where.push("id < ?");
    params.push(before);
  }
  if (onlyDue) where.push("due_balance > 0");
  const rows = await query(
    `SELECT id, name, phone, due_balance, credit_limit, created_at FROM customers
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${Number(limit)}`,
    params
  );
  return rows.map(toCustomer);
}

export async function createCustomer({ name, phone, creditLimit }, req) {
  try {
    const res = await query("INSERT INTO customers (name, phone, credit_limit) VALUES (?, ?, ?)", [name, phone, dec(toPaisa(creditLimit ?? 0))]);
    await audit(req, "customer.create", { type: "customer", id: res.insertId });
    const [row] = await query("SELECT id, name, phone, due_balance, credit_limit, created_at FROM customers WHERE id = ?", [res.insertId]);
    return toCustomer(row);
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") throw new HttpError(409, "A customer with this phone number already exists");
    throw err;
  }
}

export async function updateCustomer(id, { name, creditLimit }, req) {
  const sets = [];
  const params = [];
  if (name !== undefined) {
    sets.push("name = ?");
    params.push(name);
  }
  if (creditLimit !== undefined) {
    sets.push("credit_limit = ?");
    params.push(dec(toPaisa(creditLimit)));
  }
  if (!sets.length) return;
  const res = await query(`UPDATE customers SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  if (!res.affectedRows) throw new HttpError(404, "Customer not found");
  await audit(req, "customer.update", { type: "customer", id, details: { name, creditLimit } });
}

export async function getCustomer(id) {
  const [row] = await query("SELECT id, name, phone, due_balance, credit_limit, created_at FROM customers WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "Customer not found");
  return toCustomer(row);
}

// Newest first, resumable with `before` (keyset): the 10,000th page costs the same as the first.
export async function customerLedger(id, { before, limit }) {
  const rows = await query(
    `SELECT l.id, l.entry_type, l.amount, l.balance_after, l.order_id, o.order_no, l.note, l.created_at
     FROM (SELECT * FROM customer_ledger
           WHERE customer_id = ? ${before ? "AND id < ?" : ""} ORDER BY id DESC LIMIT ${Number(limit)}) l
     LEFT JOIN orders o ON o.id = l.order_id
     ORDER BY l.id DESC`,
    before ? [id, before] : [id]
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.entry_type,
    amount: r.amount,
    balance: r.balance_after,
    orderNo: r.order_no ?? undefined,
    note: r.note ?? undefined,
    createdAt: r.created_at,
  }));
}

export async function collectDue(id, { amount, method, reference }, req) {
  const user = req.user;
  const paisa = toPaisa(amount);
  return transaction(async (conn) => {
    const shift = await openShiftOf(conn, user.id);
    const m = (await paymentMethods(conn)).get(method);
    if (!m || !m.account_id) throw new HttpError(422, "Choose how the money was paid");
    if (m.requires_ref && !reference) throw new HttpError(422, `${m.name} needs a transaction id`);

    const [[c]] = await conn.execute("SELECT due_balance FROM customers WHERE id = ? FOR UPDATE", [id]);
    if (!c) throw new HttpError(404, "Customer not found");
    const due = toPaisa(c.due_balance);
    if (paisa > due) throw new HttpError(409, `The customer owes only ৳${(due / 100).toFixed(2)}`);

    await conn.execute("UPDATE customers SET due_balance = due_balance - CAST(? AS DECIMAL(12,2)) WHERE id = ?", [dec(paisa), id]);
    const [pay] = await conn.execute(
      `INSERT INTO payments (kind, customer_id, method_code, account_id, amount, reference, shift_id, created_by)
       VALUES ('due_collection', ?, ?, ?, ?, ?, ?, ?)`,
      [id, m.code, m.account_id, dec(paisa), reference ?? null, shift.id, user.id]
    );
    await conn.execute(
      "INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, note, created_by) VALUES (?, 'payment', ?, ?, ?, ?)",
      [id, dec(-paisa), dec(due - paisa), `Paid by ${m.name}`, user.id]
    );
    await postMoney(conn, [{ accountId: m.account_id, paisa, sourceType: "due_collection", sourceId: pay.insertId, shiftId: shift.id, userId: user.id }]);
    await bumpDailyPayments(conn, { methodCode: m.code, received: paisa });
    await audit(req, "customer.collect", { type: "customer", id, db: conn, details: { amount, method } });
    return { due: (due - paisa) / 100 };
  });
}
