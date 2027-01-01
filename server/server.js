// Servidor local: sustituye a Apps Script (doGet/doPost + google.script.run).
// Sirve el frontend estático (carpeta /public) y expone un endpoint genérico
// POST /api/:fn que despacha hacia server/handlers.js — el mismo patrón de
// "llamar una función por nombre con una lista de argumentos" que usaba
// google.script.run, para que el frontend casi no tuviera que cambiar.
require('dotenv').config();
const path = require('path');
const express = require('express');
const handlers = require('./handlers');
const { UPLOADS_DIR, NUBE_ARCHIVOS_ACTIVA, S3_PUBLIC_BASE_URL } = require('./storage');
const { construirLibroExcel } = require('./excelExport');
const { construirPdfOrdenes, construirPdfReporteSimple } = require('./pdfExport');
const { construirPdfIndicadores, construirExcelIndicadores } = require('./indicadoresExport');
const { construirExcelBitacora, construirPdfBitacora } = require('./bitacoraExport');

const app = express();
const PORT = process.env.PORT || 3000;
// Misma clave del Panel que ya usa requierePermisoPanel_ en handlers.js
// (TALLER_ACCESS_CODE) — se repite aquí porque handlers.js no la exporta,
// para no tener que exponer una constante interna solo para este uso.
const TALLER_ACCESS_CODE = process.env.TALLER_ACCESS_CODE || 'Operacion';

// Las fotos van como base64 dentro del JSON (igual que en el sistema
// original), así que el body puede pesar varios MB.
app.use(express.json({ limit: '30mb' })); // e392: la guía PDF de 20 MB llega en base64 (~27 MB)

