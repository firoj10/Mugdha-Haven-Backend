// Users, roles, permissions and the audit log.
import { Router } from "express";
import { z } from "zod";
import { pool, query, transaction } from "../db.js";
import { audit } from "../lib/audit.js";
import { HttpError, parse } from "../lib/http.js";
import { SUPER_ADMIN, assertCovers, assertPermission, loadAccess } from "../lib/rbac.js";
import { listSessions } from "../lib/session.js";
import { email, hashPassword, intId, newPassword, paging, personName } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const access = Router();

// Every change to users, roles or permissions goes through here:
//  1. One shared row lock makes these changes run one at a time, so two admins
//     cannot race each other into an unsafe state.
//  2. The actor's permissions are re-read INSIDE the lock, so someone who was
//     just demoted cannot finish a request that is already in flight.
//
// Because nobody may change their own roles or status, and only a super admin
// may touch a super admin, the system can never end up with zero super admins.
function secured(req, permission, work) {
  return transaction(async (conn) => {
    await conn.execute("SELECT id FROM roles WHERE name = ? FOR UPDATE", [SUPER_ADMIN]);
    const [[me]] = await conn.execute("SELECT status FROM users WHERE id = ?", [req.user.id]);
    if (me?.status !== "active") throw new HttpError(401, "Login required");
    const actor = await loadAccess(conn, req.user.id);
    assertPermission(actor, permission);
    return work(conn, actor);
  });
}

// You may only manage a user who has no more power than you.
async function manageableUser(conn, actor, userId) {
  const [[user]] = await conn.execute(
    "SELECT id, name, email, status FROM users WHERE id = ?",
    [userId]
  );
  if (!user) throw new HttpError(404, "User not found");
  const target = await loadAccess(conn, userId);
  if (target.isSuper && !actor.isSuper) {
    throw new HttpError(403, "Only a super admin can manage a super admin");
  }
  assertCovers(actor, target.permissions, "This user has permissions you do not have");
  return { ...user, access: target };
}

function notSelf(req, userId) {
  if (userId === req.user.id) throw new HttpError(403, "You cannot do this to your own account");
}

const duplicate = (message) => (err) => {
  if (err.code === "ER_DUP_ENTRY") throw new HttpError(409, message);
  throw err;
};

/* ---------------------------------------------------------------- permissions */

const permissionKey = z
  .string()
  .trim()
  .max(80)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, "Use the form resource.action");
const description = z.string().trim().max(255);

access.get("/permissions", requirePermission("roles.view"), async (_req, res) => {
  const [rows, links] = await Promise.all([
    query("SELECT perm_key, description, is_system FROM permissions ORDER BY perm_key"),
    query(
      `SELECT p.perm_key, r.name FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id
       JOIN roles r       ON r.id = rp.role_id
       ORDER BY r.id`
    ),
  ]);
  const usedBy = Map.groupBy(links, (l) => l.perm_key);
  res.json({
    data: rows.map((p) => ({
      roles: (usedBy.get(p.perm_key) ?? []).map((l) => l.name),
      key: p.perm_key,
      description: p.description,
      system: Boolean(p.is_system),
    })),
  });
});

async function customPermission(conn, key) {
  const [[row]] = await conn.execute(
    "SELECT id, is_system FROM permissions WHERE perm_key = ?",
    [key]
  );
  if (!row) throw new HttpError(404, "Permission not found");
  if (row.is_system) throw new HttpError(403, "System permissions cannot be changed");
  return row;
}

access.post("/permissions", requirePermission("permissions.manage"), async (req, res) => {
  const body = parse(z.object({ key: permissionKey, description: description.default("") }), req.body);
  await secured(req, "permissions.manage", async (conn) => {
    await conn.execute("INSERT INTO permissions (perm_key, description) VALUES (?, ?)", [
      body.key,
      body.description,
    ]);
    await audit(req, "permission.create", { type: "permission", id: body.key, db: conn });
  }).catch(duplicate("Permission already exists"));
  res.status(201).json({ data: { ...body, system: false } });
});

