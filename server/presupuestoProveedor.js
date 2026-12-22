// Dic-2026 (Carlos): cargar el presupuesto que ya mandó el proveedor (PDF o foto,
// muchas veces a mano, p. ej. Retecmex "PRESUPUESTO folio 0657") y con eso
// generar la cotización autorizada, la OC al proveedor y el correo con la liga
// para que suba su factura. Aquí va lo que no toca la base: el prompt para la IA,
// la limpieza de lo que regresa y el emparejamiento con proveedores y refacciones.

const PROMPT_PRESUPUESTO = `Este documento es un PRESUPUESTO o COTIZACIÓN de un proveedor de refacciones/servicios para Chula Brand (puede estar escrito a mano o escaneado).
Extrae los datos y responde SOLO con un JSON, sin texto adicional, con esta forma:
{
  "proveedor": "razón social o nombre comercial del proveedor (quien emite el presupuesto, NO el cliente)",
  "rfc": "RFC del proveedor si aparece, si no vacío",
  "correo": "correo del proveedor si aparece, si no vacío",
  "telefono": "teléfono del proveedor si aparece, si no vacío",
  "folio": "folio o número del presupuesto (solo el número/clave, ej. 0657)",
  "fecha": "fecha del presupuesto en formato AAAA-MM-DD",
  "partidas": [
    { "cantidad": número, "unidad": "U.M. tal como viene (pz, p, lt...)", "descripcion": "descripción tal como viene", "noParte": "número de parte o clave si se distingue, si no vacío", "precioUnitario": número, "importe": número }
  ],
  "subtotal": número o null,
  "iva": número o null,
  "total": número o null,
  "preciosIncluyenIva": true si los precios unitarios ya traen IVA (o no se desglosa IVA), false si el IVA se suma aparte
}
Reglas: números sin signo de pesos ni comas. Si un dato está escrito a mano, léelo con cuidado (ej. "8" piezas, "$18" c/u, importe "$144"). Si precioUnitario × cantidad no da el importe, respeta lo escrito y no inventes renglones. Ignora renglones vacíos, firmas y leyendas.`;

const num_ = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const txt_ = (v, max) => String(v === null || v === undefined ? '' : v).trim().slice(0, max || 255);

function normalizarPresupuesto(d) {
  d = d || {};
  const partidas = (Array.isArray(d.partidas) ? d.partidas : []).map((p) => {
    const cantidad = num_(p.cantidad) || 1;
    let precio = num_(p.precioUnitario);
    const importe = num_(p.importe);
    if (precio === null && importe !== null) precio = Math.round(importe / cantidad * 10000) / 10000;
    return { cantidad, unidad: txt_(p.unidad, 20), descripcion: txt_(p.descripcion, 255), noParte: txt_(p.noParte, 100), precioUnitario: precio, importe: importe !== null ? importe : (precio !== null ? Math.round(precio * cantidad * 100) / 100 : null) };
  }).filter((p) => p.descripcion || p.noParte);
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(txt_(d.fecha, 10)) ? txt_(d.fecha, 10) : '';
  return {
    proveedor: txt_(d.proveedor, 255), rfc: txt_(d.rfc, 20).toUpperCase(), correo: txt_(d.correo, 150), telefono: txt_(d.telefono, 50),
    folio: txt_(d.folio, 50), fecha, partidas,
    subtotal: num_(d.subtotal), iva: num_(d.iva), total: num_(d.total),
    preciosIncluyenIva: d.preciosIncluyenIva === undefined ? true : !!d.preciosIncluyenIva,
  };
}

const norm_ = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\b(S\.?\s*A\.?|S\.?\s*DE\s*R\.?\s*L\.?|DE\s*C\.?\s*V\.?|S\.?\s*A\.?\s*P\.?\s*I\.?|S\.?\s*C\.?)\b/g, ' ')
  .replace(/[^A-Z0-9]+/g, ' ').trim();
const compacto_ = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const STOP_ = new Set(['DE', 'LA', 'EL', 'LOS', 'LAS', 'Y', 'PARA', 'CON', 'EN', 'PZ', 'PZA', 'PZAS', 'P']);
const palabras_ = (s) => norm_(s).split(' ').filter((w) => w.length > 1 && !STOP_.has(w));

// Proveedor: primero por RFC, luego por nombre (todas las palabras del más corto en el otro).
function emparejarProveedor(proveedores, leido) {
  const rfc = compacto_(leido.rfc);
  if (rfc) {
    const p = proveedores.find((x) => compacto_(x.rfc) === rfc);
    if (p) return p.id;
  }
  const pl = palabras_(leido.proveedor);
  if (!pl.length) return null;
  let mejor = null, mejorPuntos = 0;
  proveedores.forEach((p) => {
    const pp = palabras_(p.nombre);
    if (!pp.length) return;
    const comunes = pl.filter((w) => pp.includes(w)).length;
    const puntos = comunes / Math.min(pl.length, pp.length);
    if (comunes && puntos > mejorPuntos) { mejor = p.id; mejorPuntos = puntos; }
  });
  return mejorPuntos >= 0.5 ? mejor : null;
}

// Refacciones parecidas a un renglón del presupuesto (las 5 mejores): no. de
// parte igual (sin guiones/espacios) pesa más; luego palabras de la descripción.
function sugerenciasRefaccion(catalogo, partida, proveedorId) {
  const clave = compacto_(partida.noParte);
  const claveDesc = compacto_(partida.descripcion);
  const pl = palabras_(partida.descripcion + ' ' + partida.noParte);
  const res = [];
  catalogo.forEach((r) => {
    const np = compacto_(r.no_parte);
    let puntos = 0;
    if (np && np.length >= 3 && (np === clave || (claveDesc && claveDesc.indexOf(np) >= 0) || (clave && clave.length >= 3 && np.indexOf(clave) >= 0))) puntos += 10;
    const pr = palabras_(r.descripcion + ' ' + (r.no_parte || ''));
    if (pl.length && pr.length) {
      const comunes = pl.filter((w) => pr.includes(w)).length;
      puntos += 4 * comunes / Math.max(pl.length, 1);
    }
    if (puntos > 0 && proveedorId && (r.proveedor_id === proveedorId || (r.proveedores || []).includes(proveedorId))) puntos += 0.5;
    if (puntos >= 2) res.push({ id: r.id, codigo: r.codigo || '', noParte: r.no_parte || '', descripcion: r.descripcion || '', puntos: Math.round(puntos * 100) / 100 });
  });
  return res.sort((a, b) => b.puntos - a.puntos).slice(0, 5);
}

// Precio sin IVA a 4 decimales (precio_cotizado es DECIMAL(12,4)).
function precioSinIva(precio, conIva, ivaPct) {
  const p = Number(precio) || 0;
  const iva = ivaPct === undefined || ivaPct === null ? 16 : Number(ivaPct);
  return conIva ? Math.round(p / (1 + iva / 100) * 10000) / 10000 : Math.round(p * 10000) / 10000;
}

module.exports = { PROMPT_PRESUPUESTO, normalizarPresupuesto, emparejarProveedor, sugerenciasRefaccion, precioSinIva };
