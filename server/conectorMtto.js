// Dic-2026 (Carlos): recibir el "conector de Mantenimientos 2.0" (lee CONTPAQi Comercial y Contabilidad en el
// servidor de CONTPAQi) para comparar los COSTOS DEL SISTEMA (órdenes de compra, facturas de combustible y llantas)
// contra lo registrado en CONTABILIDAD.
//
// Servicios que espera el conector (sin cambiarlo; ver PROMPT-APP-MANTENIMIENTOS-2.md del zip):
//   GET  /api/conector/estado            → { pendiente, completa, hashes }   (?solo=solicitud → { pendiente, completa }). No escribe.
//   POST /api/conector/datos             → { clave, hash, filas, tomadaEn, payload(gzip+base64) }. UPSERT de una fila si cambió.
//   POST /api/conector/listo             → resumen por empresa; se guarda en una fila de configuracion.
// Encabezado x-chula-mtto-key: la llave. Aquí solo se guarda su SHA-256 (configuracion.conector_mtto_llave).
const crypto = require('crypto');
const zlib = require('zlib');

const CLAVE_RE = /^(existencias:[A-Z0-9]{2,10}|(salidas|compras|gastos):[A-Z0-9]{2,10}:\d{4}-(0[1-9]|1[0-2])|existencias|salidas:\d{4}-(0[1-9]|1[0-2]))$/;
const MAX_PAYLOAD = 1900000;

