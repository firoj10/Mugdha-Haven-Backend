// Accounts, the money ledger and the reports built from the summary tables.
import { Router } from "express";
import { z } from "zod";
import { query } from "../db.js";
import { HttpError, parse } from "../lib/http.js";
import { day, intId, keyset } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const accounts = Router();
export const reports = Router();

accounts.get("/", requirePermission("accounts.view"), async (_req, res) => {
  const rows = await query("SELECT id, code, name, kind, balance FROM accounts WHERE is_active = 1 ORDER BY id");
  res.json({ data: rows });
});

accounts.get("/:id/ledger", requirePermission("accounts.view"), async (req, res) => {
  const f = parse(z.object(keyset), req.query);
  const id = parse(intId, req.params.id);
  const rows = await query(
    // The page is cut first and the names are joined after: with a small users
    // table the optimizer would otherwise read the whole ledger and sort it.
    `SELECT l.id, l.amount, l.source_type, l.source_id, l.shift_id, l.note, l.occurred_at, u.name AS user
     FROM (SELECT * FROM money_ledger
           WHERE account_id = ? ${f.before ? "AND id < ?" : ""} ORDER BY id DESC LIMIT ${f.limit + 1}) l
     LEFT JOIN users u ON u.id = l.created_by
     ORDER BY l.id DESC`,
    f.before ? [id, f.before] : [id]
  );
  const page = rows.slice(0, f.limit);
  res.json({
    data: page.map((r) => ({
      id: r.id, amount: r.amount, source: r.source_type, sourceId: r.source_id ?? undefined,
      shiftId: r.shift_id ?? undefined, note: r.note ?? undefined, at: r.occurred_at, user: r.user ?? undefined,
    })),
    next: rows.length > f.limit ? page[page.length - 1].id : null,
  });
});

// A date range, defaulting to the last 30 days, never more than a year.
const range = z.object({ from: day.optional(), to: day.optional() });

async function resolveRange(input) {
  const f = parse(range, input);
  const [{ today, monthAgo }] = await query(
    "SELECT CURDATE() AS today, DATE_SUB(CURDATE(), INTERVAL 29 DAY) AS monthAgo"
  );
  const from = f.from ?? monthAgo;
  const to = f.to ?? today;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!(days >= 0)) throw new HttpError(400, "The start date must not be after the end date");
  if (days > 366) throw new HttpError(400, "Choose a range of at most one year");
  return { from, to };
}

const allowsProfit = (access) => access.isSuper || access.permissions.has("reports.profit");

// Daily sales: a primary-key range read of the summary table, so it costs the
// same with ten sales or ten million.
reports.get("/sales", requirePermission("reports.sales"), async (req, res) => {
  const { from, to } = await resolveRange(req.query);
  const profit = allowsProfit(req.access);
  const rows = await query(
    `SELECT sale_date AS date, channel, orders, items_qty, gross, discount, delivery, net, cost, refunds, refund_count
     FROM daily_sales WHERE store_id = 1 AND sale_date BETWEEN ? AND ? ORDER BY sale_date, channel`,
    [from, to]
  );
  const shape = (r) => ({
    orders: r.orders, items: r.items_qty, gross: r.gross, discount: r.discount, delivery: r.delivery,
    net: r.net, refunds: r.refunds, revenue: Math.round((r.net - r.refunds) * 100) / 100,
    ...(profit && { cost: r.cost, profit: Math.round((r.net - r.delivery - r.refunds - r.cost) * 100) / 100 }),
  });
  const days = new Map();
  for (const r of rows) {
    const d = days.get(r.date) ?? { date: r.date, channels: {}, total: { orders: 0, items: 0, gross: 0, discount: 0, delivery: 0, net: 0, refunds: 0, revenue: 0, cost: 0, profit: 0 } };
    d.channels[r.channel] = shape(r);
    for (const [k, v] of Object.entries(shape(r))) d.total[k] = Math.round((d.total[k] + v) * 100) / 100;
    days.set(r.date, d);
  }
  const data = [...days.values()];
  const totals = data.reduce((acc, d) => {
    for (const [k, v] of Object.entries(d.total)) acc[k] = Math.round(((acc[k] ?? 0) + v) * 100) / 100;
    return acc;
  }, {});
  if (!profit) for (const d of data) { delete d.total.cost; delete d.total.profit; }
  if (!profit) { delete totals.cost; delete totals.profit; }
  res.json({ from, to, data, totals });
});

reports.get("/payments", requirePermission("reports.sales"), async (req, res) => {
  const { from, to } = await resolveRange(req.query);
  const rows = await query(
    `SELECT d.method_code AS method, m.name, SUM(d.received) AS received, SUM(d.refunded) AS refunded
     FROM daily_payments d JOIN payment_methods m ON m.code = d.method_code
     WHERE d.store_id = 1 AND d.pay_date BETWEEN ? AND ? GROUP BY d.method_code, m.name ORDER BY m.name`,
    [from, to]
  );
  res.json({ from, to, data: rows.map((r) => ({ ...r, net: Math.round((r.received - r.refunded) * 100) / 100 })) });
});

// Closed shifts, newest first (keyset), with the cash difference.
reports.get("/shifts", requirePermission("reports.sales"), async (req, res) => {
  const f = parse(z.object(keyset), req.query);
  const rows = await query(
    `SELECT s.id, s.opened_at, s.closed_at, s.opening_cash, s.expected_cash, s.counted_cash, s.difference,
            u.name AS cashier, r.name AS register
     FROM (SELECT * FROM shifts ${f.before ? "WHERE id < ?" : ""} ORDER BY id DESC LIMIT ${f.limit + 1}) s
     JOIN users u ON u.id = s.cashier_id JOIN registers r ON r.id = s.register_id
     ORDER BY s.id DESC`,
    f.before ? [f.before] : []
  );
  const page = rows.slice(0, f.limit);
  res.json({
    data: page.map((s) => ({
      id: s.id, cashier: s.cashier, register: s.register, openedAt: s.opened_at, closedAt: s.closed_at,
      openingCash: s.opening_cash, expectedCash: s.expected_cash, countedCash: s.counted_cash, difference: s.difference,
    })),
    next: rows.length > f.limit ? page[page.length - 1].id : null,
  });
});