access.patch("/permissions/:key", requirePermission("permissions.manage"), async (req, res) => {
  const body = parse(z.object({ description }), req.body);
  await secured(req, "permissions.manage", async (conn) => {
    const permission = await customPermission(conn, req.params.key);
    await conn.execute("UPDATE permissions SET description = ? WHERE id = ?", [
      body.description,
      permission.id,
    ]);
    await audit(req, "permission.update", { type: "permission", id: req.params.key, db: conn });
  });
  res.json({ data: { key: req.params.key, description: body.description, system: false } });
});

access.delete("/permissions/:key", requirePermission("permissions.manage"), async (req, res) => {
  await secured(req, "permissions.manage", async (conn) => {
    const permission = await customPermission(conn, req.params.key);
    const [[{ used }]] = await conn.execute(
      "SELECT COUNT(*) AS used FROM role_permissions WHERE permission_id = ?",
      [permission.id]
    );
    if (used) throw new HttpError(409, "Remove this permission from all roles first");
    await conn.execute("DELETE FROM permissions WHERE id = ?", [permission.id]);
    await audit(req, "permission.delete", { type: "permission", id: req.params.key, db: conn });
  });
  res.status(204).end();
});

/* ---------------------------------------------------------------------- roles */

const roleName = z
  .string()
  .trim()
  .toLowerCase()
  .max(50)
  .regex(/^[a-z][a-z0-9_]+$/, "Use lowercase letters, numbers and _");
const permissionList = z.array(permissionKey).max(200).transform((v) => [...new Set(v)]);

async function listRoles(roleId = null) {
  const where = roleId === null ? "" : "WHERE r.id = ?";
  const params = roleId === null ? [] : [roleId];
  const [roles, links] = await Promise.all([
    query(
      `SELECT r.id, r.name, r.description, r.is_system, COUNT(ur.user_id) AS users
       FROM roles r LEFT JOIN user_roles ur ON ur.role_id = r.id
       ${where} GROUP BY r.id ORDER BY r.id`,
      params
    ),
    query(
      `SELECT r.id AS role_id, p.perm_key
       FROM roles r
       JOIN role_permissions rp ON rp.role_id = r.id
       JOIN permissions p       ON p.id = rp.permission_id
       ${where} ORDER BY p.perm_key`,
      params
    ),
  ]);
  const byRole = Map.groupBy(links, (l) => l.role_id);
  const all = roles.some((r) => r.name === SUPER_ADMIN)
    ? (await query("SELECT perm_key FROM permissions ORDER BY perm_key")).map((p) => p.perm_key)
    : [];
  return roles.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    system: Boolean(r.is_system),
    users: r.users,
    permissions:
      r.name === SUPER_ADMIN ? all : (byRole.get(r.id) ?? []).map((l) => l.perm_key),
  }));
}

async function sendRole(res, id, status = 200) {
  const [role] = await listRoles(id);
  if (!role) throw new HttpError(404, "Role not found");
  res.status(status).json({ data: role });
}

async function setRolePermissions(conn, roleId, keys) {
  await conn.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
  if (!keys.length) return;
  const [result] = await conn.query(
    `INSERT INTO role_permissions (role_id, permission_id)
     SELECT ?, id FROM permissions WHERE perm_key IN (?)`,
    [roleId, keys]
  );
  if (result.affectedRows !== keys.length) throw new HttpError(422, "Unknown permission in list");
}

// A role is editable only if it is not a system role and you already hold
// everything it currently grants.
async function editableRole(conn, actor, roleId) {
  const [[role]] = await conn.execute("SELECT id, name, is_system FROM roles WHERE id = ?", [roleId]);
  if (!role) throw new HttpError(404, "Role not found");
  if (role.is_system) throw new HttpError(403, "System roles cannot be changed");
  const [rows] = await conn.execute(
    `SELECT p.perm_key FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?`,
    [roleId]
  );
  const current = rows.map((r) => r.perm_key);
  assertCovers(actor, current, "This role has permissions you do not have");
  return { ...role, permissions: current };
}

access.get("/roles", requirePermission("roles.view"), async (_req, res) => {
  res.json({ data: await listRoles() });
});

