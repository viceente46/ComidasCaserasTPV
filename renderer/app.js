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
  tableId: null, tableOrder: null, // mesa abierta en la pantalla «Mesas»
  editFloor: false,                // modo «Editar plano» (arrastrar mesas)
  wantTicket: true,                // ¿imprimir ticket en el cobro en curso?
};

// Lo que falle en la pantalla queda anotado en el registro (ventana Diagnóstico).
window.addEventListener('error', (e) => tpvApi.logRenderer('error', `${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => tpvApi.logRenderer('error', `Promesa rechazada: ${(e.reason && (e.reason.stack || e.reason.message)) || e.reason}`));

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
function openModal(html, { wide = false, locked = false, onMount } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="backdrop"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
  if (locked) document.onkeydown = null; // aviso obligatorio: sólo se cierra con sus botones
  else {
    root.querySelector('.backdrop').addEventListener('mousedown', (e) => { if (e.target.classList.contains('backdrop')) closeModal(); });
    document.onkeydown = (e) => { if (e.key === 'Escape') closeModal(); };
  }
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
const VIEWS = { tpv: viewTPV, tables: viewTables, sales: viewSales, cash: viewCash, customers: viewCustomers, products: viewProducts, settings: viewSettings };

async function go(view) {
  S.view = view;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
  await safe(async () => { await loadCatalog(); await VIEWS[view](); });
}

// ───────────────────────── VENDER ─────────────────────────
const cartLines = () => [...S.cart.entries()].map(([id, qty]) => ({ p: S.prods.find((x) => x.id === id), qty })).filter((l) => l.p);
const cartTotal = () => cartLines().reduce((s, l) => s + l.p.price_cents * l.qty, 0);

/** ¿Estamos apuntando en una mesa (cuenta guardada en la BD) o en el mostrador (carrito en memoria)? */
const inTable = () => S.view === 'tables' && S.tableId != null && !!S.tableOrder;
const orderLines = () => (inTable()
  ? S.tableOrder.lines.map((l) => ({ p: { id: l.product_id, name: l.name, price_cents: l.unit_price_cents }, qty: l.qty }))
  : cartLines());
const orderTotal = () => (inTable() ? S.tableOrder.total_cents : cartTotal());

function tableHead() {
  if (!inTable()) return '<h2>Ticket actual</h2>';
  const t = S.tableOrder.table;
  return `<div class="thead"><button class="btn sm" data-act="back-floor">← Mesas</button><h2>${t.kind === 'velador' ? '🪑' : '🛋️'} ${esc(t.name)}</h2></div>`;
}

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
      ${tableHead()}
      <div class="lines" id="lines"></div>
      <div class="tfoot">
        <div id="custbox"></div>
        <div class="total"><span>TOTAL</span><span id="total">0,00 €</span></div>
        <div class="row"><button class="btn grow" data-act="clear">Vaciar</button>${inTable() ? '<button class="btn grow" data-act="print-bill">🖨 Cuenta</button>' : ''}<button class="btn grow" data-act="pick-customer">🧾 Factura a cliente</button></div>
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

async function addToCart(id, delta) {
  if (inTable()) { // la cuenta de la mesa se guarda en la base de datos en cada toque
    const order = await safe(() => tpvApi.store('setTableItem', S.tableId, id, delta));
    if (order) { S.tableOrder = order; paintCart(); }
    return;
  }
  const next = (S.cart.get(id) || 0) + delta;
  if (next <= 0) S.cart.delete(id); else S.cart.set(id, Math.min(next, 99));
  paintCart();
}

function paintCart() {
  const lines = orderLines();
  const box = $('#lines'); if (!box) return;
  box.innerHTML = lines.length ? lines.map(({ p, qty }) => `
    <div class="line"><span class="nm">${esc(p.name)}</span><span class="right"><b>${eur(p.price_cents * qty)}</b></span>
      <span class="muted">${eur(p.price_cents)} c/u</span>
      <span class="qty"><button data-id="${p.id}" data-q="-1">−</button><b>${qty}</b><button data-id="${p.id}" data-q="1">+</button></span>
    </div>`).join('') : '<div class="empty">Toca un producto para añadirlo</div>';
  $('#total').textContent = eur(orderTotal());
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

/** Pregunta «¿con ticket o sin ticket?» dentro de la ventana de cobro (por defecto, lo que diga Ajustes). */
function ticketChoiceHtml() {
  const on = S.wantTicket;
  return `<div class="tkbox"><span>Ticket en papel</span><div class="seg">
    <button type="button" data-tk="1" class="${on ? 'on' : ''}">🖨 Con ticket</button>
    <button type="button" data-tk="0" class="${on ? '' : 'on'}">🚫 Sin ticket</button></div></div>`;
}
function bindTicketChoice(m) {
  m.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tk]'); if (!b) return;
    S.wantTicket = b.dataset.tk === '1';
    m.querySelectorAll('[data-tk]').forEach((x) => x.classList.toggle('on', x === b));
  });
}

/** Manda el ticket a la impresora térmica. Si falla, la venta ya está guardada y se ofrece reintentar. */
async function printTicketSafe(saleId) {
  for (;;) {
    try { await tpvApi.printTicket(saleId); return true; } catch (e) {
      const retry = await new Promise((resolve) => {
        const m = openModal(`<h2>⚠ No se ha podido imprimir el ticket</h2><p>${esc(e.message)}</p>
          <p class="muted">La venta ya está cobrada y guardada. Revisa que la impresora esté encendida, con papel y bien conectada. Podrás reimprimir el ticket desde «Ventas».</p>
          <div class="actions"><button class="btn" data-x="skip">Seguir sin ticket</button><button class="btn gold" data-x="retry">🖨 Reintentar</button></div>`, { locked: true });
        m.addEventListener('click', (ev) => { const x = ev.target.closest('[data-x]'); if (!x) return; closeModal(); resolve(x.dataset.x === 'retry'); });
      });
      if (!retry) return false;
    }
  }
}

async function finishSaleInner(method, cashGiven) {
  const wantTicket = S.wantTicket;
  const invoice = !!S.customer;
  const common = { payment_method: method, cash_given_cents: cashGiven, customer_id: S.customer ? S.customer.id : null, invoice };
  const wasTable = inTable();
  const sale = await safe(() => (wasTable
    ? tpvApi.store('chargeTable', { table_id: S.tableId, ...common })
    : tpvApi.store('createSale', { items: cartLines().map((l) => ({ product_id: l.p.id, qty: l.qty })), ...common })));
  if (!sale) return;
  closeModal();
  if (wasTable) { S.tableId = null; S.tableOrder = null; S.customer = null; } else resetSale();
  let msg = `Cobrado ${eur(sale.total_cents)}`;
  if (sale.change_cents) msg += ` · Cambio ${eur(sale.change_cents)}`;
  if (wantTicket && !(await printTicketSafe(sale.id))) msg += ' · sin ticket';
  if (invoice) {
    try { await tpvApi.invoicePdf(sale.id); msg += ` · Factura ${sale.invoice_number}`; } catch (e) { toast(e.message, 'err'); }
  }
  if (wasTable) await safe(() => go('tables')); // vuelve al plano con la mesa ya libre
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
  const total = orderTotal();
  if (!total) { toast('La cuenta está vacía', 'err'); return; }
  S.wantTicket = S.settings.auto_print_ticket === '1';
  const quick = [5, 10, 20, 50].filter((n) => n * 100 >= total);
  const m = openModal(`<h2>Cobro en efectivo</h2>
    <div class="bigline"><span>Total</span><b>${eur(total)}</b></div>
    <label class="f">Entregado<input id="given" inputmode="decimal" value="${inputEur(total)}"></label>
    <div class="quick"><button class="btn" data-g="${total}">Justo</button>${quick.map((n) => `<button class="btn" data-g="${n * 100}">${n} €</button>`).join('')}</div>
    ${keypadHtml()}
    <div class="bigline"><span>Cambio</span><b id="chg">0,00 €</b></div>
    ${ticketChoiceHtml()}
    <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">Cobrar</button></div>`, { wide: false });
  const inp = $('#given', m); inp.select(); bindTicketChoice(m);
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
  const total = orderTotal();
  if (!total) { toast('La cuenta está vacía', 'err'); return; }
  S.wantTicket = S.settings.auto_print_ticket === '1';
  const m = openModal(`<h2>Cobro con tarjeta</h2>
    <div class="bigline"><span>Total</span><b>${eur(total)}</b></div>
    <p class="muted">Cobra en el datáfono y confirma cuando haya aprobado el pago.</p>
    ${ticketChoiceHtml()}
    <div class="actions"><button class="btn" data-x="no">Cancelar</button><button class="btn gold" data-x="ok">✔ Cobrado con tarjeta</button></div>`);
  bindTicketChoice(m);
  m.addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]'); if (!x) return;
    if (x.dataset.x === 'ok') finishSale('tarjeta', null); else closeModal();
  });
}

