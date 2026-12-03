'use strict';
const { app, BrowserWindow, ipcMain, shell, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { openDb, migrate } = require('./src/db');
const { createStore, breakdown, stamp } = require('./src/store');
const receipts = require('./src/receipts');
const logger = require('./src/logger');

let win = null;
let db = null;
let store = null;
let startup = { ok: true, recovered: null, message: '' }; // resultado de la comprobación al arrancar
const startedAt = Date.now();

const dataDir = () => path.join(app.getPath('userData'), 'datos');
const dbFile = () => path.join(dataDir(), 'comidacasera.db');
const docsDir = () => path.join(app.getPath('documents'), 'Comidacasera');
const backupsDir = () => path.join(docsDir(), 'Copias de seguridad');
const logsDir = () => path.join(docsDir(), 'Registros');

// Sólo se exponen al interfaz estas operaciones de negocio.
const ALLOWED = new Set([
  'getSettings', 'saveSettings', 'listCategories', 'saveCategory', 'deleteCategory',
  'listProducts', 'saveProduct', 'deleteProduct', 'listCustomers', 'getCustomer', 'saveCustomer', 'deleteCustomer',
  'createSale', 'invoiceSale', 'voidSale', 'getSale', 'listSales', 'listInvoices', 'verifyInvoiceChain',
  'previewClosure', 'doClosure', 'getClosure', 'listClosures',
  'listTables', 'moveTable', 'resetTableLayout', 'getTableOrder', 'setTableItem', 'clearTable', 'chargeTable', 'health',
]);
// Operaciones que dejan huella en el registro (las de dinero).
const LOGGED = new Set(['createSale', 'chargeTable', 'invoiceSale', 'voidSale', 'doClosure']);

// ───────────────────────── Copias de seguridad ─────────────────────────
const KEEP_BY_TAG = { hora: 24 }; // las automáticas de cada hora: 24; el resto de tipos: 40 de cada

function pruneBackups(dir) {
  const groups = new Map();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.db')).sort()) {
    const m = /_\d{4}-(.+)\.db$/.exec(f);
    const tag = m ? m[1] : 'otra';
    if (!groups.has(tag)) groups.set(tag, []);
    groups.get(tag).push(f);
  }
  for (const [tag, files] of groups) {
    const keep = KEEP_BY_TAG[tag] || 40;
    for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
  }
}

function backupNow(tag = 'manual') {
  const dir = backupsDir();
  fs.mkdirSync(dir, { recursive: true });
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* no crítico */ }
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `comidacasera-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}-${tag}.db`;
  const target = path.join(dir, name);
  fs.copyFileSync(dbFile(), target);
  pruneBackups(dir);
  // Segunda copia opcional (pendrive, carpeta de OneDrive/Dropbox…)
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'backup_extra_dir'").get();
    const extra = row && row.value && row.value.trim();
    if (extra) {
      fs.mkdirSync(extra, { recursive: true });
      fs.copyFileSync(target, path.join(extra, name));
      pruneBackups(extra);
    }
  } catch (e) { logger.warn('No se pudo copiar a la carpeta extra de copias', e); }
  return target;
}

function listBackups(max = 30) {
  const dir = backupsDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort().reverse().slice(0, max).map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { name: f, size: st.size, mtime: st.mtime.toISOString() };
  });
}

/** ¿Abre este fichero y está íntegro? (sin tocarlo) */
function checkFile(file) {
  let t = null;
  try {
    const Database = require('better-sqlite3');
    t = new Database(file, { readonly: true, fileMustExist: true });
    return t.pragma('integrity_check', { simple: true }) === 'ok';
  } catch (_) { return false; } finally { try { if (t) t.close(); } catch (_) { /* ignore */ } }
}

const fileStamp = () => stamp().replace(/[: ]/g, '-');

