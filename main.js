'use strict';
const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { openDb, migrate } = require('./src/db');
const { createStore } = require('./src/store');
const receipts = require('./src/receipts');

let win = null;
let db = null;
let store = null;

const dataDir = () => path.join(app.getPath('userData'), 'datos');
const dbFile = () => path.join(dataDir(), 'comidacasera.db');
const docsDir = () => path.join(app.getPath('documents'), 'Comidacasera');

// Sólo se exponen al interfaz estas operaciones de negocio.
const ALLOWED = new Set([
  'getSettings', 'saveSettings', 'listCategories', 'saveCategory', 'deleteCategory',
  'listProducts', 'saveProduct', 'deleteProduct', 'listCustomers', 'getCustomer', 'saveCustomer', 'deleteCustomer',
  'createSale', 'invoiceSale', 'voidSale', 'getSale', 'listSales', 'listInvoices', 'verifyInvoiceChain',
  'previewClosure', 'doClosure', 'getClosure', 'listClosures',
]);

// ───────────────────────── Copias de seguridad ─────────────────────────
function backupNow(tag = 'manual') {
  const dir = path.join(docsDir(), 'Copias de seguridad');
  fs.mkdirSync(dir, { recursive: true });
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* no crítico */ }
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `comidacasera-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}-${tag}.db`;
  const target = path.join(dir, name);
  fs.copyFileSync(dbFile(), target);
  // Conserva sólo las 40 últimas
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 40))) fs.rmSync(path.join(dir, f), { force: true });
  return target;
}

// ───────────────────────── Impresión ─────────────────────────
async function renderHidden(html, fn) {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: true } });
  try {
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await fn(w);
  } finally {
    w.destroy();
  }
}

/** Imprime un documento de rollo (ticket / cierre) ajustando la altura al contenido. */
function printRoll(html, st) {
  const widthMm = Number(st.ticket_width_mm) === 58 ? 58 : 80;
  return renderHidden(html, async (w) => {
    const px = await w.webContents.executeJavaScript('document.documentElement.scrollHeight');
    const heightMicrons = Math.max(60000, Math.round(px * 264.58) + 8000);
    await new Promise((resolve, reject) => {
      w.webContents.print({
        silent: true,
        printBackground: false,
        deviceName: st.ticket_printer || '',
        margins: { marginType: 'none' },
        pageSize: { width: widthMm * 1000, height: heightMicrons },
      }, (ok, reason) => (ok ? resolve() : reject(new Error(`No se pudo imprimir: ${reason || 'error desconocido'}`))));
    });
    return true;
  });
}

async function invoiceToPdf(sale, st) {
  const html = receipts.invoiceHtml(sale, st);
  const dir = path.join(docsDir(), 'Facturas', sale.invoice_issued_at.slice(0, 4));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sale.invoice_number}.pdf`);
  const pdf = await renderHidden(html, (w) => w.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'none' } }));
  fs.writeFileSync(file, pdf);
  return file;
}

// ───────────────────────── IPC ─────────────────────────
function wrap(fn) {
  return async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (err) { return { ok: false, error: err.message || String(err) }; }
  };
}

function registerIpc() {
  ipcMain.handle('store', wrap((fn, ...args) => {
    if (!ALLOWED.has(fn)) throw new Error(`Operación no permitida: ${fn}`);
    return store[fn](...args);
  }));

  ipcMain.handle('printers:list', wrap(async () =>
    (await win.webContents.getPrintersAsync()).map((p) => ({ name: p.name, isDefault: !!p.isDefault }))));

  ipcMain.handle('print:ticket', wrap(async (saleId) => {
    const st = store.getSettings();
    const sale = store.getSale(saleId);
    if (!sale) throw new Error('El ticket no existe');
    return printRoll(receipts.ticketHtml(sale, st), st);
  }));

  ipcMain.handle('print:test', wrap(async () => {
    const st = store.getSettings();
    const items = [
      { qty: 1, name: 'Pollo asado entero', unit_price_cents: 1000, vat_rate: 10 },
      { qty: 2, name: 'Cerveza', unit_price_cents: 220, vat_rate: 21 },
    ];
    const { breakdown, stamp } = require('./src/store');
    const bd = breakdown(items);
    const sale = {
      ticket_number: 0, created_at: stamp(), payment_method: 'efectivo', items, vat_breakdown: bd,
      total_cents: bd.reduce((s, b) => s + b.gross, 0), cash_given_cents: 2000, change_cents: 2000 - bd.reduce((s, b) => s + b.gross, 0),
      invoice_number: null, invoice_customer: null,
    };
    return printRoll(receipts.ticketHtml(sale, st), st);
  }));

  ipcMain.handle('print:closure', wrap(async (closureId) => {
    const st = store.getSettings();
    const c = store.getClosure(closureId);
    if (!c) throw new Error('El cierre no existe');
    return printRoll(receipts.closureHtml(c, st), st);
  }));

  ipcMain.handle('invoice:pdf', wrap(async (saleId, { open = true } = {}) => {
    const st = store.getSettings();
    const sale = store.getSale(saleId);
    if (!sale || !sale.invoice_number) throw new Error('Este ticket no tiene factura');
    const file = await invoiceToPdf(sale, st);
    if (open) await shell.openPath(file);
    return file;
  }));

  ipcMain.handle('win:fullscreen', wrap(() => { win.setFullScreen(!win.isFullScreen()); return win.isFullScreen(); }));
  ipcMain.handle('app:quit', wrap(() => { setImmediate(() => app.quit()); return true; }));
  ipcMain.handle('backup:now', wrap(() => backupNow('manual')));
  ipcMain.handle('backup:open-folder', wrap(async () => {
    const dir = path.join(docsDir(), 'Copias de seguridad');
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return dir;
  }));
  ipcMain.handle('app:info', wrap(() => ({ version: app.getVersion(), dataDir: dataDir(), docsDir: docsDir() })));
}

// ───────────────────────── Ventana ─────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1366, height: 860, minWidth: 1100, minHeight: 680,
    backgroundColor: '#0d0d0d',
    title: 'Comidacasera TPV',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.webContents.setVisualZoomLevelLimits(1, 1); // sin zoom con dos dedos
  if (store.getSettings().fullscreen_start !== '0') win.setFullScreen(true);
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => { win = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(() => {
    db = openDb(dbFile());
    migrate(db);
    store = createStore(db);
    registerIpc();
    createWindow();
    // Copia automática al abrir (una al día como mucho)
    try {
      const dir = path.join(docsDir(), 'Copias de seguridad');
      const today = new Date().toISOString().slice(0, 10);
      const has = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.includes(today) && f.includes('auto'));
      if (!has) backupNow('auto');
    } catch (_) { /* la copia automática nunca debe impedir abrir la app */ }
  });

  app.on('before-quit', () => { try { if (db) { backupNow('cierre'); db.close(); } } catch (_) { /* ignore */ } });
  app.on('window-all-closed', () => app.quit());
}
