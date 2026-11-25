import mysql from "mysql2/promise";
import { config } from "./config.js";

// One shared pool: opening a MySQL connection per request is the most common
// cause of a slow API.
export const pool = mysql.createPool({
  ...config.db,
  waitForConnections: true,
  maxIdle: config.db.connectionLimit,
  enableKeepAlive: true,
  charset: "utf8mb4",
  decimalNumbers: true, // DECIMAL -> number, as the frontend expects
});

// execute() = server-side prepared statement: parsed once per connection, and
// values are never spliced into the SQL string.
export async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

export async function transaction(work, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      // InnoDB asks the loser of a deadlock to simply try again.
      if (err.code !== "ER_LOCK_DEADLOCK" || attempt >= attempts) throw err;
    } finally {
      conn.release();
    }
  }
}
