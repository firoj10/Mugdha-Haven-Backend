// Creates the super admin, or promotes an existing account and resets its
// password. This is the only way to get the first super admin, and the recovery
// path if one is locked out. Reads ADMIN_EMAIL / ADMIN_PASSWORD from .env so
// the password never lands in shell history.
import { pool, transaction } from "../src/db.js";
import { SUPER_ADMIN } from "../src/lib/rbac.js";
import { email, hashPassword, newPassword } from "../src/lib/validators.js";

const adminEmail = email.safeParse(process.env.ADMIN_EMAIL ?? "");
const password = newPassword.safeParse(process.env.ADMIN_PASSWORD ?? "");

if (!adminEmail.success || !password.success) {
  console.error("Set a valid ADMIN_EMAIL and a strong ADMIN_PASSWORD (10+ characters) in backend/.env");
  process.exit(1);
}

const passwordHash = await hashPassword(password.data);

await transaction(async (conn) => {
  const [result] = await conn.execute(
    `INSERT INTO users (name, email, password_hash) VALUES ('Admin', ?, ?) AS new
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(users.id), password_hash = new.password_hash,
       status = 'active', failed_logins = 0, locked_until = NULL`,
    [adminEmail.data, passwordHash]
  );
  await conn.execute(
    "INSERT IGNORE INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = ?",
    [result.insertId, SUPER_ADMIN]
  );
  await conn.execute("DELETE FROM sessions WHERE user_id = ?", [result.insertId]);
});

console.log(`Super admin ready: ${adminEmail.data}`);
await pool.end();
