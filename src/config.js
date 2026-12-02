import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Real environment variables win over .env, so hosts and tests can override.
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 4000),
  corsOrigins: (env.CORS_ORIGIN ?? "http://localhost:3000").split(",").map((s) => s.trim()),
  isProduction: env.NODE_ENV === "production",
  session: {
    idleMinutes: Number(env.SESSION_IDLE_MINUTES ?? 1440),
    maxDays: Number(env.SESSION_MAX_DAYS ?? 7),
    maxPerUser: Number(env.SESSION_MAX_PER_USER ?? 10),
  },
  lockout: {
    maxAttempts: Number(env.LOGIN_MAX_ATTEMPTS ?? 5),
    minutes: Number(env.LOGIN_LOCK_MINUTES ?? 15),
  },
  authRateLimit: Number(env.AUTH_RATE_LIMIT ?? 20),
  deliveryFee: Number(env.DELIVERY_FEE ?? 0),
  // Every connection uses this offset, so "today" means the same day everywhere.
  timeZone: env.STORE_TIME_ZONE ?? "+06:00",
  returnDays: Number(env.RETURN_DAYS ?? 7),
  // A cashier with pos.discount may give up to this much off a bill (percent).
  // More needs pos.discount_unlimited.
  maxDiscountPercent: Number(env.POS_MAX_DISCOUNT_PERCENT ?? 10),
  cacheTtlMs: Number(env.CACHE_TTL_SECONDS ?? 60) * 1000,
  // Set to the number of reverse proxies in front of the app (nginx = 1),
  // otherwise rate limiting sees every visitor as the proxy's IP.
  trustProxy: Number(env.TRUST_PROXY ?? 0),
  db: {
    host: env.DB_HOST ?? "127.0.0.1",
    port: Number(env.DB_PORT ?? 3306),
    user: env.DB_USER ?? "root",
    password: env.DB_PASSWORD ?? "",
    database: env.DB_NAME ?? "mugdha_haven",
    connectionLimit: Number(env.DB_POOL_SIZE ?? 10),
  },
};
