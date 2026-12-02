// Loads the starting catalog. Products that already exist (same slug) are left
// untouched, so running it again never overwrites admin edits or stock.
import { readFile } from "node:fs/promises";
import { pool, transaction } from "../src/db.js";
import { searchText } from "../src/lib/products.js";

const products = JSON.parse(await readFile(new URL("../db/seed-data.json", import.meta.url), "utf8"));
// Placeholder opening stock: set the real numbers through the admin API.
const INITIAL_STOCK = 50;

async function idsByName(conn, table, names) {
  const unique = [...new Set(names)];
  await conn.query(`INSERT IGNORE INTO ${table} (name) VALUES ?`, [unique.map((n) => [n])]);
  const [rows] = await conn.query(`SELECT id, name FROM ${table} WHERE name IN (?)`, [unique]);
  return new Map(rows.map((r) => [r.name, r.id]));
}

const added = await transaction(async (conn) => {
  const brands = await idsByName(conn, "brands", products.map((p) => p.brand));
  const categories = await idsByName(conn, "categories", products.map((p) => p.category));
  const [existing] = await conn.query("SELECT slug FROM products");
  const slugs = new Set(existing.map((r) => r.slug));
  const fresh = products.filter((p) => !slugs.has(p.slug));
  if (!fresh.length) return 0;

  await conn.query(
    `INSERT INTO products
       (id, slug, sku, name, brand_id, category_id, price, compare_at, rating, is_featured,
        stock, description_en, description_bn, image, search_text)
     VALUES ?`,
    [
      fresh.map((p) => [
        // Keep the mock ids, so carts and wishlists saved in browsers still match.
        Number(p.id),
        p.slug,
        `MH-${String(p.id).padStart(5, "0")}`,
        p.name,
        brands.get(p.brand),
        categories.get(p.category),
        p.price,
        p.compareAt ?? null,
        p.rating,
        p.featured ? 1 : 0,
        INITIAL_STOCK,
        p.description_en,
        p.description_bn,
        p.image ?? null,
        searchText(p),
      ]),
    ]
  );
  // The opening stock goes into the stock ledger, so ledger and stock always agree.
  await conn.query(
    `INSERT INTO stock_movements (product_id, qty_change, balance_after, reason, ref_type, note)
     VALUES ?`,
    [fresh.map((p) => [Number(p.id), INITIAL_STOCK, INITIAL_STOCK, "opening", "system", "Opening balance"])]
  );
  return fresh.length;
});

console.log(`Added ${added} product(s).`);
await pool.end();
