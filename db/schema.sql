-- Mugdha Haven schema (MySQL 8.0)
--
--   brands      1 ──< products >── 1  categories
--   users       1 ──< orders   1 ──< order_items >── 1 products
--   users       >──< products   (through wishlists)
--   users       >──< roles >──< permissions
--
-- Every index below exists for a specific query in src/. Money is whole-paisa
-- safe DECIMAL, never FLOAT.

CREATE TABLE IF NOT EXISTS brands (
  id    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name  VARCHAR(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_brands_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS categories (
  id    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name  VARCHAR(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_categories_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS products (
  id              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  slug            VARCHAR(160)  NOT NULL,
  name            VARCHAR(200)  NOT NULL,
  brand_id        INT UNSIGNED  NOT NULL,
  category_id     INT UNSIGNED  NOT NULL,
  price           DECIMAL(10,2) NOT NULL,
  compare_at      DECIMAL(10,2) NULL,
  rating          DECIMAL(2,1)  NOT NULL DEFAULT 0,
  is_featured     BOOLEAN       NOT NULL DEFAULT FALSE,
  is_active       BOOLEAN       NOT NULL DEFAULT TRUE,
  stock           INT UNSIGNED  NOT NULL DEFAULT 0,
  description_en  TEXT          NOT NULL,
  description_bn  TEXT          NOT NULL,
  image           VARCHAR(500)  NULL,
  -- "brand name category", written by the API. One FULLTEXT index on one table
  -- is far faster than OR-ing searches across three joined tables.
  search_text     VARCHAR(500)  NOT NULL,
  created_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_products_slug (slug),
  KEY idx_products_category (category_id, is_active, price),
  KEY idx_products_brand    (brand_id, is_active, price),
  KEY idx_products_featured (is_featured, is_active),
  KEY idx_products_price    (is_active, price),
  KEY idx_products_rating   (is_active, rating),
  FULLTEXT KEY ft_products_search (search_text),
  CONSTRAINT fk_products_brand    FOREIGN KEY (brand_id)    REFERENCES brands (id),
  CONSTRAINT fk_products_category FOREIGN KEY (category_id) REFERENCES categories (id),
  CONSTRAINT chk_products_price   CHECK (price >= 0),
  CONSTRAINT chk_products_rating  CHECK (rating BETWEEN 0 AND 5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS users (
  id             INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  name           VARCHAR(100)     NOT NULL,
  email          VARCHAR(190)     NOT NULL,
  password_hash  VARCHAR(100)     NOT NULL,
  status         ENUM('active','disabled') NOT NULL DEFAULT 'active',
  failed_logins  TINYINT UNSIGNED NOT NULL DEFAULT 0,
  locked_until   DATETIME         NULL,
  created_at     TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Dynamic RBAC:  users >──< roles >──< permissions
-- A user with no role is an ordinary customer.
CREATE TABLE IF NOT EXISTS roles (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name         VARCHAR(50)  NOT NULL,
  description  VARCHAR(255) NOT NULL DEFAULT '',
  is_system    BOOLEAN      NOT NULL DEFAULT FALSE,  -- cannot be edited or deleted
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_roles_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS permissions (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  perm_key     VARCHAR(80)  NOT NULL,                -- e.g. products.update
  description  VARCHAR(255) NOT NULL DEFAULT '',
  is_system    BOOLEAN      NOT NULL DEFAULT FALSE,  -- enforced by the API code
  PRIMARY KEY (id),
  UNIQUE KEY uq_permissions_key (perm_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id        INT UNSIGNED NOT NULL,
  permission_id  INT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  KEY idx_role_permissions_permission (permission_id),
  CONSTRAINT fk_rp_role       FOREIGN KEY (role_id)       REFERENCES roles (id) ON DELETE CASCADE,
  CONSTRAINT fk_rp_permission FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id  INT UNSIGNED NOT NULL,
  role_id  INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, role_id),
  KEY idx_user_roles_role (role_id),
  CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_ur_role FOREIGN KEY (role_id) REFERENCES roles (id)
) ENGINE=InnoDB;

-- Server-side sessions. Only the SHA-256 of the cookie token is stored, so a
-- leaked database cannot be used to log in.
CREATE TABLE IF NOT EXISTS sessions (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  token_hash    BINARY(32)      NOT NULL,
  user_id       INT UNSIGNED    NOT NULL,
  ip            VARCHAR(45)     NOT NULL,
  user_agent    VARCHAR(255)    NOT NULL DEFAULT '',
  created_at    DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at  DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at    DATETIME        NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_sessions_token (token_hash),
  KEY idx_sessions_user (user_id),
  KEY idx_sessions_expires (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_id     INT UNSIGNED    NULL,
  actor_email  VARCHAR(190)    NULL,  -- kept even if the account is deleted
  action       VARCHAR(60)     NOT NULL,
  target_type  VARCHAR(30)     NULL,
  target_id    VARCHAR(80)     NULL,
  details      JSON            NULL,
  ip           VARCHAR(45)     NOT NULL,
  created_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_audit_actor (actor_id),
  KEY idx_audit_action (action),
  CONSTRAINT fk_audit_actor FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS orders (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_no       VARCHAR(20)     NOT NULL,
  user_id        INT UNSIGNED    NULL,          -- NULL = guest checkout
  customer_name  VARCHAR(100)    NOT NULL,
  phone          VARCHAR(20)     NOT NULL,
  address        VARCHAR(500)    NOT NULL,
  city           VARCHAR(100)    NOT NULL,
  note           VARCHAR(500)    NULL,
  status         ENUM('pending','confirmed','shipped','delivered','cancelled') NOT NULL DEFAULT 'pending',
  subtotal       DECIMAL(12,2)   NOT NULL,
  delivery_fee   DECIMAL(10,2)   NOT NULL DEFAULT 0,
  total          DECIMAL(12,2)   NOT NULL,
  created_at     TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_orders_order_no (order_no),
  KEY idx_orders_user   (user_id),
  KEY idx_orders_status (status),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS order_items (
  order_id      BIGINT UNSIGNED NOT NULL,
  product_id    INT UNSIGNED    NOT NULL,
  -- Name and price are copied at purchase time, so later product edits never
  -- rewrite order history.
  product_name  VARCHAR(200)    NOT NULL,
  unit_price    DECIMAL(10,2)   NOT NULL,
  qty           INT UNSIGNED    NOT NULL,
  PRIMARY KEY (order_id, product_id),
  KEY idx_order_items_product (product_id),
  CONSTRAINT fk_items_order   FOREIGN KEY (order_id)   REFERENCES orders (id) ON DELETE CASCADE,
  CONSTRAINT fk_items_product FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT chk_items_qty    CHECK (qty > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS wishlists (
  user_id     INT UNSIGNED NOT NULL,
  product_id  INT UNSIGNED NOT NULL,
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, product_id),
  KEY idx_wishlists_product (product_id),
  CONSTRAINT fk_wishlists_user    FOREIGN KEY (user_id)    REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_wishlists_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  email       VARCHAR(190) NOT NULL,
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_newsletter_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
