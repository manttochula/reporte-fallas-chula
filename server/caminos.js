// Dic-2026 (Carlos): caminos entre cuadros. "Entre los cuadros tenemos caminos, que también hacen
// actividades, principalmente la retro y unos tractores con bote o escrepa". Decisiones:
//   - El sistema saca los caminos solo: un tramo por cada par de cuadros vecinos, sobre la línea media
//     del espacio que los separa (generarCaminos).
//   - El avance se mide en metros lineales por GPS (cada tramo se parte en celdas de CELDA_M metros; una
//     celda queda trabajada cuando el equipo pasa por ella) y en horas de máquina sobre el camino.
// Aquí solo va la geometría pura (sin base de datos) para poder probarla sola.

const CELDA_M = 5;                 // tamaño de celda a lo largo del camino
const GAP_MIN_M = 1.5;             // separación mínima entre cuadros para considerar que hay camino
const GAP_MAX_M = 30;              // separación máxima
const TRASLAPE_MIN_M = 8;          // largo mínimo del tramo
const ANGULO_MAX_GRADOS = 12;      // bordes casi paralelos
const TOLERANCIA_M = 4;            // margen del GPS a cada lado del camino
// Dic-2026 (Carlos: "las orillas también son caminos"): por fuera de los bordes que no dan a otro cuadro
// corre un camino de orilla. No se sabe su ancho: se supone ANCHO_ORILLA_M (editable por tramo en el Panel).
const ANCHO_ORILLA_M = 6;
const PASO_ORILLA_M = 2;

function proyeccion_(puntos) {
  let lat0 = 0, lng0 = 0;
  puntos.forEach((p) => { lat0 += p.lat; lng0 += p.lng; });
  lat0 /= puntos.length || 1; lng0 /= puntos.length || 1;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
  return {
    a: (p) => ({ x: (p.lng - lng0) * kx, y: (p.lat - lat0) * ky }),
    de: (q) => ({ lat: q.y / ky + lat0, lng: q.x / kx + lng0 }),
  };
}
const resta = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const suma = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const por = (a, k) => ({ x: a.x * k, y: a.y * k });
const punto = (a, b) => a.x * b.x + a.y * b.y;
const cruz = (a, b) => a.x * b.y - a.y * b.x;
const largo = (a) => Math.hypot(a.x, a.y);

// Bordes del polígono, juntando los casi colineales y quitando los muy cortos.
function bordes_(pts) {
  const n = pts.length;
  if (n < 3) return [];
  let crudos = [];
  for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; if (largo(resta(b, a)) > 0.5) crudos.push({ a, b }); }
  // juntar consecutivos con casi la misma dirección
  const dir = (e) => Math.atan2(e.b.y - e.a.y, e.b.x - e.a.x);
  let cambio = true;
  while (cambio && crudos.length > 3) {
    cambio = false;
    for (let i = 0; i < crudos.length; i++) {
      const e1 = crudos[i], e2 = crudos[(i + 1) % crudos.length];
      let d = Math.abs(dir(e1) - dir(e2)); if (d > Math.PI) d = 2 * Math.PI - d;
      if (d < 6 * Math.PI / 180) { crudos[i] = { a: e1.a, b: e2.b }; crudos.splice((i + 1) % crudos.length, 1); cambio = true; break; }
    }
  }
  return crudos.filter((e) => largo(resta(e.b, e.a)) >= 3);
}

function centroide_(pts) { const c = { x: 0, y: 0 }; pts.forEach((p) => { c.x += p.x; c.y += p.y; }); return por(c, 1 / (pts.length || 1)); }

const nombreNatural_ = (a, b) => String(a).localeCompare(String(b), 'es', { numeric: true });
function etiqueta_(nombre) { return String(nombre || '').replace(/^CUADRO\s*/i, '').trim() || String(nombre || ''); }

