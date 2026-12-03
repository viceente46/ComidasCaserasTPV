'use strict';
/**
 * Registro de eventos y errores en fichero (Documentos\Comidacasera\Registros\tpv-AAAA-MM-DD.log).
 * Nunca lanza errores: registrar no puede romper una venta. Se conservan 30 días.
 */
const fs = require('fs');
const path = require('path');

let dir = null;

const p2 = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const time = (d = new Date()) => `${day(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;

function init(folder) {
  dir = folder;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const limit = Date.now() - 30 * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (/^tpv-.*\.log$/.test(f) && fs.statSync(full).mtimeMs < limit) fs.rmSync(full, { force: true });
    }
  } catch (_) { /* sin registro no pasa nada */ }
}

function write(level, msg, extra) {
  if (!dir) return;
  let detail = '';
  if (extra instanceof Error) detail = ` | ${extra.stack || extra.message}`;
  else if (extra !== undefined) { try { detail = ` | ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`; } catch (_) { /* ignore */ } }
  try { fs.appendFileSync(path.join(dir, `tpv-${day()}.log`), `${time()} [${level}] ${String(msg).replace(/\r?\n/g, ' ⏎ ')}${detail.replace(/\r?\n/g, ' ⏎ ')}\n`); } catch (_) { /* ignore */ }
}

/** Últimas líneas del registro (hoy y, si hace falta, ayer). onlyProblems = sólo ERROR/WARN. */
function tail(max = 300, onlyProblems = false) {
  if (!dir) return [];
  let lines = [];
  try {
    const files = fs.readdirSync(dir).filter((f) => /^tpv-.*\.log$/.test(f)).sort().slice(-3);
    for (const f of files) lines = lines.concat(fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean));
  } catch (_) { return []; }
  if (onlyProblems) lines = lines.filter((l) => /\[(ERROR|WARN)\]/.test(l));
  return lines.slice(-max);
}

module.exports = {
  init, tail, time,
  info: (m, e) => write('INFO', m, e),
  warn: (m, e) => write('WARN', m, e),
  error: (m, e) => write('ERROR', m, e),
  get dir() { return dir; },
};
