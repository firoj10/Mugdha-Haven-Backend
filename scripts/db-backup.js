// Saves the whole database to backups/<name>-<date>.sql (compressed with gzip).
//   npm run db:backup
// Restore:  gunzip < backups/file.sql.gz | mysql -h 127.0.0.1 -P 3307 -u root -p mugdha_haven
// Run it before every migration and every day (a scheduled task is enough).
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { config } from "../src/config.js";

const KEEP = Number(process.env.BACKUP_KEEP ?? 30); // newest files kept
const candidates = [
  process.env.MYSQLDUMP_PATH,
  "mysqldump",
  "C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqldump.exe",
].filter(Boolean);

const dir = new URL("../backups/", import.meta.url);
await mkdir(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
const file = new URL(`${config.db.database}-${stamp}.sql.gz`, dir);

function run(binary) {
  return new Promise((resolve, reject) => {
    // The password goes through the environment, never the command line.
    const child = spawn(
      binary,
      [
        "--protocol=TCP", `--host=${config.db.host}`, `--port=${config.db.port}`, `--user=${config.db.user}`,
        "--single-transaction", "--routines", "--triggers", "--set-gtid-purged=OFF", "--default-character-set=utf8mb4",
        config.db.database,
      ],
      { env: { ...process.env, MYSQL_PWD: config.db.password }, stdio: ["ignore", "pipe", "pipe"] }
    );
    let errors = "";
    child.stderr.on("data", (d) => (errors += d));
    child.on("error", reject);
    pipeline(child.stdout, createGzip(), createWriteStream(file)).then(() => {
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(errors.trim() || `exit ${code}`))));
      if (child.exitCode !== null) child.emit("close", child.exitCode);
    }, reject);
  });
}

let done = false;
let lastError;
for (const binary of candidates) {
  if (binary.includes("\\") && !existsSync(binary)) continue;
  try {
    await run(binary);
    done = true;
    break;
  } catch (err) {
    lastError = err;
    await rm(file, { force: true });
  }
}
if (!done) {
  console.error(`Backup failed: ${lastError?.message ?? "mysqldump not found (set MYSQLDUMP_PATH)"}`);
  process.exit(1);
}

const { size } = await stat(file);
console.log(`Backup saved: backups/${file.pathname.split("/").pop()} (${(size / 1024).toFixed(0)} KB)`);

// Keep the newest KEEP files, so the folder does not grow forever.
const old = (await readdir(dir)).filter((f) => f.endsWith(".sql.gz")).sort().reverse().slice(KEEP);
for (const f of old) await rm(new URL(f, dir));
if (old.length) console.log(`Removed ${old.length} old backup(s).`);
