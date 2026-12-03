<p align="center"><img src="assets/logo.png" width="180" alt="Comidacasera"></p>

# Comidacasera TPV

Programa de escritorio (Windows) para el asador de pollos **Comidacasera · Alimentación Viceman S.L.**:
cobro rápido por categorías, tickets en impresora térmica, facturas a clientes en PDF y cierres de caja.
Funciona **sin internet**, sin cuotas y con los datos guardados en el propio ordenador del local.

## Qué hace

| Pantalla | Funciones |
|---|---|
| **Mesas** | Plano con **7 veladores y 4 banquitos**: se toca una mesa, se apunta lo que piden por categorías y la cuenta queda guardada hasta cobrarla (sobrevive a un reinicio o a un corte de luz). Botón *Cuenta* para sacar el papel al cliente antes de cobrar; al cobrar la mesa queda libre |
| **Vender** | Productos por categorías (Comidas, Aliños, Bebidas, Postres…), ticket con +/−, cobro en efectivo (con cambio) o tarjeta, opción *Factura a cliente* |
| **Ventas** | Tickets del día (reimprimir, facturar a posteriori, anular con motivo) y listado de facturas del año |
| **Caja** | Cierre de caja con fondo inicial, efectivo contado y descuadre; desglose de IVA y más vendidos; histórico de cierres con reimpresión |
| **Clientes** | Alta/edición con NIF/CIF y datos de facturación |
| **Productos** | Alta, edición y retirada de productos y categorías; precio con IVA incluido y tipo de IVA por producto |
| **Ajustes** | Datos de la empresa, impresora y ancho de rollo (80/58 mm), pie del ticket, copias de seguridad |

**Pensado para pantalla táctil:** botones grandes (mínimo 48 px), teclado numérico en pantalla para importes, zoom con dos dedos bloqueado y modo pantalla completa (botones *Pantalla completa* y *Salir* en la barra lateral; F11 también alterna).

Detalles pensados para el día a día: precios siempre leídos de la base de datos, cobro protegido contra doble toque,
numeración de facturas correlativa (`F-2026-0001`), datos del cliente congelados en cada factura y **encadenado de huellas SHA-256**
entre facturas para detectar manipulaciones.

**Ticket sí o no:** en cada cobro (mostrador o mesa) se elige *Con ticket* / *Sin ticket*; con ticket se envía solo a la impresora térmica. Si la impresora falla, la venta ya está guardada y sale un aviso para reintentar. El valor por defecto se cambia en Ajustes.

## Fiabilidad y diagnóstico

Pensado para muchas ventas al día (`npm test` incluye una prueba de carga de 8.000 ventas que comprueba que no hay huecos de numeración, que los totales cuadran y que la suma de los cierres es exacta):

- Cada venta es una **transacción atómica** (todo o nada) y la base de datos guarda en disco antes de confirmar (`synchronous=FULL`, modo WAL).
- **Copias de seguridad** al abrir, cada hora, al cerrar caja y al cerrar el programa, más una **segunda copia opcional** en un pendrive o carpeta de OneDrive (Ajustes).
- Al arrancar se comprueba la base de datos; si está dañada, se aparta y se **recupera sola la última copia sana**.
- Todo lo importante (ventas, cierres, errores de impresión, fallos de pantalla) queda en `Documentos\Comidacasera\Registros\` (30 días).
- **Ventana de Diagnóstico** (Ajustes → *Abrir diagnóstico*, o `Ctrl+Mayús+D`; aparece un botón rojo en la barra lateral si algo falla): comprobaciones de integridad, errores recientes, reparar, restaurar una copia, guardar un informe para soporte, consola de consulta de sólo lectura y herramientas de desarrollador.

## Instalación en el ordenador del local

1. Descarga `Comidacasera TPV Setup x.y.z.exe` desde la pestaña **Releases** de este repositorio.
2. Ejecútalo (si Windows avisa por ser un programa sin firmar: *Más información → Ejecutar de todas formas*).
3. Abre **Ajustes** y rellena CIF, dirección y teléfono; elige la impresora de tickets y pulsa **Probar impresión**.
4. En **Productos** cambia los precios de ejemplo por los reales.

La impresora térmica se instala en Windows con su driver habitual (Epson, Xprinter, etc.) y se elige por su nombre:
el programa imprime a través del driver, así que sirve cualquier modelo de 80 o 58 mm.

Las facturas se guardan en `Documentos\Comidacasera\Facturas\AÑO\` y las copias de seguridad en
`Documentos\Comidacasera\Copias de seguridad\` (una al abrir y otra al cerrar; se conservan las 40 últimas).
**Conviene copiar esa carpeta a un pendrive o a la nube de vez en cuando.**

## Para desarrollar

Requisitos: Node.js 22 o superior.

```bash
npm install        # instala Electron y recompila SQLite para Electron
npm start          # abre la aplicación
npm test           # pruebas de la lógica de negocio (ventas, IVA, facturas, cierres)
npm run dist       # genera el instalador .exe en la carpeta dist/ (hay que ejecutarlo en Windows)
```

También hay un flujo de GitHub Actions (`.github/workflows/build.yml`) que compila el instalador en un Windows de GitHub:
basta con crear una etiqueta `v1.0.0` y el `.exe` aparece en *Releases*.

### Estructura

```
main.js            proceso principal de Electron: ventana, impresión, PDF, copias de seguridad
preload.js         puente seguro entre la interfaz y el proceso principal
src/db.js          esquema SQLite y datos de ejemplo
src/store.js       lógica de negocio (todo en céntimos para evitar errores de redondeo)
src/logger.js      registro de errores y eventos en fichero
src/receipts.js    plantillas de ticket, factura A4 e informe de cierre
renderer/          interfaz (HTML + CSS + JS sin frameworks)
test/              pruebas automáticas
```

## Aviso fiscal importante

- **Verifactu / sistemas de facturación.** Este programa deja preparada la base técnica (numeración correlativa, facturas inalterables
  con huella encadenada), pero **no es todavía un software certificado Verifactu**: no genera el registro XML ni lo envía a la
  AEAT, ni incluye el código QR. La fecha de obligatoriedad ha cambiado varias veces; a principios de octubre de 2026 Hacienda anunció
  un nuevo aplazamiento hasta octubre de 2028, pendiente de plasmarse en una norma. **Confirma el calendario y qué necesita la
  empresa con su gestor antes de depender de este programa para facturar.**
- **Tipos de IVA.** Los productos de ejemplo llevan 10 % (comida y bebida sin alcohol) y 21 % (alcohol). Cada producto
  tiene su IVA editable: que el gestor confirme los tipos correctos para cada artículo.
- Las facturas emitidas **no se pueden anular** desde el programa; si hace falta corregir una, habría que emitir una rectificativa
  (pendiente de implementar).

## Ideas para siguientes versiones

- Factura rectificativa y exportación de facturas del trimestre para el gestor (Excel/CSV).
- Apertura automática del cajón portamonedas y corte de papel (comandos ESC/POS).
- Registro Verifactu (XML + QR) si la empresa queda obligada.
- Pedidos para recoger por teléfono/WhatsApp y cobros pendientes por cliente.
- Pantalla de cocina y encargos con hora de recogida.
- Informes por semana/mes y gráficos de ventas.

---

Desarrollado con cariño para Comidacasera.