// ───────────────────────── MESAS ─────────────────────────
async function viewTables() {
  if (S.tableId != null) { // dentro de una mesa: misma pantalla de venta, pero la cuenta vive en la BD
    S.tableOrder = await tpvApi.store('getTableOrder', S.tableId);
    viewTPV();
    return;
  }
  const tables = await tpvApi.store('listTables');
  const open = tables.filter((t) => t.items > 0);
  $('#view').innerHTML = `<div class="floor-top"><h1>Mesas</h1>
      <div class="legend"><span><i></i>Libre</span><span><i class="busy"></i>Con cuenta (${open.length})</span>
      <span>${eur(open.reduce((a, t) => a + t.total_cents, 0))} por cobrar</span>
      ${S.editFloor ? '<button class="btn sm" data-act="reset-floor">↺ Plano por defecto</button>' : ''}
      <button class="btn sm ${S.editFloor ? 'gold' : ''}" data-act="edit-floor">${S.editFloor ? '✔ Terminar de editar' : '✏ Editar plano'}</button></div></div>
    <div class="floor ${S.editFloor ? 'editing' : ''}" id="floor">
      <div class="street"><span class="street-label">CALLE</span></div>
      <span class="deco tree" style="left:9%;top:57%">🌳</span><span class="deco tree" style="left:30%;top:60%">🌳</span>
      <span class="deco tree" style="left:50%;top:57%">🌳</span><span class="deco tree" style="left:57%;top:78%">🌳</span>
      <span class="deco car" style="left:21%;top:84%">🚗</span><span class="deco car" style="left:42%;top:90%;transform:scaleX(-1)">🚙</span>
      <div class="paving"></div>
      <svg class="lshape" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0.4,0.5 99.6,0.5 99.6,99.5 62,99.5 62,52 0.4,52"/></svg>
      <div class="awning"></div><div class="wallr"></div>
      <span class="facade-label">🍗 COMIDACASERA</span>
      ${S.editFloor ? '<div class="edit-hint">Arrastra cada mesa hasta su sitio real. Se guarda solo.</div>' : ''}
      ${tables.map((t) => `<button class="tbl ${t.kind} ${t.items ? 'busy' : ''}" style="left:${t.x}%;top:${t.y}%" data-table="${t.id}" aria-label="${esc(t.name)}">
        <span class="top"></span><span class="lab"><b>${esc(t.name)}</b><em>${t.items ? eur(t.total_cents) : 'Libre'}</em></span></button>`).join('')}
    </div>`;
  if (S.editFloor) { enableFloorDrag($('#floor')); return; }
  $('#floor').onclick = async (e) => {
    const b = e.target.closest('[data-table]'); if (!b) return;
    S.tableId = Number(b.dataset.table); S.customer = null;
    await safe(() => go('tables'));
  };
}

