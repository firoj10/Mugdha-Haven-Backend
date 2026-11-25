import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { query } from "../db.js";

// __Host- makes the browser require Secure + Path=/ and forbid a Domain, so a
// subdomain cannot plant or overwrite the cookie.
export const COOKIE_NAME = config.isProduction ? "__Host-mh_sid" : "mh_sid";

const cookieOptions = {
  httpOnly: true, // JavaScript cannot read it
  secure: config.isProduction,
  sameSite: "lax",
  path: "/",
};

const sha256 = (value) => createHash("sha256").update(value).digest();

// Derived from the secret session token, so it needs no storage and dies with
// the session. It cannot be turned back into the token.
export const csrfToken = (token) => sha256(`csrf:${token}`).toString("base64url");

export function readToken(req) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE_NAME) {
      const token = value.join("=");
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
    }
  }
  return null;
}

export async function findSession(token) {
  const [row] = await query(
    `SELECT s.id AS session_id, u.id, u.name, u.email,
            s.last_seen_at < NOW() - INTERVAL 1 MINUTE AS stale
     FROM sessions s
     JOIN users u ON u.id = s.user_id AND u.status = 'active'
     WHERE s.token_hash = ? AND s.expires_at > NOW()
       AND s.last_seen_at > NOW() - INTERVAL ${Math.trunc(config.session.idleMinutes)} MINUTE`,
    [sha256(token)]
  );
  if (!row) return null;
  // Written at most once a minute, so reads do not turn into constant writes.
  if (row.stale) await query("UPDATE sessions SET last_seen_at = NOW() WHERE id = ?", [row.session_id]);
  return { sessionId: row.session_id, user: { id: row.id, name: row.name, email: row.email } };
}

// A new random token on every login prevents session fixation.
export async function startSession(req, res, userId) {
  await endSession(req);
  const token = randomBytes(32).toString("base64url");
  const maxDays = Math.trunc(config.session.maxDays);
  await query(
    `INSERT INTO sessions (token_hash, user_id, ip, user_agent, expires_at)
     VALUES (?, ?, ?, ?, NOW() + INTERVAL ${maxDays} DAY)`,
    [sha256(token), userId, req.ip ?? "", (req.headers["user-agent"] ?? "").slice(0, 255)]
  );
  // Keep only the newest N sessions of this user.
  await query(
    `DELETE s FROM sessions s
     JOIN (SELECT id FROM sessions WHERE user_id = ?
           ORDER BY id DESC LIMIT 1000 OFFSET ${Math.trunc(config.session.maxPerUser)}) old
       ON old.id = s.id`,
    [userId]
  );
  res.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: maxDays * 86400000 });
  return csrfToken(token);
}

export async function endSession(req) {
  const token = readToken(req);
  if (token) await query("DELETE FROM sessions WHERE token_hash = ?", [sha256(token)]);
}

export const clearSessionCookie = (res) => res.clearCookie(COOKIE_NAME, cookieOptions);

export async function listSessions(userId, currentId) {
  const rows = await query(
    `SELECT id, ip, user_agent, created_at, last_seen_at, expires_at
     FROM sessions WHERE user_id = ? AND expires_at > NOW()
       AND last_seen_at > NOW() - INTERVAL ${Math.trunc(config.session.idleMinutes)} MINUTE
     ORDER BY last_seen_at DESC, id DESC`,
    [userId]
  );
  return rows.map((s) => ({
    id: s.id,
    ip: s.ip,
    userAgent: s.user_agent,
    createdAt: s.created_at,
    lastSeenAt: s.last_seen_at,
    expiresAt: s.expires_at,
    current: s.id === currentId,
  }));
}

export const deleteExpiredSessions = () =>
  query(
    `DELETE FROM sessions WHERE expires_at <= NOW()
     OR last_seen_at <= NOW() - INTERVAL ${Math.trunc(config.session.idleMinutes)} MINUTE`
  );
