import { pool } from "../db.js";

// Pass the transaction connection as `db` so the change and its log entry are
// saved together or not at all.
export async function audit(req, action, { type, id, details, actorId, db = pool } = {}) {
  await db.execute(
    `INSERT INTO audit_logs (actor_id, actor_email, action, target_type, target_id, details, ip)
     VALUES (?, (SELECT email FROM users WHERE id = ?), ?, ?, ?, ?, ?)`,
    [
      actorId ?? req.user?.id ?? null,
      actorId ?? req.user?.id ?? null,
      action,
      type ?? null,
      id == null ? null : String(id),
      details ? JSON.stringify(details) : null,
      req.ip ?? "",
    ]
  );
}
