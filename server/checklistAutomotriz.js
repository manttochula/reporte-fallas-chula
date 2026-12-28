// e359 (dic-2026, Carlos): check list automotriz del taller (formato FR-MTT-01-AU-TALL).
// Lo llena el mecánico en la app de Taller dentro de la orden automotriz; cada punto va
// en semáforo: v = comprobado y bien, a = puede requerir atención, r = requiere atención
// inmediata. Lo amarillo y rojo es "lo que hay que pedir" y le sale a la analista en el Panel.
// Sin base de datos: definición y limpieza de lo que manda la app.

const SECCIONES = [
  { id: 'interior', titulo: 'Interior / exterior', items: [
    ['parabrisas', 'Parabrisas / vidrios'], ['limpiaparabrisas', 'Limpiaparabrisas'], ['espejos', 'Espejos'],
    ['luces_interior', 'Luces de interior'], ['luces_freno', 'Luces de freno'], ['luces_intermitentes', 'Luces intermitentes'],
    ['luces_direccionales', 'Luces direccionales'], ['carroceria', 'Carrocería (golpes, rayones)'],
  ] },
  { id: 'frenos', titulo: 'Frenos (balatas)', ayuda: 'Bien: más de 5 mm · Regular: 3 a 5 mm · Dañado: 1 a 3 mm', items: [
    ['freno_di', 'Delantera izquierda'], ['freno_dd', 'Delantera derecha'], ['freno_ti', 'Trasera izquierda'], ['freno_td', 'Trasera derecha'],
  ] },
  { id: 'llantas', titulo: 'Llantas', items: [
    ['llanta_desgaste', 'Desgaste'], ['llanta_alineacion', 'Alineación'], ['llanta_balanceo', 'Balanceo'],
    ['llanta_rotacion', 'Rotación'], ['llanta_presion', 'Presión de aire'],
  ] },
  { id: 'bateria', titulo: 'Batería', items: [['bateria', 'Batería (carga y salud)']] },
  { id: 'cofre', titulo: 'Bajo el cofre', items: [
    ['aceite', 'Condiciones del aceite'], ['transmision', 'Fluido de transmisión'], ['liquido_frenos', 'Líquido de frenos'],
    ['filtro_aire', 'Filtro de aire'], ['filtro_cabina', 'Filtro de cabina'], ['anticongelante', 'Anticongelante'],
  ] },
  // e361 (Carlos): lista de suspensión y dirección con cuántas piezas lleva cada una.
  { id: 'suspension', titulo: 'Suspensión y dirección', items: [
    ['horq_sup_der', 'Horquilla superior derecha (lleva 1)'], ['horq_sup_izq', 'Horquilla superior izquierda (lleva 1)'],
    ['horq_inf_der', 'Horquilla inferior derecha (lleva 1)'], ['horq_inf_izq', 'Horquilla inferior izquierda (lleva 1)'],
    ['rotula_sup', 'Rótula superior (lleva 2)'], ['rotula_inf', 'Rótula inferior (lleva 2)'], ['bujes_horquilla', 'Bujes de horquilla (1 juego)'],
    ['amort_del', 'Amortiguador delantero (lleva 2)'], ['resorte_del', 'Resorte delantero (lleva 2)'], ['base_amort', 'Base de amortiguador (lleva 2)'],
    ['tornillo_estab', 'Tornillo estabilizador (lleva 2)'], ['goma_estab', 'Goma de barra estabilizadora (lleva 2)'],
    ['maza_del', 'Balero o maza delantera (lleva 2)'], ['amort_tras', 'Amortiguador trasero (lleva 2)'], ['muelles', 'Paquete de muelles (lleva 2)'],
    ['bujes_muelle', 'Bujes de muelle (1 juego)'], ['abrazadera_u', 'Abrazadera U de muelle (lleva 4)'], ['terminal_ext', 'Terminal exterior (lleva 2)'],
    ['bieleta', 'Bieleta o terminal interior (lleva 2)'], ['cubrepolvo_dir', 'Cubrepolvo de dirección (lleva 2)'], ['caja_dir', 'Caja de dirección (lleva 1)'],
    ['bomba_dir', 'Bomba de dirección (lleva 1)'], ['mangueras_dir', 'Mangueras de dirección (1 juego)'],
  ] },
];

