'use strict';
/* Interfaz del TPV (sin frameworks: HTML + JS plano para que sea fácil de mantener). */

// ───────────────────────── Utilidades ─────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = (c) => `${(c / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const inputEur = (c) => (c / 100).toFixed(2).replace('.', ',');
const parseEur = (s) => {
  const n = Number(String(s ?? '').trim().replace(/\s/g, '').replace('€', '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const todayStr = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD en hora local
const dEs = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '');
const hhmm = (s) => (s ? s.slice(11, 16) : '');
const tpvApi = window.api; // no se puede llamar "api": choca con window.api de preload y rompe todo el script

const S = {
  view: 'tpv', settings: {}, cats: [], prods: [], activeCat: null,
  cart: new Map(), // product_id -> qty
  customer: null,  // cliente elegido para facturar (o null)
  salesTab: 'tickets', salesDate: todayStr(),
};

let toastTimer = null;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = `toast ${kind}`; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 5000 : 2600);
}

/** Ejecuta una acción y muestra el error (en español) si falla. */
async function safe(fn) {
  try { return await fn(); } catch (e) { toast(e.message || String(e), 'err'); return undefined; }
}

// ───────────────────────── Modal ─────────────────────────
function closeModal() { $('#modal-root').innerHTML = ''; document.onkeydown = null; }
function openModal(html, { wide = false, onMount } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="backdrop"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
  root.querySelector('.backdrop').addEventListener('mousedown', (e) => { if (e.target.classList.contains('backdrop')) closeModal(); });
  document.onkeydown = (e) => { if (e.key === 'Escape') closeModal(); };
  const first = root.querySelector('input:not([type=hidden]), select, textarea');
  if (first) first.focus();
  if (onMount) onMount(root.querySelector('.modal'));
  return root.querySelector('.modal');
}
function confirmBox(title, text, okLabel = 'Aceptar') {
  return new Promise((resolve) => {
    const m = openModal(`<h2>${esc(title)}</h2><p>${esc(text)}</p>
      <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">${esc(okLabel)}</button></div>`);
    m.addEventListener('click', (e) => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      closeModal(); resolve(x.dataset.x === 'ok');
    });
  });
}

// ───────────────────────── Teclado numérico en pantalla ─────────────────────────
const keypadHtml = (wide = false) =>
  `<div class="keypad ${wide ? 'wide' : ''}">${['7', '8', '9', '4', '5', '6', '1', '2', '3', ',', '0', '⌫']
    .map((k) => `<button type="button" data-k="${k}">${k}</button>`).join('')}</div>`;

/**
 * Conecta un teclado numérico a uno o varios campos de importe.
 * El primer toque tras enfocar un campo sustituye su valor; máximo 2 decimales.
 */
function bindKeypad(root, inputs, onChange) {
  let current = inputs[0];
  let fresh = true;
  inputs.forEach((inp) => {
    inp.setAttribute('inputmode', 'none'); // evita que salga el teclado de Windows encima
    inp.addEventListener('focus', () => { current = inp; fresh = true; });
    inp.addEventListener('input', () => { fresh = false; });
  });
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-k]'); if (!b) return;
    const k = b.dataset.k;
    let v = fresh ? '' : current.value;
    if (k === '⌫') v = v.slice(0, -1);
    else if (k === ',') { if (v.includes(',')) return; v = `${v || '0'},`; }
    else {
      const dec = v.split(',')[1];
      if (dec !== undefined && dec.length >= 2) return;
      v = (v === '0' ? '' : v) + k;
    }
    current.value = v; fresh = false;
    current.dispatchEvent(new Event('input'));
    if (onChange) onChange();
  });
}

// ───────────────────────── Datos comunes ─────────────────────────
async function loadCatalog() {
  [S.cats, S.prods, S.settings] = await Promise.all([
    tpvApi.store('listCategories'), tpvApi.store('listProducts'), tpvApi.store('getSettings'),
  ]);
  if (!S.cats.some((c) => c.id === S.activeCat)) S.activeCat = S.cats[0] ? S.cats[0].id : null;
}

// ───────────────────────── Navegación ─────────────────────────
const VIEWS = { tpv: viewTPV, sales: viewSales, cash: viewCash, customers: viewCustomers, products: viewProducts, settings: viewSettings };

async function go(view) {
  S.view = view;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
  await safe(async () => { await loadCatalog(); await VIEWS[view](); });
}

// ───────────────────────── VENDER ─────────────────────────
const cartLines = () => [...S.cart.entries()].map(([id, qty]) => ({ p: S.prods.find((x) => x.id === id), qty })).filter((l) => l.p);
const cartTotal = () => cartLines().reduce((s, l) => s + l.p.price_cents * l.qty, 0);

