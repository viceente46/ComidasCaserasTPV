'use strict';
/**
 * Lógica de negocio del TPV: catálogo, clientes, ventas, facturas y cierres de caja.
 * Todos los importes se guardan en céntimos (enteros) para evitar errores de redondeo.
 */
const crypto = require('crypto');
const { DEFAULT_TABLES } = require('./db');

const PAYMENTS = ['efectivo', 'tarjeta'];

/** 'YYYY-MM-DD HH:MM:SS' en hora local (el negocio opera en un único sitio). */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Desglosa un importe con IVA incluido en base + cuota. */
function splitVat(grossCents, rate) {
  const base = Math.round(grossCents / (1 + rate / 100));
  return { base, vat: grossCents - base };
}

/** Desglose por tipo de IVA a partir de líneas {qty, unit_price_cents, vat_rate}. */
function breakdown(items) {
  const map = new Map();
  for (const it of items) {
    const gross = it.qty * it.unit_price_cents;
    const { base, vat } = splitVat(gross, it.vat_rate);
    const cur = map.get(it.vat_rate) || { rate: it.vat_rate, base: 0, vat: 0, gross: 0 };
    cur.base += base; cur.vat += vat; cur.gross += gross;
    map.set(it.vat_rate, cur);
  }
  return [...map.values()].sort((a, b) => a.rate - b.rate);
}