/** Modo «Editar plano»: arrastrar una mesa con el dedo o el ratón y guardar su nueva posición. */
function enableFloorDrag(floor) {
  let drag = null;
  const clamp = (v) => Math.min(97, Math.max(3, v));
  floor.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-table]'); if (!b) return;
    drag = { b, id: Number(b.dataset.table), x: null, y: null };
    b.setPointerCapture(e.pointerId); e.preventDefault();
  });
  floor.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = floor.getBoundingClientRect();
    drag.x = clamp(((e.clientX - r.left) / r.width) * 100); drag.y = clamp(((e.clientY - r.top) / r.height) * 100);
    drag.b.style.left = `${drag.x}%`; drag.b.style.top = `${drag.y}%`;
  });
  const end = async () => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.x != null) await safe(() => tpvApi.store('moveTable', d.id, Math.round(d.x * 10) / 10, Math.round(d.y * 10) / 10));
  };
  floor.addEventListener('pointerup', end); floor.addEventListener('pointercancel', end);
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
      <td>${String(s.ticket_number).padStart(5, '0')}${s.table_name ? `<br><span class="muted">${esc(s.table_name)}</span>` : ''}</td><td>${hhmm(s.created_at)}</td><td>${s.payment_method === 'efectivo' ? '💶 Efectivo' : '💳 Tarjeta'}</td>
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
  ${p.open_tables ? `<div class="card warn">⚠ Hay <b>${p.open_tables}</b> ${p.open_tables === 1 ? 'mesa' : 'mesas'} con la cuenta sin cobrar. No entran en este cierre hasta que se cobren.</div>` : ''}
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
    <label class="f">Ticket al cobrar (opción por defecto)<select data-s="auto_print_ticket"><option value="1" ${st.auto_print_ticket === '1' ? 'selected' : ''}>Con ticket (se imprime solo)</option><option value="0" ${st.auto_print_ticket !== '1' ? 'selected' : ''}>Sin ticket</option></select></label>
    <label class="f">Al abrir el programa<select data-s="fullscreen_start"><option value="1" ${st.fullscreen_start !== '0' ? 'selected' : ''}>Pantalla completa</option><option value="0" ${st.fullscreen_start === '0' ? 'selected' : ''}>Ventana normal</option></select></label>
    <label class="f">Fondo de caja habitual (€)<input id="s_float" inputmode="decimal" value="${inputEur(Number(st.default_float_cents || 0))}"></label>
  </div><div class="row"><button class="btn" data-act="test-print">🖨 Probar impresión</button><span class="muted">Las facturas se guardan como PDF en Documentos\\Comidacasera\\Facturas</span></div></div>
  <div class="card"><h2>Copias de seguridad</h2>
    <p class="muted">Se hace una copia automática al abrir, cada hora, al cerrar caja y al cerrar el programa (en Documentos\\Comidacasera\\Copias de seguridad). Copia esa carpeta a un pendrive o a la nube de vez en cuando.</p>
    <div class="form-grid" style="margin-bottom:12px"><label class="f full">Segunda copia en otra carpeta (pendrive, OneDrive, Dropbox…) — opcional<input data-s="backup_extra_dir" placeholder="Ej.: E:\\Copias TPV   o   C:\\Users\\Pepe\\OneDrive\\Copias TPV" value="${esc(st.backup_extra_dir)}"></label></div>
    <div class="row"><button class="btn" data-act="backup">Hacer copia ahora</button><button class="btn" data-act="open-backups">Abrir carpeta</button></div></div>
  <div class="card"><h2>Estado del sistema</h2>
    <p class="muted">Comprueba la base de datos, consulta los errores registrados, repara o recupera una copia de seguridad. Atajo: Ctrl + Mayús + D.</p>
    <div class="row"><button class="btn" data-act="diag">🛠 Abrir diagnóstico</button></div></div>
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