access.get("/roles/:id", requirePermission("roles.view"), async (req, res) => {
  await sendRole(res, parse(intId, req.params.id));
});

access.post("/roles", requirePermission("roles.manage"), async (req, res) => {
  const body = parse(
    z.object({
      name: roleName,
      description: description.default(""),
      permissions: permissionList.default([]),
    }),
    req.body
  );
  const id = await secured(req, "roles.manage", async (conn, actor) => {
    assertCovers(actor, body.permissions, "You cannot grant permissions you do not have");
    const [result] = await conn.execute("INSERT INTO roles (name, description) VALUES (?, ?)", [
      body.name,
      body.description,
    ]);
    await setRolePermissions(conn, result.insertId, body.permissions);
    await audit(req, "role.create", { type: "role", id: result.insertId, details: body, db: conn });
    return result.insertId;
  }).catch(duplicate("Role name already exists"));
  await sendRole(res, id, 201);
});

access.patch("/roles/:id", requirePermission("roles.manage"), async (req, res) => {
  const id = parse(intId, req.params.id);
  const body = parse(
    z.object({
      name: roleName.optional(),
      description: description.optional(),
      permissions: permissionList.optional(),
    }),
    req.body
  );
  await secured(req, "roles.manage", async (conn, actor) => {
    const role = await editableRole(conn, actor, id);
    if (body.permissions) {
      assertCovers(actor, body.permissions, "You cannot grant permissions you do not have");
      await setRolePermissions(conn, id, body.permissions);
    }
    for (const column of ["name", "description"]) {
      if (body[column] !== undefined) {
        await conn.execute(`UPDATE roles SET ${column} = ? WHERE id = ?`, [body[column], id]);
      }
    }
    await audit(req, "role.update", {
      type: "role", id, db: conn,
      details: { before: { name: role.name, permissions: role.permissions }, changes: body },
    });
  }).catch(duplicate("Role name already exists"));
  await sendRole(res, id);
});

access.delete("/roles/:id", requirePermission("roles.manage"), async (req, res) => {
  const id = parse(intId, req.params.id);
  await secured(req, "roles.manage", async (conn, actor) => {
    const role = await editableRole(conn, actor, id);
    const [[{ used }]] = await conn.execute(
      "SELECT COUNT(*) AS used FROM user_roles WHERE role_id = ?",
      [id]
    );
    if (used) throw new HttpError(409, `Role is assigned to ${used} user(s); remove it first`);
    await conn.execute("DELETE FROM roles WHERE id = ?", [id]);
    await audit(req, "role.delete", { type: "role", id, details: role, db: conn });
  });
  res.status(204).end();
});

/* ---------------------------------------------------------------------- users */

const roleIds = z.array(intId).max(20).transform((v) => [...new Set(v)]);

async function withRoles(users) {
  if (!users.length) return [];
  const links = await query(
    `SELECT ur.user_id, r.id, r.name FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id IN (${users.map(() => "?").join(",")}) ORDER BY r.id`,
    users.map((u) => u.id)
  );
  const byUser = Map.groupBy(links, (l) => l.user_id);
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    status: u.status,
    locked: Boolean(u.locked),
    createdAt: u.created_at,
    roles: (byUser.get(u.id) ?? []).map(({ id, name }) => ({ id, name })),
  }));
}

const USER_COLUMNS = `u.id, u.name, u.email, u.status, u.created_at,
  COALESCE(u.locked_until > NOW(), 0) AS locked`;