// ───────────────────────── Arranque seguro de la base de datos ─────────────────────────
/** Si la base de datos no abre o está dañada, se aparta y se recupera la copia más reciente que esté sana. */
function recoverDatabase(err) {
  try { if (db) db.close(); } catch (_) { /* ignore */ }
  db = null;
  const bad = path.join(dataDir(), `danada-${fileStamp()}.db`);
  try {
    if (fs.existsSync(dbFile())) fs.renameSync(dbFile(), bad);
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile() + ext, { force: true });
  } catch (e) { logger.error('No se pudo apartar la base de datos dañada', e); }

  for (const b of listBackups(200)) {
    const src = path.join(backupsDir(), b.name);
    if (!checkFile(src)) { logger.warn(`Copia descartada por estar dañada: ${b.name}`); continue; }
    fs.copyFileSync(src, dbFile());
    db = openDb(dbFile());
    migrate(db);
    startup = { ok: true, recovered: b.name, message: String(err && err.message) };
    logger.warn(`Base de datos recuperada desde la copia ${b.name}`);
    return;
  }
  db = openDb(dbFile());
  migrate(db);
  startup = { ok: false, recovered: null, message: 'No se encontró ninguna copia sana: se ha empezado con una base de datos nueva.' };
  logger.error('No había ninguna copia sana; base de datos nueva');
}

function openDatabase() {
  try {
    db = openDb(dbFile());
    migrate(db);
    const q = db.pragma('quick_check', { simple: true });
    if (q !== 'ok') throw new Error(`quick_check: ${q}`);
  } catch (err) {
    logger.error('La base de datos no abre o está dañada', err);
    recoverDatabase(err);
  }
  store = createStore(db);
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

// ───────────────────────── Diagnóstico ─────────────────────────
function statSize(f) { try { return fs.statSync(f).size; } catch (_) { return 0; } }

function buildInfo() {
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: `${process.platform} ${process.arch}`,
    uptime_min: Math.round((Date.now() - startedAt) / 60000),
    dataDir: dataDir(), docsDir: docsDir(), logsDir: logsDir(), dbFile: dbFile(),
    db_bytes: statSize(dbFile()), wal_bytes: statSize(`${dbFile()}-wal`),
    journal_mode: db.pragma('journal_mode', { simple: true }),
    synchronous: db.pragma('synchronous', { simple: true }) === 2 ? 'FULL' : String(db.pragma('synchronous', { simple: true })),
    startup,
    backups: listBackups(12),
    backups_total: listBackups(500).length,
    health: store.health(),
  };
}

// ───────────────────────── IPC ─────────────────────────
function wrap(label, fn) {
  return async (_e, ...args) => {
    const name = label === 'store' ? `store.${args[0]}` : label;
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      const msg = err.message || String(err);
      // Errores del propio SQLite (disco lleno, base bloqueada…) son graves; el resto son avisos de negocio.
      if (err && (String(err.code || '').startsWith('SQLITE') || err.name === 'SqliteError')) logger.error(`${name}: ${msg}`, err);
      else logger.warn(`${name}: ${msg}`);
      return { ok: false, error: msg };
    }
  };
}