// ───────────────────────── DIAGNÓSTICO ─────────────────────────
const fmtDT = (iso) => { const d = new Date(iso); return `${d.toLocaleDateString('es-ES')} ${d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`; };
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

function healthProblems(d) {
  const h = d.health; const out = [];
  if (!h.integrity_ok) out.push('La base de datos tiene errores de integridad');
  if (h.foreign_key_problems) out.push('Hay datos con referencias rotas');
  if (h.tickets.gaps || h.tickets.duplicates) out.push('La numeración de tickets tiene huecos o repetidos');
  if (h.totals_mismatch) out.push('Hay tickets cuyo total no coincide con sus líneas');
  if (!h.invoice_chain.ok) out.push(`La cadena de facturas está alterada en ${h.invoice_chain.broken_at}`);
  if (d.startup && (d.startup.recovered || !d.startup.ok)) out.push('Al arrancar hubo que recuperar una copia de seguridad');
  return out;
}

async function openDiagnostics(note = '') {
  const [d, logs] = await Promise.all([safe(() => tpvApi.diagInfo()), safe(() => tpvApi.diagLogs(true))]);
  if (!d) return;
  const h = d.health; const problems = healthProblems(d);
  const row = (ok, label, detail = '') => `<div class="chk ${ok ? 'ok' : 'bad'}"><span class="ic">${ok ? '✔' : '✖'}</span><b>${esc(label)}</b><span class="muted">${esc(detail)}</span></div>`;
  const info = (label, detail) => `<div class="chk"><span class="ic">ℹ</span><b>${esc(label)}</b><span class="muted">${esc(detail)}</span></div>`;
  const last = d.backups[0];
  const m = openModal(`<h2>🛠 Diagnóstico ${problems.length ? '<span class="tag err">Requiere atención</span>' : '<span class="tag ok">Todo en orden</span>'}</h2>
    ${note ? `<div class="banner">${esc(note)}</div>` : ''}
    ${problems.length ? `<div class="banner">${problems.map((x) => `• ${esc(x)}`).join('<br>')}</div>` : ''}
    <div class="diag-grid">
      <div class="card"><h3>Comprobaciones</h3>
        ${row(h.integrity_ok, 'Base de datos íntegra', h.integrity_ok ? mb(d.db_bytes) : h.integrity.join(' · '))}
        ${row(!h.foreign_key_problems, 'Sin referencias rotas')}
        ${row(!h.tickets.gaps && !h.tickets.duplicates, 'Tickets sin huecos ni repetidos', `${h.tickets.count} tickets`)}
        ${row(!h.totals_mismatch && !h.orphan_items, 'Los totales cuadran con las líneas')}
        ${row(h.invoice_chain.ok, 'Cadena de facturas íntegra', `${h.invoice_chain.count ?? 0} facturas`)}
        ${row(d.journal_mode === 'wal' && d.synchronous === 'FULL', 'Guardado seguro ante cortes de luz', `${d.journal_mode.toUpperCase()} · ${d.synchronous}`)}
        ${row(!!last, 'Copias de seguridad', last ? `última: ${fmtDT(last.mtime)} · ${d.backups_total} guardadas` : 'no hay ninguna')}
        ${info('Mesas con cuenta abierta', String(h.open_tables))}
        ${info('Ventas sin cerrar en caja', String(h.pending_sales))}
        ${info('Programa', `v${d.version} · Electron ${d.electron} · abierto hace ${d.uptime_min} min`)}
      </div>
      <div class="card"><h3>Acciones</h3><div class="diag-btns">
        <button class="btn" data-d="recheck">🔍 Volver a comprobar</button>
        <button class="btn" data-d="backup">💾 Hacer copia ahora</button>
        <button class="btn" data-d="repair">🔧 Reparar base de datos</button>
        <button class="btn" data-d="report">📄 Guardar informe para soporte</button>
        <button class="btn" data-d="logs">📁 Abrir carpeta de registros</button>
        <button class="btn" data-d="devtools">🧰 Herramientas de desarrollador</button>
        <button class="btn" data-d="restart">⟳ Reiniciar el programa</button>
      </div><p class="muted" style="margin:10px 0 0">«Reparar» reconstruye los índices y compacta el registro de la base de datos; antes hace una copia automática.</p></div>
    </div>
    <div class="card"><h3>Copias de seguridad (recuperar una)</h3>
      <table class="t"><tbody>${d.backups.map((b) => `<tr><td>${esc(b.name.replace(/^comidacasera-/, '').replace(/\.db$/, ''))}</td><td class="muted">${mb(b.size)}</td>
        <td class="right"><button class="btn sm" data-restore="${esc(b.name)}">↩ Restaurar</button></td></tr>`).join('') || '<tr><td class="empty">Sin copias</td></tr>'}</tbody></table></div>
    <div class="card"><h3>Registro de errores y avisos</h3>
      <label class="chkline"><input type="checkbox" id="onlyerr" checked> Sólo errores y avisos (desmarca para ver todo)</label>
      <pre class="logbox" id="logbox"></pre></div>
    <details class="card"><summary>Consultar datos (sólo lectura)</summary>
      <textarea id="sql" rows="3" spellcheck="false">SELECT ticket_number, created_at, payment_method, total_cents, table_name FROM sales ORDER BY id DESC LIMIT 20</textarea>
      <div class="row" style="margin-top:8px"><button class="btn sm" data-d="sql">▶ Ejecutar</button><span class="muted" id="sqlinfo">Sólo se admiten SELECT; no se puede modificar nada.</span></div>
      <div class="sqlout" id="sqlout"></div></details>
    <div class="actions"><button class="btn gold" data-x="close">Cerrar</button></div>`, { wide: true });
  m.classList.add('diag'); m.scrollTop = 0;

  const paintLogs = (lines) => {
    const box = $('#logbox', m);
    box.innerHTML = lines && lines.length
      ? lines.map((l) => `<div class="${/\[ERROR\]/.test(l) ? 'e' : /\[WARN\]/.test(l) ? 'w' : ''}">${esc(l)}</div>`).join('')
      : '<div class="muted">Nada que mostrar. ✔</div>';
    box.scrollTop = box.scrollHeight;
  };
  paintLogs(logs); m.scrollTop = 0;
  $('#onlyerr', m).onchange = async (e) => paintLogs(await safe(() => tpvApi.diagLogs(e.target.checked)));

  m.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]'); if (x) { closeModal(); return; }
    const r = e.target.closest('[data-restore]');
    if (r) {
      if (await confirmBox('Restaurar copia', `Se sustituirá la base de datos actual por la copia «${r.dataset.restore}». Antes se guarda una copia de lo actual y el programa se reiniciará. Se perderán las ventas hechas después de esa copia. ¿Continuar?`, 'Restaurar y reiniciar')) {
        await safe(() => tpvApi.diagRestore(r.dataset.restore));
      } else openDiagnostics();
      return;
    }
    const b = e.target.closest('[data-d]'); if (!b) return;
    const act = b.dataset.d;
    if (act === 'recheck') openDiagnostics('Comprobado de nuevo.');
    else if (act === 'backup') { await safe(() => tpvApi.backupNow()); openDiagnostics('Copia de seguridad creada.'); }
    else if (act === 'report') { const f = await safe(() => tpvApi.diagReport()); if (f) toast('Informe guardado en Documentos\\Comidacasera\\Diagnostico', 'ok'); }
    else if (act === 'logs') safe(() => tpvApi.openLogs());
    else if (act === 'devtools') safe(() => tpvApi.devTools());
    else if (act === 'restart') { if (await confirmBox('Reiniciar', '¿Reiniciar el programa? Las cuentas de las mesas se conservan.', 'Reiniciar')) tpvApi.restart(); else openDiagnostics(); }
    else if (act === 'repair') {
      if (await confirmBox('Reparar base de datos', 'Se hará una copia de seguridad y después se reconstruirán los índices. Tarda unos segundos. ¿Continuar?', 'Reparar')) {
        const res = await safe(() => tpvApi.diagRepair());
        openDiagnostics(res ? (res.integrity_ok ? 'Reparación terminada: la base de datos está íntegra.' : 'Reparación terminada, pero la base de datos sigue con errores: restaura una copia de seguridad.') : '');
      } else openDiagnostics();
    } else if (act === 'sql') {
      try {
        const out = await tpvApi.diagSql($('#sql', m).value);
        $('#sqlinfo', m).textContent = `${out.total} filas${out.total > out.rows.length ? ` (se muestran ${out.rows.length})` : ''}`;
        $('#sqlout', m).innerHTML = `<table class="t"><thead><tr>${out.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${out.rows.map((rw) => `<tr>${rw.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      } catch (err) { $('#sqlinfo', m).textContent = err.message; $('#sqlout', m).innerHTML = ''; }
    }
  });
}

