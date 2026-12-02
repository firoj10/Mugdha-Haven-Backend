# Mugdha Haven API

Express 5 + MySQL 8. Needs Node 22+.

## Run

```bash
cd backend
npm install
cp .env.example .env     # set DB_PASSWORD
npm run db:setup         # creates/upgrades tables, syncs permissions
npm run db:seed          # loads the 21 starting products (safe to re-run)
npm run admin:create     # super admin; set ADMIN_EMAIL / ADMIN_PASSWORD first
npm run dev              # http://localhost:4000/api
```

Seeded products start with a placeholder stock of 50. Set real numbers with
`PATCH /api/admin/products/:id`.

## Tables

```
brands      1 ──< products >── 1  categories
users       1 ──< orders   1 ──< order_items >── 1 products
users       >──< products   (wishlists)
users       >──< roles >──< permissions
users       1 ──< sessions
audit_logs, newsletter_subscribers
```

## Sessions

Login sets an `HttpOnly`, `SameSite=Lax` cookie (in production: `Secure`, named
`__Host-mh_sid`). The database stores only a SHA-256 hash of it.

Frontend rules:

1. Send every request with `credentials: "include"`.
2. `register`, `login`, `me` and `password` return `csrfToken`. Send it as the
   `X-CSRF-Token` header on every POST, PUT, PATCH and DELETE while logged in
   (this includes orders and newsletter). Login and register do not need it.
3. Use the returned `permissions` array to show or hide admin menus. The API
   checks every request again, so this is only for the UI.
4. The frontend and API must be on the same site (for example
   `mugdhahaven.com` and `api.mugdhahaven.com`), or the cookie is not sent.

Protections: new token on each login; idle and absolute expiry; limit on
sessions per user; Origin check plus CSRF token; bcrypt (cost 12); rate limits;
account lock after repeated failures; password change, password reset and
disabling a user end their sessions.

Trade-off of account locking: someone who knows an email can lock that account
for a few minutes by guessing wrong. An admin can unlock it.

## Roles and permissions

- A user can have several roles; a role has several permissions. A user with no
  role is a customer.
- Roles are fully editable at runtime. Changes apply on the very next request,
  with no re-login.
- `super_admin` has every permission and cannot be edited or deleted.
  `manager` and `order_staff` are editable starter roles.
- System permissions are listed in `src/lib/rbac.js`; each is enforced by the
  API. Custom permissions can be created at runtime, but they only restrict
  something once code (frontend or a new route using `requirePermission`) checks
  them.

Anti-escalation rules:

- You can only grant permissions you hold yourself.
- You cannot edit a role, or manage a user, with permissions you do not have.
- Only a super admin can give the super admin role or manage a super admin.
- Nobody can change their own roles or status, so at least one super admin
  always remains (through the API).
- These changes run one at a time inside a locked transaction.

Every login, failed login and admin change is written to `audit_logs`.
If every super admin is locked out, run `npm run admin:create` on the server.

## Endpoints

