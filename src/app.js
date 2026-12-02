import compression from "compression";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { config } from "./config.js";
import { query } from "./db.js";
import { HttpError } from "./lib/http.js";
import { checkOrigin, loadSession, requireAuth } from "./middleware/auth.js";
import { access } from "./routes/access.js";
import { admin } from "./routes/admin.js";
import { auth } from "./routes/auth.js";
import { catalog } from "./routes/catalog.js";
import { customers } from "./routes/customers.js";
import { accounts, reports } from "./routes/finance.js";
import { inventory } from "./routes/inventory.js";
import { pos } from "./routes/pos.js";
import { shop } from "./routes/shop.js";

export const app = express();

app.set("trust proxy", config.trustProxy);
app.use(helmet());
app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(compression());
app.use("/api", checkOrigin);
app.use(express.json({ limit: "50kb" }));

app.get("/api/health", async (_req, res) => {
  await query("SELECT 1");
  res.json({ ok: true });
});

// The public catalog comes first, so it never pays for a session lookup.
app.use("/api", catalog);
app.use("/api", loadSession);
app.use("/api/auth", auth);
app.use("/api/admin", requireAuth, admin, access);
app.use("/api/pos", requireAuth, pos);
app.use("/api/customers", requireAuth, customers);
app.use("/api/inventory", requireAuth, inventory);
app.use("/api/accounts", requireAuth, accounts);
app.use("/api/reports", requireAuth, reports);
app.use("/api", shop);

app.use((_req, res) => res.status(404).json({ error: "Not found" }));

// Express 5 forwards errors thrown in async handlers here.
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  // Errors from express.json(): bad JSON, body too large.
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: "Invalid request body" });
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});