// cuadros: [{id, nombre, poligono:[{lat,lng}]}] → tramos: [{clave, nombre, cuadroA, cuadroB, linea:[{lat,lng},{lat,lng}], largo, ancho}]
function generarCaminos(cuadros) {
  const validos = (cuadros || []).filter((c) => Array.isArray(c.poligono) && c.poligono.length >= 3);
  if (validos.length < 2) return [];
  const todos = []; validos.forEach((c) => c.poligono.forEach((p) => todos.push(p)));
  const pr = proyeccion_(todos);
  const cs = validos.map((c) => { const pts = c.poligono.map(pr.a); return { id: c.id, nombre: c.nombre, pts, bordes: bordes_(pts), cen: centroide_(pts) }; });
  const porPar = new Map();
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
    const A = cs[i], B = cs[j];
    if (largo(resta(A.cen, B.cen)) > 2000) continue;
    for (const ea of A.bordes) for (const eb of B.bordes) {
      const va = resta(ea.b, ea.a), la = largo(va), u = por(va, 1 / la);
      const vb = resta(eb.b, eb.a), lb = largo(vb);
      const sen = Math.abs(cruz(u, por(vb, 1 / lb)));
      if (sen > Math.sin(ANGULO_MAX_GRADOS * Math.PI / 180)) continue;
      const nrm = { x: -u.y, y: u.x };
      const d1 = punto(resta(eb.a, ea.a), nrm), d2 = punto(resta(eb.b, ea.a), nrm);
      if (Math.sign(d1) !== Math.sign(d2) && Math.abs(d1) > 0.5 && Math.abs(d2) > 0.5) continue;
      const dm = (d1 + d2) / 2;
      if (Math.abs(dm) < GAP_MIN_M || Math.abs(dm) > GAP_MAX_M) continue;
      // los cuadros deben quedar en lados opuestos del camino
      const sA = punto(resta(A.cen, ea.a), nrm), sB = punto(resta(B.cen, ea.a), nrm);
      if (Math.sign(sA) === Math.sign(sB) || Math.sign(sB) !== Math.sign(dm)) continue;
      const t1 = punto(resta(eb.a, ea.a), u), t2 = punto(resta(eb.b, ea.a), u);
      const t0 = Math.max(0, Math.min(t1, t2)), tf = Math.min(la, Math.max(t1, t2));
      if (tf - t0 < TRASLAPE_MIN_M) continue;
      // distancia a la línea de B en cada extremo (por si no son perfectamente paralelos)
      const mitad = (t) => {
        const p = suma(ea.a, por(u, t));
        const nb = { x: -vb.y / lb, y: vb.x / lb };
        const db = punto(resta(p, eb.a), nb);
        // pie sobre B
        const pieB = resta(p, por(nb, db));
        return por(suma(p, pieB), 0.5);
      };
      const p0 = mitad(t0), p1 = mitad(tf);
      const clave = [A.id, B.id].sort((x, y) => x - y).join('-');
      const lista = porPar.get(clave) || []; lista.push({ p0, p1, ancho: Math.abs(dm), A, B, u });
      porPar.set(clave, lista);
    }
  }
  const tramos = [];
  porPar.forEach((segs, clave) => {
    // juntar los segmentos del mismo par sobre la misma línea (desde el más largo)
    segs.sort((s1, s2) => largo(resta(s2.p1, s2.p0)) - largo(resta(s1.p1, s1.p0)));
    const usados = new Set();
    segs.forEach((s, k) => {
      if (usados.has(k)) return;
      const u = por(resta(s.p1, s.p0), 1 / largo(resta(s.p1, s.p0))), nrm = { x: -u.y, y: u.x };
      let tMin = 0, tMax = largo(resta(s.p1, s.p0)), anchoSum = s.ancho * tMax, peso = tMax;
      segs.forEach((o, m) => {
        if (m === k || usados.has(m)) return;
        if (Math.abs(punto(resta(o.p0, s.p0), nrm)) > 3 || Math.abs(punto(resta(o.p1, s.p0), nrm)) > 3) return;
        const a = punto(resta(o.p0, s.p0), u), b = punto(resta(o.p1, s.p0), u);
        if (Math.max(a, b) < tMin - 10 || Math.min(a, b) > tMax + 10) return;
        tMin = Math.min(tMin, a, b); tMax = Math.max(tMax, a, b);
        const lo = Math.abs(b - a); anchoSum += o.ancho * lo; peso += lo; usados.add(m);
      });
      usados.add(k);
      const q0 = suma(s.p0, por(u, tMin)), q1 = suma(s.p0, por(u, tMax));
      const [na, nb] = [s.A.nombre, s.B.nombre].sort(nombreNatural_);
      const [ia, ib] = s.A.nombre === na ? [s.A.id, s.B.id] : [s.B.id, s.A.id];
      tramos.push({ clave: clave + (k ? '#' + k : ''), nombre: 'Camino ' + etiqueta_(na) + ' · ' + etiqueta_(nb), cuadroA: ia, cuadroB: ib,
        linea: [pr.de(q0), pr.de(q1)], largo: Math.round((tMax - tMin) * 10) / 10, ancho: Math.round(anchoSum / peso * 10) / 10 });
    });
  });
  // nombres repetidos (dos tramos del mismo par) → sufijo
  const cuenta = {};
  tramos.sort((a, b) => nombreNatural_(a.nombre, b.nombre));
  tramos.forEach((t) => { cuenta[t.nombre] = (cuenta[t.nombre] || 0) + 1; if (cuenta[t.nombre] > 1) t.nombre += ' (' + cuenta[t.nombre] + ')'; });
  return tramos;
}