const SERVICIOS = [
  { id: 's10', nombre: 'Servicio 10 / 30 / 50 / 70 / 90 / 110 / 130 / 150 / 170 / 190 mil km', incluye: [
    'Filtro de aceite de motor', 'Aceite de motor', 'Sello de aceite de motor', 'Revisión de niveles en general', 'Revisión de sistema de escape',
    'Revisión de fugas', 'Revisión de sistema de mangueras y tuberías', 'Revisión de batería (carga y salud)', 'Rotación y calibración de llantas', 'Lavado y aspirado de chasis'] },
  { id: 's20', nombre: 'Servicio 20 / 60 / 140 / 180 mil km', incluye: [
    'Aceite de motor', 'Filtro de aceite de motor', 'Filtro de ventilación', 'Sello de tapón de cárter', 'Revisión de frenos', 'Revisión de niveles de fluidos',
    'Revisión de tuberías de combustible y frenos', 'Revisión de sistema de escape', 'Revisión de componentes de suspensión y tracción', 'Revisión de componentes de dirección',
    'Revisión de luces, chisgueteros y limpiadores', 'Rotación y calibración de llantas', 'Lavado y aspirado de chasis', 'A los 140 mil km se valora el aceite para alto kilometraje'] },
  { id: 's40', nombre: 'Servicio 40 / 120 mil km', incluye: [
    'Aceite de motor', 'Filtro de aceite de motor', 'Sello de tapón de cárter', 'Aceite de diferencial trasero', 'Filtro de aire de motor', 'Filtro de ventilación de A/C',
    'Líquido de frenos', 'Revisión de 13 puntos de seguridad (frenos, suspensión, dirección, batería, niveles, tuberías, bandas, luces, etc.)',
    'Rotación y calibración de llantas', 'Lavado y aspirado de chasis'] },
  { id: 's90ac', nombre: 'Mantenimiento de aire acondicionado (90 mil km)', incluye: [
    'Revisión de compresor', 'Revisión de tuberías', 'Revisión de carga de gas', 'Limpieza de condensador'] },
  { id: 's100', nombre: 'Servicio 100 / 200 mil km', incluye: [
    'Aceite de motor', 'Filtro de aceite de motor', 'Filtro de ventilación', 'Revisión de frenos', 'Revisión de radiador', 'Revisión de correas y poleas',
    'Revisión de luces', 'Sincronización de motor o carburador', 'Revisión de componentes de suspensión', 'Rotación y calibración de llantas', 'Lavado y aspirado de chasis'] },
];

// e362 (Carlos): Bien / Regular / Dañado (las claves v/a/r se conservan).
const ESTADOS = { v: 'Bien', a: 'Regular', r: 'Dañado' };

function etiquetas_() {
  const m = {};
  SECCIONES.forEach((s) => s.items.forEach(([id, txt]) => { m[id] = { seccion: s.titulo, texto: txt }; }));
  return m;
}
const ETIQUETAS = etiquetas_();

const txt_ = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const siNo_ = (v) => (v === true || v === 1 || v === '1' || v === 'si' ? 1 : (v === false || v === 0 || v === '0' || v === 'no' ? 0 : null));

