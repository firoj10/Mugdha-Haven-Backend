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
  timezone: config.timeZone, // how JS Dates are read and written
  dateStrings: ["DATE"], // a calendar day stays "2026-12-02", never a shifted Date
});

// NOW() and CURDATE() must use the shop's time zone, or the daily totals land on
// the wrong day when the database server runs in another zone.
pool.pool.on("connection", (conn) => {
  conn.query(`SET time_zone = '${config.timeZone}'`);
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