function viewTPV() {
  const prods = S.prods.filter((p) => p.category_id === S.activeCat);
  $('#view').innerHTML = `
  <div class="tpv">
    <section class="tpv-left">
      <div class="cats">${S.cats.map((c) => `<button class="cat ${c.id === S.activeCat ? 'active' : ''}" data-cat="${c.id}">${esc(c.icon)} ${esc(c.name)}</button>`).join('')}</div>
      <div class="products">${prods.length ? prods.map((p) => `
        <button class="prod" data-add="${p.id}"><span class="n">${esc(p.name)}</span><span class="p">${eur(p.price_cents)}</span></button>`).join('')
        : '<div class="empty">No hay productos en esta categoría.<br>Añádelos en “Productos”.</div>'}</div>
    </section>
    <section class="ticket">
      <h2>Ticket actual</h2>
      <div class="lines" id="lines"></div>
      <div class="tfoot">
        <div id="custbox"></div>
        <div class="total"><span>TOTAL</span><span id="total">0,00 €</span></div>
        <div class="row"><button class="btn grow" data-act="clear">Vaciar</button><button class="btn grow" data-act="pick-customer">🧾 Factura a cliente</button></div>
        <div class="pay"><button class="btn gold" data-act="pay-cash">💶 Efectivo</button><button class="btn gold" data-act="pay-card">💳 Tarjeta</button></div>
      </div>
    </section>
  </div>`;
  $('.cats').onclick = (e) => { const b = e.target.closest('[data-cat]'); if (b) { S.activeCat = Number(b.dataset.cat); viewTPV(); } };
  $('.products').onclick = (e) => { const b = e.target.closest('[data-add]'); if (b) addToCart(Number(b.dataset.add), 1); };
  $('#lines').onclick = (e) => {
    const b = e.target.closest('[data-q]'); if (b) addToCart(Number(b.dataset.id), Number(b.dataset.q));
  };
  paintCart();
}

function addToCart(id, delta) {
  const next = (S.cart.get(id) || 0) + delta;
  if (next <= 0) S.cart.delete(id); else S.cart.set(id, Math.min(next, 99));
  paintCart();
}

function paintCart() {
  const lines = cartLines();
  const box = $('#lines'); if (!box) return;
  box.innerHTML = lines.length ? lines.map(({ p, qty }) => `
    <div class="line"><span class="nm">${esc(p.name)}</span><span class="right"><b>${eur(p.price_cents * qty)}</b></span>
      <span class="muted">${eur(p.price_cents)} c/u</span>
      <span class="qty"><button data-id="${p.id}" data-q="-1">−</button><b>${qty}</b><button data-id="${p.id}" data-q="1">+</button></span>
    </div>`).join('') : '<div class="empty">Toca un producto para añadirlo</div>';
  $('#total').textContent = eur(cartTotal());
  $('#custbox').innerHTML = S.customer ? `<div class="cust-chip"><span>🧾 Factura a: <b>${esc(S.customer.name)}</b><br><span class="muted">${esc(S.customer.nif)}</span></span>
    <button class="btn sm" data-act="unset-customer">Quitar</button></div>` : '';
}

function resetSale() { S.cart.clear(); S.customer = null; paintCart(); }

async function pickCustomer() {
  const m = openModal(`<h2>Factura a cliente</h2>
    <div class="row"><input id="cq" class="grow" placeholder="Buscar por nombre, NIF o teléfono…"><button class="btn gold" data-x="new">+ Nuevo cliente</button></div>
    <div class="pick" id="clist"></div>
    <div class="actions"><button class="btn" data-x="cancel">Cancelar</button></div>`);
  const paint = async () => {
    const list = await safe(() => tpvApi.store('listCustomers', $('#cq', m).value));
    $('#clist', m).innerHTML = (list && list.length) ? list.map((c) =>
      `<button data-c="${c.id}"><b>${esc(c.name)}</b> <span class="muted">${esc(c.nif)}${c.nif ? '' : ' · ⚠ sin NIF'}</span></button>`).join('')
      : '<div class="empty">Sin resultados</div>';
  };
  $('#cq', m).oninput = paint; paint();
  return new Promise((resolve) => {
    m.addEventListener('click', async (e) => {
      const c = e.target.closest('[data-c]'); const x = e.target.closest('[data-x]');
      if (c) {
        const cust = await safe(() => tpvApi.store('getCustomer', Number(c.dataset.c)));
        if (cust && !cust.nif) { toast('Este cliente no tiene NIF/CIF: edítalo en “Clientes” para poder facturarle', 'err'); return; }
        closeModal(); resolve(cust || null);
      } else if (x && x.dataset.x === 'new') {
        const cust = await customerForm(); resolve(cust && cust.nif ? cust : null);
        if (cust && !cust.nif) toast('Para facturar hace falta el NIF/CIF del cliente', 'err');
      } else if (x) { closeModal(); resolve(null); }
    });
  });
}