async function sendUser(res, id, status = 200) {
  const rows = await query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ?`, [id]);
  if (!rows.length) throw new HttpError(404, "User not found");
  const [user] = await withRoles(rows);
  const effective = await loadAccess(pool, id);
  res.status(status).json({ data: { ...user, permissions: [...effective.permissions].sort() } });
}

// Replaces a user's roles. The actor must hold everything the new roles grant.
async function assignRoles(conn, actor, userId, ids) {
  if (ids.length) {
    const [rows] = await conn.query(
      `SELECT r.id, r.name, p.perm_key FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p       ON p.id = rp.permission_id
       WHERE r.id IN (?)`,
      [ids]
    );
    if (new Set(rows.map((r) => r.id)).size !== ids.length) {
      throw new HttpError(422, "Unknown role in list");
    }
    if (rows.some((r) => r.name === SUPER_ADMIN) && !actor.isSuper) {
      throw new HttpError(403, "Only a super admin can give the super admin role");
    }
    assertCovers(
      actor,
      new Set(rows.map((r) => r.perm_key).filter(Boolean)),
      "These roles grant permissions you do not have"
    );
  }
  await conn.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
  if (ids.length) {
    await conn.query("INSERT INTO user_roles (user_id, role_id) VALUES ?", [
      ids.map((roleId) => [userId, roleId]),
    ]);
  }
}

access.get("/users", requirePermission("users.view"), async (req, res) => {
  const f = parse(
    z.object({
      ...paging,
      q: z.string().trim().max(100).optional(),
      staff: z.enum(["true", "false"]).optional(),
    }),
    req.query
  );
  const where = ["TRUE"];
  const params = [];
  if (f.q) {
    // Prefix match so the email index can be used.
    const prefix = `${f.q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(u.email LIKE ? OR u.name LIKE ?)");
    params.push(prefix, prefix);
  }
  if (f.staff) {
    where.push(`${f.staff === "true" ? "" : "NOT "}EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = u.id)`);
  }
  const whereSql = where.join(" AND ");
  const [rows, [{ total }]] = await Promise.all([
    query(
      `SELECT ${USER_COLUMNS} FROM users u WHERE ${whereSql}
       ORDER BY u.id DESC LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`,
      params
    ),
    query(`SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`, params),
  ]);
  res.json({
    data: await withRoles(rows),
    meta: { page: f.page, limit: f.limit, total, totalPages: Math.ceil(total / f.limit) },
  });
});

access.get("/users/:id", requirePermission("users.view"), async (req, res) => {
  await sendUser(res, parse(intId, req.params.id));
});

access.post("/users", requirePermission("users.create"), async (req, res) => {
  const body = parse(
    z.object({ name: personName, email, password: newPassword, roleIds: roleIds.default([]) }),
    req.body
  );
  const passwordHash = await hashPassword(body.password); // slow: keep it outside the lock
  const id = await secured(req, "users.create", async (conn, actor) => {
    const [result] = await conn.execute(
      "INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)",
      [body.name, body.email, passwordHash]
    );
    if (body.roleIds.length) {
      assertPermission(actor, "users.assign_roles");
      await assignRoles(conn, actor, result.insertId, body.roleIds);
    }
    await audit(req, "user.create", {
      type: "user", id: result.insertId, db: conn,
      details: { email: body.email, roleIds: body.roleIds },
    });
    return result.insertId;
  }).catch(duplicate("Email already registered"));
  await sendUser(res, id, 201);
});

access.put("/users/:id/roles", requirePermission("users.assign_roles"), async (req, res) => {
  const id = parse(intId, req.params.id);
  const body = parse(z.object({ roleIds }), req.body);
  notSelf(req, id);
  await secured(req, "users.assign_roles", async (conn, actor) => {
    const user = await manageableUser(conn, actor, id);
    await assignRoles(conn, actor, id, body.roleIds);
    await audit(req, "user.roles", {
      type: "user", id, db: conn,
      details: { before: user.access.roles, roleIds: body.roleIds },
    });
  });
  await sendUser(res, id);
});

access.patch("/users/:id", requirePermission("users.update"), async (req, res) => {
  const id = parse(intId, req.params.id);
  const body = parse(
    z.object({
      name: personName.optional(),
      email: email.optional(),
      status: z.enum(["active", "disabled"]).optional(),
    }),
    req.body
  );
  if (body.status || body.email) notSelf(req, id);
  await secured(req, "users.update", async (conn, actor) => {
    const user = await manageableUser(conn, actor, id);
    if (body.name) await conn.execute("UPDATE users SET name = ? WHERE id = ?", [body.name, id]);
    if (body.email && body.email !== user.email) {
      // The login name changed: end the sessions opened under the old one.
      await conn.execute("UPDATE users SET email = ? WHERE id = ?", [body.email, id]);
      await conn.execute("DELETE FROM sessions WHERE user_id = ?", [id]);
    }
    if (body.status) {
      await conn.execute("UPDATE users SET status = ? WHERE id = ?", [body.status, id]);
      if (body.status === "disabled") {
        await conn.execute("DELETE FROM sessions WHERE user_id = ?", [id]);
      }
    }
    await audit(req, "user.update", { type: "user", id, details: body, db: conn });
  }).catch(duplicate("Email already registered"));
  await sendUser(res, id);
});

