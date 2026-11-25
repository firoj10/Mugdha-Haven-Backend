// Shared test setup. Not a test file: `npm test` only runs *.test.js.
import { after, before } from "node:test";

process.env.AUTH_RATE_LIMIT = "1000";

const { app } = await import("../src/app.js");
const { config } = await import("../src/config.js");
export const { pool, query } = await import("../src/db.js");

if (!config.db.database.endsWith("_test")) {
  throw new Error(`Refusing to run tests on "${config.db.database}" (name must end in _test)`);
}

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await pool.end();
});

// A tiny browser: keeps its own session cookie and CSRF token.
export function client() {
  const c = { cookie: null, csrf: null, setCookie: null };
  c.api = async (path, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(c.cookie && { Cookie: c.cookie }),
        ...(c.csrf && method !== "GET" && { "X-CSRF-Token": c.csrf }),
        ...headers,
      },
      body: typeof body === "string" ? body : body && JSON.stringify(body),
    });
    const [setCookie] = res.headers.getSetCookie();
    if (setCookie) {
      c.setCookie = setCookie;
      const pair = setCookie.split(";")[0];
      c.cookie = pair.endsWith("=") ? null : pair;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json?.csrfToken) c.csrf = json.csrfToken;
    return { status: res.status, body: json, headers: res.headers };
  };
  c.post = (path, body, opts) => c.api(path, { method: "POST", body, ...opts });
  c.put = (path, body) => c.api(path, { method: "PUT", body });
  c.patch = (path, body) => c.api(path, { method: "PATCH", body });
  c.del = (path) => c.api(path, { method: "DELETE" });
  return c;
}

export const PASSWORD = "Sturdy-pass-9021";
let counter = 0;
export const uniq = (prefix) => `${prefix}${Date.now()}${++counter}`;

export async function signup() {
  const c = client();
  c.email = `${uniq("u")}@example.com`;
  const res = await c.post("/auth/register", { name: "Tester", email: c.email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  c.id = res.body.user.id;
  return c;
}

// Only the very first super admin is made directly in the database.
export async function superAdmin() {
  const c = await signup();
  await query(
    "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'super_admin'",
    [c.id]
  );
  return c;
}

export async function login(email, password = PASSWORD) {
  const c = client();
  const res = await c.post("/auth/login", { email, password });
  return Object.assign(c, { status: res.status, body: res.body, email });
}