const CONCEPTOS = {
  tractores: 'Mantenimiento de tractores',
  transporte: 'Mantenimiento de transporte',
  implementos: 'Mantenimiento de implementos',
  combustible: 'Combustible',
  diesel_ieps: 'Diésel e IEPS',
  utensilios: 'Utensilios y herramientas',
};
// Cuentas por concepto (las del config-mantenimientos.json del conector). Los paquetes de gastos traen además su
// propio concepto por cuenta, que manda sobre esto.
const CUENTAS_DEFAULT = {
  tractores: ['59060003000', '5206011'],
  transporte: ['59060001000', '5206002', '5206001', '5506001'],
  implementos: ['59060004000', '5206006'],
  combustible: ['59030002000', '59030003000', '5203001', '5503001', '5503004', '5203004'],
  diesel_ieps: ['59030001000', '59180016000', '5203002', '5203003', '5503002', '5503003', '5211005', '5511005'],
  utensilios: ['59180004000', '5218002'],
};
const soloDigitos = (s) => String(s || '').replace(/\D/g, '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sha256 = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function crearRutas(app, pool) {
  async function config(clave) {
    const [[r]] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', [clave]);
    return r ? r.valor : null;
  }
  async function guardar(clave, valor) {
    await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [clave, String(valor)]);
  }
  async function autorizado(req) {
    const llave = String(req.headers['x-chula-mtto-key'] || '');
    const guardada = await config('conector_mtto_llave');
    if (!llave || !guardada || !/^[0-9a-f]{64}$/.test(guardada)) return false;
    const a = Buffer.from(sha256(llave), 'hex'), b = Buffer.from(guardada, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const error = (res, status, mensaje) => res.status(status).json({ error: { mensaje } });
  const conLlave = (fn) => async (req, res) => {
    try {
      if (!(await autorizado(req))) return error(res, 401, 'Llave del conector inválida.');
      await fn(req, res);
    } catch (e) { console.error('[conector-mtto]', e.message); error(res, 500, e.message || 'Error del servidor.'); }
  };
  async function solicitud() {
    let s = {}; try { s = JSON.parse((await config('conector_mtto_solicitud')) || '{}') || {}; } catch (e) { s = {}; }
    return { pendiente: !!s.pendiente, completa: !!s.completa };
  }
  app.get('/api/conector/estado', conLlave(async (req, res) => {
    const s = await solicitud();
    if (req.query.solo === 'solicitud') return res.json(s);
    const [rows] = await pool.query('SELECT clave, hash FROM conector_paquetes');
    const hashes = {}; rows.forEach((r) => { hashes[r.clave] = r.hash; });
    res.json(Object.assign(s, { hashes }));
  }));
  app.post('/api/conector/datos', conLlave(async (req, res) => {
    const b = req.body || {};
    const clave = String(b.clave || ''), hash = String(b.hash || '').toLowerCase(), payload = String(b.payload || '');
    if (!CLAVE_RE.test(clave)) return error(res, 400, 'Clave de paquete no válida: ' + clave.slice(0, 60));
    if (!/^[0-9a-f]{64}$/.test(hash)) return error(res, 400, 'Huella (hash) no válida.');
    if (!payload || payload.length > MAX_PAYLOAD) return error(res, 400, 'Paquete vacío o demasiado grande.');
    const [[ya]] = await pool.query('SELECT hash FROM conector_paquetes WHERE clave = ?', [clave]);
    if (ya && ya.hash === hash) return res.json({ ok: true, sinCambios: true });
    const tomada = b.tomadaEn && !isNaN(Date.parse(b.tomadaEn)) ? new Date(b.tomadaEn) : new Date();
    await pool.query(
      `INSERT INTO conector_paquetes (clave, hash, filas, tomada_en, actualizado, payload) VALUES (?, ?, ?, ?, NOW(), ?)
       ON DUPLICATE KEY UPDATE hash = VALUES(hash), filas = VALUES(filas), tomada_en = VALUES(tomada_en), actualizado = NOW(), payload = VALUES(payload)`,
      [clave, hash, Number(b.filas) || 0, tomada, payload]);
    res.json({ ok: true });
  }));
  app.post('/api/conector/listo', conLlave(async (req, res) => {
    const b = req.body || {};
    const estado = {
      ultimoContacto: new Date().toISOString(), version: String(req.headers['x-chula-connector-version'] || '').slice(0, 80),
      empresas: (Array.isArray(b.empresas) ? b.empresas : []).slice(0, 30).map((e) => ({ empresa: String(e.empresa || '').slice(0, 10), productos: Number(e.productos) || 0, mesesRevisados: Number(e.mesesRevisados) || 0, enviados: Number(e.enviados) || 0, error: String(e.error || '').slice(0, 500) })),
      sinCoincidencia: (Array.isArray(b.sinCoincidencia) ? b.sinCoincidencia : []).slice(0, 50).map((x) => String(x).slice(0, 120)),
      serviciosSinConcepto: Number(b.serviciosSinConcepto) || 0,
    };
    await guardar('conector_mtto_estado', JSON.stringify(estado));
    const s = await solicitud();
    if (s.pendiente || s.completa) await guardar('conector_mtto_solicitud', JSON.stringify({ pendiente: false, completa: false, atendida: estado.ultimoContacto }));
    res.json({ ok: true });
  }));
}

function leerPayload(base64) {
  return JSON.parse(zlib.gunzipSync(Buffer.from(String(base64 || ''), 'base64')).toString('utf8'));
}

function mesesEntre(desde, hasta) {
  const out = []; let [y, m] = desde.split('-').map(Number); const [y2, m2] = hasta.split('-').map(Number);
  while (y < y2 || (y === y2 && m <= m2)) { out.push(y + '-' + String(m).padStart(2, '0')); m++; if (m > 12) { m = 1; y++; } if (out.length > 60) break; }
  return out;
}

// cuenta (dígitos) → concepto, con lo que traen los gastos (manda) y el default.
function mapaCuentas(gastos) {
  const m = new Map();
  Object.entries(CUENTAS_DEFAULT).forEach(([k, l]) => l.forEach((c) => m.set(soloDigitos(c), k)));
  (gastos || []).forEach((g) => { if (g.cuenta && g.concepto) m.set(soloDigitos(g.cuenta), g.concepto); });
  return m;
}
function conceptoDeCuenta(mapa, cuenta) {
  const d = soloDigitos(cuenta);
  if (!d) return '';
  if (mapa.has(d)) return mapa.get(d);
  for (const [k, v] of mapa) if (k.length >= 7 && (d.startsWith(k) || k.startsWith(d))) return v;
  return '';
}

// ---- Reglas de ligado (en un solo lugar, fáciles de ajustar) ----
const normTxt = (s) => String(s || '').toUpperCase();
function folioEnTexto(folio, texto) {
  const f = String(folio || '').replace(/^0+/, '');
  if (f.length < 3) return false;
  return new RegExp('(^|[^0-9])0*' + f + '([^0-9]|$)').test(normTxt(texto));
}
// Código corto de la unidad ("AF-511-6115 JD" → "AF511") y si aparece en el texto (AF511, AF-511, AF 511, "511,640" tras AF).
function codigoUnidad(unidad) {
  const m = /([A-Z]{2,4})\s*-?\s*(\d{2,5})/.exec(normTxt(unidad));
  return m ? m[1] + m[2] : '';
}
function unidadEnTexto(codigo, texto) {
  if (!codigo) return false;
  const t = normTxt(texto).replace(/([A-Z]{2,4})[\s-]?(\d{2,5})/g, '$1$2');
  return new RegExp('(^|[^A-Z0-9])' + codigo + '([^0-9]|$)').test(t);
}
const diasEntre = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);
function serieFolioEnTexto(serie, folio, texto) {
  if (!serie || !folio) return false;
  return new RegExp('\\b' + String(serie).toUpperCase().replace(/[^A-Z0-9]/g, '') + '\\s*-?\\s*0*' + String(folio).replace(/^0+/, '') + '\\b').test(normTxt(texto));
}