function registerIpc() {
  ipcMain.handle('store', wrap('store', (fn, ...args) => {
    if (!ALLOWED.has(fn)) throw new Error(`Operación no permitida: ${fn}`);
    const out = store[fn](...args);
    if (LOGGED.has(fn)) {
      const id = out && (out.ticket_number != null ? `ticket ${out.ticket_number}` : out.number != null ? `cierre ${out.number}` : '');
      logger.info(`${fn} OK ${id}${out && out.total_cents != null ? ` · ${out.total_cents} cént.` : ''}${out && out.table_name ? ` · ${out.table_name}` : ''}`);
    }
    if (fn === 'doClosure') { try { backupNow('cierre-caja'); } catch (e) { logger.error('Copia tras el cierre', e); } }
    return out;
  }));

  ipcMain.handle('printers:list', wrap('printers:list', async () =>
    (await win.webContents.getPrintersAsync()).map((p) => ({ name: p.name, isDefault: !!p.isDefault }))));

  ipcMain.handle('print:ticket', wrap('print:ticket', async (saleId) => {
    const st = store.getSettings();
    const sale = store.getSale(saleId);
    if (!sale) throw new Error('El ticket no existe');
    try { return await printRoll(receipts.ticketHtml(sale, st), st); } catch (e) { logger.error(`Impresión del ticket ${sale.ticket_number}`, e); throw e; }
  }));

  // «Cuenta» de una mesa: papel informativo para el cliente, antes de cobrar (no se guarda como venta).
  ipcMain.handle('print:bill', wrap('print:bill', async (tableId) => {
    const st = store.getSettings();
    const o = store.getTableOrder(tableId);
    if (!o.lines.length) throw new Error('La mesa no tiene nada apuntado');
    const items = o.lines.map((l) => ({ qty: l.qty, name: l.name, unit_price_cents: l.unit_price_cents, vat_rate: l.vat_rate }));
    const sale = {
      bill_title: o.table.name, ticket_number: 0, created_at: stamp(), items, vat_breakdown: breakdown(items),
      total_cents: o.total_cents, payment_method: null, invoice_number: null, invoice_customer: null,
    };
    try { return await printRoll(receipts.ticketHtml(sale, st), st); } catch (e) { logger.error('Impresión de la cuenta', e); throw e; }
  }));

  ipcMain.handle('print:test', wrap('print:test', async () => {
    const st = store.getSettings();
    const items = [
      { qty: 1, name: 'Pollo asado entero', unit_price_cents: 1000, vat_rate: 10 },
      { qty: 2, name: 'Cerveza', unit_price_cents: 220, vat_rate: 21 },
    ];
    const bd = breakdown(items);
    const total = bd.reduce((s, b) => s + b.gross, 0);
    const sale = {
      ticket_number: 0, created_at: stamp(), payment_method: 'efectivo', items, vat_breakdown: bd,
      total_cents: total, cash_given_cents: 2000, change_cents: 2000 - total,
      invoice_number: null, invoice_customer: null,
    };
    return printRoll(receipts.ticketHtml(sale, st), st);
  }));

  ipcMain.handle('print:closure', wrap('print:closure', async (closureId) => {
    const st = store.getSettings();
    const c = store.getClosure(closureId);
    if (!c) throw new Error('El cierre no existe');
    return printRoll(receipts.closureHtml(c, st), st);
  }));

  ipcMain.handle('invoice:pdf', wrap('invoice:pdf', async (saleId, { open = true } = {}) => {
    const st = store.getSettings();
    const sale = store.getSale(saleId);
    if (!sale || !sale.invoice_number) throw new Error('Este ticket no tiene factura');
    const file = await invoiceToPdf(sale, st);
    if (open) await shell.openPath(file);
    return file;
  }));

  ipcMain.handle('win:fullscreen', wrap('win:fullscreen', () => { win.setFullScreen(!win.isFullScreen()); return win.isFullScreen(); }));
  ipcMain.handle('app:quit', wrap('app:quit', () => { setImmediate(() => app.quit()); return true; }));
  ipcMain.handle('backup:now', wrap('backup:now', () => backupNow('manual')));
  ipcMain.handle('backup:open-folder', wrap('backup:open-folder', async () => {
    const dir = backupsDir();
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return dir;
  }));
  ipcMain.handle('app:info', wrap('app:info', () => ({ version: app.getVersion(), dataDir: dataDir(), docsDir: docsDir(), startup })));

  // ── Diagnóstico y reparación ──
  ipcMain.handle('diag:info', wrap('diag:info', () => buildInfo()));
  ipcMain.handle('diag:logs', wrap('diag:logs', (onlyProblems = true) => logger.tail(300, !!onlyProblems)));
  ipcMain.handle('log:renderer', wrap('log:renderer', (level, msg) => {
    const m = `[pantalla] ${String(msg).slice(0, 2000)}`;
    if (level === 'error') logger.error(m); else logger.warn(m);
    return true;
  }));
  ipcMain.handle('diag:open-logs', wrap('diag:open-logs', async () => { fs.mkdirSync(logsDir(), { recursive: true }); await shell.openPath(logsDir()); return logsDir(); }));
  ipcMain.handle('diag:devtools', wrap('diag:devtools', () => { win.webContents.openDevTools({ mode: 'detach' }); return true; }));
  ipcMain.handle('diag:restart', wrap('diag:restart', () => { app.relaunch(); setImmediate(() => app.quit()); return true; }));

  ipcMain.handle('diag:repair', wrap('diag:repair', () => {
    const before = backupNow('antes-reparar');
    logger.warn(`Reparación solicitada (copia previa: ${path.basename(before)})`);
    db.exec('REINDEX');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('ANALYZE');
    const h = store.health();
    logger.info(`Reparación terminada · integridad ${h.integrity_ok ? 'OK' : 'CON PROBLEMAS'}`);
    return h;
  }));

  ipcMain.handle('diag:restore', wrap('diag:restore', (name) => {
    if (!/^comidacasera-[\w.-]+\.db$/.test(String(name))) throw new Error('Copia no válida');
    const src = path.join(backupsDir(), name);
    if (!fs.existsSync(src)) throw new Error('Esa copia ya no existe');
    if (!checkFile(src)) throw new Error('Esa copia está dañada; elige otra');
    backupNow('antes-restaurar'); // por si te arrepientes: la base actual también queda guardada
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* ignore */ }
    db.close(); db = null;
    fs.copyFileSync(src, dbFile());
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile() + ext, { force: true });
    logger.warn(`Base de datos restaurada desde ${name}; reiniciando`);
    app.relaunch();
    app.exit(0);
    return true;
  }));

  ipcMain.handle('diag:report', wrap('diag:report', async () => {
    const dir = path.join(docsDir(), 'Diagnostico');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `informe-${fileStamp()}.txt`);
    const text = `INFORME DE DIAGNÓSTICO · Comidacasera TPV\n${logger.time()}\n\n${JSON.stringify(buildInfo(), null, 2)}\n\n=== REGISTRO (últimas 500 líneas) ===\n${logger.tail(500).join('\n')}\n`;
    fs.writeFileSync(file, text, 'utf8');
    shell.showItemInFolder(file);
    return file;
  }));

  // Consola de sólo lectura para consultar los datos sin riesgo de estropear nada.
  ipcMain.handle('diag:sql', wrap('diag:sql', (sql) => {
    const text = String(sql || '').trim();
    if (!text) throw new Error('Escribe una consulta');
    const stmt = db.prepare(text);
    if (!stmt.reader || !stmt.readonly) throw new Error('Sólo se permiten consultas de lectura (SELECT)');
    const rows = stmt.all();
    return { columns: stmt.columns().map((c) => c.name), rows: rows.slice(0, 200).map((r) => Object.values(r)), total: rows.length };
  }));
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
  // Si la pantalla se cuelga o se cierra sola, se registra y se recarga: las cuentas están en la base de datos.
  win.webContents.on('render-process-gone', (_e, d) => {
    logger.error(`La pantalla se ha cerrado sola (${d && d.reason})`);
    setTimeout(() => { if (win && !win.isDestroyed()) win.reload(); }, 500);
  });
  win.on('unresponsive', () => logger.warn('La ventana no responde'));
  win.webContents.on('did-fail-load', (_e, code, desc) => logger.error(`No se pudo cargar la interfaz: ${code} ${desc}`));
  win.webContents.on('console-message', (...a) => {
    const d = a[0] && typeof a[0] === 'object' && a[0].message !== undefined ? a[0] : { level: a[1], message: a[2] };
    if (d.level === 'error' || d.level === 3) logger.error(`[consola] ${d.message}`);
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => { win = null; });
}

