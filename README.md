<p align="center"><img src="assets/logo.png" width="180" alt="Comidacasera"></p>

# Comidacasera TPV

Programa de escritorio (Windows) para el asador de pollos **Comidacasera · Alimentación Viceman S.L.**:
cobro rápido por categorías, tickets en impresora térmica, facturas a clientes en PDF y cierres de caja.
Funciona **sin internet**, sin cuotas y con los datos guardados en el propio ordenador del local.

## Qué hace

| Pantalla | Funciones |
|---|---|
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
