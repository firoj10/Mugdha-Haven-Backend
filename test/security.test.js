// Sessions, CSRF, lockout, and dynamic roles and permissions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PASSWORD, client, login, query, signup, superAdmin, uniq } from "./helpers.js";

const roleId = async (name) => (await query("SELECT id FROM roles WHERE name = ?", [name]))[0].id;

async function makeRole(admin, permissions) {
  const res = await admin.post("/admin/roles", { name: uniq("role_"), permissions });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

async function staffWith(admin, permissions) {
  const role = await makeRole(admin, permissions);
  const user = await signup();
  assert.equal((await admin.put(`/admin/users/${user.id}/roles`, { roleIds: [role.id] })).status, 200);
  return Object.assign(user, { role });
}

test("session cookie is httpOnly and only its hash is stored", async () => {
  const user = await signup();
  assert.match(user.setCookie, /HttpOnly/);
  assert.match(user.setCookie, /SameSite=Lax/);
  const token = user.cookie.split("=")[1];
  const [row] = await query("SELECT HEX(token_hash) AS h FROM sessions WHERE user_id = ?", [user.id]);
  assert.equal(row.h.length, 64);
  assert.ok(!Buffer.from(row.h, "hex").toString("base64url").includes(token));
  const me = await user.api("/auth/me");
  assert.deepEqual(me.body.roles, []);
  assert.deepEqual(me.body.permissions, []);
  assert.equal(me.headers.get("cache-control"), "no-store");
});

test("writes need the CSRF token and an allowed origin", async () => {
  const user = await signup();
  const good = user.csrf;
  user.csrf = null;
  assert.equal((await user.put("/me/wishlist/5")).status, 403);
  user.csrf = "wrong";
  assert.equal((await user.put("/me/wishlist/5")).status, 403);
  user.csrf = (await signup()).csrf; // another session's token
  assert.equal((await user.put("/me/wishlist/5")).status, 403);
  user.csrf = good;
  assert.equal((await user.put("/me/wishlist/5")).status, 204);

  const evil = await client().post(
    "/auth/login",
    { email: user.email, password: PASSWORD },
    { headers: { Origin: "https://evil.example" } }
  );
  assert.equal(evil.status, 403);
});

test("logout, new token per login, session list and remote sign out", async () => {
  const first = await signup();
  const second = await login(first.email);
  assert.notEqual(first.cookie, second.cookie);

  const list = (await second.api("/auth/sessions")).body.data;
  assert.equal(list.length, 2);
  const other = list.find((s) => !s.current);
  const stranger = await signup();
  assert.equal((await stranger.del(`/auth/sessions/${other.id}`)).status, 404);
  assert.equal((await second.del(`/auth/sessions/${other.id}`)).status, 204);
  assert.equal((await first.api("/auth/me")).status, 401);

  const stolen = second.cookie;
  assert.equal((await second.post("/auth/logout")).status, 204);
  const replay = client();
  replay.cookie = stolen;
  assert.equal((await replay.api("/auth/me")).status, 401);
});

test("idle and expired sessions stop working", async () => {
  const idle = await signup();
  await query("UPDATE sessions SET last_seen_at = NOW() - INTERVAL 2 DAY WHERE user_id = ?", [idle.id]);
  assert.equal((await idle.api("/auth/me")).status, 401);

  const expired = await signup();
  await query("UPDATE sessions SET expires_at = NOW() - INTERVAL 1 SECOND WHERE user_id = ?", [expired.id]);
  assert.equal((await expired.api("/auth/me")).status, 401);
});

test("password change signs out other devices; weak passwords are refused", async () => {
  const laptop = await signup();
  const phone = await login(laptop.email);
  const weak = await laptop.put("/auth/password", { currentPassword: PASSWORD, newPassword: "aaaaaaaaaaaa" });
  assert.equal(weak.status, 400);
  const changed = await laptop.put("/auth/password", {
    currentPassword: PASSWORD, newPassword: "Another-pass-5567",
  });
  assert.equal(changed.status, 200);
  assert.equal((await phone.api("/auth/me")).status, 401);
  assert.equal((await laptop.api("/auth/me")).status, 200);
  assert.equal((await login(laptop.email)).status, 401);
  assert.equal((await login(laptop.email, "Another-pass-5567")).status, 200);
});

test("account locks after repeated failures, even for parallel guesses", async () => {
  const user = await signup();
  const guesses = await Promise.all(
    Array.from({ length: 12 }, () => login(user.email, "wrong-guess-000"))
  );
  assert.ok(guesses.every((g) => g.status === 401));
  const [row] = await query("SELECT failed_logins FROM users WHERE id = ?", [user.id]);
  assert.equal(row.failed_logins, 5);
  assert.equal((await login(user.email)).status, 401); // right password, still locked

  const admin = await superAdmin();
  assert.equal((await admin.post(`/admin/users/${user.id}/unlock`)).status, 200);
  assert.equal((await login(user.email)).status, 200);
});

test("customers and guests cannot reach any admin route", async () => {
  const user = await signup();
  const paths = ["products", "orders", "newsletter", "users", "roles", "permissions", "audit-logs"];
  for (const path of paths) {
    assert.equal((await user.api(`/admin/${path}`)).status, 403, path);
    assert.equal((await client().api(`/admin/${path}`)).status, 401, path);
  }
});

test("roles are dynamic and changes apply to live sessions at once", async () => {
  const admin = await superAdmin();
  const staff = await staffWith(admin, ["orders.view"]);

  assert.equal((await staff.api("/admin/orders")).status, 200);
  assert.equal((await staff.api("/admin/users")).status, 403);

  await admin.patch(`/admin/roles/${staff.role.id}`, { permissions: ["users.view"] });
  assert.equal((await staff.api("/admin/orders")).status, 403);
  assert.equal((await staff.api("/admin/users")).status, 200);

  assert.equal((await admin.del(`/admin/roles/${staff.role.id}`)).status, 409); // still assigned
  await admin.put(`/admin/users/${staff.id}/roles`, { roleIds: [] });
  assert.equal((await staff.api("/admin/users")).status, 403);
  assert.equal((await admin.del(`/admin/roles/${staff.role.id}`)).status, 204);
});

test("custom permissions can be created, assigned and removed", async () => {
  const admin = await superAdmin();
  const key = `${uniq("reports")}.export`;
  assert.equal((await admin.post("/admin/permissions", { key })).status, 201);
  assert.equal((await admin.post("/admin/permissions", { key })).status, 409);
  const staff = await staffWith(admin, [key]);
  assert.deepEqual((await staff.api("/auth/me")).body.permissions, [key]);
  assert.equal((await admin.del(`/admin/permissions/${key}`)).status, 409);
  await admin.patch(`/admin/roles/${staff.role.id}`, { permissions: [] });
  assert.equal((await admin.del(`/admin/permissions/${key}`)).status, 204);
  assert.equal((await admin.del("/admin/permissions/orders.view")).status, 403);
  assert.equal((await admin.post("/admin/roles", { name: uniq("r_"), permissions: ["no.such"] })).status, 422);
});

test("nobody can raise their own power or touch someone stronger", async () => {
  const admin = await superAdmin();
  const lead = await staffWith(admin, [
    "roles.view", "roles.manage", "users.view", "users.create", "users.update",
    "users.assign_roles", "users.reset_password", "users.sessions", "orders.view",
  ]);
  const superRole = await roleId("super_admin");
  const managerRole = await roleId("manager");
  const customer = await signup();

  // create or widen a role beyond own permissions
  const wide = await lead.post("/admin/roles", { name: uniq("r_"), permissions: ["products.delete"] });
  assert.equal(wide.status, 403);
  assert.equal((await lead.patch(`/admin/roles/${lead.role.id}`, { permissions: ["audit.view"] })).status, 403);
  // edit a stronger role or a system role
  assert.equal((await lead.patch(`/admin/roles/${managerRole}`, { permissions: [] })).status, 403);
  assert.equal((await lead.del(`/admin/roles/${managerRole}`)).status, 403);
  assert.equal((await admin.patch(`/admin/roles/${superRole}`, { permissions: [] })).status, 403);
  // hand out stronger roles
  for (const id of [superRole, managerRole]) {
    assert.equal((await lead.put(`/admin/users/${customer.id}/roles`, { roleIds: [id] })).status, 403);
    const created = await lead.post("/admin/users", {
      name: "Sneaky", email: `${uniq("s")}@example.com`, password: PASSWORD, roleIds: [id],
    });
    assert.equal(created.status, 403);
  }
  // own roles and status
  assert.equal((await lead.put(`/admin/users/${lead.id}/roles`, { roleIds: [] })).status, 403);
  assert.equal((await admin.patch(`/admin/users/${admin.id}`, { status: "disabled" })).status, 403);
  // take over a stronger account
  assert.equal((await lead.put(`/admin/users/${admin.id}/password`, { password: PASSWORD })).status, 403);
  assert.equal((await lead.patch(`/admin/users/${admin.id}`, { status: "disabled" })).status, 403);
  assert.equal((await lead.put(`/admin/users/${admin.id}/roles`, { roleIds: [] })).status, 403);
  assert.equal((await lead.api(`/admin/users/${admin.id}/sessions`)).status, 403);
  assert.equal((await lead.del(`/admin/users/${admin.id}/sessions`)).status, 403);
  assert.equal((await admin.api("/auth/me")).status, 200);

  // within own permissions it works
  const small = await makeRole(lead, ["orders.view"]);
  assert.equal((await lead.put(`/admin/users/${customer.id}/roles`, { roleIds: [small.id] })).status, 200);
});

test("separate permissions for confirming and cancelling, and for hiding products", async () => {
  const admin = await superAdmin();
  const clerk = await staffWith(admin, ["orders.view", "orders.update_status", "products.update", "products.view"]);
  const order = await client().post("/orders", {
    customerName: "Buyer", phone: "01712345678", address: "House 1, Road 2", city: "Dhaka",
    items: [{ productId: 6, qty: 1 }],
  });
  const path = `/admin/orders/${order.body.data.orderNo}`;
  assert.equal((await clerk.patch(path, { status: "cancelled" })).status, 403);
  assert.equal((await clerk.patch(path, { status: "confirmed" })).status, 200);
  assert.equal((await clerk.patch("/admin/products/6", { price: 1401 })).status, 200);
  // stock is changed through inventory.adjust, so the clerk cannot touch it here
  assert.equal((await clerk.patch("/admin/products/6", { stock: 40 })).status, 403);
  assert.equal((await clerk.patch("/admin/products/6", { active: false })).status, 403);
  assert.ok((await clerk.api("/admin/products?limit=100")).body.data.every((p) => "stock" in p));
});

test("disabling a user ends their sessions and blocks login", async () => {
  const admin = await superAdmin();
  const user = await signup();
  await admin.patch(`/admin/users/${user.id}`, { status: "disabled" });
  assert.equal((await user.api("/auth/me")).status, 401);
  assert.equal((await login(user.email)).status, 403);
});

test("two super admins cannot remove each other at the same time", async () => {
  const a = await superAdmin();
  const b = await superAdmin();
  const results = await Promise.all([
    a.put(`/admin/users/${b.id}/roles`, { roleIds: [] }),
    b.put(`/admin/users/${a.id}/roles`, { roleIds: [] }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
});

test("important actions are written to the audit log", async () => {
  const admin = await superAdmin();
  const role = await makeRole(admin, ["orders.view"]);
  const log = (await admin.api(`/admin/audit-logs?actorId=${admin.id}&action=role.create`)).body.data;
  assert.equal(log[0].targetId, String(role.id));
  assert.equal(log[0].actor.email, admin.email);
});

test("staff can be edited and deleted, within the same power rules", async () => {
  const admin = await superAdmin();
  const lead = await staffWith(admin, ["users.view", "users.update", "users.delete"]);
  const helper = await signup();
  const newEmail = `${uniq("renamed")}@example.com`;

  assert.equal((await lead.patch(`/admin/users/${helper.id}`, { email: lead.email })).status, 409);
  assert.equal((await lead.patch(`/admin/users/${helper.id}`, { email: newEmail })).status, 200);
  assert.equal((await helper.api("/auth/me")).status, 401);
  assert.equal((await login(newEmail)).status, 200);
  assert.equal((await lead.patch(`/admin/users/${lead.id}`, { email: newEmail })).status, 403);

  assert.equal((await lead.del(`/admin/users/${admin.id}`)).status, 403);
  assert.equal((await lead.del(`/admin/users/${lead.id}`)).status, 403);
  const viewer = await staffWith(admin, ["users.view"]);
  assert.equal((await viewer.del(`/admin/users/${helper.id}`)).status, 403);

  assert.equal((await lead.del(`/admin/users/${helper.id}`)).status, 204);
  assert.equal((await lead.api(`/admin/users/${helper.id}`)).status, 404);
  assert.equal((await login(newEmail)).status, 401);

  // the audit log still names the actor after their account is gone
  await admin.del(`/admin/users/${lead.id}`);
  const log = (await admin.api("/admin/audit-logs?action=user.delete&limit=100")).body.data;
  assert.ok(log.some((l) => l.actor?.email === lead.email));

  const permissions = (await admin.api("/admin/permissions")).body.data;
  assert.ok(permissions.find((p) => p.key === "users.view").roles.includes(viewer.role.name));
  const list = await admin.api("/admin/users?staff=true&limit=1");
  assert.ok(list.body.meta.total >= 2 && list.body.data.length === 1);
});