// Sessions, roles and wishlist go with the account. Orders stay (they become
// guest orders) and the audit log keeps the email.
access.delete("/users/:id", requirePermission("users.delete"), async (req, res) => {
  const id = parse(intId, req.params.id);
  notSelf(req, id);
  await secured(req, "users.delete", async (conn, actor) => {
    const user = await manageableUser(conn, actor, id);
    await conn.execute("DELETE FROM users WHERE id = ?", [id]);
    await audit(req, "user.delete", {
      type: "user", id, db: conn,
      details: { email: user.email, roles: user.access.roles },
    });
  });
  res.status(204).end();
});

access.post("/users/:id/unlock", requirePermission("users.update"), async (req, res) => {
  const id = parse(intId, req.params.id);
  await secured(req, "users.update", async (conn, actor) => {
    await manageableUser(conn, actor, id);
    await conn.execute("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?", [id]);
    await audit(req, "user.unlock", { type: "user", id, db: conn });
  });
  await sendUser(res, id);
});

access.put("/users/:id/password", requirePermission("users.reset_password"), async (req, res) => {
  const id = parse(intId, req.params.id);
  const body = parse(z.object({ password: newPassword }), req.body);
  notSelf(req, id); // your own password needs the current one: PUT /auth/password
  const passwordHash = await hashPassword(body.password);
  await secured(req, "users.reset_password", async (conn, actor) => {
    await manageableUser(conn, actor, id);
    await conn.execute(
      "UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?",
      [passwordHash, id]
    );
    await conn.execute("DELETE FROM sessions WHERE user_id = ?", [id]);
    await audit(req, "user.password_reset", { type: "user", id, db: conn });
  });
  res.status(204).end();
});

access.get("/users/:id/sessions", requirePermission("users.sessions"), async (req, res) => {
  const id = parse(intId, req.params.id);
  await manageableUser(pool, req.access, id);
  res.json({ data: await listSessions(id, req.sessionId) });
});

access.delete("/users/:id/sessions", requirePermission("users.sessions"), async (req, res) => {
  const id = parse(intId, req.params.id);
  await secured(req, "users.sessions", async (conn, actor) => {
    await manageableUser(conn, actor, id);
    await conn.execute("DELETE FROM sessions WHERE user_id = ?", [id]);
    await audit(req, "user.sessions_revoked", { type: "user", id, db: conn });
  });
  res.status(204).end();
});

/* ------------------------------------------------------------------ audit log */

access.get("/audit-logs", requirePermission("audit.view"), async (req, res) => {
  const f = parse(
    z.object({ ...paging, action: z.string().max(60).optional(), actorId: intId.optional() }),
    req.query
  );
  const where = ["TRUE"];
  const params = [];
  if (f.action) {
    where.push("a.action = ?");
    params.push(f.action);
  }
  if (f.actorId) {
    where.push("a.actor_id = ?");
    params.push(f.actorId);
  }
  const rows = await query(
    `SELECT a.id, a.action, a.target_type, a.target_id, a.details, a.ip, a.created_at,
            a.actor_id, a.actor_email
     FROM audit_logs a
     WHERE ${where.join(" AND ")}
     ORDER BY a.id DESC LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`,
    params
  );
  res.json({
    data: rows.map((r) => ({
      id: r.id,
      action: r.action,
      actor: r.actor_email ? { id: r.actor_id, email: r.actor_email } : null,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details,
      ip: r.ip,
      createdAt: r.created_at,
    })),
  });
});
