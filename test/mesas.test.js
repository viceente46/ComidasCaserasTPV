'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require('../src/db');
const { createStore } = require('../src/store');

function fresh() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return { db, s: createStore(db) };
}
const prod = (s, name) => s.listProducts().find((p) => p.name === name);

test('plano por defecto: 7 veladores y 4 banquitos, todos libres', () => {
  const { s } = fresh();
  const t = s.listTables();
  assert.equal(t.filter((x) => x.kind === 'velador').length, 7);
  assert.equal(t.filter((x) => x.kind === 'banco').length, 4);
  assert.ok(t.every((x) => x.items === 0 && x.total_cents === 0));
});

test('cuenta de mesa: suma, resta y quita líneas; el total sale de la BD', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  const pollo = prod(s, 'Pollo asado entero'); const cerveza = prod(s, 'Cerveza');
  s.setTableItem(v1.id, pollo.id, 1);
  s.setTableItem(v1.id, pollo.id, 1);
  const o = s.setTableItem(v1.id, cerveza.id, 3);
  assert.equal(o.items, 5);
  assert.equal(o.total_cents, 2 * pollo.price_cents + 3 * cerveza.price_cents);
  assert.equal(s.listTables().find((x) => x.id === v1.id).total_cents, o.total_cents);
  assert.equal(s.setTableItem(v1.id, cerveza.id, -3).lines.length, 1, 'al llegar a 0 la línea desaparece');
  assert.equal(s.setTableItem(v1.id, cerveza.id, -1).lines.length, 1, 'restar algo que no está no rompe nada');
});

test('las cuentas de mesas distintas son independientes', () => {
  const { s } = fresh();
  const [a, b] = s.listTables();
  const flan = prod(s, 'Flan casero');
  s.setTableItem(a.id, flan.id, 2);
  assert.equal(s.getTableOrder(b.id).lines.length, 0);
  assert.equal(s.listTables().filter((t) => t.items > 0).length, 1);
});

test('cobrar una mesa crea la venta (con el nombre de la mesa) y la deja libre', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  const p = prod(s, 'Medio pollo asado');
  s.setTableItem(v1.id, p.id, 2);
  const sale = s.chargeTable({ table_id: v1.id, payment_method: 'efectivo', cash_given_cents: 2000 });
  assert.equal(sale.total_cents, 2 * p.price_cents);
  assert.equal(sale.change_cents, 2000 - 2 * p.price_cents);
  assert.equal(sale.table_name, v1.name);
  assert.equal(s.getTableOrder(v1.id).lines.length, 0);
  assert.equal(s.listSales().length, 1);
});

test('si el cobro falla, la cuenta y el contador de tickets quedan intactos (todo o nada)', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  const p = prod(s, 'Pollo asado entero');
  s.setTableItem(v1.id, p.id, 1);
  assert.throws(() => s.chargeTable({ table_id: v1.id, payment_method: 'efectivo', cash_given_cents: 10 }), /menor/);
  assert.equal(s.getTableOrder(v1.id).lines.length, 1, 'la mesa conserva su cuenta');
  assert.equal(s.listSales().length, 0);
  const ok = s.chargeTable({ table_id: v1.id, payment_method: 'tarjeta' });
  assert.equal(ok.ticket_number, 1, 'el fallo no se comió ningún número de ticket');
});

test('un producto retirado mientras está en la cuenta no deja cobrar a medias', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  const p = prod(s, 'Natillas'); const q = prod(s, 'Flan casero');
  s.setTableItem(v1.id, p.id, 1); s.setTableItem(v1.id, q.id, 1);
  s.deleteProduct(p.id);
  assert.throws(() => s.chargeTable({ table_id: v1.id, payment_method: 'tarjeta' }), /ya no existe/);
  assert.equal(s.getTableOrder(v1.id).lines.length, 2);
  assert.equal(s.listSales().length, 0);
});

test('cobrar una mesa vacía o inexistente da un error claro', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  assert.throws(() => s.chargeTable({ table_id: v1.id, payment_method: 'tarjeta' }), /nada apuntado/);
  assert.throws(() => s.chargeTable({ table_id: 9999, payment_method: 'tarjeta' }), /no existe/);
});

test('cobrar una mesa pidiendo factura emite la factura en la misma operación', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  const c = s.saveCustomer({ name: 'Bar Pepe S.L.', nif: 'B12345678' });
  s.setTableItem(v1.id, prod(s, 'Pollo asado entero').id, 1);
  const sale = s.chargeTable({ table_id: v1.id, payment_method: 'tarjeta', customer_id: c.id, invoice: true });
  assert.match(sale.invoice_number, /^F-\d{4}-0001$/);
  assert.equal(s.getTableOrder(v1.id).lines.length, 0);
});

test('el cierre de caja avisa de las mesas con cuenta abierta', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  assert.equal(s.previewClosure().open_tables, 0);
  s.setTableItem(v1.id, prod(s, 'Natillas').id, 1);
  assert.equal(s.previewClosure().open_tables, 1);
});

test('migración: una base de datos antigua (v1) gana mesas y la columna table_name sin perder ventas', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  // Simula una BD de la versión 1: sin mesas, sin columna table_name y con una venta
  db.exec('DROP TABLE table_items; DROP TABLE dining_tables; ALTER TABLE sales DROP COLUMN table_name;');
  db.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
  db.prepare(`INSERT INTO sales (ticket_number, created_at, payment_method, total_cents, base_cents, vat_cents)
              VALUES (1, '2026-12-01 13:00:00', 'efectivo', 1000, 909, 91)`).run();
  migrate(db);
  const s = createStore(db);
  assert.equal(s.listTables().length, 11);
  assert.equal(s.listSales({ date: '2026-12-01' })[0].table_name, '');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '2');
});

test('health(): una BD sana pasa todas las comprobaciones', () => {
  const { s } = fresh();
  const h = s.health();
  assert.equal(h.integrity_ok, true);
  assert.equal(h.foreign_key_problems, 0);
  assert.equal(h.totals_mismatch, 0);
  assert.equal(h.tickets.gaps, 0);
});

test('plano: mover una mesa y restablecer el plano en L sin tocar las cuentas', () => {
  const { s } = fresh();
  const [v1] = s.listTables();
  s.setTableItem(v1.id, prod(s, 'Natillas').id, 1);
  s.moveTable(v1.id, 50, 60);
  assert.deepEqual([s.listTables()[0].x, s.listTables()[0].y], [50, 60]);
  assert.throws(() => s.moveTable(v1.id, 120, 10), /no válida/);
  assert.throws(() => s.moveTable(9999, 10, 10), /no existe/);
  s.resetTableLayout();
  assert.deepEqual([s.listTables()[0].x, s.listTables()[0].y], [13, 28]);
  assert.equal(s.getTableOrder(v1.id).lines.length, 1, 'la cuenta abierta sigue ahí');
});
