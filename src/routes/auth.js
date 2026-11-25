import bcrypt from "bcryptjs";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../config.js";
import { pool, query } from "../db.js";
import { audit } from "../lib/audit.js";
import { HttpError, parse } from "../lib/http.js";
import { loadAccess } from "../lib/rbac.js";
import { clearSessionCookie, endSession, listSessions, startSession } from "../lib/session.js";
import {
  DUMMY_HASH, email, hashPassword, intId, newPassword, personName,
} from "../lib/validators.js";
import { requireAuth } from "../middleware/auth.js";

export const auth = Router();

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.authRateLimit,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many attempts, try again later" },
});

// What the frontend needs to draw menus and buttons. The API still checks every
// request itself.
async function profile(user, csrfToken) {
  const access = await loadAccess(pool, user.id);
  return {
    user: { id: user.id, name: user.name, email: user.email },
    roles: access.roles,
    permissions: [...access.permissions].sort(),
    csrfToken,
  };
}

auth.post("/register", limiter, async (req, res) => {
  const body = parse(z.object({ name: personName, email, password: newPassword }), req.body);
  let result;
  try {
    // New accounts never get a role: they are customers.
    result = await query("INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)", [
      body.name,
      body.email,
      await hashPassword(body.password),
    ]);
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") throw new HttpError(409, "Email already registered");
    throw err;
  }
  const user = { id: result.insertId, name: body.name, email: body.email };
  const csrf = await startSession(req, res, user.id);
  res.status(201).json(await profile(user, csrf));
});

const LOGIN_FAILED = "Wrong email or password, or the account is temporarily locked";

auth.post("/login", limiter, async (req, res) => {
  const body = parse(z.object({ email, password: z.string().max(200) }), req.body);
  const [user] = await query(
    "SELECT id, name, email, status, password_hash FROM users WHERE email = ?",
    [body.email]
  );

  // The attempt is counted BEFORE the password is checked, in one atomic
  // UPDATE, so parallel guesses cannot slip past the lock. SET runs left to
  // right: an expired lock restarts the count at 1.
  let allowed = false;
  if (user) {
    const { maxAttempts, minutes } = config.lockout;
    const result = await query(
      `UPDATE users SET
         failed_logins = IF(locked_until IS NULL, failed_logins + 1, 1),
         locked_until  = IF(failed_logins >= ${Math.trunc(maxAttempts)},
                            NOW() + INTERVAL ${Math.trunc(minutes)} MINUTE, NULL)
       WHERE id = ? AND (locked_until IS NULL OR locked_until <= NOW())`,
      [user.id]
    );
    allowed = result.affectedRows === 1;
  }

  const matches = await bcrypt.compare(body.password, allowed ? user.password_hash : DUMMY_HASH);
  if (!allowed || !matches) {
    await audit(req, "auth.login_failed", { type: "user", id: user?.id, details: { email: body.email } });
    throw new HttpError(401, LOGIN_FAILED);
  }
  await query("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?", [user.id]);
  if (user.status !== "active") throw new HttpError(403, "This account is disabled");

  const csrf = await startSession(req, res, user.id);
  await audit(req, "auth.login", { type: "user", id: user.id, actorId: user.id });
  res.json(await profile(user, csrf));
});

// Everything below needs a session.
auth.get("/me", requireAuth, async (req, res) => {
  res.json(await profile(req.user, req.csrfToken));
});

// Only the name: changing the email would need email verification first.
auth.patch("/me", requireAuth, async (req, res) => {
  const { name } = parse(z.object({ name: personName }), req.body);
  await query("UPDATE users SET name = ? WHERE id = ?", [name, req.user.id]);
  await audit(req, "auth.profile_updated", { type: "user", id: req.user.id });
  res.json(await profile({ ...req.user, name }, req.csrfToken));
});

auth.post("/logout", async (req, res) => {
  await endSession(req);
  clearSessionCookie(res);
  res.status(204).end();
});

auth.post("/logout-all", requireAuth, async (req, res) => {
  await query("DELETE FROM sessions WHERE user_id = ?", [req.user.id]);
  await audit(req, "auth.logout_all", { type: "user", id: req.user.id });
  clearSessionCookie(res);
  res.status(204).end();
});

auth.get("/sessions", requireAuth, async (req, res) => {
  res.json({ data: await listSessions(req.user.id, req.sessionId) });
});

auth.delete("/sessions/:id", requireAuth, async (req, res) => {
  // user_id in WHERE: nobody can end another user's session here.
  const result = await query("DELETE FROM sessions WHERE id = ? AND user_id = ?", [
    parse(intId, req.params.id),
    req.user.id,
  ]);
  if (!result.affectedRows) throw new HttpError(404, "Session not found");
  res.status(204).end();
});

auth.put("/password", limiter, requireAuth, async (req, res) => {
  const body = parse(
    z.object({ currentPassword: z.string().max(200), newPassword }),
    req.body
  );
  const [row] = await query("SELECT password_hash FROM users WHERE id = ?", [req.user.id]);
  if (!(await bcrypt.compare(body.currentPassword, row.password_hash))) {
    throw new HttpError(400, "Current password is wrong");
  }
  await query("UPDATE users SET password_hash = ? WHERE id = ?", [
    await hashPassword(body.newPassword),
    req.user.id,
  ]);
  // Sign out every device (including a thief's), then give this one a new session.
  await query("DELETE FROM sessions WHERE user_id = ?", [req.user.id]);
  const csrf = await startSession(req, res, req.user.id);
  await audit(req, "auth.password_changed", { type: "user", id: req.user.id });
  res.json(await profile(req.user, csrf));
});