// Deja solo claves conocidas y estados válidos; la nota ("qué se ocupa") solo en amarillo/rojo.
function limpiarChecklist(data) {
  const d = data || {};
  const items = {};
  const fotosNuevas = {};
  Object.keys(d.items || {}).forEach((k) => {
    if (!ETIQUETAS[k]) return;
    const it = d.items[k] || {};
    const e = typeof it === 'string' ? it : it.e;
    if (!ESTADOS[e]) return;
    const nota = e === 'v' ? '' : txt_(it.nota, 200);
    items[k] = nota ? { e, nota } : { e };
    // e362: en "Dañado" se puede adjuntar foto (la ya guardada viene como URL; una nueva, como data:image).
    if (e === 'r') {
      if (typeof it.foto === 'string' && /^(\/uploads\/|https?:\/\/)/.test(it.foto) && it.foto.length <= 500) items[k].foto = it.foto;
      if (typeof it.fotoData === 'string' && /^data:image\//.test(it.fotoData)) fotosNuevas[k] = it.fotoData;
    }
  });
  const km = d.km === '' || d.km == null ? null : Number(String(d.km).replace(/[, ]/g, ''));
  return {
    km: km != null && isFinite(km) && km >= 0 ? km : null,
    operador: txt_(d.operador, 150) || null,
    lugar: txt_(d.lugar, 150) || null,
    tarjeta: siNo_(d.tarjeta),
    poliza: siNo_(d.poliza),
    servicio: SERVICIOS.some((s) => s.id === d.servicio) ? d.servicio : null,
    items,
    observaciones: txt_(d.observaciones, 2000) || null,
    fotosNuevas,
  };
}

// Puntos en amarillo / rojo, en el orden del formato.
function porPedir(items) {
  const out = [];
  SECCIONES.forEach((s) => s.items.forEach(([id, texto]) => {
    const it = (items || {})[id];
    if (it && (it.e === 'a' || it.e === 'r')) out.push({ clave: id, seccion: s.titulo, texto, estado: it.e, nota: it.nota || '', foto: it.foto || '' });
  }));
  return out;
}

// e363 (Carlos): cada punto se liga a la refacción del catálogo del MODELO de la unidad cuyo nombre
// empieza igual (p. ej. "Horquilla superior derecha" → "HORQUILLA SUPERIOR DERECHA TOYOTA HILUX CHASIS").
// La cantidad sale de "(lleva N)"; "(1 juego)" = 1.
const normTxt_ = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
function baseYCantidad(texto) {
  const m = String(texto || '').match(/\((?:lleva\s+)?(\d+)(?:\s+juego)?\)\s*$/i);
  return { base: normTxt_(String(texto || '').replace(/\s*\([^)]*\)\s*$/, '')), cantidad: m ? Number(m[1]) || 1 : 1 };
}
// e376 (dic-2026, Carlos): nombre de la refacción para los puntos cuyo texto no es el nombre de la
// pieza (p. ej. "Delantera izquierda" → BALATAS DELANTERAS). Las de suspensión se buscan por su texto.
// Los que no son pieza física (carrocería, alineación, balanceo, rotación, presión) no tienen refacción.
const REFACCION_DE_PUNTO = {
  parabrisas: 'PARABRISAS', limpiaparabrisas: 'PLUMAS LIMPIAPARABRISAS', espejos: 'ESPEJO LATERAL',
  luces_interior: 'FOCO DE INTERIOR', luces_freno: 'FOCO DE FRENO', luces_intermitentes: 'FOCO INTERMITENTE', luces_direccionales: 'FOCO DIRECCIONAL',
  freno_di: 'BALATAS DELANTERAS', freno_dd: 'BALATAS DELANTERAS', freno_ti: 'BALATAS TRASERAS', freno_td: 'BALATAS TRASERAS',
  llanta_desgaste: 'LLANTA', bateria: 'BATERIA',
  aceite: 'ACEITE DE MOTOR', transmision: 'ACEITE DE TRANSMISION', liquido_frenos: 'LIQUIDO DE FRENOS',
  filtro_aire: 'FILTRO DE AIRE', filtro_cabina: 'FILTRO DE CABINA', anticongelante: 'ANTICONGELANTE',
};
const SIN_REFACCION = ['carroceria', 'llanta_alineacion', 'llanta_balanceo', 'llanta_rotacion', 'llanta_presion'];
// refacciones: [{id, codigo, descripcion}] del modelo de la unidad. Regresa { clave: {id, codigo, descripcion, cantidad} }.
function ligarRefacciones(refacciones) {
  const lista = (refacciones || []).map((r) => Object.assign({}, r, { _n: normTxt_(r.descripcion) })).sort((a, b) => a.id - b.id);
  const out = {};
  SECCIONES.forEach((s) => s.items.forEach(([id, texto]) => {
    if (SIN_REFACCION.indexOf(id) !== -1) return;
    const bc = baseYCantidad(texto);
    const base = REFACCION_DE_PUNTO[id] ? normTxt_(REFACCION_DE_PUNTO[id]) : bc.base;
    const cantidad = bc.cantidad;
    if (base.length < 4) return;
    const r = lista.find((x) => x._n === base || x._n.indexOf(base + ' ') === 0);
    if (r) out[id] = { id: r.id, codigo: r.codigo || '', descripcion: r.descripcion || '', cantidad };
  }));
  return out;
}

module.exports = { SECCIONES, SERVICIOS, ESTADOS, ETIQUETAS, limpiarChecklist, porPedir, baseYCantidad, ligarRefacciones, REFACCION_DE_PUNTO, SIN_REFACCION };