function createStore(db) {
  const q = (sql) => db.prepare(sql);

  // Transacción atómica y reentrante: si ya hay una abierta, la función se une a ella
  // (así cobrar una mesa = crear la venta + vaciar la mesa, todo o nada).
  let depth = 0;
  function tx(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth += 1;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ya revertido */ }
      throw e;
    } finally {
      depth -= 1;
    }
  }

  function nextCounter(name) {
    const row = q('SELECT value FROM counters WHERE name = ?').get(name);
    const value = (row ? row.value : 0) + 1;
    q('INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
      .run(name, value);
    return value;
  }

  const int = (v, label) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error(`${label} no es válido`);
    return n;
  };

  // ───────────────────────── Ajustes ─────────────────────────
  function getSettings() {
    const out = {};
    for (const r of q('SELECT key, value FROM settings').all()) out[r.key] = r.value;
    return out;
  }

  function saveSettings(values) {
    const up = q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    tx(() => { for (const [k, v] of Object.entries(values || {})) up.run(k, String(v ?? '')); });
    return getSettings();
  }

  // ───────────────────────── Catálogo ─────────────────────────
  function listCategories({ all = false } = {}) {
    return q(`SELECT * FROM categories ${all ? '' : 'WHERE active = 1'} ORDER BY sort, id`).all();
  }

  function saveCategory(c) {
    const name = String(c.name || '').trim();
    if (!name) throw new Error('La categoría necesita un nombre');
    if (c.id) {
      q('UPDATE categories SET name = ?, icon = ?, sort = ?, active = ? WHERE id = ?')
        .run(name, c.icon || '', int(c.sort ?? 0, 'El orden'), c.active === 0 ? 0 : 1, int(c.id, 'La categoría'));
      return q('SELECT * FROM categories WHERE id = ?').get(c.id);
    }
    const sort = (q('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM categories').get()).s;
    const id = Number(q('INSERT INTO categories (name, icon, sort) VALUES (?, ?, ?)').run(name, c.icon || '', sort).lastInsertRowid);
    return q('SELECT * FROM categories WHERE id = ?').get(id);
  }

  function deleteCategory(id) {
    const n = q('SELECT COUNT(*) AS n FROM products WHERE category_id = ? AND active = 1').get(id).n;
    if (n > 0) throw new Error('La categoría tiene productos activos; bórralos o muévelos antes');
    q('UPDATE categories SET active = 0 WHERE id = ?').run(id);
    return true;
  }

  function listProducts({ all = false } = {}) {
    return q(`SELECT * FROM products ${all ? '' : 'WHERE active = 1'} ORDER BY category_id, sort, id`).all();
  }

  function saveProduct(p) {
    const name = String(p.name || '').trim();
    if (!name) throw new Error('El producto necesita un nombre');
    const price = int(p.price_cents, 'El precio');
    if (price < 0) throw new Error('El precio no puede ser negativo');
    const vat = int(p.vat_rate ?? 10, 'El IVA');
    if (![0, 4, 10, 21].includes(vat)) throw new Error('IVA no válido (0, 4, 10 o 21)');
    const cat = int(p.category_id, 'La categoría');
    if (!q('SELECT 1 AS x FROM categories WHERE id = ? AND active = 1').get(cat)) throw new Error('La categoría no existe');
    if (p.id) {
      q('UPDATE products SET category_id = ?, name = ?, price_cents = ?, vat_rate = ?, sort = ?, active = ? WHERE id = ?')
        .run(cat, name, price, vat, int(p.sort ?? 0, 'El orden'), p.active === 0 ? 0 : 1, int(p.id, 'El producto'));
      return q('SELECT * FROM products WHERE id = ?').get(p.id);
    }
    const sort = (q('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM products WHERE category_id = ?').get(cat)).s;
    const id = Number(q('INSERT INTO products (category_id, name, price_cents, vat_rate, sort) VALUES (?, ?, ?, ?, ?)')
      .run(cat, name, price, vat, sort).lastInsertRowid);
    return q('SELECT * FROM products WHERE id = ?').get(id);
  }

  function deleteProduct(id) {
    // Borrado lógico: las ventas antiguas conservan su nombre y precio.
    q('UPDATE products SET active = 0 WHERE id = ?').run(id);
    return true;
  }

  // ───────────────────────── Clientes ─────────────────────────
  function listCustomers(search = '') {
    const s = `%${String(search).trim().toLowerCase()}%`;
    return q(`SELECT * FROM customers WHERE active = 1
              AND (lower(name) LIKE ? OR lower(nif) LIKE ? OR lower(phone) LIKE ?)
              ORDER BY name COLLATE NOCASE LIMIT 200`).all(s, s, s);
  }

  function getCustomer(id) {
    return q('SELECT * FROM customers WHERE id = ?').get(id) || null;
  }

  function saveCustomer(c) {
    const name = String(c.name || '').trim();
    if (!name) throw new Error('El cliente necesita un nombre o razón social');
    const f = (k) => String(c[k] || '').trim();
    const nif = f('nif').toUpperCase().replace(/\s+/g, '');
    if (c.id) {
      q(`UPDATE customers SET name = ?, nif = ?, address = ?, zip = ?, city = ?, phone = ?, email = ?, notes = ? WHERE id = ?`)
        .run(name, nif, f('address'), f('zip'), f('city'), f('phone'), f('email'), f('notes'), int(c.id, 'El cliente'));
      return getCustomer(c.id);
    }
    const id = Number(q(`INSERT INTO customers (name, nif, address, zip, city, phone, email, notes, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(name, nif, f('address'), f('zip'), f('city'), f('phone'), f('email'), f('notes'), stamp()).lastInsertRowid);
    return getCustomer(id);
  }

  function deleteCustomer(id) {
    q('UPDATE customers SET active = 0 WHERE id = ?').run(id); // las facturas ya emitidas guardan su propia copia
    return true;
  }

  // ───────────────────────── Ventas ─────────────────────────
  function getSale(id) {
    const sale = q('SELECT * FROM sales WHERE id = ?').get(id);
    if (!sale) return null;
    sale.items = q('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id').all(id);
    sale.vat_breakdown = breakdown(sale.items);
    sale.invoice_customer = sale.invoice_customer ? JSON.parse(sale.invoice_customer) : null;
    return sale;
  }

  function issueInvoice(saleId, customerId) {
    const sale = q('SELECT * FROM sales WHERE id = ?').get(saleId);
    if (!sale) throw new Error('El ticket no existe');
    if (sale.status !== 'ok') throw new Error('No se puede facturar un ticket anulado');
    if (sale.invoice_number) throw new Error(`Este ticket ya está facturado (${sale.invoice_number})`);
    const customer = getCustomer(customerId);
    if (!customer) throw new Error('Elige un cliente para facturar');
    if (!customer.nif) throw new Error('El cliente necesita NIF/CIF para emitir una factura');

    const issuedAt = stamp();
    const year = issuedAt.slice(0, 4);
    const number = `F-${year}-${String(nextCounter(`invoice-${year}`)).padStart(4, '0')}`;
    const seq = nextCounter('invoice-seq');
    const prev = q('SELECT invoice_hash FROM sales WHERE invoice_seq IS NOT NULL ORDER BY invoice_seq DESC LIMIT 1').get();
    const prevHash = prev ? prev.invoice_hash : '';
    const snapshot = {
      name: customer.name, nif: customer.nif, address: customer.address,
      zip: customer.zip, city: customer.city, email: customer.email, phone: customer.phone,
    };
    // Encadenado de huellas: cada factura incluye el hash de la anterior (detecta manipulaciones).
    const hash = crypto.createHash('sha256')
      .update([prevHash, number, issuedAt, sale.total_cents, sale.base_cents, sale.vat_cents, customer.nif].join('|'))
      .digest('hex');
    q(`UPDATE sales SET customer_id = ?, invoice_number = ?, invoice_seq = ?, invoice_issued_at = ?,
       invoice_customer = ?, invoice_prev_hash = ?, invoice_hash = ? WHERE id = ?`)
      .run(customer.id, number, seq, issuedAt, JSON.stringify(snapshot), prevHash, hash, saleId);
  }

  /**
   * Registra una venta. Los precios se leen siempre de la base de datos (nunca del cliente).
   * items: [{ product_id, qty }]
   */
  function createSale({ items, payment_method, cash_given_cents = null, customer_id = null, invoice = false, table_name = '' }) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('El ticket está vacío');
    if (!PAYMENTS.includes(payment_method)) throw new Error('Forma de pago no válida');
    if (invoice && !customer_id) throw new Error('Para facturar hay que elegir un cliente');

    return tx(() => {
      const lines = items.map((it) => {
        const qty = int(it.qty, 'La cantidad');
        if (qty < 1 || qty > 999) throw new Error('Cantidad no válida');
        const p = q('SELECT * FROM products WHERE id = ? AND active = 1').get(int(it.product_id, 'El producto'));
        if (!p) throw new Error('Un producto del ticket ya no existe');
        return { product_id: p.id, name: p.name, qty, unit_price_cents: p.price_cents, vat_rate: p.vat_rate };
      });
      const bd = breakdown(lines);
      const total = bd.reduce((s, b) => s + b.gross, 0);
      const base = bd.reduce((s, b) => s + b.base, 0);
      const vat = bd.reduce((s, b) => s + b.vat, 0);

      let given = null; let change = null;
      if (payment_method === 'efectivo' && cash_given_cents != null) {
        given = int(cash_given_cents, 'El efectivo entregado');
        if (given < total) throw new Error('El efectivo entregado es menor que el total');
        change = given - total;
      }

      const saleId = Number(q(`INSERT INTO sales (ticket_number, created_at, payment_method, total_cents, base_cents, vat_cents,
                                cash_given_cents, change_cents, customer_id, table_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(nextCounter('ticket'), stamp(), payment_method, total, base, vat, given, change, customer_id || null,
          String(table_name || '')).lastInsertRowid);
      const add = q('INSERT INTO sale_items (sale_id, product_id, name, qty, unit_price_cents, vat_rate) VALUES (?, ?, ?, ?, ?, ?)');
      for (const l of lines) add.run(saleId, l.product_id, l.name, l.qty, l.unit_price_cents, l.vat_rate);
      if (invoice) issueInvoice(saleId, customer_id);
      return getSale(saleId);
    });
  }

  /** Convierte en factura un ticket ya cobrado. */
  function invoiceSale(saleId, customerId) {
    return tx(() => { issueInvoice(int(saleId, 'El ticket'), int(customerId, 'El cliente')); return getSale(saleId); });
  }

  function voidSale(id, reason) {
    const sale = q('SELECT * FROM sales WHERE id = ?').get(id);
    if (!sale) throw new Error('El ticket no existe');
    if (sale.status === 'anulada') throw new Error('El ticket ya está anulado');
    if (sale.closure_id) throw new Error('El ticket pertenece a una caja ya cerrada');
    if (sale.invoice_number) throw new Error('Una factura emitida no se puede anular; habría que emitir una factura rectificativa');
    const why = String(reason || '').trim();
    if (!why) throw new Error('Indica el motivo de la anulación');
    q("UPDATE sales SET status = 'anulada', void_reason = ? WHERE id = ?").run(why, id);
    return getSale(id);
  }

  function listSales({ date, limit = 300 } = {}) {
    const day = date || stamp().slice(0, 10);
    return q(`SELECT s.*, c.name AS customer_name FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
              WHERE substr(s.created_at, 1, 10) = ? ORDER BY s.id DESC LIMIT ?`).all(day, limit);
  }

  function listInvoices({ year } = {}) {
    const y = String(year || stamp().slice(0, 4));
    return q(`SELECT id, invoice_number, invoice_issued_at, total_cents, base_cents, vat_cents, invoice_customer
              FROM sales WHERE invoice_number IS NOT NULL AND substr(invoice_issued_at, 1, 4) = ?
              ORDER BY invoice_seq DESC`).all(y)
      .map((r) => ({ ...r, invoice_customer: JSON.parse(r.invoice_customer) }));
  }

  /** Comprueba que la cadena de huellas de las facturas no ha sido alterada. */
  function verifyInvoiceChain() {
    const rows = q('SELECT * FROM sales WHERE invoice_seq IS NOT NULL ORDER BY invoice_seq').all();
    let prev = '';
    for (const r of rows) {
      const nif = JSON.parse(r.invoice_customer).nif;
      const h = crypto.createHash('sha256')
        .update([prev, r.invoice_number, r.invoice_issued_at, r.total_cents, r.base_cents, r.vat_cents, nif].join('|'))
        .digest('hex');
      if (r.invoice_prev_hash !== prev || r.invoice_hash !== h) return { ok: false, broken_at: r.invoice_number };
      prev = r.invoice_hash;
    }
    return { ok: true, count: rows.length };
  }

  // ───────────────────────── Cierre de caja ─────────────────────────
  function summarize(where, params) {
    const sales = q(`SELECT payment_method, COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS total
                     FROM sales WHERE status = 'ok' AND ${where} GROUP BY payment_method`).all(...params);
    const by = (m) => sales.find((s) => s.payment_method === m) || { n: 0, total: 0 };
    const items = q(`SELECT i.name, i.qty, i.unit_price_cents, i.vat_rate FROM sale_items i
                     JOIN sales s ON s.id = i.sale_id WHERE s.status = 'ok' AND ${where.replace(/\b(closure_id|created_at)\b/g, 's.$1')}`)
      .all(...params);
    const ranking = new Map();
    for (const it of items) {
      const cur = ranking.get(it.name) || { name: it.name, qty: 0, total: 0 };
      cur.qty += it.qty; cur.total += it.qty * it.unit_price_cents;
      ranking.set(it.name, cur);
    }
    const voided = q(`SELECT COUNT(*) AS n FROM sales WHERE status = 'anulada' AND ${where}`).get(...params).n;
    return {
      sales_count: by('efectivo').n + by('tarjeta').n,
      voided_count: voided,
      cash_cents: by('efectivo').total,
      card_cents: by('tarjeta').total,
      total_cents: by('efectivo').total + by('tarjeta').total,
      vat_breakdown: breakdown(items),
      top_products: [...ranking.values()].sort((a, b) => b.qty - a.qty).slice(0, 10),
    };
  }

  /** Lo vendido desde el último cierre (todavía abierto). */
  function previewClosure() {
    return { ...summarize('closure_id IS NULL', []), open_tables: q('SELECT COUNT(DISTINCT table_id) AS n FROM table_items').get().n };
  }

  function doClosure({ opening_float_cents = 0, counted_cash_cents, notes = '' }) {
    return tx(() => {
      const s = summarize('closure_id IS NULL', []);
      if (s.sales_count === 0 && s.voided_count === 0) throw new Error('No hay ventas pendientes de cerrar');
      const float = int(opening_float_cents, 'El fondo de caja');
      const counted = int(counted_cash_cents, 'El efectivo contado');
      const expected = float + s.cash_cents;
      const id = Number(q(`INSERT INTO closures (number, closed_at, sales_count, voided_count, total_cents, cash_cents, card_cents,
                           opening_float_cents, expected_cash_cents, counted_cash_cents, difference_cents, notes)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(nextCounter('closure'), stamp(), s.sales_count, s.voided_count, s.total_cents, s.cash_cents, s.card_cents,
          float, expected, counted, counted - expected, String(notes || '').trim()).lastInsertRowid);
      q('UPDATE sales SET closure_id = ? WHERE closure_id IS NULL').run(id);
      return getClosure(id);
    });
  }

  function getClosure(id) {
    const c = q('SELECT * FROM closures WHERE id = ?').get(id);
    if (!c) return null;
    const s = summarize('closure_id = ?', [id]);
    return { ...c, vat_breakdown: s.vat_breakdown, top_products: s.top_products };
  }

  function listClosures(limit = 60) {
    return q('SELECT * FROM closures ORDER BY id DESC LIMIT ?').all(limit);
  }

  // ───────────────────────── Mesas (veladores y banquitos) ─────────────────────────
  /** Plano completo con el estado de cada mesa: libre o con cuenta abierta (nº de artículos e importe). */
  function listTables() {
    return q(`SELECT t.id, t.kind, t.name, t.x, t.y,
                     COALESCE(SUM(i.qty), 0) AS items, COALESCE(SUM(i.qty * p.price_cents), 0) AS total_cents
              FROM dining_tables t
              LEFT JOIN table_items i ON i.table_id = t.id
              LEFT JOIN products p ON p.id = i.product_id
              WHERE t.active = 1 GROUP BY t.id ORDER BY t.sort, t.id`).all();
  }

  /** Cambia la posición de una mesa en el plano (porcentajes 0-100). */
  function moveTable(tableId, x, y) {
    const nx = Number(x); const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 100 || ny < 0 || ny > 100) throw new Error('Posición no válida');
    const r = q('UPDATE dining_tables SET x = ?, y = ? WHERE id = ? AND active = 1').run(nx, ny, int(tableId, 'La mesa'));
    if (!r.changes) throw new Error('La mesa no existe');
    return true;
  }

  /** Devuelve las mesas a las posiciones por defecto del plano en L (no toca las cuentas abiertas). */
  function resetTableLayout() {
    tx(() => { for (const t of DEFAULT_TABLES) q('UPDATE dining_tables SET x = ?, y = ? WHERE name = ?').run(t.x, t.y, t.name); });
    return listTables();
  }

  /** Cuenta abierta de una mesa. Los precios siempre vienen de la tabla de productos. */
  function getTableOrder(tableId) {
    const table = q('SELECT * FROM dining_tables WHERE id = ? AND active = 1').get(int(tableId, 'La mesa'));
    if (!table) throw new Error('La mesa no existe');
    const lines = q(`SELECT i.product_id, p.name, i.qty, p.price_cents AS unit_price_cents, p.vat_rate
                     FROM table_items i JOIN products p ON p.id = i.product_id
                     WHERE i.table_id = ? ORDER BY i.rowid`).all(table.id);
    const total_cents = lines.reduce((s, l) => s + l.qty * l.unit_price_cents, 0);
    return { table, lines, total_cents, items: lines.reduce((s, l) => s + l.qty, 0) };
  }

  /** Suma o resta unidades de un producto en la cuenta de una mesa (delta = +1 / −1…). */
  function setTableItem(tableId, productId, delta) {
    const tid = int(tableId, 'La mesa'); const pid = int(productId, 'El producto'); const d = int(delta, 'La cantidad');
    if (d === 0 || Math.abs(d) > 99) throw new Error('Cantidad no válida');
    return tx(() => {
      getTableOrder(tid); // comprueba que la mesa existe
      const cur = q('SELECT qty FROM table_items WHERE table_id = ? AND product_id = ?').get(tid, pid);
      if (!cur && d < 0) return getTableOrder(tid);
      if (d > 0 && !q('SELECT 1 AS x FROM products WHERE id = ? AND active = 1').get(pid)) throw new Error('Ese producto ya no existe');
      const next = Math.min(99, (cur ? cur.qty : 0) + d);
      if (next <= 0) q('DELETE FROM table_items WHERE table_id = ? AND product_id = ?').run(tid, pid);
      else q('INSERT INTO table_items (table_id, product_id, qty) VALUES (?, ?, ?) ON CONFLICT(table_id, product_id) DO UPDATE SET qty = excluded.qty')
        .run(tid, pid, next);
      return getTableOrder(tid);
    });
  }

  function clearTable(tableId) {
    const tid = int(tableId, 'La mesa');
    q('DELETE FROM table_items WHERE table_id = ?').run(tid);
    return getTableOrder(tid);
  }

  /**
   * Cobra la cuenta de una mesa: crea la venta y deja la mesa libre en una única transacción.
   * Si algo falla (producto retirado, efectivo insuficiente…) la cuenta se queda como estaba.
   */
  function chargeTable({ table_id, payment_method, cash_given_cents = null, customer_id = null, invoice = false }) {
    return tx(() => {
      const order = getTableOrder(table_id);
      if (order.lines.length === 0) throw new Error('La mesa no tiene nada apuntado');
      const sale = createSale({
        items: order.lines.map((l) => ({ product_id: l.product_id, qty: l.qty })),
        payment_method, cash_given_cents, customer_id, invoice, table_name: order.table.name,
      });
      q('DELETE FROM table_items WHERE table_id = ?').run(order.table.id);
      return sale;
    });
  }

  // ───────────────────────── Salud de los datos ─────────────────────────
  /** Comprobaciones de integridad para la ventana de Diagnóstico. */
  function health() {
    const integrity = q('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
    const fk = q('PRAGMA foreign_key_check').all().length;
    const t = q('SELECT COUNT(*) AS n, MIN(ticket_number) AS lo, MAX(ticket_number) AS hi FROM sales').get();
    const dup = q('SELECT COUNT(*) AS n FROM (SELECT ticket_number FROM sales GROUP BY ticket_number HAVING COUNT(*) > 1)').get().n;
    const mismatch = q(`SELECT COUNT(*) AS n FROM sales s WHERE s.total_cents !=
      (SELECT COALESCE(SUM(qty * unit_price_cents), 0) FROM sale_items WHERE sale_id = s.id)`).get().n;
    const orphans = q('SELECT COUNT(*) AS n FROM sale_items WHERE sale_id NOT IN (SELECT id FROM sales)').get().n;
    return {
      integrity_ok: integrity.length === 1 && integrity[0] === 'ok',
      integrity: integrity.slice(0, 10),
      foreign_key_problems: fk,
      tickets: { count: t.n, gaps: t.n ? (t.hi - t.lo + 1) - t.n : 0, duplicates: dup },
      totals_mismatch: mismatch,
      orphan_items: orphans,
      invoice_chain: verifyInvoiceChain(),
      open_tables: q('SELECT COUNT(DISTINCT table_id) AS n FROM table_items').get().n,
      pending_sales: q("SELECT COUNT(*) AS n FROM sales WHERE closure_id IS NULL AND status = 'ok'").get().n,
    };
  }

  return {
    listTables, moveTable, resetTableLayout, getTableOrder, setTableItem, clearTable, chargeTable, health,
    getSettings, saveSettings,
    listCategories, saveCategory, deleteCategory, listProducts, saveProduct, deleteProduct,
    listCustomers, getCustomer, saveCustomer, deleteCustomer,
    createSale, invoiceSale, voidSale, getSale, listSales, listInvoices, verifyInvoiceChain,
    previewClosure, doClosure, getClosure, listClosures,
  };
}

module.exports = { createStore, splitVat, breakdown, stamp };