/** Revisión silenciosa al abrir y cada 30 minutos: si algo falla, aparece un aviso rojo en la barra lateral. */
async function checkHealth() {
  try {
    const d = await tpvApi.diagInfo();
    const problems = healthProblems(d);
    const btn = $('#diagalert');
    btn.hidden = problems.length === 0;
    return d;
  } catch (_) { return null; }
}

// ───────────────────────── Acciones (delegación de eventos) ─────────────────────────
const A = {
  'fullscreen': () => safe(() => tpvApi.toggleFullscreen()),
  'quit': async () => { if (await confirmBox('Salir', '¿Cerrar el programa? Se hará una copia de seguridad automática.', 'Salir')) tpvApi.quit(); },
  'clear': async () => {
    if (!inTable()) { resetSale(); return; }
    if (!orderLines().length) return;
    if (await confirmBox('Vaciar la mesa', `Se borrará todo lo apuntado en ${S.tableOrder.table.name}. ¿Seguro?`, 'Vaciar')) {
      const o = await safe(() => tpvApi.store('clearTable', S.tableId));
      if (o) { S.tableOrder = o; S.customer = null; paintCart(); }
    }
  },
  'edit-floor': () => { S.editFloor = !S.editFloor; go('tables'); },
  'reset-floor': async () => { if (await confirmBox('Plano por defecto', 'Las mesas volverán a su sitio original en el plano en L. Las cuentas abiertas no se tocan.', 'Restablecer')) { await safe(() => tpvApi.store('resetTableLayout')); go('tables'); } },
  'back-floor': () => { S.tableId = null; S.tableOrder = null; S.customer = null; go('tables'); },
  'print-bill': () => safe(async () => { await tpvApi.printBill(S.tableId); toast('Cuenta enviada a la impresora', 'ok'); }),
  'diag': () => openDiagnostics(),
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
$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('[data-nav]'); if (!b) return;
  if (b.dataset.nav === 'tables') { S.tableId = null; S.tableOrder = null; S.customer = null; S.editFloor = false; } // «Mesas» siempre abre el plano
  go(b.dataset.nav);
});
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') { e.preventDefault(); openDiagnostics(); } });

function tick() {
  $('#clock').textContent = new Date().toLocaleString('es-ES', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
setInterval(tick, 20000); tick();
go('tpv');
checkHealth().then((d) => {
  if (d && d.startup && (d.startup.recovered || !d.startup.ok)) openDiagnostics(d.startup.recovered ? `Al arrancar se recuperó la copia «${d.startup.recovered}».` : d.startup.message);
});
setInterval(checkHealth, 30 * 60 * 1000);
