// One JOIN returns a product with its brand and category, so listing N products
// is always exactly one query (never N+1).
export const PRODUCT_SELECT = `
  SELECT p.id, p.slug, p.name, b.name AS brand, c.name AS category,
         p.price, p.compare_at, p.rating, p.is_featured, p.stock,
         p.description_en, p.description_bn, p.image
  FROM products p
  JOIN brands b     ON b.id = p.brand_id
  JOIN categories c ON c.id = p.category_id`;

// Same shape as the `Product` type in the Next.js frontend, plus `inStock`.
export function toProduct(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
    brand: row.brand,
    category: row.category,
    price: row.price,
    compareAt: row.compare_at ?? undefined,
    rating: row.rating,
    featured: Boolean(row.is_featured),
    inStock: row.stock > 0,
    description_en: row.description_en,
    description_bn: row.description_bn,
    image: row.image ?? undefined,
  };
}

export const searchText = ({ brand, name, category }) => `${brand} ${name} ${category}`;

// Turns user input into a safe boolean-mode query: every word must match as a
// prefix. Operators like + - * " are stripped by the split.
export function toSearchTerms(q) {
  const words = q.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return {
    // InnoDB does not index words shorter than 3 characters.
    fulltext: words.filter((w) => w.length >= 3).map((w) => `+${w}*`).join(" "),
    short: words.filter((w) => w.length < 3),
    empty: words.length === 0,
  };
}
