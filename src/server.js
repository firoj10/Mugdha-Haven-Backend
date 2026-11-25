import { app } from "./app.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { deleteExpiredSessions } from "./lib/session.js";

// Fail at startup, not on the first customer request.
await pool.query("SELECT 1");

const server = app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`Mugdha Haven API on http://localhost:${config.port}/api`);
});

const cleanup = () => deleteExpiredSessions().catch(console.error);
cleanup();
setInterval(cleanup, 60 * 60 * 1000).unref();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