function customerForm(c = {}) {
  return new Promise((resolve) => {
    const m = openModal(`<h2>${c.id ? 'Editar cliente' : 'Nuevo cliente'}</h2>
      <div class="form-grid">
        <label class="f full">Nombre / razón social *<input id="c_name" value="${esc(c.name)}"></label>
        <label class="f">NIF / CIF<input id="c_nif" value="${esc(c.nif)}"></label>
        <label class="f">Teléfono<input id="c_phone" value="${esc(c.phone)}"></label>
        <label class="f full">Dirección<input id="c_address" value="${esc(c.address)}"></label>
        <label class="f">C. postal<input id="c_zip" value="${esc(c.zip)}"></label>
        <label class="f">Población<input id="c_city" value="${esc(c.city)}"></label>
        <label class="f full">Email<input id="c_email" value="${esc(c.email)}"></label>
        <label class="f full">Notas<textarea id="c_notes" rows="2">${esc(c.notes)}</textarea></label>
      </div>
      <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">Guardar</button></div>`);
    m.addEventListener('click', async (e) => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      if (x.dataset.x === 'no') { closeModal(); resolve(null); return; }
      const v = (id) => $(`#c_${id}`, m).value;
      const saved = await safe(() => tpvApi.store('saveCustomer', {
        id: c.id, name: v('name'), nif: v('nif'), phone: v('phone'), address: v('address'),
        zip: v('zip'), city: v('city'), email: v('email'), notes: v('notes'),
      }));
      if (saved) { closeModal(); resolve(saved); }
    });
  });
}

let selling = false;
async function finishSale(method, cashGiven) {
  if (selling) return; // evita cobrar dos veces con un doble toque
  selling = true;
  try { await finishSaleInner(method, cashGiven); } finally { selling = false; }
}

async function finishSaleInner(method, cashGiven) {
  const items = cartLines().map((l) => ({ product_id: l.p.id, qty: l.qty }));
  const invoice = !!S.customer;
  const sale = await safe(() => tpvApi.store('createSale', {
    items, payment_method: method, cash_given_cents: cashGiven, customer_id: S.customer ? S.customer.id : null, invoice,
  }));
  if (!sale) return;
  closeModal();
  resetSale();
  let msg = `Cobrado ${eur(sale.total_cents)}`;
  if (sale.change_cents) msg += ` · Cambio ${eur(sale.change_cents)}`;
  if (S.settings.auto_print_ticket === '1') {
    try { await tpvApi.printTicket(sale.id); } catch (e) { toast(`${msg} — ${e.message}`, 'err'); }
  }
  if (invoice) {
    try { await tpvApi.invoicePdf(sale.id); msg += ` · Factura ${sale.invoice_number}`; } catch (e) { toast(e.message, 'err'); return; }
  }
  toast(msg, 'ok');
  if (sale.change_cents) showChange(sale);
}

function showChange(sale) {
  const m = openModal(`<h2>Cambio a devolver</h2><div class="stat"><div class="v" style="font-size:44px">${eur(sale.change_cents)}</div></div>
    <div class="actions"><button class="btn gold" data-x="ok">Listo</button></div>`);
  m.addEventListener('click', (e) => { if (e.target.closest('[data-x]')) closeModal(); });
  document.onkeydown = (e) => { if (e.key === 'Escape' || e.key === 'Enter') closeModal(); };
}

function payCash() {
  const total = cartTotal();
  if (!total) { toast('El ticket está vacío', 'err'); return; }
  const quick = [5, 10, 20, 50].filter((n) => n * 100 >= total);
  const m = openModal(`<h2>Cobro en efectivo</h2>
    <div class="bigline"><span>Total</span><b>${eur(total)}</b></div>
    <label class="f">Entregado<input id="given" inputmode="decimal" value="${inputEur(total)}"></label>
    <div class="quick"><button class="btn" data-g="${total}">Justo</button>${quick.map((n) => `<button class="btn" data-g="${n * 100}">${n} €</button>`).join('')}</div>
    ${keypadHtml()}
    <div class="bigline"><span>Cambio</span><b id="chg">0,00 €</b></div>
    <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">Cobrar</button></div>`, { wide: false });
  const inp = $('#given', m); inp.select();
  const upd = () => { const g = parseEur(inp.value); $('#chg', m).textContent = g != null && g >= total ? eur(g - total) : '—'; };
  inp.oninput = upd; upd(); bindKeypad(m, [inp], upd);
  const confirm = () => {
    const g = parseEur(inp.value);
    if (g == null || g < total) { toast('El efectivo entregado no cubre el total', 'err'); return; }
    finishSale('efectivo', g);
  };
  m.addEventListener('click', (e) => {
    const g = e.target.closest('[data-g]'); const x = e.target.closest('[data-x]');
    if (g) { inp.value = inputEur(Number(g.dataset.g)); upd(); }
    if (x) { if (x.dataset.x === 'ok') confirm(); else closeModal(); }
  });
  inp.onkeydown = (e) => { if (e.key === 'Enter') confirm(); };
}

