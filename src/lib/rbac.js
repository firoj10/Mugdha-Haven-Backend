import { HttpError } from "./http.js";

export const SUPER_ADMIN = "super_admin";

// System permissions: each one is enforced somewhere in the API. Add new ones
// here and run `npm run db:setup`. Custom permissions can also be created at
// runtime (for the admin UI or future features).
export const SYSTEM_PERMISSIONS = {
  "products.view": "See all products, including hidden ones and stock",
  "products.create": "Add products",
  "products.update": "Edit products, price and stock",
  "products.delete": "Hide or restore products",
  "pos.sell": "Sell at the POS counter",
  "pos.discount": "Give discounts at the POS (up to the limit)",
  "pos.discount_unlimited": "Give discounts above the POS limit",
  "pos.refund": "Take back sold goods and refund",
  "pos.shift": "Open and close a cashier shift",
  "inventory.view": "See stock levels and the stock history",
  "inventory.adjust": "Correct stock counts, record damage",
  "customers.view": "See customers and what they owe",
  "customers.manage": "Create customers, set credit limits, collect dues",
  "accounts.view": "See account balances and the money ledger",
  "expenses.create": "Record expenses paid from the drawer",
  "reports.sales": "See sales and payment reports",
  "reports.profit": "See cost and profit figures",
  "orders.view": "See all orders",
  "orders.update_status": "Confirm, ship and deliver orders",
  "orders.cancel": "Cancel orders",
  "newsletter.view": "See newsletter subscribers",
  "users.view": "See users",
  "users.create": "Create user accounts",
  "users.update": "Edit, disable and unlock users",
  "users.delete": "Delete user accounts",
  "users.assign_roles": "Give or remove roles",
  "users.reset_password": "Set a new password for a user",
  "users.sessions": "See and end users' sessions",
  "roles.view": "See roles and permissions",
  "roles.manage": "Create, edit and delete roles",
  "permissions.manage": "Create, edit and delete custom permissions",
  "audit.view": "See the audit log",
};

// Starter roles. Created once; later edits in the database are never overwritten.
const STARTER_ROLES = {
  manager: {
    description: "Manages products and orders",
    permissions: [
      "products.view", "products.create", "products.update", "products.delete",
      "orders.view", "orders.update_status", "orders.cancel", "newsletter.view",
    ],
  },
  cashier: {
    description: "Sells at the counter",
    permissions: [
      "pos.sell", "pos.discount", "pos.shift", "customers.view", "customers.manage",
      "expenses.create",
    ],
  },
  storekeeper: {
    description: "Looks after stock",
    permissions: ["products.view", "inventory.view", "inventory.adjust"],
  },
  order_staff: {
    description: "Processes orders",
    permissions: ["products.view", "orders.view", "orders.update_status"],
  },
};

export async function syncRbac(conn) {
  await conn.query(
    `INSERT INTO permissions (perm_key, description, is_system) VALUES ?
     ON DUPLICATE KEY UPDATE is_system = 1`,
    [Object.entries(SYSTEM_PERMISSIONS).map(([key, description]) => [key, description, 1])]
  );
  await conn.execute(
    `INSERT INTO roles (name, description, is_system) VALUES (?, 'Full access', 1)
     ON DUPLICATE KEY UPDATE is_system = 1`,
    [SUPER_ADMIN]
  );
  for (const [name, role] of Object.entries(STARTER_ROLES)) {
    const [result] = await conn.execute(
      "INSERT IGNORE INTO roles (name, description) VALUES (?, ?)",
      [name, role.description]
    );
    if (!result.affectedRows) continue;
    await conn.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT ?, id FROM permissions WHERE perm_key IN (?)`,
      [result.insertId, role.permissions]
    );
  }
}

// Read from the database on every request (indexed lookups), never cached or
// stored in the session: removing a permission takes effect immediately.
export async function loadAccess(db, userId) {
  const [rows] = await db.execute(
    `SELECT r.name AS role, p.perm_key
     FROM user_roles ur
     JOIN roles r                  ON r.id = ur.role_id
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     LEFT JOIN permissions p       ON p.id = rp.permission_id
     WHERE ur.user_id = ?`,
    [userId]
  );
  const roles = [...new Set(rows.map((r) => r.role))];
  const isSuper = roles.includes(SUPER_ADMIN);
  let keys = rows.map((r) => r.perm_key).filter(Boolean);
  if (isSuper) {
    const [all] = await db.execute("SELECT perm_key FROM permissions");
    keys = all.map((r) => r.perm_key);
  }
  return { roles, isSuper, permissions: new Set(keys) };
}

export function assertPermission(access, ...keys) {
  const missing = keys.filter((k) => !access.isSuper && !access.permissions.has(k));
  if (missing.length) {
    throw new HttpError(403, "You do not have permission", { missing });
  }
}

// The core anti-escalation rule: you can only hand out (or take control of)
// permissions that you hold yourself.
export function assertCovers(actor, keys, message) {
  if (actor.isSuper) return;
  const missing = [...keys].filter((k) => !actor.permissions.has(k));
  if (missing.length) throw new HttpError(403, message, { missing });
}
