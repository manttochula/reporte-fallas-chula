// Dic-2026 (Carlos): "si adjunto el PDF de la factura al montaje, que lea la medida de la llanta, el costo y
// demás datos". Lectura de la factura para el montaje de llantas:
//   - XML (CFDI): se lee directo, sin IA.
//   - PDF o foto: lo lee la IA (ver leerFacturaLlantas en handlers.js) y regresa el mismo formato.
// Aquí solo va lo que no necesita base ni IA, para poder probarlo solo.

function attrs_(texto) {
  const a = {}; const re = /([\w:]+)\s*=\s*"([^"]*)"/g; let m;
  while ((m = re.exec(texto || ''))) a[m[1].replace(/^.*:/, '')] = m[2].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  return a;
}
const num_ = (v) => { const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return isFinite(n) ? n : 0; };
const r2_ = (n) => Math.round(n * 100) / 100;

const MARCAS_LLANTA_ = ['ALLIANCE', 'FIRESTONE', 'GOODYEAR', 'MICHELIN', 'BKT', 'TITAN', 'GALAXY', 'CONTINENTAL', 'BRIDGESTONE', 'PIRELLI', 'TRELLEBORG',
  'MITAS', 'PETLAS', 'ASCENSO', 'CARLISLE', 'CAMSO', 'NOKIAN', 'SPEEDWAYS', 'MRF', 'CEAT', 'APOLLO', 'TOYO', 'YOKOHAMA', 'HANKOOK', 'KUMHO', 'DUNLOP',
  'BFGOODRICH', 'GENERAL', 'UNIROYAL', 'TORNEL', 'EUZKADI', 'HERCULES', 'COOPER', 'SAILUN', 'LINGLONG', 'TRIANGLE', 'DOUBLE COIN', 'ARMOUR', 'DELI',
  'MAXXIS', 'KENDA', 'DURO', 'TBR', 'AEOLUS', 'ADVANCE', 'SAMSON', 'OTANI', 'DEESTONE', 'NEXEN', 'LAUFENN', 'FALKEN', 'SUMITOMO', 'WESTLAKE', 'GOODRIDE'];

// "420/85R38 (16.9R38) Alliance FarmPRO II R-1W 144D TL" → { medida: '420/85R38 (16.9R38)', marca: 'Alliance FarmPRO II', ... }
function interpretarDescripcionLlanta(descripcion) {
  const d = String(descripcion || '').replace(/\s+/g, ' ').trim();
  const reMed = /(\d{2,3}\s*\/\s*\d{2,3}\s*-?\s*Z?R?\s*-?\s*\d{2}(?:\.\d)?|\d{1,2}(?:\.\d{1,2})?L?\s*(?:R|-|X)\s*\d{2}(?:\.\d)?(?:\s*LT)?|\d{1,2}(?:\.\d{1,2})?\s*\/\s*\d{2}(?:\.\d{1,2})?\s*-\s*\d{2})/i;
  let medida = '', resto = d;
  const m = reMed.exec(d);
  if (m) {
    medida = m[1].replace(/\s+/g, '');
    let fin = m.index + m[0].length;
    const par = /^\s*\(([^)]{3,20})\)/.exec(d.slice(fin));
    if (par && reMed.test(par[1])) { medida += ' (' + par[1].replace(/\s+/g, '') + ')'; fin += par[0].length; }
    resto = (d.slice(0, m.index) + ' ' + d.slice(fin)).replace(/\s+/g, ' ').trim();
  }
  resto = resto.replace(/^LLANTAS?\b\s*/i, '').trim();
  const up = resto.toUpperCase();
  let marca = '';
  for (const mk of MARCAS_LLANTA_) {
    const i = up.search(new RegExp('\\b' + mk.replace(/ /g, '\\s+') + '\\b'));
    if (i >= 0) {
      // Marca + línea (palabras siguientes hasta el código de uso/índice de carga: R-1W, 144D, TL, etc.)
      const pal = resto.slice(i).split(' ');
      const out = [];
      for (const p of pal) {
        if (out.length && (/^(R|F|I|G|E|L)-?\d[A-Z]?$/i.test(p) || /^\d{2,3}[A-Z]{1,2}$/i.test(p) || /^(TL|TT|LT|PR|\d+PR|\d+C)$/i.test(p) || /^\d/.test(p))) break;
        out.push(p);
        if (out.length >= 4) break;
      }
      marca = out.join(' ');
      break;
    }
  }
  if (!marca && resto) marca = resto.split(' ').filter((p) => !/^\d/.test(p)).slice(0, 2).join(' ');
  return { medida, marca, descripcion: d };
}

// ¿Es una llanta? Clave SAT 2517xxxx (llantas y cámaras) o la descripción dice LLANTA o trae una medida.
function esConceptoLlanta_(c) {
  return /^2517/.test(String(c.claveSat || '')) || /LLANTA|NEUM[AÁ]TICO/i.test(c.descripcion || '') || !!interpretarDescripcionLlanta(c.descripcion).medida;
}