async function payCard() {
  if (!cartTotal()) { toast('El ticket está vacío', 'err'); return; }
  if (await confirmBox('Cobro con tarjeta', `Cobrar ${eur(cartTotal())} con tarjeta. ¿El datáfono ha aprobado el pago?`, 'Sí, cobrado')) finishSale('tarjeta', null);
}

// ───────────────────────── VENTAS ─────────────────────────
async function viewSales() {
  const root = $('#view');
  root.innerHTML = `<h1>Ventas</h1>
    <div class="tabs"><button data-t="tickets" class="${S.salesTab === 'tickets' ? 'active' : ''}">Tickets del día</button>
    <button data-t="invoices" class="${S.salesTab === 'invoices' ? 'active' : ''}">Facturas del año</button></div><div id="sbody"></div>`;
  root.querySelector('.tabs').onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) { S.salesTab = b.dataset.t; viewSales(); } };
  if (S.salesTab === 'tickets') await salesTickets(); else await salesInvoices();
}

async function salesTickets() {
  const sales = await tpvApi.store('listSales', { date: S.salesDate });
  const ok = sales.filter((s) => s.status === 'ok');
  const total = ok.reduce((a, s) => a + s.total_cents, 0);
  $('#sbody').innerHTML = `
    <div class="row card"><label class="f">Fecha<input type="date" id="sdate" value="${S.salesDate}"></label>
      <div class="grow"></div><div class="right"><div class="muted">${ok.length} tickets</div><div class="v" style="font-size:24px;font-weight:800;color:var(--gold)">${eur(total)}</div></div></div>
    <div class="card"><table class="t"><thead><tr><th>Nº</th><th>Hora</th><th>Pago</th><th class="right">Total</th><th>Estado</th><th></th></tr></thead><tbody>
    ${sales.map((s) => `<tr>
      <td>${String(s.ticket_number).padStart(5, '0')}</td><td>${hhmm(s.created_at)}</td><td>${s.payment_method === 'efectivo' ? '💶 Efectivo' : '💳 Tarjeta'}</td>
      <td class="right"><b>${eur(s.total_cents)}</b></td>
      <td>${s.status === 'anulada' ? `<span class="tag err" title="${esc(s.void_reason)}">Anulado</span>` : s.invoice_number ? `<span class="tag gold">${esc(s.invoice_number)}</span>` : '<span class="tag ok">Cobrado</span>'}${s.closure_id ? ' <span class="tag">Cerrado</span>' : ''}</td>
      <td class="right">${s.status === 'ok' ? `
        <button class="btn sm" data-act="reprint" data-id="${s.id}">🖨 Ticket</button>
        ${s.invoice_number ? `<button class="btn sm" data-act="pdf" data-id="${s.id}">📄 Factura</button>`
          : `<button class="btn sm" data-act="invoice" data-id="${s.id}">🧾 Facturar</button>`}
        ${!s.invoice_number && !s.closure_id ? `<button class="btn sm danger" data-act="void" data-id="${s.id}">Anular</button>` : ''}` : ''}</td></tr>`).join('')
      || '<tr><td colspan="6" class="empty">No hay ventas este día</td></tr>'}
    </tbody></table></div>`;
  $('#sdate').onchange = (e) => { S.salesDate = e.target.value || todayStr(); viewSales(); };
}

