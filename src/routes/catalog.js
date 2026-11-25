import { Router } from "express";
import { z } from "zod";
import { query } from "../db.js";
import { cached } from "../lib/cache.js";
import { HttpError, parse } from "../lib/http.js";
import { PRODUCT_SELECT, toProduct, toSearchTerms } from "../lib/products.js";

export const catalog = Router();

// Whitelist: ORDER BY cannot be parameterised, so user input never reaches it.
const SORTS = {
  default: "p.id ASC",
  newest: "p.id DESC",
  price_asc: "p.price ASC, p.id ASC",
  price_desc: "p.price DESC, p.id DESC",
  rating: "p.rating DESC, p.id DESC",
};

const flag = z.enum(["true", "false"]).transform((v) => v === "true");

const listSchema = z.object({
  category: z.string().max(100).optional(),
  brand: z.string().max(100).optional(),
  q: z.string().trim().max(100).optional(),
  featured: flag.optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  sort: z.enum(Object.keys(SORTS)).default("default"),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

async function listProducts(f) {
  const where = ["p.is_active = 1"];
  const params = [];
  const add = (sql, ...values) => {
    where.push(sql);
    params.push(...values);
  };

  // Filtering on the foreign key (not the joined name) lets MySQL use the
  // (category_id, is_active, price) index.
  if (f.category) add("p.category_id = (SELECT id FROM categories WHERE name = ?)", f.category);
  if (f.brand) add("p.brand_id = (SELECT id FROM brands WHERE name = ?)", f.brand);
  if (f.featured !== undefined) add("p.is_featured = ?", f.featured ? 1 : 0);
  if (f.minPrice !== undefined) add("p.price >= ?", f.minPrice);
  if (f.maxPrice !== undefined) add("p.price <= ?", f.maxPrice);
  if (f.q) {
    const terms = toSearchTerms(f.q);
    if (terms.empty) add("FALSE");
    if (terms.fulltext) add("MATCH(p.search_text) AGAINST (? IN BOOLEAN MODE)", terms.fulltext);
    for (const word of terms.short) add("p.search_text LIKE ?", `%${word}%`);
  }

  const whereSql = ` WHERE ${where.join(" AND ")}`;
  // LIMIT/OFFSET are validated integers; MySQL 8 rejects them as bound params.
  const page = ` LIMIT ${f.limit} OFFSET ${(f.page - 1) * f.limit}`;

  const [rows, [{ total }]] = await Promise.all([
    query(`${PRODUCT_SELECT}${whereSql} ORDER BY ${SORTS[f.sort]}${page}`, params),
    query(`SELECT COUNT(*) AS total FROM products p${whereSql}`, params),
  ]);

  return {
    data: rows.map(toProduct),
    meta: { page: f.page, limit: f.limit, total, totalPages: Math.ceil(total / f.limit) },
  };
}

catalog.get("/products", async (req, res) => {
  const filters = parse(listSchema, req.query);
  res.json(await cached(`products:${JSON.stringify(filters)}`, () => listProducts(filters)));
});

async function findBySlug(slug) {
  const [row] = await cached(`product:${slug}`, () =>
    query(`${PRODUCT_SELECT} WHERE p.slug = ? AND p.is_active = 1`, [slug])
  );
  if (!row) throw new HttpError(404, "Product not found");
  return row;
}

catalog.get("/products/:slug", async (req, res) => {
  res.json({ data: toProduct(await findBySlug(req.params.slug)) });
});

catalog.get("/products/:slug/related", async (req, res) => {
  const { limit } = parse(
    z.object({ limit: z.coerce.number().int().min(1).max(20).default(4) }),
    req.query
  );
  const { id } = await findBySlug(req.params.slug);
  const rows = await cached(`related:${id}:${limit}`, () =>
    query(
      `${PRODUCT_SELECT}
       JOIN products src ON src.category_id = p.category_id AND src.id = ?
       WHERE p.id <> src.id AND p.is_active = 1
       ORDER BY p.id LIMIT ${limit}`,
      [id]
    )
  );
  res.json({ data: rows.map(toProduct) });
});

// One grouped query per list, with product counts for the category tiles.
const grouped = (table, foreignKey) =>
  query(
    `SELECT t.name, COUNT(*) AS count, MIN(p.id) AS first_id
     FROM ${table} t
     JOIN products p ON p.${foreignKey} = t.id AND p.is_active = 1
     GROUP BY t.id, t.name
     ORDER BY first_id`
  ).then((rows) => rows.map(({ name, count }) => ({ name, count })));

catalog.get("/categories", async (_req, res) => {
  res.json({ data: await cached("categories", () => grouped("categories", "category_id")) });
});

catalog.get("/brands", async (_req, res) => {
  res.json({ data: await cached("brands", () => grouped("brands", "brand_id")) });
});
