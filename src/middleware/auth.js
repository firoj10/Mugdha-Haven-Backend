import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { pool } from "../db.js";
import { HttpError } from "../lib/http.js";
import { assertPermission, loadAccess } from "../lib/rbac.js";
import { clearSessionCookie, csrfToken, findSession, readToken } from "../lib/session.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// No session exists yet for these; the Origin check still protects them.
const CSRF_EXEMPT = new Set(["/auth/login", "/auth/register"]);

// CSRF layer 1: a browser always sends Origin on cross-site writes.
export function checkOrigin(req, _res, next) {
  const origin = req.headers.origin;
  if (
    !SAFE_METHODS.has(req.method) &&
    origin &&
    !config.corsOrigins.includes(origin) &&
    origin !== `${req.protocol}://${req.get("host")}`
  ) {
    throw new HttpError(403, "Origin not allowed");
  }
  next();
}

function sameString(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function loadSession(req, res, next) {
  res.set("Cache-Control", "no-store"); // personal data must never be cached
  req.user = null;
  const token = readToken(req);
  if (!token) return next();

  const session = await findSession(token);
  if (!session) {
    clearSessionCookie(res);
    return next();
  }
  // CSRF layer 2: another site can make the browser send the cookie, but it
  // cannot know this header.
  if (
    !SAFE_METHODS.has(req.method) &&
    !CSRF_EXEMPT.has(req.path) &&
    !sameString(String(req.headers["x-csrf-token"] ?? ""), csrfToken(token))
  ) {
    throw new HttpError(403, "Missing or wrong CSRF token");
  }
  req.user = session.user;
  req.sessionId = session.sessionId;
  req.csrfToken = csrfToken(token);
  next();
}

export function requireAuth(req, _res, next) {
  if (!req.user) throw new HttpError(401, "Login required");
  next();
}

// Usage: router.get("/x", requirePermission("orders.view"), handler)
export const requirePermission =
  (...keys) =>
  async (req, _res, next) => {
    if (!req.user) throw new HttpError(401, "Login required");
    req.access ??= await loadAccess(pool, req.user.id);
    assertPermission(req.access, ...keys);
    next();
  };