async function salesInvoices() {
  const list = await tpvApi.store('listInvoices', {});
  const chain = await tpvApi.store('verifyInvoiceChain');
  $('#sbody').innerHTML = `<div class="card row"><span class="grow">${chain.ok
    ? `<span class="tag ok">✔ Numeración y huellas íntegras</span> <span class="muted">${chain.count} facturas</span>`
    : `<span class="tag err">⚠ Cadena alterada en ${esc(chain.broken_at)}</span>`}</span></div>
    <div class="card"><table class="t"><thead><tr><th>Factura</th><th>Fecha</th><th>Cliente</th><th class="right">Base</th><th class="right">IVA</th><th class="right">Total</th><th></th></tr></thead><tbody>
    ${list.map((f) => `<tr><td><b>${esc(f.invoice_number)}</b></td><td>${dEs(f.invoice_issued_at)}</td><td>${esc(f.invoice_customer.name)}<br><span class="muted">${esc(f.invoice_customer.nif)}</span></td>
      <td class="right">${eur(f.base_cents)}</td><td class="right">${eur(f.vat_cents)}</td><td class="right"><b>${eur(f.total_cents)}</b></td>
      <td class="right"><button class="btn sm" data-act="pdf" data-id="${f.id}">📄 Abrir PDF</button></td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">Todavía no hay facturas este año</td></tr>'}
    </tbody></table></div>`;
}

// ───────────────────────── CAJA ─────────────────────────
async function viewCash() {
  const [p, closures] = await Promise.all([tpvApi.store('previewClosure'), tpvApi.store('listClosures')]);
  const float0 = Number(S.settings.default_float_cents || 0);
  $('#view').innerHTML = `<h1>Caja</h1>
  <div class="stats">
    <div class="stat"><div class="k">Tickets sin cerrar</div><div class="v">${p.sales_count}</div></div>
    <div class="stat"><div class="k">Total ventas</div><div class="v">${eur(p.total_cents)}</div></div>
    <div class="stat"><div class="k">Efectivo</div><div class="v">${eur(p.cash_cents)}</div></div>
    <div class="stat"><div class="k">Tarjeta</div><div class="v">${eur(p.card_cents)}</div></div>
  </div>
  <div class="two">
    <div class="card"><h2>Cerrar caja</h2>
      <div class="form-grid">
        <label class="f">Fondo de caja inicial (€)<input id="float" inputmode="decimal" value="${inputEur(float0 * 1)}"></label>
        <label class="f">Efectivo contado (€)<input id="counted" inputmode="decimal" placeholder="0,00"></label>
        <label class="f full">Notas<input id="cnotes" placeholder="Opcional"></label>
      </div>
      ${keypadHtml(true)}
      <div class="bigline"><span>Efectivo esperado</span><b id="exp">${eur(float0 + p.cash_cents)}</b></div>
      <div class="bigline"><span>Diferencia</span><b id="dif">—</b></div>
      <div class="actions"><button class="btn gold" data-act="close-cash" ${p.sales_count || p.voided_count ? '' : 'disabled'}>🔒 Cerrar caja y listar</button></div>
    </div>
    <div class="card"><h2>IVA y más vendidos</h2><div class="muted">IVA desglosado</div>
      <table class="t"><thead><tr><th>IVA</th><th class="right">Base</th><th class="right">Cuota</th></tr></thead><tbody>
        ${p.vat_breakdown.map((b) => `<tr><td>${b.rate}%</td><td class="right">${eur(b.base)}</td><td class="right">${eur(b.vat)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Sin ventas</td></tr>'}</tbody></table>
      <div class="muted">Más vendidos</div><table class="t"><tbody>${p.top_products.slice(0, 6).map((t) => `<tr><td>${t.qty} ×</td><td>${esc(t.name)}</td><td class="right">${eur(t.total)}</td></tr>`).join('')}</tbody></table>
    </div>
  </div>
  <div class="card"><h2>Cierres anteriores</h2><table class="t"><thead><tr><th>Nº</th><th>Fecha</th><th class="right">Total</th><th class="right">Efectivo</th><th class="right">Tarjeta</th><th class="right">Diferencia</th><th></th></tr></thead><tbody>
    ${closures.map((c) => `<tr><td>${c.number}</td><td>${dEs(c.closed_at)} ${hhmm(c.closed_at)}</td><td class="right"><b>${eur(c.total_cents)}</b></td>
      <td class="right">${eur(c.cash_cents)}</td><td class="right">${eur(c.card_cents)}</td>
      <td class="right diff ${c.difference_cents === 0 ? 'ok' : 'bad'}">${c.difference_cents > 0 ? '+' : ''}${eur(c.difference_cents)}</td>
      <td class="right"><button class="btn sm" data-act="print-closure" data-id="${c.id}">🖨 Imprimir</button></td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">Aún no hay cierres</td></tr>'}</tbody></table></div>`;
  const upd = () => {
    const f = parseEur($('#float').value) ?? 0; const c = parseEur($('#counted').value);
    $('#exp').textContent = eur(f + p.cash_cents);
    const d = $('#dif');
    if (c == null) { d.textContent = '—'; d.className = ''; return; }
    const diff = c - (f + p.cash_cents);
    d.textContent = `${diff > 0 ? '+' : ''}${eur(diff)}`; d.className = diff === 0 ? 'diff ok' : 'diff bad';
  };
  $('#float').oninput = upd; $('#counted').oninput = upd;
  bindKeypad($('#view'), [$('#counted'), $('#float')], upd);
  $('#counted').focus();
}

async function closeCash() {
  const f = parseEur($('#float').value); const c = parseEur($('#counted').value);
  if (f == null || c == null) { toast('Rellena el fondo de caja y el efectivo contado', 'err'); return; }
  if (!(await confirmBox('Cerrar caja', 'Se cerrarán todos los tickets pendientes. Esta acción no se puede deshacer.', 'Cerrar caja'))) return;
  const closure = await safe(() => tpvApi.store('doClosure', { opening_float_cents: f, counted_cash_cents: c, notes: $('#cnotes').value }));
  if (!closure) return;
  toast(`Caja nº ${closure.number} cerrada`, 'ok');
  try { await tpvApi.printClosure(closure.id); } catch (e) { toast(`Cierre guardado, pero no se pudo imprimir: ${e.message}`, 'err'); }
  viewCash();
}

// ───────────────────────── CLIENTES ─────────────────────────
async function viewCustomers() {
  $('#view').innerHTML = `<h1>Clientes</h1><div class="row card"><input id="q" class="grow" placeholder="Buscar por nombre, NIF o teléfono…"><button class="btn gold" data-act="new-customer">+ Nuevo cliente</button></div><div class="card" id="cbody"></div>`;
  const paint = async () => {
    const list = await safe(() => tpvApi.store('listCustomers', $('#q').value)) || [];
    $('#cbody').innerHTML = `<table class="t"><thead><tr><th>Nombre</th><th>NIF/CIF</th><th>Teléfono</th><th>Población</th><th></th></tr></thead><tbody>
      ${list.map((c) => `<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.nif) || '<span class="tag err">falta</span>'}</td><td>${esc(c.phone)}</td><td>${esc(c.city)}</td>
        <td class="right"><button class="btn sm" data-act="edit-customer" data-id="${c.id}">Editar</button> <button class="btn sm danger" data-act="del-customer" data-id="${c.id}">Borrar</button></td></tr>`).join('')
        || '<tr><td colspan="5" class="empty">Sin clientes todavía</td></tr>'}</tbody></table>`;
  };
  $('#q').oninput = paint; await paint();
  S.repaint = paint;
}