function completarLlantas_(conceptos) {
  const llantas = conceptos.filter(esConceptoLlanta_).map((c) => {
    const inf = interpretarDescripcionLlanta(c.descripcion);
    const cant = num_(c.cantidad) || 1;
    const sub = r2_(num_(c.importe) - num_(c.descuento));
    const conIva = r2_(sub + num_(c.iva));
    return Object.assign({}, c, { medida: c.medida || inf.medida, marca: c.marca || inf.marca, cantidad: cant,
      costoUnitario: r2_(conIva / cant), subtotal: sub, total: conIva });
  });
  return llantas;
}

function leerXmlFacturaLlantas(xmlTexto) {
  const xml = String(xmlTexto || '').replace(/^\uFEFF/, '');
  const mc = /<(?:[\w-]+:)?Comprobante\b([^>]*)>/i.exec(xml);
  if (!mc) return null;
  const comp = attrs_(mc[1]);
  const em = /<(?:[\w-]+:)?Emisor\b([^>]*)\/?>/i.exec(xml);
  const tf = /<(?:[\w-]+:)?TimbreFiscalDigital\b([^>]*)\/?>/i.exec(xml);
  const emisor = em ? attrs_(em[1]) : {}, timbre = tf ? attrs_(tf[1]) : {};
  const conceptos = [];
  const rc = /<(?:[\w-]+:)?Concepto\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?Concepto>)/gi;
  let m;
  while ((m = rc.exec(xml))) {
    const a = attrs_(m[1]);
    let iva = 0; const rt = /<(?:[\w-]+:)?Traslado\b([^>]*?)\/?>/gi; let t;
    while ((t = rt.exec(m[2] || ''))) { const ta = attrs_(t[1]); if (ta.Impuesto === '002') iva += num_(ta.Importe); }
    conceptos.push({ descripcion: a.Descripcion || '', claveSat: a.ClaveProdServ || '', noIdentificacion: a.NoIdentificacion || '', cantidad: num_(a.Cantidad),
      valorUnitario: num_(a.ValorUnitario), importe: num_(a.Importe), descuento: num_(a.Descuento), iva: r2_(iva) });
  }
  // O.C. y remisión suelen venir en Addenda/observaciones del XML
  const texto = xml.replace(/<[^>]+>/g, ' ');
  const oc = /O\.?\s*C\.?\s*[:#]?\s*(\d{5,})/i.exec(texto);
  return {
    origen: 'xml', proveedor: emisor.Nombre || '', rfcEmisor: (emisor.Rfc || '').toUpperCase(), serie: comp.Serie || '', folio: comp.Folio || '',
    fecha: (comp.Fecha || '').slice(0, 10), uuid: (timbre.UUID || '').toUpperCase(), total: comp.Total !== undefined ? num_(comp.Total) : null,
    ordenCompra: oc ? oc[1] : '', remision: '', llantas: completarLlantas_(conceptos),
  };
}

// Respuesta de la IA (PDF/foto) → mismo formato que el XML.
function normalizarFacturaIa(j) {
  const x = j || {};
  const conceptos = (Array.isArray(x.conceptos) ? x.conceptos : []).map((c) => ({
    descripcion: String(c.descripcion || ''), claveSat: String(c.claveSat || ''), noIdentificacion: String(c.codigo || ''),
    cantidad: num_(c.cantidad), valorUnitario: num_(c.precioUnitario), importe: num_(c.importe) || r2_(num_(c.cantidad) * num_(c.precioUnitario)),
    descuento: num_(c.descuento), iva: num_(c.iva), marca: String(c.marca || ''), medida: String(c.medida || '').trim(),
  }));
  return {
    origen: 'ia', proveedor: String(x.proveedor || ''), rfcEmisor: String(x.rfcEmisor || '').toUpperCase(), serie: String(x.serie || ''), folio: String(x.folio || ''),
    fecha: /^\d{4}-\d{2}-\d{2}/.test(String(x.fecha || '')) ? String(x.fecha).slice(0, 10) : '', uuid: String(x.uuid || '').toUpperCase(),
    total: x.total === undefined || x.total === null ? null : num_(x.total), ordenCompra: String(x.ordenCompra || ''), remision: String(x.remision || ''),
    llantas: completarLlantas_(conceptos),
  };
}

const PROMPT_FACTURA_LLANTAS =
  'Es una factura (CFDI de México) de compra de llantas. Extrae los datos y responde SOLO con un JSON así:\n' +
  '{"proveedor":"nombre comercial del emisor","rfcEmisor":"","serie":"","folio":"","fecha":"YYYY-MM-DD (fecha de emisión)","uuid":"folio fiscal",' +
  '"total":0,"ordenCompra":"número de O.C. si aparece (en comentarios u observaciones)","remision":"",' +
  '"conceptos":[{"codigo":"","claveSat":"","descripcion":"descripción completa tal cual","cantidad":0,"precioUnitario":0,"descuento":0,"importe":0,"iva":0,' +
  '"marca":"marca y línea de la llanta (ej. Alliance FarmPRO II)","medida":"medida de la llanta tal cual (ej. 420/85R38 (16.9R38))"}]}\n' +
  'Números sin $ ni comas. "iva" es el IVA de ese concepto en pesos (0 si es tasa 0). Si la serie de la factura viene junto al folio (ej. "CORDOBA 206267"), separa serie y folio. ' +
  'Incluye todos los conceptos (también los que no son llantas).';

module.exports = { interpretarDescripcionLlanta, leerXmlFacturaLlantas, normalizarFacturaIa, PROMPT_FACTURA_LLANTAS };
