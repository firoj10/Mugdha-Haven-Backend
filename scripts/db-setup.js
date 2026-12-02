// Creates the database and tables, upgrades an older version, and syncs the
// system permissions. Safe to run again.
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { config } from "../src/config.js";
import { readdir } from "node:fs/promises";
import { SUPER_ADMIN, syncRbac } from "../src/lib/rbac.js";

const { database, connectionLimit, ...server } = config.db;
if (!/^\w+$/.test(database)) throw new Error("DB_NAME may only contain letters, numbers and _");

// Numbered files in db/migrations run once each, in order, and are recorded in
// schema_migrations. A file that has run is never edited: changes go in a new one.
async function runMigrations(conn) {
  await conn.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name       VARCHAR(100) NOT NULL PRIMARY KEY,
       applied_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
     ) ENGINE=InnoDB`
  );
  const [done] = await conn.query("SELECT name FROM schema_migrations");
  const applied = new Set(done.map((r) => r.name));
  const dir = new URL("../db/migrations/", import.meta.url);
  const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    console.log(`Applying ${file} ...`);
    await conn.query(await readFile(new URL(file, dir), "utf8"));
    await conn.query("INSERT INTO schema_migrations (name) VALUES (?)", [file]);
  }
}

// Gives an existing, editable role the new permissions exactly once, so the
// owner can still remove them later without them coming back.
async function grantOnce(conn, marker, roleName, keys) {
  const key = `grant:${marker}`;
  const [[seen]] = await conn.query("SELECT COUNT(*) AS n FROM schema_migrations WHERE name = ?", [key]);
  if (seen.n) return;
  await conn.query(
    `INSERT IGNORE INTO role_permissions (role_id, permission_id)
     SELECT r.id, p.id FROM roles r JOIN permissions p ON p.perm_key IN (?) WHERE r.name = ?`,
    [keys, roleName]
  );
  await conn.query("INSERT INTO schema_migrations (name) VALUES (?)", [key]);
}

const conn = await mysql.createConnection({ ...server, multipleStatements: true, timezone: config.timeZone });
try {
  await conn.query(
    `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
  );
  await conn.query(`USE \`${database}\``);
  await conn.query(await readFile(new URL("../db/schema.sql", import.meta.url), "utf8"));

  // Upgrade from the first version, where `users` had a fixed `role` column.
  const [columns] = await conn.query("SHOW COLUMNS FROM users");
  const has = new Set(columns.map((c) => c.Field));
  if (!has.has("status")) {
    await conn.query(
      `ALTER TABLE users
         ADD COLUMN status ENUM('active','disabled') NOT NULL DEFAULT 'active',
         ADD COLUMN failed_logins TINYINT UNSIGNED NOT NULL DEFAULT 0,
         ADD COLUMN locked_until DATETIME NULL`
    );
  }

  const [auditColumns] = await conn.query("SHOW COLUMNS FROM audit_logs LIKE 'actor_email'");
  if (!auditColumns.length) {
    await conn.query("ALTER TABLE audit_logs ADD COLUMN actor_email VARCHAR(190) NULL AFTER actor_id");
    await conn.query(
      "UPDATE audit_logs a JOIN users u ON u.id = a.actor_id SET a.actor_email = u.email"
    );
  }

  await runMigrations(conn);
  await syncRbac(conn);
  await grantOnce(conn, "manager-pos-1", "manager", [
    "pos.sell", "pos.discount", "pos.discount_unlimited", "pos.refund", "pos.shift",
    "inventory.view", "inventory.adjust", "customers.view", "customers.manage",
    "accounts.view", "expenses.create", "reports.sales", "reports.profit",
  ]);
  if (has.has("role")) {
    await conn.query(
      `INSERT IGNORE INTO user_roles (user_id, role_id)
       SELECT u.id, r.id FROM users u JOIN roles r ON r.name = ? WHERE u.role = 'admin'`,
      [SUPER_ADMIN]
    );
    await conn.query("ALTER TABLE users DROP COLUMN role");
    console.log("Upgraded: old admins are now super_admin.");
  }
  console.log(`Database "${database}" is ready.`);
} finally {
  await conn.end();
}