// ───────────────────────── PRODUCTOS ─────────────────────────
async function viewProducts() {
  const [cats, prods] = [await tpvApi.store('listCategories'), await tpvApi.store('listProducts')];
  $('#view').innerHTML = `<h1>Productos</h1>
    <div class="row card"><span class="grow muted">Los precios incluyen IVA. Los productos retirados no aparecen en el TPV pero se conservan en las ventas antiguas.</span>
      <button class="btn" data-act="new-cat">+ Categoría</button><button class="btn gold" data-act="new-prod">+ Producto</button></div>
    ${cats.map((c) => `<div class="card"><div class="row"><h2 class="grow">${esc(c.icon)} ${esc(c.name)}</h2>
        <button class="btn sm" data-act="edit-cat" data-id="${c.id}">Renombrar</button><button class="btn sm danger" data-act="del-cat" data-id="${c.id}">Borrar</button></div>
      <table class="t"><tbody>${prods.filter((p) => p.category_id === c.id).map((p) => `<tr><td><b>${esc(p.name)}</b></td><td class="right">${eur(p.price_cents)}</td><td class="muted">IVA ${p.vat_rate}%</td>
        <td class="right"><button class="btn sm" data-act="edit-prod" data-id="${p.id}">Editar</button> <button class="btn sm danger" data-act="del-prod" data-id="${p.id}">Retirar</button></td></tr>`).join('')
        || '<tr><td class="muted">Sin productos</td></tr>'}</tbody></table></div>`).join('')}`;
}