process.on('uncaughtException', (e) => logger.error('uncaughtException', e));
process.on('unhandledRejection', (e) => logger.error('unhandledRejection', e instanceof Error ? e : String(e)));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(() => {
    logger.init(logsDir());
    logger.info(`——— Arranque · versión ${app.getVersion()} · Electron ${process.versions.electron} ———`);
    openDatabase();
    registerIpc();
    createWindow();
    if (startup.recovered || !startup.ok) {
      dialog.showMessageBox(win, {
        type: startup.ok ? 'warning' : 'error',
        title: 'Base de datos recuperada',
        message: startup.recovered
          ? `La base de datos estaba dañada y se ha recuperado la copia «${startup.recovered}».`
          : 'La base de datos estaba dañada y no se ha encontrado ninguna copia sana.',
        detail: startup.recovered
          ? 'Pueden faltar las ventas hechas después de esa copia. El fichero dañado se ha guardado aparte por si hay que revisarlo.'
          : 'El programa ha empezado con datos nuevos. El fichero dañado se ha guardado aparte.',
      });
    }
    // Copia automática al abrir (una al día como mucho) y otra cada hora mientras está abierto
    try {
      const dir = backupsDir();
      const today = new Date().toLocaleDateString('sv-SE');
      const has = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.includes(today) && f.includes('-auto'));
      if (!has) backupNow('auto');
    } catch (e) { logger.error('Copia automática al abrir', e); }
    setInterval(() => { try { backupNow('hora'); } catch (e) { logger.error('Copia horaria', e); } }, 60 * 60 * 1000).unref();
  });

  app.on('before-quit', () => {
    try { if (db) { backupNow('cierre'); db.close(); db = null; logger.info('——— Cierre normal ———'); } } catch (e) { logger.error('Al cerrar', e); }
  });
  app.on('window-all-closed', () => app.quit());
}
