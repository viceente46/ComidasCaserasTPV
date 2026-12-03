'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** Llama a una operación del almacén: devuelve los datos o lanza un Error con el mensaje en español. */
async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

contextBridge.exposeInMainWorld('api', {
  store: (fn, ...args) => call('store', fn, ...args),
  printers: () => call('printers:list'),
  printTicket: (saleId) => call('print:ticket', saleId),
  printTest: () => call('print:test'),
  printClosure: (closureId) => call('print:closure', closureId),
  invoicePdf: (saleId, opts) => call('invoice:pdf', saleId, opts),
  backupNow: () => call('backup:now'),
  openBackupFolder: () => call('backup:open-folder'),
  toggleFullscreen: () => call('win:fullscreen'),
  quit: () => call('app:quit'),
  appInfo: () => call('app:info'),
});