function productForm(p = {}) {
  return new Promise((resolve) => {
    const m = openModal(`<h2>${p.id ? 'Editar producto' : 'Nuevo producto'}</h2>
      <div class="form-grid">
        <label class="f full">Nombre *<input id="p_name" value="${esc(p.name)}"></label>
        <label class="f">Categoría<select id="p_cat">${S.cats.map((c) => `<option value="${c.id}" ${c.id === (p.category_id || S.activeCat) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <label class="f">Precio con IVA (€)<input id="p_price" inputmode="decimal" value="${p.id ? inputEur(p.price_cents) : ''}"></label>
        <label class="f">IVA<select id="p_vat">${[10, 21, 4, 0].map((v) => `<option ${v === (p.vat_rate ?? 10) ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">Guardar</button></div>`);
    m.addEventListener('click', async (e) => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      if (x.dataset.x === 'no') { closeModal(); resolve(null); return; }
      const price = parseEur($('#p_price', m).value);
      if (price == null) { toast('Precio no válido', 'err'); return; }
      const saved = await safe(() => tpvApi.store('saveProduct', {
        id: p.id, sort: p.sort, name: $('#p_name', m).value, category_id: Number($('#p_cat', m).value),
        price_cents: price, vat_rate: Number($('#p_vat', m).value),
      }));
      if (saved) { closeModal(); resolve(saved); }
    });
  });
}

function categoryForm(c = {}) {
  return new Promise((resolve) => {
    const m = openModal(`<h2>${c.id ? 'Renombrar categoría' : 'Nueva categoría'}</h2>
      <div class="form-grid"><label class="f">Icono (emoji)<input id="k_icon" value="${esc(c.icon)}" maxlength="4"></label>
      <label class="f">Nombre *<input id="k_name" value="${esc(c.name)}"></label></div>
      <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">Guardar</button></div>`);
    m.addEventListener('click', async (e) => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      if (x.dataset.x === 'no') { closeModal(); resolve(null); return; }
      const saved = await safe(() => tpvApi.store('saveCategory', { id: c.id, sort: c.sort, active: 1, name: $('#k_name', m).value, icon: $('#k_icon', m).value }));
      if (saved) { closeModal(); resolve(saved); }
    });
  });
}

// ───────────────────────── AJUSTES ─────────────────────────
async function viewSettings() {
  const st = S.settings;
  const [printers, info] = await Promise.all([safe(() => tpvApi.printers()).then((r) => r || []), safe(() => tpvApi.appInfo())]);
  const opt = (sel) => `<option value="">Impresora predeterminada de Windows</option>${printers.map((p) => `<option ${p.name === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}`;
  const field = (k, label, extra = '') => `<label class="f ${extra}">${label}<input data-s="${k}" value="${esc(st[k])}"></label>`;
  $('#view').innerHTML = `<h1>Ajustes</h1>
  <div class="card"><h2>Datos de la empresa (salen en tickets y facturas)</h2><div class="form-grid">
    ${field('commercial_name', 'Nombre comercial')}${field('business_name', 'Razón social')}${field('nif', 'CIF')}${field('phone', 'Teléfono')}
    ${field('address', 'Dirección', 'full')}${field('zip', 'C. postal')}${field('city', 'Población')}${field('email', 'Email', 'full')}
    <label class="f full">Pie del ticket<textarea data-s="ticket_footer" rows="2">${esc(st.ticket_footer)}</textarea></label></div></div>
  <div class="card"><h2>Impresión</h2><div class="form-grid">
    <label class="f">Impresora de tickets (térmica)<select data-s="ticket_printer">${opt(st.ticket_printer)}</select></label>
    <label class="f">Ancho del rollo<select data-s="ticket_width_mm"><option value="80" ${st.ticket_width_mm !== '58' ? 'selected' : ''}>80 mm</option><option value="58" ${st.ticket_width_mm === '58' ? 'selected' : ''}>58 mm</option></select></label>
    <label class="f">Imprimir ticket al cobrar<select data-s="auto_print_ticket"><option value="1" ${st.auto_print_ticket === '1' ? 'selected' : ''}>Sí, automáticamente</option><option value="0" ${st.auto_print_ticket !== '1' ? 'selected' : ''}>No (sólo si lo pido)</option></select></label>
    <label class="f">Al abrir el programa<select data-s="fullscreen_start"><option value="1" ${st.fullscreen_start !== '0' ? 'selected' : ''}>Pantalla completa</option><option value="0" ${st.fullscreen_start === '0' ? 'selected' : ''}>Ventana normal</option></select></label>
    <label class="f">Fondo de caja habitual (€)<input id="s_float" inputmode="decimal" value="${inputEur(Number(st.default_float_cents || 0))}"></label>
  </div><div class="row"><button class="btn" data-act="test-print">🖨 Probar impresión</button><span class="muted">Las facturas se guardan como PDF en Documentos\\Comidacasera\\Facturas</span></div></div>
  <div class="card"><h2>Copias de seguridad</h2>
    <p class="muted">Se hace una copia automática al abrir y al cerrar el programa (en Documentos\\Comidacasera\\Copias de seguridad). Copia esa carpeta a un pendrive o a la nube de vez en cuando.</p>
    <div class="row"><button class="btn" data-act="backup">Hacer copia ahora</button><button class="btn" data-act="open-backups">Abrir carpeta</button></div></div>
  <div class="row"><button class="btn gold" data-act="save-settings">Guardar ajustes</button><span class="muted">Versión ${esc(info && info.version)}</span></div>`;
}

async function saveSettings() {
  const vals = {};
  document.querySelectorAll('[data-s]').forEach((el) => { vals[el.dataset.s] = el.value; });
  const fl = parseEur($('#s_float').value);
  vals.default_float_cents = String(fl ?? 0);
  S.settings = await safe(() => tpvApi.store('saveSettings', vals)) || S.settings;
  toast('Ajustes guardados', 'ok');
}

// ───────────────────────── Acciones (delegación de eventos) ─────────────────────────
const A = {
  'fullscreen': () => safe(() => tpvApi.toggleFullscreen()),
  'quit': async () => { if (await confirmBox('Salir', '¿Cerrar el programa? Se hará una copia de seguridad automática.', 'Salir')) tpvApi.quit(); },
  'clear': () => resetSale(),
  'pick-customer': async () => { const c = await pickCustomer(); if (c) { S.customer = c; paintCart(); } },
  'unset-customer': () => { S.customer = null; paintCart(); },
  'pay-cash': () => payCash(),
  'pay-card': () => payCard(),

  'reprint': (el) => safe(async () => { await tpvApi.printTicket(Number(el.dataset.id)); toast('Ticket enviado a la impresora', 'ok'); }),
  'pdf': (el) => safe(() => tpvApi.invoicePdf(Number(el.dataset.id))),
  'invoice': async (el) => {
    const c = await pickCustomer(); if (!c) return;
    const sale = await safe(() => tpvApi.store('invoiceSale', Number(el.dataset.id), c.id));
    if (sale) { toast(`Factura ${sale.invoice_number} emitida`, 'ok'); await safe(() => tpvApi.invoicePdf(sale.id)); viewSales(); }
  },
  'void': async (el) => {
    const m = openModal(`<h2>Anular ticket</h2><label class="f">Motivo *<input id="why" placeholder="Ej.: error al cobrar"></label>
      <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn danger" data-x="ok">Anular ticket</button></div>`);
    m.addEventListener('click', async (e) => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      if (x.dataset.x === 'no') { closeModal(); return; }
      const r = await safe(() => tpvApi.store('voidSale', Number(el.dataset.id), $('#why', m).value));
      if (r) { closeModal(); toast('Ticket anulado', 'ok'); viewSales(); }
    });
  },

  'close-cash': () => closeCash(),
  'print-closure': (el) => safe(async () => { await tpvApi.printClosure(Number(el.dataset.id)); toast('Enviado a la impresora', 'ok'); }),

  'new-customer': async () => { if (await customerForm()) S.repaint(); },
  'edit-customer': async (el) => { const c = await safe(() => tpvApi.store('getCustomer', Number(el.dataset.id))); if (c && await customerForm(c)) S.repaint(); },
  'del-customer': async (el) => {
    if (await confirmBox('Borrar cliente', 'Las facturas ya emitidas conservan sus datos. ¿Borrar este cliente?', 'Borrar')) {
      await safe(() => tpvApi.store('deleteCustomer', Number(el.dataset.id))); S.repaint();
    }
  },

  'new-cat': async () => { if (await categoryForm()) go('products'); },
  'edit-cat': async (el) => { const c = S.cats.find((x) => x.id === Number(el.dataset.id)); if (c && await categoryForm(c)) go('products'); },
  'del-cat': async (el) => {
    if (await confirmBox('Borrar categoría', 'Sólo se puede borrar si no tiene productos activos.', 'Borrar')) {
      if (await safe(() => tpvApi.store('deleteCategory', Number(el.dataset.id)))) go('products');
    }
  },
  'new-prod': async () => { if (await productForm()) go('products'); },
  'edit-prod': async (el) => { const p = S.prods.find((x) => x.id === Number(el.dataset.id)); if (p && await productForm(p)) go('products'); },
  'del-prod': async (el) => {
    if (await confirmBox('Retirar producto', 'Dejará de aparecer en el TPV. Las ventas antiguas no cambian.', 'Retirar')) {
      await safe(() => tpvApi.store('deleteProduct', Number(el.dataset.id))); go('products');
    }
  },

  'save-settings': () => saveSettings(),
  'backup': () => safe(async () => { await tpvApi.backupNow(); toast('Copia de seguridad creada', 'ok'); }),
  'open-backups': () => safe(() => tpvApi.openBackupFolder()),
  'test-print': () => safe(async () => {
    await saveSettings();
    await tpvApi.printTest(); // ticket de muestra: no se guarda como venta
    toast('Prueba enviada a la impresora', 'ok');
  }),
};

document.body.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (el && A[el.dataset.act]) A[el.dataset.act](el);
});
$('#nav').addEventListener('click', (e) => { const b = e.target.closest('[data-nav]'); if (b) go(b.dataset.nav); });

function tick() {
  $('#clock').textContent = new Date().toLocaleString('es-ES', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
setInterval(tick, 20000); tick();
go('tpv');
