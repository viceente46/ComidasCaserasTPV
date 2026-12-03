'use strict';
// Prueba de carga: simula varios días de mucho trabajo y comprueba que los números siguen cuadrando.
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrate } = require('../src/db');
const { createStore } = require('../src/store');

function seeded(n) { // generador pseudoaleatorio reproducible
  let x = n; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
}

test('8.000 ventas (mostrador y mesas) en un fichero real: sin huecos, sin duplicados, cierre exacto', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tpv-')), 'carga.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
  migrate(db);
  const s = createStore(db);
  const prods = s.listProducts(); const tables = s.listTables();
  const cust = s.saveCustomer({ name: 'Cliente Habitual S.L.', nif: 'B76543210' });
  const rnd = seeded(42);
  let expectedTotal = 0; let cash = 0; let card = 0; let invoices = 0;
  const t0 = Date.now();

  for (let i = 0; i < 8000; i++) {
    const method = rnd() < 0.6 ? 'efectivo' : 'tarjeta';
    const lines = 1 + Math.floor(rnd() * 5);
    const wantInvoice = rnd() < 0.03;
    const pick = () => prods[Math.floor(rnd() * prods.length)];
    let sale;
    if (rnd() < 0.4) { // mesa
      const t = tables[Math.floor(rnd() * tables.length)];
      for (let k = 0; k < lines; k++) s.setTableItem(t.id, pick().id, 1 + Math.floor(rnd() * 3));
      sale = s.chargeTable({ table_id: t.id, payment_method: method, cash_given_cents: method === 'efectivo' ? 100000 : null,
        customer_id: wantInvoice ? cust.id : null, invoice: wantInvoice });
    } else {
      const items = Array.from({ length: lines }, () => ({ product_id: pick().id, qty: 1 + Math.floor(rnd() * 3) }));
      sale = s.createSale({ items, payment_method: method, cash_given_cents: method === 'efectivo' ? 100000 : null,
        customer_id: wantInvoice ? cust.id : null, invoice: wantInvoice });
    }
    if (wantInvoice) invoices += 1;
    expectedTotal += sale.total_cents;
    if (method === 'efectivo') cash += sale.total_cents; else card += sale.total_cents;
    if (i % 2000 === 1999) s.doClosure({ counted_cash_cents: 0 }); // varios cierres por el camino
  }
  const ms = Date.now() - t0;

  const h = s.health();
  assert.equal(h.integrity_ok, true);
  assert.equal(h.tickets.count, 8000);
  assert.equal(h.tickets.gaps, 0, 'numeración de tickets sin huecos');
  assert.equal(h.tickets.duplicates, 0);
  assert.equal(h.totals_mismatch, 0, 'el total de cada ticket coincide con sus líneas');
  assert.equal(h.orphan_items, 0);
  assert.equal(h.open_tables, 0, 'no queda ninguna mesa a medias');
  assert.deepEqual(h.invoice_chain, { ok: true, count: invoices });

  const closed = s.listClosures(10);
  assert.equal(closed.length, 4);
  assert.equal(closed.reduce((a, c) => a + c.total_cents, 0), expectedTotal, 'la suma de los cierres = lo vendido');
  assert.equal(closed.reduce((a, c) => a + c.cash_cents, 0), cash);
  assert.equal(closed.reduce((a, c) => a + c.card_cents, 0), card);

  const per = ms / 8000;
  console.log(`   ↳ 8.000 ventas en ${(ms / 1000).toFixed(1)} s (${per.toFixed(2)} ms por venta)`);
  assert.ok(per < 50, 'cada venta debería tardar muy por debajo de 50 ms');
  db.close();
});

test('un día cualquiera con 600 tickets: listar ventas y previsualizar cierre es instantáneo', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  const s = createStore(db);
  const p = s.listProducts()[0];
  for (let i = 0; i < 600; i++) s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'tarjeta' });
  const t0 = process.hrtime.bigint();
  assert.equal(s.listSales().length, 300); // la pantalla enseña los 300 últimos
  assert.equal(s.previewClosure().sales_count, 600);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, `tardó ${ms.toFixed(0)} ms`);
});