// sistema: [{key, empresa, mes, concepto, importe, uuid, rfc, facturaFolio, facturaSerie, ocSerie, ocFolio, ...}]
// gastos:  [{key, empresa, mes, concepto, neto, uuid, clase, iepsNoCombustible, referencia, conceptoMovimiento, ...}]
// compras (Comercial): para sacar el UUID por RFC + folio cuando el sistema no lo tiene.
// Liga en todo el rango por empresa + concepto. Regresa { resumen, sistema, gastos } con s.ligado = [gastoKeys], g.ligado = sistemaKey.
function conciliar(sistema, gastos, compras) {
  const uuidComercial = new Map();
  (compras || []).forEach((c) => { if (c.uuid && c.rfc && c.folio) uuidComercial.set(normTxt(c.rfc) + '|' + String(c.folio).replace(/^0+/, ''), String(c.uuid).toUpperCase()); });
  sistema.forEach((s) => {
    s.ligado = [];
    if (!s.uuid && s.rfc && s.facturaFolio) { const u = uuidComercial.get(normTxt(s.rfc) + '|' + String(s.facturaFolio).replace(/^0+/, '')); if (u) { s.uuid = u; s.uuidDe = 'comercial'; } }
  });
  gastos.forEach((g) => { g.ligado = null; });
  const contables = gastos.filter((g) => g.clase !== 'sinUuid' && !g.iepsNoCombustible);
  const grupo = (x) => x.empresa + '|' + x.concepto;
  const porGrupo = new Map();
  contables.forEach((g) => { const k = grupo(g); if (!porGrupo.has(k)) porGrupo.set(k, []); porGrupo.get(k).push(g); });
  const reglas = [
    ['uuid', (s, g) => s.uuid && g.uuid && s.uuid === g.uuid, true],
    ['folio', (s, g) => s.facturaFolio && (folioEnTexto(s.facturaFolio, g.conceptoMovimiento) || folioEnTexto(s.facturaFolio, g.referencia)), false],
    ['serie y folio', (s, g) => serieFolioEnTexto(s.ocSerie, s.ocFolio, g.referencia) || serieFolioEnTexto(s.ocSerie, s.ocFolio, g.conceptoMovimiento) || serieFolioEnTexto(s.facturaSerie, s.facturaFolio, g.referencia), false],
    // e329: sin UUID ni folio (p. ej. llantas capturadas a mano): la unidad aparece en el concepto y el importe es igual (±$1).
    ['unidad e importe', (s, g) => s.unidadCodigo && unidadEnTexto(s.unidadCodigo, g.conceptoMovimiento) && Math.abs(g.neto - s.importe) <= 1, false],
  ];
  for (const [nombre, f, varios] of reglas) {
    sistema.forEach((s) => {
      if (s.ligado.length) return;
      const libres = (porGrupo.get(grupo(s)) || []).filter((g) => !g.ligado && f(s, g));
      if (!libres.length) return;
      // Con UUID se ligan todos los movimientos de esa factura; por folio, el más parecido en importe.
      const elegidos = varios ? libres : [libres.sort((a, b) => Math.abs(a.neto - s.importe) - Math.abs(b.neto - s.importe))[0]];
      elegidos.forEach((g) => { g.ligado = s.key; });
      s.ligado = elegidos.map((g) => g.key); s.regla = nombre;
    });
  }
  // Resumen por empresa, mes y concepto
  const res = new Map();
  const fila = (empresa, mes, concepto) => {
    const k = empresa + '|' + mes + '|' + concepto;
    if (!res.has(k)) res.set(k, { empresa, mes, concepto, nombre: CONCEPTOS[concepto] || concepto, sistema: 0, sistemaOc: 0, sistemaCombustible: 0, sistemaLlantas: 0,
      contabilidad: 0, conFactura: 0, facilidad: 0, ajustes: 0, iepsNoCombustible: 0, nSistema: 0, nContable: 0, soloSistema: 0, soloContabilidad: 0 });
    return res.get(k);
  };
  sistema.forEach((s) => {
    const f = fila(s.empresa, s.mes, s.concepto);
    f.sistema += s.importe; f.nSistema++;
    if (s.origen === 'oc') f.sistemaOc += s.importe; else if (s.origen === 'combustible') f.sistemaCombustible += s.importe; else f.sistemaLlantas += s.importe;
    if (!s.ligado.length) f.soloSistema += s.importe;
  });
  gastos.forEach((g) => {
    const f = fila(g.empresa, g.mes, g.concepto);
    if (g.clase === 'sinUuid') { f.ajustes += g.neto; return; }
    if (g.iepsNoCombustible) { f.iepsNoCombustible += g.neto; return; }
    f.contabilidad += g.neto; f.nContable++;
    if (g.clase === 'facilidad') f.facilidad += g.neto; else f.conFactura += g.neto;
    if (!g.ligado) f.soloContabilidad += g.neto;
  });
  const resumen = Array.from(res.values()).map((f) => {
    Object.keys(f).forEach((k) => { if (typeof f[k] === 'number' && !/^n/.test(k)) f[k] = r2(f[k]); });
    f.diferencia = r2(f.sistema - f.contabilidad);
    const base = Math.max(Math.abs(f.contabilidad), Math.abs(f.sistema));
    f.pct = base ? r2(f.diferencia / base * 100) : 0;
    f.semaforo = Math.abs(f.diferencia) <= 1 || Math.abs(f.pct) <= 0.5 ? 'verde' : Math.abs(f.pct) <= 5 ? 'amarillo' : 'rojo';
    return f;
  }).sort((a, b) => a.empresa.localeCompare(b.empresa) || a.mes.localeCompare(b.mes) || a.concepto.localeCompare(b.concepto));
  return { resumen, sistema, gastos };
}

module.exports = { codigoUnidad, unidadEnTexto, crearRutas, leerPayload, mesesEntre, mapaCuentas, conceptoDeCuenta, conciliar, CONCEPTOS, CLAVE_RE, sha256, folioEnTexto, serieFolioEnTexto };
