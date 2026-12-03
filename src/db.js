'use strict';
/**
 * Acceso a la base de datos (SQLite).
 *
 * La capa de datos (store.js) sólo usa exec / prepare().run/get/all, de modo que
 * funciona igual con better-sqlite3 (app real) y con node:sqlite (tests).
 */
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL,          -- PVP con IVA incluido
  vat_rate INTEGER NOT NULL DEFAULT 10,  -- % de IVA
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  nif TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  zip TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS closures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  closed_at TEXT NOT NULL,
  sales_count INTEGER NOT NULL,
  voided_count INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  cash_cents INTEGER NOT NULL,
  card_cents INTEGER NOT NULL,
  opening_float_cents INTEGER NOT NULL DEFAULT 0,
  expected_cash_cents INTEGER NOT NULL,
  counted_cash_cents INTEGER NOT NULL,
  difference_cents INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_number INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  base_cents INTEGER NOT NULL,
  vat_cents INTEGER NOT NULL,
  cash_given_cents INTEGER,
  change_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'ok',      -- ok | anulada
  void_reason TEXT NOT NULL DEFAULT '',
  closure_id INTEGER REFERENCES closures(id),
  customer_id INTEGER REFERENCES customers(id),
  -- Factura (se rellena sólo si el ticket se factura a un cliente)
  invoice_number TEXT,
  invoice_seq INTEGER,
  invoice_issued_at TEXT,
  invoice_customer TEXT,                  -- copia (JSON) de los datos del cliente en el momento de facturar
  invoice_prev_hash TEXT,
  invoice_hash TEXT,
  table_name TEXT NOT NULL DEFAULT ''     -- mesa de la que viene la venta (vacío = venta directa)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sales_invoice_number ON sales(invoice_number) WHERE invoice_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS ix_sales_closure ON sales(closure_id);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  product_id INTEGER,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  vat_rate INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_items_sale ON sale_items(sale_id);

-- Plano de mesas (veladores y banquitos) y cuentas abiertas. Todo vive en la base de datos:
-- una cuenta abierta sobrevive a un corte de luz o a un reinicio del programa.
CREATE TABLE IF NOT EXISTS dining_tables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                     -- velador | banco
  name TEXT NOT NULL,
  x REAL NOT NULL,                        -- posición en el plano (% del ancho)
  y REAL NOT NULL,                        -- posición en el plano (% del alto)
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS table_items (
  table_id INTEGER NOT NULL REFERENCES dining_tables(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL,
  PRIMARY KEY (table_id, product_id)
);
`;

const DEFAULT_SETTINGS = {
  commercial_name: 'Comidacasera',
  business_name: 'ALIMENTACION VICEMAN S.L.',
  nif: '',
  address: '',
  zip: '',
  city: '',
  phone: '',
  email: '',
  ticket_footer: '¡Gracias por su visita!\nComida casera para cada momento',
  ticket_printer: '',
  invoice_printer: '',
  ticket_width_mm: '80',
  auto_print_ticket: '1',
  default_float_cents: '0',
  fullscreen_start: '1',
  backup_extra_dir: '',   // carpeta extra (pendrive / OneDrive) donde copiar también las copias de seguridad
};

/** Productos de ejemplo (editables desde la pantalla "Productos"). */
const SEED = [
  { cat: 'Comidas', icon: '🍗', items: [
    ['Pollo asado entero', 1000, 10], ['Medio pollo asado', 550, 10], ['Cuarto de pollo', 300, 10],
    ['Patatas fritas (ración)', 300, 10], ['Patatas panadera', 350, 10], ['Croquetas (ración)', 600, 10],
    ['Ensaladilla rusa', 450, 10], ['Arroz', 400, 10],
  ] },
  { cat: 'Aliños', icon: '🥫', items: [
    ['Alioli', 100, 10], ['Salsa barbacoa', 100, 10], ['Jugo del pollo', 100, 10], ['Salsa picante', 100, 10],
  ] },
  { cat: 'Bebidas', icon: '🥤', items: [
    ['Agua 50cl', 100, 10], ['Coca-Cola', 200, 10], ['Fanta', 200, 10], ['Cerveza', 220, 21], ['Vino (botella)', 800, 21],
  ] },
  { cat: 'Postres', icon: '🍮', items: [
    ['Flan casero', 250, 10], ['Tarta de queso', 350, 10], ['Natillas', 250, 10],
  ] },
];

/**
 * Plano por defecto, en forma de L (la esquina del local): brazo largo arriba, junto a la fachada,
 * y brazo corto bajando por la derecha. 4 veladores + 4 banquitos en el brazo largo y 3 veladores en el corto.
 * Se puede recolocar todo desde Mesas → «Editar plano».
 */
const DEFAULT_TABLES = [
  ...[[13, 28], [36, 28], [59, 28], [82, 28], [73, 68], [91, 68], [82, 89]]
    .map(([x, y], i) => ({ kind: 'velador', name: `Velador ${i + 1}`, x, y })),
  ...[[13, 12], [36, 12], [59, 12], [82, 12]]
    .map(([x, y], i) => ({ kind: 'banco', name: `Banco ${i + 1}`, x, y })),
];

function seedTables(db) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM dining_tables').get().n;
  if (n > 0) return;
  const add = db.prepare('INSERT INTO dining_tables (kind, name, x, y, sort) VALUES (?, ?, ?, ?, ?)');
  DEFAULT_TABLES.forEach((t, i) => add.run(t.kind, t.name, t.x, t.y, i));
}

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const Database = require('better-sqlite3');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');   // cada venta llega al disco antes de confirmarse (aguanta cortes de luz)
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  return db;
}

/** Crea tablas y datos iniciales si la base de datos está vacía. */
function migrate(db) {
  db.exec(SCHEMA);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  if (!row) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    const setSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) setSetting.run(k, v);

    const addCat = db.prepare('INSERT INTO categories (name, icon, sort) VALUES (?, ?, ?)');
    const addProd = db.prepare(
      'INSERT INTO products (category_id, name, price_cents, vat_rate, sort) VALUES (?, ?, ?, ?, ?)');
    SEED.forEach((c, ci) => {
      const id = Number(addCat.run(c.cat, c.icon, ci).lastInsertRowid);
      c.items.forEach(([name, price, vat], pi) => addProd.run(id, name, price, vat, pi));
    });
    seedTables(db);
    return;
  }
  // Bases de datos creadas con versiones anteriores
  if (Number(row.value) < 2) {
    const cols = db.prepare('PRAGMA table_info(sales)').all().map((c) => c.name);
    if (!cols.includes('table_name')) db.exec("ALTER TABLE sales ADD COLUMN table_name TEXT NOT NULL DEFAULT ''");
    const setSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) setSetting.run(k, v);
    seedTables(db);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
  }
}

module.exports = { openDb, migrate, DEFAULT_SETTINGS, DEFAULT_TABLES, SCHEMA_VERSION };
