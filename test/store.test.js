'use strict';
// Ejecutar con: npm test   (usa node:sqlite, no necesita Electron)
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require('../src/db');
const { createStore, splitVat } = require('../src/store');

function fresh() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return createStore(db);
}

const prod = (s, name) => s.listProducts().find((p) => p.name === name);

test('semilla: 4 categorías y productos de ejemplo', () => {
  const s = fresh();
  assert.deepEqual(s.listCategories().map((c) => c.name), ['Comidas', 'Aliños', 'Bebidas', 'Postres']);
  assert.ok(s.listProducts().length > 10);
});

test('IVA incluido: desglose base + cuota', () => {
  assert.deepEqual(splitVat(1100, 10), { base: 1000, vat: 100 });
  assert.deepEqual(splitVat(1210, 21), { base: 1000, vat: 210 });
});

test('venta en efectivo calcula total, IVA y cambio', () => {
  const s = fresh();
  const pollo = prod(s, 'Pollo asado entero');
  const cerveza = prod(s, 'Cerveza');
  const sale = s.createSale({
    items: [{ product_id: pollo.id, qty: 2 }, { product_id: cerveza.id, qty: 1 }],
    payment_method: 'efectivo', cash_given_cents: 5000,
  });
  const expected = 2 * pollo.price_cents + cerveza.price_cents;
  assert.equal(sale.total_cents, expected);
  assert.equal(sale.base_cents + sale.vat_cents, expected);
  assert.equal(sale.change_cents, 5000 - expected);
  assert.equal(sale.vat_breakdown.length, 2);
  assert.equal(sale.ticket_number, 1);
});

test('rechaza ticket vacío, pago inválido y efectivo insuficiente', () => {
  const s = fresh();
  const p = prod(s, 'Flan casero');
  assert.throws(() => s.createSale({ items: [], payment_method: 'efectivo' }), /vacío/);
  assert.throws(() => s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'bizum' }), /pago/);
  assert.throws(() => s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo', cash_given_cents: 10 }), /menor/);
  assert.equal(s.listSales().length, 0, 'una venta fallida no deja rastro (rollback)');
});

test('facturas: numeración correlativa y cadena de huellas', () => {
  const s = fresh();
  const p = prod(s, 'Medio pollo asado');
  const c = s.saveCustomer({ name: 'Bar Pepe S.L.', nif: 'b12345678', city: 'Sevilla' });
  const a = s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'tarjeta', customer_id: c.id, invoice: true });
  const b = s.createSale({ items: [{ product_id: p.id, qty: 3 }], payment_method: 'tarjeta', customer_id: c.id, invoice: true });
  const year = new Date().getFullYear();
  assert.equal(a.invoice_number, `F-${year}-0001`);
  assert.equal(b.invoice_number, `F-${year}-0002`);
  assert.equal(b.invoice_prev_hash, a.invoice_hash);
  assert.equal(a.invoice_customer.nif, 'B12345678');
  assert.deepEqual(s.verifyInvoiceChain(), { ok: true, count: 2 });
});

test('la factura conserva los datos del cliente aunque luego se editen', () => {
  const s = fresh();
  const p = prod(s, 'Natillas');
  const c = s.saveCustomer({ name: 'Antiguo Nombre', nif: '12345678Z' });
  const sale = s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo', customer_id: c.id, invoice: true });
  s.saveCustomer({ ...c, name: 'Nombre Nuevo' });
  assert.equal(s.getSale(sale.id).invoice_customer.name, 'Antiguo Nombre');
});

test('no se factura sin cliente con NIF ni se factura dos veces', () => {
  const s = fresh();
  const p = prod(s, 'Natillas');
  const sinNif = s.saveCustomer({ name: 'Sin NIF' });
  assert.throws(() => s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo', invoice: true }), /cliente/);
  const sale = s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo' });
  assert.throws(() => s.invoiceSale(sale.id, sinNif.id), /NIF/);
  const ok = s.saveCustomer({ name: 'Con NIF', nif: '99999999R' });
  s.invoiceSale(sale.id, ok.id);
  assert.throws(() => s.invoiceSale(sale.id, ok.id), /ya está facturado/);
});

test('anular: sólo tickets sin factura y de caja abierta', () => {
  const s = fresh();
  const p = prod(s, 'Natillas');
  const sale = s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo' });
  assert.throws(() => s.voidSale(sale.id, ''), /motivo/);
  assert.equal(s.voidSale(sale.id, 'Error al cobrar').status, 'anulada');
  assert.equal(s.previewClosure().sales_count, 0);

  const c = s.saveCustomer({ name: 'X', nif: '11111111H' });
  const f = s.createSale({ items: [{ product_id: p.id, qty: 1 }], payment_method: 'efectivo', customer_id: c.id, invoice: true });
  assert.throws(() => s.voidSale(f.id, 'x'), /rectificativa/);
});

test('cierre de caja: totales, descuadre y no se repite', () => {
  const s = fresh();
  const a = prod(s, 'Pollo asado entero');
  const b = prod(s, 'Coca-Cola');
  s.createSale({ items: [{ product_id: a.id, qty: 1 }], payment_method: 'efectivo' });
  s.createSale({ items: [{ product_id: b.id, qty: 2 }], payment_method: 'tarjeta' });
  const mala = s.createSale({ items: [{ product_id: b.id, qty: 1 }], payment_method: 'efectivo' });
  s.voidSale(mala.id, 'Cliente se arrepintió');

  const prev = s.previewClosure();
  assert.equal(prev.cash_cents, a.price_cents);
  assert.equal(prev.card_cents, 2 * b.price_cents);
  assert.equal(prev.sales_count, 2);
  assert.equal(prev.voided_count, 1);

  const cierre = s.doClosure({ opening_float_cents: 5000, counted_cash_cents: 5000 + a.price_cents - 100 });
  assert.equal(cierre.expected_cash_cents, 5000 + a.price_cents);
  assert.equal(cierre.difference_cents, -100);
  assert.equal(cierre.number, 1);
  assert.equal(s.previewClosure().sales_count, 0);
  assert.throws(() => s.doClosure({ counted_cash_cents: 0 }), /No hay ventas/);

  // tras el cierre, el ticket ya no se puede anular
  const cerrado = s.listSales()[s.listSales().length - 1];
  assert.throws(() => s.voidSale(cerrado.id, 'tarde'), /ya anulado|cerrada/);
});

test('catálogo: crear, editar y retirar productos y categorías', () => {
  const s = fresh();
  const cat = s.saveCategory({ name: 'Menús', icon: '🍱' });
  const p = s.saveProduct({ category_id: cat.id, name: 'Menú familiar', price_cents: 2500, vat_rate: 10 });
  assert.equal(p.price_cents, 2500);
  assert.throws(() => s.saveProduct({ category_id: cat.id, name: 'Raro', price_cents: 100, vat_rate: 7 }), /IVA/);
  assert.throws(() => s.deleteCategory(cat.id), /productos activos/);
  s.deleteProduct(p.id);
  s.deleteCategory(cat.id);
  assert.ok(!s.listCategories().some((c) => c.id === cat.id));
});

test('el precio de la venta sale de la BD, no del cliente', () => {
  const s = fresh();
  const p = prod(s, 'Flan casero');
  const sale = s.createSale({ items: [{ product_id: p.id, qty: 1, unit_price_cents: 1 }], payment_method: 'efectivo' });
  assert.equal(sale.total_cents, p.price_cents);
});