function dentroPoligono_(q, pts) {
  let dentro = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > q.y) !== (b.y > q.y) && q.x < (b.x - a.x) * (q.y - a.y) / (b.y - a.y) + a.x) dentro = !dentro;
  }
  return dentro;
}
function rumbo_(n) { // normal hacia afuera → lado del cuadro
  const ang = Math.atan2(n.y, n.x) * 180 / Math.PI; // 0 = este, 90 = norte
  if (ang >= 45 && ang < 135) return 'Norte';
  if (ang >= -45 && ang < 45) return 'Este';
  if (ang >= -135 && ang < -45) return 'Sur';
  return 'Oeste';
}
// Caminos de orilla: tramos de los bordes de cada cuadro que NO tienen otro cuadro enfrente (hasta
// GAP_MAX_M); la línea va ANCHO_ORILLA_M/2 por fuera del borde.
function generarOrillas(cuadros) {
  const validos = (cuadros || []).filter((c) => Array.isArray(c.poligono) && c.poligono.length >= 3);
  if (!validos.length) return [];
  const todos = []; validos.forEach((c) => c.poligono.forEach((p) => todos.push(p)));
  const pr = proyeccion_(todos);
  const cs = validos.map((c) => { const pts = c.poligono.map(pr.a); return { id: c.id, nombre: c.nombre, pts, bordes: bordes_(pts), cen: centroide_(pts) }; });
  const distancias = [1.5, 3, 5, 8, 12, 16, 20, 25, GAP_MAX_M];
  const tramos = [];
  cs.forEach((A) => {
    const vecinos = cs.filter((B) => B !== A && largo(resta(A.cen, B.cen)) < 1500);
    A.bordes.forEach((e, ie) => {
      const v = resta(e.b, e.a), L = largo(v), u = por(v, 1 / L);
      let nrm = { x: -u.y, y: u.x };
      const medio = suma(e.a, por(v, 0.5));
      if (dentroPoligono_(suma(medio, por(nrm, 0.5)), A.pts)) nrm = por(nrm, -1); // que apunte hacia afuera
      const pasos = Math.max(1, Math.round(L / PASO_ORILLA_M));
      const libre = [];
      for (let k = 0; k <= pasos; k++) {
        const p = suma(e.a, por(u, L * k / pasos));
        libre.push(!distancias.some((d) => { const q = suma(p, por(nrm, d)); return vecinos.some((B) => dentroPoligono_(q, B.pts)); }));
      }
      // intervalos seguidos libres
      let ini = null, n = 0;
      for (let k = 0; k <= pasos + 1; k++) {
        const ok = k <= pasos && libre[k];
        if (ok && ini === null) ini = k;
        if (!ok && ini !== null) {
          const t0 = L * ini / pasos, t1 = L * (k - 1) / pasos;
          if (t1 - t0 >= TRASLAPE_MIN_M) {
            const off = por(nrm, ANCHO_ORILLA_M / 2);
            const q0 = suma(suma(e.a, por(u, t0)), off), q1 = suma(suma(e.a, por(u, t1)), off);
            tramos.push({ clave: 'o' + A.id + '-' + ie + '-' + n, nombre: 'Orilla ' + etiqueta_(A.nombre) + ' · ' + rumbo_(nrm), cuadroA: A.id, cuadroB: null, orilla: true,
              linea: [pr.de(q0), pr.de(q1)], largo: Math.round((t1 - t0) * 10) / 10, ancho: ANCHO_ORILLA_M });
            n++;
          }
          ini = null;
        }
      }
    });
  });
  const cuenta = {};
  tramos.sort((a, b) => nombreNatural_(a.nombre, b.nombre));
  tramos.forEach((t) => { cuenta[t.nombre] = (cuenta[t.nombre] || 0) + 1; if (cuenta[t.nombre] > 1) t.nombre += ' (' + cuenta[t.nombre] + ')'; });
  return tramos;
}