// App de Android con la pantalla empaquetada (ver
// server/scripts/prepararAppAndroid.js): la página corre en
// https://localhost dentro del celular y llama a este servidor desde
// otro origen, así que:
//  - se le da permiso (CORS) SOLO a esos orígenes de la app;
//  - se acepta el cuerpo como text/plain (así el WebView no hace la
//    pregunta previa OPTIONS: una sola ida y vuelta con señal débil).
const ORIGENES_APP = new Set(['https://localhost', 'http://localhost', 'capacitor://localhost']);
app.use('/api', (req, res, next) => {
  const origen = req.headers.origin;
  if (origen && ORIGENES_APP.has(origen)) {
    res.set('Access-Control-Allow-Origin', origen);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
app.use('/api', express.text({ type: 'text/plain', limit: '30mb' }));

// Dic-2026: conector de Mantenimientos 2.0 (CONTPAQi → conciliación contable). Ver server/conectorMtto.js.
require('./conectorMtto').crearRutas(app, require('./db'));

// Fotos/videos: en tu computadora se sirven directo desde la carpeta
// /uploads (igual que siempre); si el sistema está configurado para
// guardarlas en la nube (ver server/storage.js), en vez de eso se
// redirige a la dirección pública del archivo ahí.
if (NUBE_ARCHIVOS_ACTIVA) {
  app.get('/uploads/:filename', (req, res) => {
    res.redirect(302, S3_PUBLIC_BASE_URL + '/' + encodeURIComponent(req.params.filename));
  });
} else {
  app.use('/uploads', express.static(UPLOADS_DIR));
}

// Los 4 módulos (Index/Historial/Taller/Panel.html) y sus assets.
app.use(express.static(path.join(__dirname, '..', 'public')));

// Alias amigables, equivalentes a las rutas ?vista=... del doGet original.
// Para el despertador de GitHub Actions (plan gratis de Render): responde rápido.
app.get('/salud', (req, res) => res.json({ ok: true }));
// Nov-2026: liga fija para descargar el APK de la app (el último que se subió
// en Panel → Operadores). La app la abre en Chrome para instalarlo.
app.get('/app/apk', async (req, res) => {
  try {
    const url = await require('./handlers').urlApkApp_();
    if (!url) return res.status(404).send('Todavía no hay un APK publicado. Pídelo a sistemas.');
    res.redirect(302, url);
  } catch (e) { res.status(500).send('No se pudo.'); }
});
// Dic-2026: la página lleva su versión (window.WEB_VERSION) para que, si el Service
// Worker del celular (iPhone/web) abrió una copia vieja, se dé cuenta y se recargue.
let indexConVersion_ = null;
app.get('/', (req, res) => {
  try {
    if (!indexConVersion_) {
      const fs = require('fs');
      const v = require('./versionApp').versionActual();
      indexConVersion_ = fs.readFileSync(path.join(__dirname, '..', 'public', 'Index.html'), 'utf8')
        .replace(/<head([^>]*)>/i, (m) => m + '<script>window.WEB_VERSION=' + JSON.stringify(v) + ';</script>');
    }
    res.type('html').set('Cache-Control', 'no-cache').send(indexConVersion_);
  } catch (e) { res.sendFile(path.join(__dirname, '..', 'public', 'Index.html')); }
});
app.get('/historial', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Historial.html')));
app.get('/taller', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Taller.html')));
app.get('/panel', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Panel.html')));
app.get('/movimientos', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Movimientos.html')));
// Página pública (sin clave de acceso) para que un proveedor responda una
// solicitud de cotización, vía /cotizar?token=... (ver server/handlers.js:
// getSolicitudCotizacionPublica / responderCotizacion).
app.get('/cotizar', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Cotizacion.html')));
// Orden de compra al proveedor (oct-2026): página pública para que suba su
// factura (PDF + XML) y el PDF de la OC. Ver server/handlers.js:
// getOcPublica / subirFacturaOc / pdfOcProveedor_.
app.get('/factura', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Factura.html')));
// e334 (dic-2026): link fijo del proveedor (cotizaciones, presupuestos, OC y facturas).
// Ver server/handlers.js: getPortalProveedor / enviarPresupuestoPortal.
app.get('/proveedor', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Proveedor.html')));
app.get('/oc/pdf', async (req, res) => {
  try {
    const base = (req.get('x-forwarded-proto') || req.protocol) + '://' + req.get('host');
    const r = await handlers.pdfOcProveedor_((req.query.token || '').toString(), base);
    if (!r) return res.status(404).send('Esta orden de compra no existe.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', (req.query.descargar ? 'attachment' : 'inline') + '; filename="' + r.nombre + '"');
    res.send(r.buffer);
  } catch (err) {
    res.status(500).send('No se pudo generar el PDF: ' + (err.message || err));
  }
});

// e392: guía PDF por empresa. Solo con sesión del Panel: la clave y el usuario llegan por POST (nunca en la URL).
app.post('/guia-empresa/:id', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
  try {
    const r = await handlers.pdfGuiaEmpresa_(String(req.body.c || ''), String(req.body.u || ''), req.params.id);
    if (!r) return res.status(404).send('Esta empresa todavía no tiene guía.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', (req.body.descargar ? 'attachment' : 'inline') + '; filename="' + String(r.nombre).replace(/[^\w.\- ]/g, '_') + '"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(r.buffer);
  } catch (err) {
    res.status(403).send('No se pudo abrir la guía: ' + (err.message || err));
  }
});

// Nov-2026: página pública de la entrega (la gasolinera ve el PDF, adjunta el ticket y confirma).
app.get('/entrega', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'Entrega.html')));
// Nov-2026: formato de la entrega de diesel a huerta (enlace que se manda a la gasolinera).
app.get('/entrega/pdf', async (req, res) => {
  try {
    const r = await handlers.pdfEntregaDiesel_((req.query.token || '').toString());
    if (!r) return res.status(404).send('Esta entrega no existe.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', (req.query.descargar ? 'attachment' : 'inline') + '; filename="' + r.nombre + '"');
    res.send(r.buffer);
  } catch (err) {
    res.status(500).send('No se pudo generar el PDF: ' + (err.message || err));
  }
});

// --- Despachador genérico de "RPC" -----------------------------------
// El frontend llama, por ejemplo: google.script.run.withSuccessHandler(cb)
// .submitReporte(record) — el shim de compatibilidad (ver public/*.html)
// traduce eso a: POST /api/submitReporte  { "args": [record] }
app.post('/api/:fn', async (req, res) => {
  // Las funciones que terminan en "_" son helpers internos (convención de
  // este proyecto, ver server/handlers.js) — nunca se exponen por HTTP,
  // aunque estén en module.exports para que otro módulo del servidor
  // (p.ej. el job automático de preventivos) pueda llamarlas directamente.
  if (req.params.fn.endsWith('_')) {
    return res.status(404).json({ error: 'Función no encontrada: ' + req.params.fn });
  }
  const fn = handlers[req.params.fn];
  if (typeof fn !== 'function') {
    return res.status(404).json({ error: 'Función no encontrada: ' + req.params.fn });
  }
  let cuerpo = req.body;
  if (typeof cuerpo === 'string') { // viene de la app empaquetada como text/plain
    try { cuerpo = JSON.parse(cuerpo); } catch (e) { return res.status(400).json({ error: 'Cuerpo inválido.' }); }
  }
  const args = Array.isArray(cuerpo && cuerpo.args) ? cuerpo.args : [];
  try {
    const resultado = await fn(...args);
    res.json(resultado === undefined ? null : resultado);
  } catch (err) {
    // Equivalente a cuando una función de Codigo.gs hacía "throw new Error(...)":
    // en Apps Script eso dispara withFailureHandler; aquí, una respuesta no-2xx
    // hace que el shim del frontend llame al mismo failure handler.
    res.status(400).json({ error: err.message || String(err) });
  }
});

// --- Exportar a Excel (.xlsx) con formato ------------------------------
// A diferencia de /api/:fn (que siempre regresa JSON), esta ruta regresa
// directamente el archivo .xlsx binario, así que va aparte. El Panel ya
// arma del lado del cliente exactamente los mismos datos filtrados que
// antes exportaba a CSV (ver Panel.html, cada botón "*-export" y
// descargarComoExcel_) — aquí solo se les da formato (colores, encabezados,
// totales en negritas) y se regresan como archivo — ver
// server/excelExport.js. Solo pide la misma clave compartida del Panel
// (no un permiso por pestaña) porque no vuelve a consultar la base de
// datos: nada más da formato a datos que el cliente ya tenía permiso de
// ver cuando los pidió originalmente.
app.post('/export/excel', async (req, res) => {
  try {
    const { code, titulo, subtitulo, secciones } = req.body || {};
    if (code !== TALLER_ACCESS_CODE) {
      return res.status(401).json({ error: 'Clave de acceso incorrecta.' });
    }
    if (!Array.isArray(secciones) || secciones.length === 0) {
      return res.status(400).json({ error: 'No hay datos para exportar.' });
    }
    const buffer = await construirLibroExcel({ titulo, subtitulo, secciones });
    const nombreArchivo = (titulo || 'reporte')
      .toString()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // sin acentos, para que el nombre de archivo sea simple
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
      .slice(0, 80) || 'reporte';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombreArchivo + '.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error('[export/excel] Falló la generación del Excel:', err);
    res.status(400).json({ error: err.message || String(err) });
  }
});

// --- Reporte de órdenes en PDF -----------------------------------------
// Mismo criterio que /export/excel (arriba): el Panel ya arma del lado del
// cliente las órdenes filtradas y, por cada una, sus piezas ya confirmadas
// (getRefaccionesNecesarias); aquí solo se les da formato de reporte y se
// incrusta la foto del reportante, leyéndola directo de /uploads (ver
// server/pdfExport.js) — no vuelve a consultar la base de datos.
app.post('/export/pdf', async (req, res) => {
  try {
    const { code, titulo, subtitulo, ordenes, etiquetaUbicacion } = req.body || {};
    if (code !== TALLER_ACCESS_CODE) {
      return res.status(401).json({ error: 'Clave de acceso incorrecta.' });
    }
    if (!Array.isArray(ordenes) || ordenes.length === 0) {
      return res.status(400).json({ error: 'No hay órdenes para exportar.' });
    }
    const buffer = await construirPdfOrdenes({ titulo, subtitulo, ordenes, etiquetaUbicacion });
    const nombreArchivo = (titulo || 'reporte')
      .toString()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
      .slice(0, 80) || 'reporte';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombreArchivo + '.pdf"');
    res.send(buffer);
  } catch (err) {
    console.error('[export/pdf] Falló la generación del PDF:', err);
    res.status(400).json({ error: err.message || String(err) });
  }
});

// --- Reporte "simple" en PDF, agrupado por secciones ---------------------
// Mismo criterio que /export/pdf (arriba) y /export/excel: el Panel ya armó
// del lado del cliente las secciones (por ejemplo, una por huerta, con las
// órdenes "En proceso" de cada una) — aquí solo se les da formato de tabla
// compacta y se regresan como PDF. Pensado para reportes que se mandan a un
// grupo (ver construirPdfReporteSimple en server/pdfExport.js), a
// diferencia de /export/pdf que es el reporte detallado de órdenes (con
// foto y piezas).
app.post('/export/pdf-simple', async (req, res) => {
  try {
    const { code, titulo, subtitulo, secciones, horizontal } = req.body || {};
    if (code !== TALLER_ACCESS_CODE) {
      return res.status(401).json({ error: 'Clave de acceso incorrecta.' });
    }
    if (!Array.isArray(secciones) || secciones.length === 0) {
      return res.status(400).json({ error: 'No hay datos para exportar.' });
    }
    const buffer = await construirPdfReporteSimple({ titulo, subtitulo, secciones, horizontal: !!horizontal });
    const nombreArchivo = (titulo || 'reporte')
      .toString()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
      .slice(0, 80) || 'reporte';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombreArchivo + '.pdf"');
    res.send(buffer);
  } catch (err) {
    console.error('[export/pdf-simple] Falló la generación del PDF:', err);
    res.status(400).json({ error: err.message || String(err) });
  }
});

// Indicadores (Panel → Indicadores → Exportar PDF / Excel): mismo diseño
// que se ve en el Panel. El Panel manda el "modelo" ya armado (ver
// indModeloExportacion_ en public/Panel.html y server/indicadoresExport.js).
app.post('/export/indicadores/:formato', async (req, res) => {
  try {
    const { code, modelo, nombreArchivo } = req.body || {};
    if (code !== TALLER_ACCESS_CODE) return res.status(401).json({ error: 'Clave de acceso incorrecta.' });
    if (!modelo || !Array.isArray(modelo.semanas)) return res.status(400).json({ error: 'No hay datos para exportar.' });
    const nombre = (nombreArchivo || 'indicador_cumplimiento').toString().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 100) || 'indicador_cumplimiento';
    if (req.params.formato === 'pdf') {
      const buffer = await construirPdfIndicadores(modelo);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '.pdf"');
      return res.send(buffer);
    }
    if (req.params.formato === 'excel') {
      const buffer = await construirExcelIndicadores(modelo);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '.xlsx"');
      return res.send(Buffer.from(buffer));
    }
    return res.status(404).json({ error: 'Formato no soportado.' });
  } catch (err) {
    console.error('[export/indicadores] Falló la exportación:', err);
    res.status(400).json({ error: err.message || String(err) });
  }
});

// Dic-2026: bitácoras de Inocuidad (Excel / PDF). El Panel manda el modelo ya armado con datos que
// el usuario ya tenía permiso de ver (ver inoModeloExport_ en Panel.html y server/bitacoraExport.js).
app.post('/export/bitacora/:formato', async (req, res) => {
  try {
    const { code, modelo, nombreArchivo } = req.body || {};
    if (code !== TALLER_ACCESS_CODE) return res.status(401).json({ error: 'Clave de acceso incorrecta.' });
    const nombre = (nombreArchivo || 'bitacora').toString().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 100) || 'bitacora';
    if (req.params.formato === 'pdf') {
      const buffer = await construirPdfBitacora(modelo);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '.pdf"');
      return res.send(buffer);
    }
    if (req.params.formato === 'excel') {
      const buffer = await construirExcelBitacora(modelo);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '.xlsx"');
      return res.send(Buffer.from(buffer));
    }
    return res.status(404).json({ error: 'Formato no soportado.' });
  } catch (err) {
    console.error('[export/bitacora] Falló la exportación:', err);
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.listen(PORT, () => {
  // Dic-2026: la estructura de la base se actualiza sola en Render (ver aplicarSchemaAlIniciar.js).
  require('./aplicarSchemaAlIniciar').aplicarSchemaAlIniciar()
    .then((r) => { if (r.corrio) console.log('  Estructura de la base actualizada (' + r.ms + ' ms).'); })
    .catch((e) => console.error('  No se pudo actualizar la estructura de la base:', e && e.message));
  console.log('');
  console.log('  Sistema de Reporte de Fallas — servidor local');
  console.log('  ------------------------------------------------');
  console.log('  Reportar :  http://localhost:' + PORT + '/');
  console.log('  Historial:  http://localhost:' + PORT + '/historial');
  console.log('  Taller   :  http://localhost:' + PORT + '/taller');
  console.log('  Panel    :  http://localhost:' + PORT + '/panel');
  console.log('  Movim.   :  http://localhost:' + PORT + '/movimientos');
  console.log('  Cotizar  :  http://localhost:' + PORT + '/cotizar?token=... (se genera desde el Panel)');
  console.log('');

  // Preventivos: revisa cada equipo/regla y genera solas las órdenes de
  // trabajo de los que ya estén a 20 horas/km o menos de su próximo
  // servicio (ver revisarYGenerarOrdenesPreventivasAutomaticas_ en
  // handlers.js). Se corre una vez al arrancar y luego cada 30 minutos.
  const INTERVALO_REVISION_PREVENTIVOS_MS = 30 * 60 * 1000;
  handlers.revisarYGenerarOrdenesPreventivasAutomaticas_().catch((err) => {
    console.error('[preventivo-auto] Falló la revisión inicial:', err);
  });
  setInterval(() => {
    handlers.revisarYGenerarOrdenesPreventivasAutomaticas_().catch((err) => {
      console.error('[preventivo-auto] Falló la revisión periódica:', err);
    });
  }, INTERVALO_REVISION_PREVENTIVOS_MS);

  // Seguros (oct-2026): avisos por Telegram de pólizas y pagos por vencer
  // (30/7/0 días; cada aviso una sola vez). Mismo ritmo que preventivos.
  const revisarSeguros = () => handlers.revisarAvisosSeguros_().catch((err) => console.error('[seguros] Falló la revisión de avisos:', err.message));
  setTimeout(revisarSeguros, 60 * 1000);

  // Una sola vez (nov-2026): OC ya generadas → nota con 2 firmas (Solicita / Autoriza).
  setTimeout(() => handlers.migrarDosFirmasOc_().catch((err) => console.error('[oc] Falló el cambio a 2 firmas:', err.message)), 20 * 1000);
  setTimeout(() => handlers.recalcularAvanceInicioDia_().catch((err) => console.error('[avance] Falló el recálculo desde el inicio del día:', err.message)), 45 * 1000);
  setInterval(revisarSeguros, INTERVALO_REVISION_PREVENTIVOS_MS);

  // GPS de PosiTrace (nov-2026): lee los informes que llegan al Gmail
  // exclusivo (GPS_CORREO_USUARIO / GPS_CORREO_PASSWORD). Al arrancar y cada
  // 15 min. En el plan gratis de Render el servidor se duerme: el
  // "despertador" de GitHub Actions lo visita cada 15 min para que siga
  // revisando aunque nadie tenga abierto el Panel.
  // Después de leer el correo, los avisos por Telegram a los jefes (fuera de
  // horario, resumen diario 7:30 y del fin de semana el lunes 8:00).
  const revisarGps = () => handlers.revisarCorreoGps_()
    .then((r) => { if (r && r.archivos) console.log('[gps] ' + r.archivos + ' archivo(s), ' + r.viajesNuevos + ' viaje(s) nuevos'); if (r && r.error) console.error('[gps] ' + r.error); })
    .catch((err) => console.error('[gps] Falló la revisión del correo:', err.message))
    .then(() => handlers.revisarAvisosGps_())
    .then((r) => { if (r && r.enviados) console.log('[gps-avisos] ' + r.enviados + ' aviso(s) enviados'); })
    .catch((err) => console.error('[gps-avisos] Falló:', err.message));
  setTimeout(revisarGps, 45 * 1000);
  setInterval(revisarGps, 15 * 60 * 1000);
});