"Login" means a session cookie. Other values in the Auth column are the
permission required.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/health` | | |
| GET | `/api/products` | | `category`, `brand`, `q`, `featured`, `minPrice`, `maxPrice`, `sort` (`default`, `newest`, `price_asc`, `price_desc`, `rating`), `page`, `limit` (max 100) |
| GET | `/api/products/:slug` | | |
| GET | `/api/products/:slug/related` | | `limit` |
| GET | `/api/categories`, `/api/brands` | | `{ name, count }` |
| POST | `/api/auth/register` | | `name`, `email`, `password` (10+) |
| POST | `/api/auth/login` | | `email`, `password` |
| GET | `/api/auth/me` | login | user, roles, permissions, csrfToken |
| PATCH | `/api/auth/me` | login | `name` |
| POST | `/api/auth/logout`, `/api/auth/logout-all` | login | |
| GET | `/api/auth/sessions` | login | your devices |
| DELETE | `/api/auth/sessions/:id` | login | sign one device out |
| PUT | `/api/auth/password` | login | `currentPassword`, `newPassword` |
| POST | `/api/orders` | optional | `customerName`, `phone`, `address`, `city`, `note?`, `items: [{ productId, qty }]` |
| POST | `/api/orders/track` | | `orderNo`, `phone` |
| GET | `/api/me/orders` | login | `page`, `limit` |
| GET | `/api/me/wishlist` | login | |
| PUT, DELETE | `/api/me/wishlist/:productId` | login | |
| POST | `/api/newsletter` | | `email` |
| GET | `/api/admin/stats` | any role | dashboard numbers, limited by permission |
| GET | `/api/admin/products` | `products.view` | includes hidden and stock |
| POST | `/api/admin/products` | `products.create` | `slug`, `name`, `brand`, `category`, `price`, `description_en`, `description_bn`, plus optional `compareAt`, `rating`, `featured`, `active`, `stock`, `image` |
| PATCH | `/api/admin/products/:id` | `products.update` | changing `active` also needs `products.delete` |
| DELETE | `/api/admin/products/:id` | `products.delete` | hides the product |
| GET | `/api/admin/orders` | `orders.view` | `status`, `page`, `limit` |
| PATCH | `/api/admin/orders/:orderNo` | `orders.view` + `orders.update_status` or `orders.cancel` | `status`: pending → confirmed → shipped → delivered, or cancelled (restores stock) |
| GET | `/api/admin/newsletter` | `newsletter.view` | |
| GET | `/api/admin/permissions` | `roles.view` | |
| POST | `/api/admin/permissions` | `permissions.manage` | `key` (`resource.action`), `description` |
| PATCH, DELETE | `/api/admin/permissions/:key` | `permissions.manage` | custom only |
| GET | `/api/admin/roles`, `/api/admin/roles/:id` | `roles.view` | |
| POST | `/api/admin/roles` | `roles.manage` | `name`, `description`, `permissions: [key]` |
| PATCH, DELETE | `/api/admin/roles/:id` | `roles.manage` | `permissions` replaces the whole list |
| GET | `/api/admin/users`, `/api/admin/users/:id` | `users.view` | `q` (name/email prefix), `staff`, `page`, `limit` |
| POST | `/api/admin/users` | `users.create` | `name`, `email`, `password`, `roleIds` (also needs `users.assign_roles`) |
| PUT | `/api/admin/users/:id/roles` | `users.assign_roles` | `roleIds` replaces all roles |
| PATCH | `/api/admin/users/:id` | `users.update` | `name`, `email`, `status` (`active`, `disabled`) |
| DELETE | `/api/admin/users/:id` | `users.delete` | orders are kept |
| POST | `/api/admin/users/:id/unlock` | `users.update` | |
| PUT | `/api/admin/users/:id/password` | `users.reset_password` | `password` |
| GET, DELETE | `/api/admin/users/:id/sessions` | `users.sessions` | |
| GET | `/api/admin/audit-logs` | `audit.view` | `action`, `actorId`, `page`, `limit` |
Lists return `{ data, meta }`, single items `{ data }`, errors `{ error, details? }`.
Products have the same shape as the frontend `Product` type, plus `inStock`.

## Why it is fast

- One shared connection pool and prepared statements.
- A product list is one JOIN plus one count; order lists load all items in one
  extra query. No N+1.
- Indexes match the queries (category + price, brand + price, featured, slug).
  Search uses one FULLTEXT index.
- Public catalog reads are cached in memory for `CACHE_TTL_SECONDS` and cleared
  on admin edits and orders. The cache is per process: with several instances,
  move it to Redis.
- Responses are gzip compressed.

## Orders

Prices always come from the database. Stock rows are locked inside a
transaction, so two buyers cannot both get the last item, and a failed order
changes nothing.

## Tests

The tests write data, so they only run against a database ending in `_test`.

```bash
# bash
export DB_NAME=mugdha_haven_test
npm run db:setup && npm run db:seed && npm test
```

```powershell
# PowerShell
$env:DB_NAME="mugdha_haven_test"
npm run db:setup; npm run db:seed; npm test
```

## Counter (POS), stock, customers and money

Full reasoning: `../docs/02-DATABASE.md`. Money is handled in whole paisa; every change
to stock or money writes a ledger row in the same transaction.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/api/pos/catalog` | `pos.sell` | the whole catalog, once (no cost price) |
| GET | `/api/pos/changes?since=` | `pos.sell` | only products changed since a time |
| GET | `/api/pos/lookup?code=` | `pos.sell` | barcode or SKU |
| GET | `/api/pos/payment-methods`, `/api/pos/expense-categories` | `pos.sell` | |
| GET | `/api/pos/shift` | `pos.sell` | your open shift and its running totals |
| POST | `/api/pos/shift/open`, `/api/pos/shift/close` | `pos.shift` | `openingCash` / `countedCash` |
| POST | `/api/pos/cash` | `pos.shift` (in, out) or `expenses.create` | `type`, `amount`, `note`, `categoryId?` |
| POST | `/api/pos/sales` | `pos.sell` | `idempotencyKey` (uuid), `items`, `payments`, `discount?`, `customerId?` |
| GET | `/api/pos/sales`, `/api/pos/sales/:orderNo` | `pos.sell` | own sales; all with `reports.sales` or `pos.refund` |
| POST | `/api/pos/sales/:orderNo/return` | `pos.refund` | `items`, `reason`, `method` |
| GET, POST, DELETE | `/api/pos/held` | `pos.sell` | bills set aside |
| GET | `/api/inventory/summary`, `/low`, `/movements` | `inventory.view` | |
| POST | `/api/inventory/adjust` | `inventory.adjust` | `productId`, `mode` (set, add, remove), `quantity`, `reason`, `note` |
| GET, POST, PATCH | `/api/customers`, `/api/customers/:id` | `customers.view` / `customers.manage` | `?q=` searches phone or name |
| GET | `/api/customers/:id/ledger` | `customers.view` | |
| POST | `/api/customers/:id/collect` | `customers.manage` | needs an open shift |
| GET | `/api/accounts`, `/api/accounts/:id/ledger` | `accounts.view` | |
| GET | `/api/reports/sales`, `/payments`, `/shifts` | `reports.sales` | `from`, `to`; cost and profit need `reports.profit` |

Long lists use keyset paging: pass `before=<next>` from the previous page.

## Scripts

`npm run db:setup` (create, migrate, sync permissions), `db:seed`, `admin:create`,
`db:backup`, `test`, `perf`. Migrations live in `db/migrations`; a file that has run
is never edited.

Set `STORE_TIME_ZONE` (default `+06:00`), `RETURN_DAYS` (7) and
`POS_MAX_DISCOUNT_PERCENT` (10) in `.env` if needed.
