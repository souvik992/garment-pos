export interface Migration {
  version: number; name: string; sql: string;
  /** Table rebuilds: run with foreign keys off, then PRAGMA foreign_key_check must be clean before commit. */
  foreignKeysOff?: boolean;
}

// Conventions (as in quickPOS): ids are UUIDv7 TEXT, money is INTEGER paise, rates are basis points,
// times are epoch milliseconds UTC. Apparel stock is counted in whole pieces (INTEGER).
// Never edit an applied migration: add a new one. The checksum check refuses to start otherwise.
const V1 = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE outlet (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, gstin TEXT, state_code TEXT NOT NULL,
  address TEXT, phone TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE device (
  id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlet(id), name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'master' CHECK (kind IN ('master','counter')),
  series_prefix TEXT NOT NULL CHECK (length(series_prefix) BETWEEN 1 AND 2),
  created_at INTEGER NOT NULL
);
CREATE TABLE app_user (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, mobile TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier')),
  pin_hash TEXT NOT NULL, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER,
  active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX app_user_mobile ON app_user(mobile) WHERE mobile IS NOT NULL;

CREATE TABLE command_log (
  request_id TEXT PRIMARY KEY, command TEXT NOT NULL, actor_id TEXT,
  result_json TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_id TEXT, action TEXT NOT NULL,
  entity TEXT, entity_id TEXT, detail TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Catalogue: a style is what the customer sees ("Linen kurta"); a variant is one size in one colour, with its own
-- code, barcode, price and stock. Only the size and colour pairs the shop stocks become variants.
CREATE TABLE brand (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE category (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, hsn_code TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE size_set (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE size (
  id TEXT PRIMARY KEY, size_set_id TEXT NOT NULL REFERENCES size_set(id), label TEXT NOT NULL COLLATE NOCASE,
  sort_order INTEGER NOT NULL, UNIQUE (size_set_id, label)
);
CREATE TABLE colour (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  code TEXT NOT NULL UNIQUE CHECK (code GLOB '[A-Z0-9]*' AND length(code) BETWEEN 1 AND 6),
  hex TEXT CHECK (hex IS NULL OR hex GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
  created_at INTEGER NOT NULL
);
CREATE TABLE style (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE CHECK (code GLOB '[A-Z0-9]*' AND length(code) BETWEEN 1 AND 12),
  name TEXT NOT NULL, brand_id TEXT REFERENCES brand(id), category_id TEXT REFERENCES category(id),
  hsn_code TEXT, size_set_id TEXT NOT NULL REFERENCES size_set(id), season TEXT, fabric TEXT,
  gst_rule TEXT NOT NULL DEFAULT 'apparel_slab' CHECK (gst_rule IN ('apparel_slab','fixed')),
  fixed_rate_bp INTEGER CHECK (fixed_rate_bp IS NULL OR fixed_rate_bp BETWEEN 0 AND 10000),
  price_includes_tax INTEGER NOT NULL DEFAULT 1 CHECK (price_includes_tax IN (0,1)),
  mrp INTEGER NOT NULL CHECK (mrp >= 0), price INTEGER NOT NULL CHECK (price >= 0 AND price <= mrp),
  active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK (gst_rule = 'apparel_slab' OR fixed_rate_bp IS NOT NULL)
);
CREATE TABLE variant (
  id TEXT PRIMARY KEY, style_id TEXT NOT NULL REFERENCES style(id),
  colour_id TEXT NOT NULL REFERENCES colour(id), size_id TEXT NOT NULL REFERENCES size(id),
  sku TEXT NOT NULL UNIQUE, barcode TEXT NOT NULL UNIQUE,
  mrp INTEGER NOT NULL CHECK (mrp >= 0), price INTEGER NOT NULL CHECK (price >= 0 AND price <= mrp),
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (style_id, colour_id, size_id)
);
CREATE INDEX variant_style ON variant(style_id);
CREATE VIRTUAL TABLE style_fts USING fts5(style_id UNINDEXED, code, name);
CREATE TRIGGER style_fts_ai AFTER INSERT ON style BEGIN
  INSERT INTO style_fts(style_id, code, name) VALUES (new.id, new.code, new.name);
END;
CREATE TRIGGER style_fts_au AFTER UPDATE OF code, name ON style BEGIN
  DELETE FROM style_fts WHERE style_id = old.id;
  INSERT INTO style_fts(style_id, code, name) VALUES (new.id, new.code, new.name);
END;

-- Stock: an append-only ledger keyed by variant AND location from the first day, so a second store or a warehouse
-- needs no migration. On hand = the sum of the moves. Corrections are new moves, never edits.
CREATE TABLE location (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  kind TEXT NOT NULL DEFAULT 'store' CHECK (kind IN ('store','warehouse')),
  outlet_id TEXT REFERENCES outlet(id), created_at INTEGER NOT NULL
);
CREATE TABLE stock_move (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  variant_id TEXT NOT NULL REFERENCES variant(id), location_id TEXT NOT NULL REFERENCES location(id),
  qty INTEGER NOT NULL CHECK (qty <> 0),
  reason TEXT NOT NULL CHECK (reason IN ('opening','purchase','purchase_return','sale','sale_return','adjust','count','transfer_in','transfer_out')),
  ref_type TEXT, ref_id TEXT, unit_cost INTEGER CHECK (unit_cost IS NULL OR unit_cost >= 0),
  note TEXT, user_id TEXT REFERENCES app_user(id), created_at INTEGER NOT NULL
);
CREATE INDEX stock_move_variant ON stock_move(variant_id, location_id);
CREATE TRIGGER stock_move_no_update BEFORE UPDATE ON stock_move BEGIN SELECT RAISE(ABORT, 'stock_move is append-only'); END;
CREATE TRIGGER stock_move_no_delete BEFORE DELETE ON stock_move BEGIN SELECT RAISE(ABORT, 'stock_move is append-only'); END;
CREATE VIEW stock_on_hand AS
  SELECT variant_id, location_id, SUM(qty) AS qty FROM stock_move GROUP BY variant_id, location_id;

-- Starting size sets and colours: the shop can add its own. Fixed ids so later migrations can refer to them.
INSERT INTO size_set(id, name, created_at) VALUES
  ('ss-adult','Adult (S to XXL)',0), ('ss-adult-ext','Adult (XS to 4XL)',0), ('ss-waist','Waist (28 to 40)',0),
  ('ss-kids','Kids (by age)',0), ('ss-shoe-uk','Footwear (UK 5 to 11)',0), ('ss-free','Free size',0);
INSERT INTO size(id, size_set_id, label, sort_order) VALUES
  ('sz-a-s','ss-adult','S',1),('sz-a-m','ss-adult','M',2),('sz-a-l','ss-adult','L',3),('sz-a-xl','ss-adult','XL',4),('sz-a-xxl','ss-adult','XXL',5),
  ('sz-ae-xs','ss-adult-ext','XS',1),('sz-ae-s','ss-adult-ext','S',2),('sz-ae-m','ss-adult-ext','M',3),('sz-ae-l','ss-adult-ext','L',4),
  ('sz-ae-xl','ss-adult-ext','XL',5),('sz-ae-xxl','ss-adult-ext','XXL',6),('sz-ae-3xl','ss-adult-ext','3XL',7),('sz-ae-4xl','ss-adult-ext','4XL',8),
  ('sz-w-28','ss-waist','28',1),('sz-w-30','ss-waist','30',2),('sz-w-32','ss-waist','32',3),('sz-w-34','ss-waist','34',4),
  ('sz-w-36','ss-waist','36',5),('sz-w-38','ss-waist','38',6),('sz-w-40','ss-waist','40',7),
  ('sz-k-1','ss-kids','1-2Y',1),('sz-k-2','ss-kids','2-3Y',2),('sz-k-4','ss-kids','4-5Y',3),('sz-k-6','ss-kids','6-7Y',4),
  ('sz-k-8','ss-kids','8-9Y',5),('sz-k-10','ss-kids','10-11Y',6),('sz-k-12','ss-kids','12-13Y',7),
  ('sz-f-5','ss-shoe-uk','UK 5',1),('sz-f-6','ss-shoe-uk','UK 6',2),('sz-f-7','ss-shoe-uk','UK 7',3),('sz-f-8','ss-shoe-uk','UK 8',4),
  ('sz-f-9','ss-shoe-uk','UK 9',5),('sz-f-10','ss-shoe-uk','UK 10',6),('sz-f-11','ss-shoe-uk','UK 11',7),
  ('sz-free','ss-free','Free',1);
INSERT INTO colour(id, name, code, hex, created_at) VALUES
  ('c-black','Black','BLK','#1d1d1f',0),('c-white','White','WHT','#f6f4ee',0),('c-navy','Navy','NAV','#1f2d50',0),
  ('c-grey','Grey','GRY','#8a8f94',0),('c-red','Red','RED','#c3272b',0),('c-maroon','Maroon','MAR','#7a1630',0),
  ('c-blue','Blue','BLU','#2f6fb3',0),('c-sky','Sky blue','SKY','#9cc9e8',0),('c-green','Green','GRN','#2e7d4f',0),
  ('c-olive','Olive','OLV','#7d8450',0),('c-yellow','Yellow','YEL','#f3cf4a',0),('c-mustard','Mustard','MUS','#c99a1b',0),
  ('c-pink','Pink','PNK','#f2a7c3',0),('c-beige','Beige','BEG','#d8c3a0',0),('c-brown','Brown','BRN','#5b3a24',0),
  ('c-tan','Tan','TAN','#a86b3c',0),('c-teal','Teal','TEL','#127a7a',0),('c-indigo','Indigo','IND','#27355f',0);
INSERT INTO settings(key, value) VALUES ('barcode_next', '1');
`;

// Sign-ins survive a restart: only the SHA-256 of a token is kept, never the token.
const V2 = `
CREATE TABLE app_session (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_user(id),
  created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
);
CREATE INDEX app_session_user ON app_session(user_id);
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'apparel_base', sql: V1 },
  { version: 2, name: 'sessions', sql: V2 },
];

export const SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;