function numCeldas(largoM) { return Math.max(1, Math.ceil((Number(largoM) || 0) / CELDA_M)); }

// Celdas del tramo que toca el segmento GPS a→b ({lat,lng}). Regresa {celdas:Set, metrosDentro}.
function celdasTocadas(tramo, a, b) {
  const linea = tramo.linea;
  const pr = proyeccion_([linea[0], linea[1]]);
  const p0 = pr.a(linea[0]), p1 = pr.a(linea[1]);
  const v = resta(p1, p0), L = largo(v); if (L < 1) return { celdas: new Set(), metrosDentro: 0 };
  const u = por(v, 1 / L), nrm = { x: -u.y, y: u.x };
  const radio = Math.max(5, (Number(tramo.ancho) || 0) / 2 + TOLERANCIA_M);
  const A = pr.a(a), B = pr.a(b), seg = resta(B, A), ls = largo(seg);
  const pasos = Math.max(1, Math.ceil(ls / 2));
  const n = numCeldas(L), celdas = new Set();
  let dentro = 0;
  for (let k = 0; k <= pasos; k++) {
    const q = suma(A, por(seg, k / pasos));
    const t = punto(resta(q, p0), u), d = Math.abs(punto(resta(q, p0), nrm));
    if (d <= radio && t >= -2 && t <= L + 2) {
      celdas.add(Math.min(n - 1, Math.max(0, Math.floor(Math.max(0, Math.min(L - 0.001, t)) / CELDA_M))));
      if (k > 0) dentro += ls / pasos;
    }
  }
  return { celdas, metrosDentro: dentro };
}

// ¿El punto está sobre algún camino? (para no gastar tiempo con puntos lejos)
function cajaTramos(tramos) {
  let a = 90, b = -90, c = 180, d = -180;
  tramos.forEach((t) => t.linea.forEach((p) => { a = Math.min(a, p.lat); b = Math.max(b, p.lat); c = Math.min(c, p.lng); d = Math.max(d, p.lng); }));
  const m = 0.0004;
  return { a: a - m, b: b + m, c: c - m, d: d + m };
}

module.exports = { generarCaminos, generarOrillas, celdasTocadas, numCeldas, cajaTramos, CELDA_M };
