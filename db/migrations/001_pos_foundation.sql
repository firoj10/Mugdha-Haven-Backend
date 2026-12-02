-- 001: POS, stock ledger, money ledger, customers, shifts, summaries.
-- See docs/02-DATABASE.md for the reasoning behind every table and index.
-- Once applied this file is never edited: changes go into a new migration.

CREATE TABLE stores (
  id    TINYINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name  VARCHAR(100)     NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO stores (id, name) VALUES (1, 'Main store');

/* ---------------------------------------------------------------- products */

ALTER TABLE products
  ADD COLUMN sku           VARCHAR(40)   NULL AFTER slug,
  ADD COLUMN cost_price    DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER compare_at,
  ADD COLUMN reorder_level INT UNSIGNED  NOT NULL DEFAULT 5 AFTER stock;

-- stock - reorder_level, indexed: "low stock" becomes a range scan, because
-- MySQL cannot index a comparison between two columns.
ALTER TABLE products
  ADD COLUMN stock_gap INT AS (CAST(stock AS SIGNED) - CAST(reorder_level AS SIGNED)) STORED,
  ADD UNIQUE KEY uq_products_sku (sku),
  ADD KEY idx_products_low (is_active, stock_gap),
  ADD KEY idx_products_updated (updated_at);

UPDATE products SET sku = CONCAT('MH-', LPAD(id, 5, '0')) WHERE sku IS NULL;

CREATE TABLE product_barcodes (
  barcode     VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  product_id  INT UNSIGNED NOT NULL,
  PRIMARY KEY (barcode),
  KEY idx_barcodes_product (product_id),
  CONSTRAINT fk_barcodes_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB;

/* ------------------------------------------------------- customers & shifts */

CREATE TABLE customers (
  id            INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  phone         VARCHAR(20)   NOT NULL,
  name          VARCHAR(100)  NOT NULL,
  user_id       INT UNSIGNED  NULL,
  due_balance   DECIMAL(12,2) NOT NULL DEFAULT 0,   -- cached; customer_ledger is the truth
  credit_limit  DECIMAL(12,2) NOT NULL DEFAULT 0,   -- 0 = no credit sales
  created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_customers_phone (phone),
  KEY idx_customers_name (name),
  KEY idx_customers_due (due_balance),
  CONSTRAINT fk_customers_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_customers_due CHECK (due_balance >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE customer_ledger (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id  INT UNSIGNED    NOT NULL,
  entry_type   ENUM('sale_due','payment','return_credit','adjustment') NOT NULL,
  amount       DECIMAL(12,2)   NOT NULL,            -- + raises the due, - lowers it
  balance_after DECIMAL(12,2)  NOT NULL,
  order_id     BIGINT UNSIGNED NULL,
  note         VARCHAR(255)    NULL,
  created_by   INT UNSIGNED    NULL,
  created_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_cl_customer (customer_id, id),
  CONSTRAINT fk_cl_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
) ENGINE=InnoDB;

CREATE TABLE registers (
  id        INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  store_id  TINYINT UNSIGNED NOT NULL DEFAULT 1,
  name      VARCHAR(50)      NOT NULL,
  is_active BOOLEAN          NOT NULL DEFAULT TRUE,
  PRIMARY KEY (id),
  UNIQUE KEY uq_registers_name (store_id, name),
  CONSTRAINT fk_registers_store FOREIGN KEY (store_id) REFERENCES stores (id)
) ENGINE=InnoDB;

INSERT INTO registers (id, store_id, name) VALUES (1, 1, 'Counter 1');

CREATE TABLE shifts (
  id            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  register_id   INT UNSIGNED     NOT NULL,
  store_id      TINYINT UNSIGNED NOT NULL DEFAULT 1,
  cashier_id    INT UNSIGNED     NOT NULL,
  opened_at     DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at     DATETIME         NULL,
  opening_cash  DECIMAL(12,2)    NOT NULL DEFAULT 0,
  expected_cash DECIMAL(12,2)    NULL,
  counted_cash  DECIMAL(12,2)    NULL,
  difference    DECIMAL(12,2)    NULL,
  note          VARCHAR(255)     NULL,
  -- The database itself guarantees one open shift per counter and per cashier:
  -- these are NULL once the shift closes, and UNIQUE ignores NULLs.
  open_register INT UNSIGNED AS (IF(closed_at IS NULL, register_id, NULL)) STORED,
  open_cashier  INT UNSIGNED AS (IF(closed_at IS NULL, cashier_id, NULL)) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_shifts_open_register (open_register),
  UNIQUE KEY uq_shifts_open_cashier (open_cashier),
  KEY idx_shifts_cashier (cashier_id, id),
  CONSTRAINT fk_shifts_register FOREIGN KEY (register_id) REFERENCES registers (id),
  CONSTRAINT fk_shifts_cashier  FOREIGN KEY (cashier_id)  REFERENCES users (id)
) ENGINE=InnoDB;

/* ------------------------------------------------------ accounts & payments */

CREATE TABLE accounts (
  id        INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  store_id  TINYINT UNSIGNED NOT NULL DEFAULT 1,
  code      VARCHAR(20)      NOT NULL,
  name      VARCHAR(60)      NOT NULL,
  kind      ENUM('cash','mobile','bank') NOT NULL,
  balance   DECIMAL(14,2)    NOT NULL DEFAULT 0,    -- cached; money_ledger is the truth
  is_active BOOLEAN          NOT NULL DEFAULT TRUE,
  PRIMARY KEY (id),
  UNIQUE KEY uq_accounts_code (store_id, code),
  CONSTRAINT fk_accounts_store FOREIGN KEY (store_id) REFERENCES stores (id)
) ENGINE=InnoDB;

INSERT INTO accounts (id, code, name, kind) VALUES
  (1, 'cash',  'Cash drawer', 'cash'),
  (2, 'bkash', 'bKash',       'mobile'),
  (3, 'nagad', 'Nagad',       'mobile'),
  (4, 'bank',  'Bank',        'bank');

CREATE TABLE payment_methods (
  code         VARCHAR(20) NOT NULL,
  name         VARCHAR(40) NOT NULL,
  account_id   INT UNSIGNED NULL,                   -- NULL = on credit (no money moves)
  kind         ENUM('cash','mobile','card','bank','credit') NOT NULL,
  requires_ref BOOLEAN     NOT NULL DEFAULT FALSE,  -- mobile and card need a transaction id
  sort_order   TINYINT UNSIGNED NOT NULL DEFAULT 0,
  is_active    BOOLEAN     NOT NULL DEFAULT TRUE,
  PRIMARY KEY (code),
  CONSTRAINT fk_pm_account FOREIGN KEY (account_id) REFERENCES accounts (id)
) ENGINE=InnoDB;

INSERT INTO payment_methods (code, name, account_id, kind, requires_ref, sort_order) VALUES
  ('cash',  'Cash',  1, 'cash',   FALSE, 1),
  ('bkash', 'bKash', 2, 'mobile', TRUE,  2),
  ('nagad', 'Nagad', 3, 'mobile', TRUE,  3),
  ('card',  'Card',  4, 'card',   TRUE,  4);

CREATE TABLE money_ledger (
  id          BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  store_id    TINYINT UNSIGNED NOT NULL DEFAULT 1,
  account_id  INT UNSIGNED     NOT NULL,
  amount      DECIMAL(14,2)    NOT NULL,            -- + money in, - money out
  source_type ENUM('sale','refund','due_collection','opening','cash_in','cash_out','expense','shift_adjust') NOT NULL,
  source_id   BIGINT UNSIGNED  NULL,
  shift_id    BIGINT UNSIGNED  NULL,
  note        VARCHAR(255)     NULL,
  created_by  INT UNSIGNED     NULL,
  occurred_at DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ml_account (account_id, id),
  KEY idx_ml_shift (shift_id),
  KEY idx_ml_day (store_id, occurred_at, id),
  KEY idx_ml_source (source_type, source_id),
  CONSTRAINT fk_ml_account FOREIGN KEY (account_id) REFERENCES accounts (id),
  CONSTRAINT chk_ml_amount CHECK (amount <> 0)
) ENGINE=InnoDB;

/* ------------------------------------------------------------------- sales */

ALTER TABLE orders
  MODIFY phone   VARCHAR(20)  NULL,
  MODIFY address VARCHAR(500) NULL,
  MODIFY city    VARCHAR(100) NULL,
  MODIFY status  ENUM('pending','confirmed','shipped','delivered','cancelled','completed') NOT NULL DEFAULT 'pending',
  ADD COLUMN channel         ENUM('online','pos') NOT NULL DEFAULT 'online' AFTER order_no,
  ADD COLUMN store_id        TINYINT UNSIGNED NOT NULL DEFAULT 1 AFTER channel,
  ADD COLUMN cashier_id      INT UNSIGNED     NULL AFTER store_id,
  ADD COLUMN shift_id        BIGINT UNSIGNED  NULL AFTER cashier_id,
  ADD COLUMN customer_id     INT UNSIGNED     NULL AFTER shift_id,
  ADD COLUMN idempotency_key CHAR(36)         NULL AFTER customer_id,
  ADD COLUMN discount_total  DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD COLUMN paid_total      DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD COLUMN due_total       DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD COLUMN due_reduced     DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD COLUMN change_total    DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD COLUMN returned_total  DECIMAL(12,2)    NOT NULL DEFAULT 0,
  ADD UNIQUE KEY uq_orders_idem (idempotency_key),
  ADD KEY idx_orders_channel (channel, id),
  ADD KEY idx_orders_store_day (store_id, created_at),
  ADD KEY idx_orders_shift (shift_id),
  ADD KEY idx_orders_customer (customer_id, id),
  ADD KEY idx_orders_cashier (cashier_id, id),
  DROP KEY idx_orders_status,
  ADD KEY idx_orders_status (status, id),
  ADD CONSTRAINT fk_orders_store    FOREIGN KEY (store_id)    REFERENCES stores (id),
  ADD CONSTRAINT fk_orders_cashier  FOREIGN KEY (cashier_id)  REFERENCES users (id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_orders_shift    FOREIGN KEY (shift_id)    REFERENCES shifts (id),
  ADD CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id);

ALTER TABLE order_items
  ADD COLUMN cost_price   DECIMAL(10,2) NOT NULL DEFAULT 0,   -- cost at the time of sale
  ADD COLUMN discount     DECIMAL(10,2) NOT NULL DEFAULT 0,   -- line discount + share of the bill discount
  ADD COLUMN returned_qty INT UNSIGNED  NOT NULL DEFAULT 0,
  ADD CONSTRAINT chk_items_returned CHECK (returned_qty <= qty);

CREATE TABLE payments (
  id          BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  kind        ENUM('sale','refund','due_collection') NOT NULL,
  order_id    BIGINT UNSIGNED  NULL,
  customer_id INT UNSIGNED     NULL,
  method_code VARCHAR(20)      NOT NULL,
  account_id  INT UNSIGNED     NOT NULL,
  amount      DECIMAL(12,2)    NOT NULL,              -- refunds are negative
  reference   VARCHAR(60)      NULL,                  -- bKash, Nagad or card transaction id
  shift_id    BIGINT UNSIGNED  NULL,
  store_id    TINYINT UNSIGNED NOT NULL DEFAULT 1,
  created_by  INT UNSIGNED     NULL,
  created_at  TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_payments_order (order_id),
  KEY idx_payments_method_day (method_code, created_at),
  KEY idx_payments_shift (shift_id, method_code),
  CONSTRAINT fk_payments_order  FOREIGN KEY (order_id)    REFERENCES orders (id),
  CONSTRAINT fk_payments_method FOREIGN KEY (method_code) REFERENCES payment_methods (code),
  CONSTRAINT fk_payments_account FOREIGN KEY (account_id) REFERENCES accounts (id),
  CONSTRAINT chk_payments_amount CHECK (amount <> 0)
) ENGINE=InnoDB;

CREATE TABLE sale_returns (
  id            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  return_no     VARCHAR(20)      NOT NULL,
  order_id      BIGINT UNSIGNED  NOT NULL,
  store_id      TINYINT UNSIGNED NOT NULL DEFAULT 1,
  shift_id      BIGINT UNSIGNED  NULL,
  refund_total  DECIMAL(12,2)    NOT NULL,            -- value of the returned goods
  due_reduced   DECIMAL(12,2)    NOT NULL DEFAULT 0,  -- part taken off the customer's due
  paid_out      DECIMAL(12,2)    NOT NULL DEFAULT 0,  -- part paid back in money
  method_code   VARCHAR(20)      NULL,
  reason        VARCHAR(255)     NULL,
  created_by    INT UNSIGNED     NULL,
  created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_returns_no (return_no),
  KEY idx_returns_order (order_id),
  CONSTRAINT fk_returns_order FOREIGN KEY (order_id) REFERENCES orders (id)
) ENGINE=InnoDB;

CREATE TABLE sale_return_items (
  return_id   BIGINT UNSIGNED NOT NULL,
  product_id  INT UNSIGNED    NOT NULL,
  qty         INT UNSIGNED    NOT NULL,
  refund      DECIMAL(12,2)   NOT NULL,
  restock     BOOLEAN         NOT NULL DEFAULT TRUE,  -- FALSE = damaged, not put back on the shelf
  PRIMARY KEY (return_id, product_id),
  CONSTRAINT fk_ri_return  FOREIGN KEY (return_id)  REFERENCES sale_returns (id) ON DELETE CASCADE,
  CONSTRAINT fk_ri_product FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB;

/* ---------------------------------------------------------------- stock log */

CREATE TABLE stock_movements (
  id            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  product_id    INT UNSIGNED     NOT NULL,
  store_id      TINYINT UNSIGNED NOT NULL DEFAULT 1,
  qty_change    INT              NOT NULL,            -- + in, - out
  balance_after INT UNSIGNED     NOT NULL,
  reason        ENUM('opening','sale','online_sale','return','cancel','adjustment','damage','stock_take','purchase') NOT NULL,
  ref_type      VARCHAR(20)      NULL,
  ref_id        BIGINT UNSIGNED  NULL,
  note          VARCHAR(255)     NULL,
  created_by    INT UNSIGNED     NULL,
  created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_sm_product (product_id, id),
  KEY idx_sm_ref (ref_type, ref_id),
  KEY idx_sm_day (created_at),
  CONSTRAINT fk_sm_product FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT chk_sm_change CHECK (qty_change <> 0)
) ENGINE=InnoDB;

-- Existing stock becomes the opening balance, so the ledger adds up from day one.
INSERT INTO stock_movements (product_id, qty_change, balance_after, reason, ref_type, note)
SELECT id, stock, stock, 'opening', 'system', 'Opening balance' FROM products WHERE stock > 0;

/* ------------------------------------------------------------ small tables */

CREATE TABLE expense_categories (
  id    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name  VARCHAR(60)  NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_expense_categories_name (name)
) ENGINE=InnoDB;

INSERT INTO expense_categories (name) VALUES
  ('Rent'), ('Utilities'), ('Transport'), ('Packaging'), ('Marketing'),
  ('Repairs'), ('Salary'), ('Supplies'), ('Miscellaneous');

CREATE TABLE expenses (
  id           BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  category_id  INT UNSIGNED     NOT NULL,
  amount       DECIMAL(12,2)    NOT NULL,
  account_id   INT UNSIGNED     NOT NULL,
  shift_id     BIGINT UNSIGNED  NULL,
  store_id     TINYINT UNSIGNED NOT NULL DEFAULT 1,
  payee        VARCHAR(100)     NULL,
  note         VARCHAR(255)     NULL,
  expense_date DATE             NOT NULL,
  created_by   INT UNSIGNED     NULL,
  created_at   TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_expenses_date (expense_date),
  KEY idx_expenses_category (category_id, expense_date),
  CONSTRAINT fk_expenses_category FOREIGN KEY (category_id) REFERENCES expense_categories (id),
  CONSTRAINT fk_expenses_account  FOREIGN KEY (account_id)  REFERENCES accounts (id),
  CONSTRAINT chk_expenses_amount  CHECK (amount > 0)
) ENGINE=InnoDB;

CREATE TABLE held_sales (
  id         BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  store_id   TINYINT UNSIGNED NOT NULL DEFAULT 1,
  cashier_id INT UNSIGNED     NOT NULL,
  label      VARCHAR(60)      NOT NULL,
  payload    JSON             NOT NULL,
  created_at TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_held_cashier (store_id, cashier_id),
  CONSTRAINT fk_held_cashier FOREIGN KEY (cashier_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE number_counters (
  kind         VARCHAR(10)  NOT NULL,
  counter_date DATE         NOT NULL,
  last_no      INT UNSIGNED NOT NULL,
  PRIMARY KEY (kind, counter_date)
) ENGINE=InnoDB;

/* -------------------------------------------------------- summary tables */
-- Written inside the same transaction as the sale, so reports never scan orders.

CREATE TABLE daily_sales (
  sale_date    DATE             NOT NULL,
  store_id     TINYINT UNSIGNED NOT NULL DEFAULT 1,
  channel      ENUM('online','pos') NOT NULL,
  orders       INT              NOT NULL DEFAULT 0,
  items_qty    INT              NOT NULL DEFAULT 0,
  gross        DECIMAL(14,2)    NOT NULL DEFAULT 0,   -- before discounts
  discount     DECIMAL(14,2)    NOT NULL DEFAULT 0,
  delivery     DECIMAL(14,2)    NOT NULL DEFAULT 0,
  net          DECIMAL(14,2)    NOT NULL DEFAULT 0,   -- what customers were charged
  cost         DECIMAL(14,2)    NOT NULL DEFAULT 0,   -- cost of the goods sold
  refunds      DECIMAL(14,2)    NOT NULL DEFAULT 0,
  refund_count INT              NOT NULL DEFAULT 0,
  PRIMARY KEY (sale_date, store_id, channel)
) ENGINE=InnoDB;

CREATE TABLE daily_payments (
  pay_date    DATE             NOT NULL,
  store_id    TINYINT UNSIGNED NOT NULL DEFAULT 1,
  method_code VARCHAR(20)      NOT NULL,
  received    DECIMAL(14,2)    NOT NULL DEFAULT 0,
  refunded    DECIMAL(14,2)    NOT NULL DEFAULT 0,
  PRIMARY KEY (pay_date, store_id, method_code)
) ENGINE=InnoDB;

-- Online orders placed before this migration count in the summary too.
INSERT INTO daily_sales (sale_date, store_id, channel, orders, items_qty, gross, discount, delivery, net, cost)
SELECT DATE(o.created_at), 1, 'online', COUNT(*), SUM(q.qty), SUM(o.subtotal), 0, SUM(o.delivery_fee), SUM(o.total), 0
FROM orders o
JOIN (SELECT order_id, SUM(qty) AS qty FROM order_items GROUP BY order_id) q ON q.order_id = o.id
WHERE o.status <> 'cancelled'
GROUP BY DATE(o.created_at);
