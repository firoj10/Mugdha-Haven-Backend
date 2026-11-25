// Creates the database and tables, upgrades an older version, and syncs the
// system permissions. Safe to run again.
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { config } from "../src/config.js";
import { SUPER_ADMIN, syncRbac } from "../src/lib/rbac.js";

const { database, connectionLimit, ...server } = config.db;
if (!/^\w+$/.test(database)) throw new Error("DB_NAME may only contain letters, numbers and _");

const conn = await mysql.createConnection({ ...server, multipleStatements: true });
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

  await syncRbac(conn);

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
