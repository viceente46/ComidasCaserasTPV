'use strict';
/**
 * Plantillas HTML de ticket (rollo 80/58 mm), factura (A4) e informe de cierre.
 * Son funciones puras: reciben datos y devuelven un documento HTML listo para imprimir.
 */
const fs = require('fs');
const path = require('path');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (cents) => `${(cents / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const dateEs = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '');
const timeEs = (s) => (s ? s.slice(11, 16) : '');
const nl2br = (s) => esc(s).replace(/\n/g, '<br>');
const PAY = { efectivo: 'Efectivo', tarjeta: 'Tarjeta' };

const logoCache = {};
/** variant: 'small' (color, para factura) o 'ticket' (blanco y negro, para térmica). */
function logoDataUri(variant = 'small') {
  if (logoCache[variant] !== undefined) return logoCache[variant];
  const file = variant === 'ticket' ? 'logo-ticket.png' : 'logo-small.png';
  try {
    logoCache[variant] = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, '..', 'assets', file)).toString('base64')}`;
  } catch (_) { logoCache[variant] = ''; }
  return logoCache[variant];
}

function companyLines(st) {
  const lines = [];
  if (st.business_name) lines.push(esc(st.business_name));
  if (st.nif) lines.push(`CIF/NIF: ${esc(st.nif)}`);
  const addr = [st.address, [st.zip, st.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  if (addr) lines.push(esc(addr));
  if (st.phone) lines.push(`Tel. ${esc(st.phone)}`);
  if (st.email) lines.push(esc(st.email));
  return lines;
}

// ───────────────────────── Ticket (térmica) ─────────────────────────
function ticketHtml(sale, st) {
  const w = Number(st.ticket_width_mm) === 58 ? 58 : 80;
  const rows = sale.items.map((i) => `
    <tr><td class="q">${i.qty}</td><td>${esc(i.name)}</td><td class="r">${money(i.qty * i.unit_price_cents)}</td></tr>`).join('');
  const vat = sale.vat_breakdown.map((b) => `
    <tr><td>${b.rate}%</td><td class="r">${money(b.base)}</td><td class="r">${money(b.vat)}</td></tr>`).join('');
  const inv = sale.invoice_number ? `<div class="c b">FACTURA ${esc(sale.invoice_number)}</div>` : '';
  const cust = sale.invoice_customer
    ? `<div class="sep"></div><div>Cliente: ${esc(sale.invoice_customer.name)}<br>NIF: ${esc(sale.invoice_customer.nif)}</div>` : '';
  const logo = logoDataUri('ticket');
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
    @page { size: ${w}mm auto; margin: 0 }
    * { box-sizing: border-box }
    body { width: ${w - 6}mm; margin: 0 3mm; padding: 3mm 0 6mm; font: ${w === 58 ? 10 : 12}px/1.35 "Courier New", monospace; color: #000 }
    .c { text-align: center } .b { font-weight: 700 } .r { text-align: right } .q { width: 6mm; vertical-align: top }
    img.logo { width: ${w === 58 ? 26 : 34}mm; display: block; margin: 0 auto 2mm }
    table { width: 100%; border-collapse: collapse } td { padding: 1px 0; vertical-align: top }
    .sep { border-top: 1px dashed #000; margin: 2mm 0 }
    .total { font-size: ${w === 58 ? 14 : 17}px; font-weight: 700; display: flex; justify-content: space-between }
    .small { font-size: ${w === 58 ? 8 : 10}px }
  </style></head><body>
    ${logo ? `<img class="logo" src="${logo}">` : ''}
    <div class="c b" style="font-size:14px">${esc(st.commercial_name || st.business_name)}</div>
    <div class="c small">${companyLines(st).join('<br>')}</div>
    <div class="sep"></div>
    ${inv}
    ${sale.bill_title
      ? `<div class="c b" style="font-size:14px">CUENTA · ${esc(sale.bill_title)}</div><div class="c">${dateEs(sale.created_at)} ${timeEs(sale.created_at)}</div>`
      : `<div>Ticket nº ${String(sale.ticket_number).padStart(5, '0')}<br>${dateEs(sale.created_at)} ${timeEs(sale.created_at)}</div>`}
    <div class="sep"></div>
    <table>${rows}</table>
    <div class="sep"></div>
    <div class="total"><span>TOTAL</span><span>${money(sale.total_cents)}</span></div>
    ${sale.bill_title ? '<div class="c b small">Documento informativo · no válido como ticket ni factura</div>' : `<div>${PAY[sale.payment_method] || sale.payment_method}${sale.cash_given_cents != null
      ? ` · Entregado ${money(sale.cash_given_cents)} · Cambio ${money(sale.change_cents)}` : ''}</div>`}
    <div class="sep"></div>
    <table class="small"><tr><td>IVA</td><td class="r">Base</td><td class="r">Cuota</td></tr>${vat}</table>
    ${cust}
    <div class="sep"></div>
    <div class="c small">${nl2br(st.ticket_footer)}</div>
  </body></html>`;
}

// ───────────────────────── Factura (A4) ─────────────────────────
function invoiceHtml(sale, st) {
  const c = sale.invoice_customer || {};
  const logo = logoDataUri();
  const rows = sale.items.map((i) => {
    const gross = i.qty * i.unit_price_cents;
    return `<tr><td>${esc(i.name)}</td><td class="r">${i.qty}</td><td class="r">${money(i.unit_price_cents)}</td>
      <td class="r">${i.vat_rate}%</td><td class="r">${money(gross)}</td></tr>`;
  }).join('');
  const vat = sale.vat_breakdown.map((b) => `
    <tr><td>${b.rate}%</td><td class="r">${money(b.base)}</td><td class="r">${money(b.vat)}</td><td class="r">${money(b.gross)}</td></tr>`).join('');
  const custAddr = [c.address, [c.zip, c.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(sale.invoice_number)}</title><style>
    @page { size: A4; margin: 0 }
    * { box-sizing: border-box }
    body { font: 12px/1.45 "Segoe UI", Arial, sans-serif; color: #1a1a1a; margin: 0; padding: 16mm }
    header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #f2c75c; padding-bottom: 10px }
    header img { width: 90px; height: 90px; border-radius: 50% }
    h1 { margin: 0 0 4px; font-size: 26px; letter-spacing: 1px }
    .box { border: 1px solid #ddd; border-radius: 6px; padding: 10px 12px }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 16px 0 }
    .lbl { font-size: 10px; text-transform: uppercase; color: #777; letter-spacing: .6px; margin-bottom: 3px }
    table { width: 100%; border-collapse: collapse; margin-top: 8px }
    th { text-align: left; background: #0d0d0d; color: #f2c75c; padding: 6px 8px; font-size: 11px }
    td { padding: 6px 8px; border-bottom: 1px solid #eee }
    .r { text-align: right } th.r { text-align: right }
    .tot { margin-top: 14px; margin-left: auto; width: 55% }
    .tot .big { font-size: 18px; font-weight: 700; background: #f2c75c; padding: 8px 10px; display: flex; justify-content: space-between; border-radius: 6px; margin-top: 8px }
    footer { margin-top: 28px; font-size: 10px; color: #777; border-top: 1px solid #ddd; padding-top: 8px }
    .hash { font-family: Consolas, monospace; word-break: break-all }
  </style></head><body>
    <header>
      <div>
        <h1>FACTURA</h1>
        <div><b>Nº ${esc(sale.invoice_number)}</b></div>
        <div>Fecha: ${dateEs(sale.invoice_issued_at)}</div>
        <div>Ticket origen: ${String(sale.ticket_number).padStart(5, '0')} (${dateEs(sale.created_at)})</div>
      </div>
      ${logo ? `<img src="${logo}">` : ''}
    </header>
    <div class="grid">
      <div class="box"><div class="lbl">Emisor</div><b>${esc(st.business_name)}</b><br>
        ${companyLines(st).slice(1).join('<br>')}</div>
      <div class="box"><div class="lbl">Cliente</div><b>${esc(c.name)}</b><br>NIF/CIF: ${esc(c.nif)}<br>
        ${esc(custAddr)}${c.email ? `<br>${esc(c.email)}` : ''}</div>
    </div>
    <table><thead><tr><th>Concepto</th><th class="r">Cant.</th><th class="r">Precio (IVA incl.)</th><th class="r">IVA</th><th class="r">Importe</th></tr></thead>
      <tbody>${rows}</tbody></table>
    <div class="tot">
      <table><thead><tr><th>IVA</th><th class="r">Base</th><th class="r">Cuota</th><th class="r">Total</th></tr></thead><tbody>${vat}</tbody></table>
      <div class="big"><span>TOTAL FACTURA</span><span>${money(sale.total_cents)}</span></div>
      <div style="margin-top:6px;text-align:right">Forma de pago: ${PAY[sale.payment_method] || sale.payment_method}</div>
    </div>
    <footer>
      <div>${esc(st.business_name)}${st.nif ? ` · CIF ${esc(st.nif)}` : ''}</div>
      <div class="hash">Huella: ${esc(sale.invoice_hash)}</div>
    </footer>
  </body></html>`;
}

// ───────────────────────── Informe de cierre (térmica) ─────────────────────────
function closureHtml(c, st) {
  const w = Number(st.ticket_width_mm) === 58 ? 58 : 80;
  const vat = c.vat_breakdown.map((b) => `<tr><td>${b.rate}%</td><td class="r">${money(b.base)}</td><td class="r">${money(b.vat)}</td></tr>`).join('');
  const top = c.top_products.slice(0, 8).map((p) => `<tr><td class="q">${p.qty}</td><td>${esc(p.name)}</td><td class="r">${money(p.total)}</td></tr>`).join('');
  const diff = c.difference_cents;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
    @page { size: ${w}mm auto; margin: 0 }
    * { box-sizing: border-box }
    body { width: ${w - 6}mm; margin: 0 3mm; padding: 3mm 0 6mm; font: ${w === 58 ? 10 : 12}px/1.4 "Courier New", monospace; color: #000 }
    .c { text-align: center } .b { font-weight: 700 } .r { text-align: right } .q { width: 8mm; vertical-align: top }
    table { width: 100%; border-collapse: collapse } td { padding: 1px 0 }
    .sep { border-top: 1px dashed #000; margin: 2mm 0 }
    .row { display: flex; justify-content: space-between }
  </style></head><body>
    <div class="c b" style="font-size:14px">${esc(st.commercial_name || st.business_name)}</div>
    <div class="c b">CIERRE DE CAJA Nº ${c.number}</div>
    <div class="c">${dateEs(c.closed_at)} ${timeEs(c.closed_at)}</div>
    <div class="sep"></div>
    <div class="row"><span>Tickets</span><span>${c.sales_count}</span></div>
    <div class="row"><span>Anulados</span><span>${c.voided_count}</span></div>
    <div class="row b"><span>TOTAL VENTAS</span><span>${money(c.total_cents)}</span></div>
    <div class="sep"></div>
    <div class="row"><span>Efectivo</span><span>${money(c.cash_cents)}</span></div>
    <div class="row"><span>Tarjeta</span><span>${money(c.card_cents)}</span></div>
    <div class="sep"></div>
    <div class="row"><span>Fondo inicial</span><span>${money(c.opening_float_cents)}</span></div>
    <div class="row"><span>Efectivo esperado</span><span>${money(c.expected_cash_cents)}</span></div>
    <div class="row"><span>Efectivo contado</span><span>${money(c.counted_cash_cents)}</span></div>
    <div class="row b"><span>Diferencia</span><span>${diff > 0 ? '+' : ''}${money(diff)}</span></div>
    <div class="sep"></div>
    <table><tr><td>IVA</td><td class="r">Base</td><td class="r">Cuota</td></tr>${vat}</table>
    <div class="sep"></div>
    <div class="b">Más vendidos</div>
    <table>${top}</table>
    ${c.notes ? `<div class="sep"></div><div>Notas: ${esc(c.notes)}</div>` : ''}
  </body></html>`;
}

module.exports = { ticketHtml, invoiceHtml, closureHtml, money, esc };
