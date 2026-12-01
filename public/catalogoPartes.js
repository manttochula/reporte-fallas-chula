// Catálogo de partes por modelo (oct-2026) — compartido por el Panel y Taller.
//
//   CatalogoPartes.abrir({ code, usuario, orden, manualId, onAgregar, proponerAlAbrir })
//     Abre el visor: secciones del catálogo (con su dibujo) y la tabla de
//     piezas de cada una, buscador, y "Proponer con IA" (según la falla de la
//     orden). Si se pasa onAgregar(item), cada pieza tiene botón "Agregar"
//     que la manda a la lista de refacciones necesarias de la orden:
//       item = { piezaManualId, refaccionId, texto, cantidad, origen: 'catalogo' }
//
//   CatalogoPartes.subirPdf({ files (o file), modeloId | manualId, series, code, usuario, onProgreso })
//     (Panel) Lee el PDF en el navegador con pdf.js + ManualPartesParser,
//     recorta el dibujo de cada sección y lo sube sección por sección.
//
// Usa google.script.run (el mismo puente que el resto del Panel/Taller).
(function () {
  'use strict';

  var CSS = [
    '.cp-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:3000;display:flex;align-items:stretch;justify-content:center;padding:0;box-sizing:border-box;font-family:inherit;}',
    '.cp-ventana{background:#fff;color:#222;border-radius:0;width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;}',
    '.cp-cabeza{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border-bottom:1px solid #e5e5e5;}',
    '.cp-titulo{flex:1;font-size:16px;font-weight:600;line-height:1.3;}',
    '.cp-equipo{display:block;font-size:12px;font-weight:400;color:#666;}',
    '.cp-cerrar{border:none;background:none;font-size:26px;line-height:1;cursor:pointer;color:#555;padding:0 4px;}',
    '.cp-barra{display:flex;flex-wrap:wrap;gap:8px;padding:10px 14px;border-bottom:1px solid #eee;align-items:center;}',
    '.cp-buscar{flex:1;min-width:200px;padding:8px 10px;border:1px solid #ccc;border-radius:6px;font-size:14px;}',
    '.cp-manual{padding:7px;border:1px solid #ccc;border-radius:6px;font-size:13px;max-width:260px;}',
    '.cp-btn{padding:8px 12px;border:1px solid #ccc;border-radius:6px;background:#fafafa;cursor:pointer;font-size:13px;white-space:nowrap;}',
    '.cp-btn:hover{border-color:#999;}',
    '.cp-btn:disabled{opacity:.55;cursor:default;}',
    '.cp-btn-ia{background:#f3ecff;border-color:#c9b2f5;color:#4b2a91;}',
    '.cp-aviso{display:none;margin:10px 14px 0;padding:10px 12px;border-radius:6px;background:#fff6e5;color:#7a4a17;font-size:13px;}',
    '.cp-aviso.cp-mostrar{display:block;}',
    '.cp-falla{display:none;margin:10px 14px 0;gap:12px;align-items:flex-start;}',
    '.cp-falla.cp-mostrar{display:flex;}',
    '.cp-falla-texto{flex:1;min-width:0;font-size:13px;color:#333;}',
    '.cp-falla-texto b{display:block;font-size:11px;color:#888;text-transform:uppercase;letter-spacing:.03em;margin-bottom:2px;}',
    '.cp-fotos{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;max-width:60%;}',
    '.cp-foto{width:88px;height:66px;object-fit:cover;border-radius:6px;border:1px solid #ddd;cursor:zoom-in;background:#f3f3f3;}',
    '.cp-video{font-size:12px;color:#0b5cad;}',
    '.cp-lightbox{position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:3100;display:flex;align-items:center;justify-content:center;}',
    '.cp-lightbox img{max-width:94vw;max-height:86vh;object-fit:contain;border-radius:4px;background:#fff;}',
    '.cp-lb-btn{position:absolute;background:rgba(255,255,255,.15);color:#fff;border:none;font-size:30px;line-height:1;padding:10px 14px;border-radius:6px;cursor:pointer;}',
    '.cp-lb-cerrar{top:12px;right:12px;}.cp-lb-ant{left:12px;top:50%;transform:translateY(-50%);}.cp-lb-sig{right:12px;top:50%;transform:translateY(-50%);}',
    '.cp-lb-cont{position:absolute;bottom:14px;left:0;right:0;text-align:center;color:#ddd;font-size:13px;}',
    '.cp-ia-panel{display:none;margin:10px 14px 0;padding:10px 12px;border-radius:6px;background:#f7f3ff;border:1px solid #ddd0f7;font-size:13px;}',
    '.cp-ia-panel.cp-mostrar{display:block;}',
    '.cp-ia-resumen{margin-bottom:6px;color:#3d2a6b;}',
    '.cp-ia-cabeza{display:flex;gap:10px;align-items:flex-start;}.cp-ia-cabeza .cp-ia-resumen{flex:1;min-width:0;}',
    '.cp-ia-toggle{flex:none;border:1px solid #c9b8ef;background:#fff;color:#5b3fa6;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;white-space:nowrap;}',
    '#cp-ia-lista{max-height:30vh;overflow:auto;}',
    '.cp-ia-panel.cp-plegado #cp-ia-lista,.cp-ia-panel.cp-plegado .cp-ia-nota-fila{display:none;}',
    '.cp-ia-panel.cp-plegado .cp-ia-resumen{margin-bottom:0;}',
    '.cp-ia-nota-fila{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;}',
    '.cp-ia-nota{flex:1;min-width:180px;padding:7px;border:1px solid #ccc;border-radius:6px;font-size:13px;}',
    '.cp-cuerpo{flex:1;display:grid;grid-template-columns:minmax(0,280px) minmax(0,1fr);min-height:0;}',
    '.cp-secciones{overflow:auto;border-right:1px solid #eee;padding:8px 0;}',
    '.cp-grupo{font-size:11px;font-weight:700;color:#888;text-transform:uppercase;padding:10px 14px 4px;letter-spacing:.03em;}',
    '.cp-sec{display:block;width:100%;text-align:left;border:none;background:none;padding:7px 14px;font-size:13px;cursor:pointer;color:#222;}',
    '.cp-sec:hover{background:#f4f4f4;}',
    '.cp-sec.cp-activa{background:#e8f1ff;color:#0b4fa8;font-weight:600;}',
    '.cp-sec small{color:#999;font-weight:400;margin-left:4px;}',
    '.cp-sec.cp-sec-ia{background:#f7f3ff;}',
    '.cp-detalle{overflow:auto;padding:12px 14px;}',
    '.cp-detalle h4{margin:0 0 2px;font-size:15px;}',
    '.cp-sub{font-size:12px;color:#777;margin-bottom:8px;}',
    '.cp-dibujo-wrap{overflow:auto;border:1px solid #eee;border-radius:6px;margin-bottom:10px;background:#fff;max-height:45vh;position:sticky;top:-12px;z-index:2;box-shadow:0 4px 8px -6px rgba(0,0,0,.25);}',
    '.cp-dibujo{max-height:44vh;object-fit:contain;}.cp-dibujo.cp-zoom{max-height:none;}',
    '.cp-detalle tr[data-pieza]{scroll-margin-top:calc(45vh + 30px);}',
    '.cp-dibujo{display:block;width:100%;max-width:760px;margin:0 auto;cursor:zoom-in;}',
    '.cp-dibujo.cp-zoom{width:200%;max-width:none;cursor:zoom-out;}',
    '.cp-tabla{width:100%;border-collapse:collapse;font-size:12.5px;}',
    // Dic-2026: números del dibujo que se pueden tocar (llevan a la pieza).
    '.cp-dibujo-caja{position:relative;}',
    '.cp-punto{position:absolute;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;border:2px solid rgba(54,124,43,.55);background:rgba(54,124,43,.10);cursor:pointer;padding:0;z-index:1;}',
    '.cp-punto:hover{background:rgba(54,124,43,.25);}',
    '.cp-punto.cp-activo{border-color:#d9a400;background:rgba(255,200,0,.40);box-shadow:0 0 0 3px rgba(255,200,0,.35);}',
    '.cp-dibujo-nota{font-size:11px;color:#888;text-align:center;padding:2px 0 4px;}',
    '.cp-ref-movil{display:none;font-weight:700;color:#367c2b;margin-right:4px;}',
    '.cp-tabla th{position:sticky;top:0;background:#f6f6f6;text-align:left;padding:6px;border-bottom:1px solid #ddd;font-weight:600;}',
    '.cp-tabla td{padding:6px;border-bottom:1px solid #eee;vertical-align:top;}',
    '.cp-tabla tr.cp-propuesta td{background:#f7f3ff;}',
    '.cp-tabla tr.cp-resaltada td{background:#fff3c4;}',
    '.cp-motivo{display:block;font-size:11.5px;color:#4b2a91;margin-top:2px;}',
    '.cp-inv-si{color:#2f6f3a;font-weight:600;}',
    '.cp-inv-no{color:#8a8a8a;}',
    '.cp-notas{color:#666;font-size:11.5px;}',
    '.cp-original{color:#8a8a8a;font-style:italic;font-size:11px;font-weight:normal;}',
    '.cp-inicio-btn{display:block;width:100%;text-align:left;border:none;background:none;padding:6px 14px 8px;font-size:13px;font-weight:600;cursor:pointer;color:#367c2b;}',
    '.cp-inicio-btn:hover,.cp-grupo-btn:hover{text-decoration:underline;}',
    '.cp-grupo-btn{cursor:pointer;}',
    '.cp-migas{font-size:12.5px;color:#666;margin-bottom:8px;}.cp-migas button{border:none;background:none;padding:0;color:#367c2b;font-weight:600;cursor:pointer;font-size:12.5px;}.cp-migas button:hover{text-decoration:underline;}',
    '.cp-rejilla{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px;margin-top:10px;}',
    '.cp-tarjeta{display:flex;flex-direction:column;border:1px solid #e3e3e3;border-radius:8px;background:#fff;padding:8px;cursor:pointer;text-align:left;font:inherit;color:#222;}',
    '.cp-tarjeta:hover{border-color:#367c2b;box-shadow:0 2px 8px rgba(0,0,0,.08);}',
    '.cp-tarjeta-img{width:100%;height:150px;object-fit:contain;background:#fff;}',
    '.cp-tarjeta-sin{height:150px;display:flex;align-items:center;justify-content:center;color:#bbb;font-size:12px;background:#fafafa;}',
    '.cp-tarjeta-tit{margin-top:6px;font-weight:600;font-size:13.5px;color:#367c2b;}',
    '.cp-tarjeta-sub{font-size:11.5px;color:#777;}',
    '.cp-agregar{padding:5px 10px;border:1px solid #5fa36a;color:#2f6f3a;background:#f2faf3;border-radius:5px;cursor:pointer;font-size:12px;white-space:nowrap;}',
    '.cp-agregar:disabled{opacity:.6;cursor:default;}',
    '.cp-vacio{color:#888;font-style:italic;padding:20px 0;}',
    '.cp-sec-movil{display:none;margin-top:3px;}',
    '.cp-col-codigo{white-space:nowrap;}',
    '.cp-editar-codigo{border:0;background:transparent;cursor:pointer;color:inherit;opacity:.6;padding:0 2px;font-size:13px;}',
    '.cp-editar-codigo:hover{opacity:1;}',
    '.cp-ir{border:none;background:none;color:#0b5cad;cursor:pointer;padding:0;font-size:12px;text-decoration:underline;}',
    // El Panel tiene estilos generales para tablas/inputs (tema oscuro,
    // tablas de 1200px): aquí se anulan dentro del visor.
    '.cp-ventana table.cp-tabla{min-width:0;width:100%;}',
    '.cp-ventana .cp-tabla thead th{font-family:inherit;font-size:11.5px;letter-spacing:0;text-transform:none;color:#555;cursor:default;white-space:nowrap;padding:6px;}',
    '.cp-ventana .cp-tabla tbody td{color:#222;font-size:12.5px;padding:6px;}',
    '.cp-ventana input,.cp-ventana select{background:#fff;color:#222;font-family:inherit;}',
    '.cp-ventana input::placeholder{color:#888;}',
    '@media (max-width:760px){.cp-dibujo-wrap{max-height:30vh;}.cp-detalle tr[data-pieza]{scroll-margin-top:calc(30vh + 30px);}.cp-dibujo{max-height:29vh;}.cp-overlay{padding:0;}.cp-ventana{border-radius:0;}.cp-cuerpo{grid-template-columns:1fr;grid-template-rows:auto 1fr;}',
    '.cp-secciones{max-height:32vh;border-right:none;border-bottom:1px solid #eee;}.cp-tabla .cp-col-notas,.cp-tabla .cp-col-no,.cp-tabla .cp-col-sec,.cp-tabla .cp-col-cant{display:none;}.cp-sec-movil{display:block;}',
    '.cp-ventana .cp-tabla tbody td,.cp-ventana .cp-tabla thead th{padding:6px 4px;}.cp-detalle{padding:10px;}',
    '.cp-agregar{padding:5px 7px;}.cp-ref-movil{display:inline;}}',
  ].join('\n');

  function inyectarCss_() {
    if (document.getElementById('cp-estilos')) return;
    var st = document.createElement('style');
    st.id = 'cp-estilos';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function esc_(s) {
    return (s === null || s === undefined ? '' : String(s))
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // En la app (APK) las rutas "/uploads/..." van al servidor (ver urlServidor_ en Taller.html).
  function u_(url) { return typeof window.urlServidor_ === 'function' ? window.urlServidor_(url) : url; }

  function norm_(s) {
    return (s || '').toString().normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
  }

  function llamar_(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (ok, mal) {
      var run = window.google && window.google.script && window.google.script.run;
      if (!run) { mal(new Error('No hay conexión con el servidor.')); return; }
      run.withSuccessHandler(ok).withFailureHandler(function (e) { mal(e instanceof Error ? e : new Error((e && e.message) || String(e))); })[fn].apply(null, args);
    });
  }

  // Quita el prefijo común de los grupos ("L3800DT MOTOR" -> "MOTOR").
  function nombresGrupo_(secciones) {
    var grupos = [];
    secciones.forEach(function (s) { if (s.grupo && grupos.indexOf(s.grupo) === -1) grupos.push(s.grupo); });
    var primeras = grupos.map(function (g) { return g.split(' ')[0]; });
    var comun = grupos.length > 1 && primeras.every(function (p) { return p === primeras[0]; }) ? primeras[0] + ' ' : '';
    return function (g) {
      if (!g) return 'Otras';
      return comun && g.indexOf(comun) === 0 ? g.slice(comun.length) : g;
    };
  }

  // Grupos del catálogo, en orden. En John Deere el grupo empieza con su
  // número ("20 Motor", "20 Motor 6068TP063-…"): los que tienen el mismo
  // número son el mismo grupo (se muestra el nombre más corto) y se ordenan
  // por número (20, 30, 40, 41…).
  function gruposDe_(secciones) {
    var nombre = nombresGrupo_(secciones);
    var grupos = [];
    secciones.forEach(function (s) {
      var n = nombre(s.grupo);
      var num = s.grupo ? (n.match(/^(\d{1,3})(\s|$)/) || [])[1] : null;
      var clave = num ? '#' + num : n;
      var g = grupos.find(function (x) { return x.clave === clave; });
      if (!g) grupos.push(g = { clave: clave, num: num ? Number(num) : null, g: n, original: '', secs: [], otras: !s.grupo });
      if (n.length < g.g.length) g.g = n;
      if (s.grupoOriginal && !g.original) g.original = nombre(s.grupoOriginal);
      g.secs.push(s);
    });
    grupos.forEach(function (g) { g.secs.sort(function (a, b) { return a.titulo.localeCompare(b.titulo, 'es', { numeric: true }); }); });
    var conNum = grupos.filter(function (g) { return g.num !== null; }).sort(function (a, b) { return a.num - b.num; });
    var sinNum = grupos.filter(function (g) { return g.num === null && !g.otras; });
    var otras = grupos.filter(function (g) { return g.otras; });
    return conNum.concat(sinNum, otras);
  }

  // Con muchos diagramas se abre en la "portada" (grupos con su dibujo, como
  // el catálogo de John Deere); con pocos, directo en el primero.
  function conPortada_(m) {
    return m && m.secciones.length > 6 && gruposDe_(m.secciones).length > 1;
  }

  // =====================================================================
  // Visor
  // =====================================================================
  var V = null; // estado del visor abierto

  function abrir(opts) {
    inyectarCss_();
    cerrar();
    opts = opts || {};
    V = {
      opts: opts,
      datos: null,
      manual: null,
      seccionId: null,
      vista: 'seccion', // 'inicio' (grupos) | 'grupo' (diagramas del grupo) | 'seccion'
      grupoClave: null,
      busqueda: '',
      resaltarPieza: null,
      resaltarRef: null,
      puntos: {},          // seccionId -> [{ref,x,y}] (dónde está cada número en el dibujo)
      propuesta: { secciones: [], piezas: {} },
      agregadas: {},
    };
    var ov = document.createElement('div');
    ov.className = 'cp-overlay';
    ov.id = 'cp-overlay';
    ov.innerHTML =
      '<div class="cp-ventana" role="dialog" aria-label="Catálogo de partes">' +
      '<div class="cp-cabeza"><div class="cp-titulo" id="cp-titulo">Catálogo de partes<span class="cp-equipo" id="cp-equipo"></span></div>' +
      '<button type="button" class="cp-cerrar" id="cp-cerrar" title="Cerrar">&times;</button></div>' +
      '<div class="cp-barra">' +
      '<input type="search" class="cp-buscar" id="cp-buscar" placeholder="Buscar pieza por nombre o número de parte...">' +
      '<select class="cp-manual" id="cp-manual" title="Otro catálogo"></select>' +
      (opts.orden ? '<button type="button" class="cp-btn cp-btn-ia" id="cp-ia">✨ Proponer con IA</button>' : '') +
      '</div>' +
      '<div class="cp-aviso" id="cp-aviso"></div>' +
      '<div class="cp-falla" id="cp-falla"><div class="cp-falla-texto" id="cp-falla-texto"></div><div class="cp-fotos" id="cp-fotos"></div></div>' +
      '<div class="cp-ia-panel" id="cp-ia-panel"><div class="cp-ia-cabeza"><div class="cp-ia-resumen" id="cp-ia-resumen"></div>' +
      '<button type="button" class="cp-ia-toggle" id="cp-ia-toggle" style="display:none">▲ Ocultar sugerencias</button></div>' +
      '<div id="cp-ia-lista"></div>' +
      '<div class="cp-ia-nota-fila"><input type="text" class="cp-ia-nota" id="cp-ia-nota" placeholder="¿No es eso? Describe la falla con tus palabras y vuelve a proponer">' +
      '<button type="button" class="cp-btn cp-btn-ia" id="cp-ia-otra">Volver a proponer</button></div></div>' +
      '<div class="cp-cuerpo"><div class="cp-secciones" id="cp-secciones"></div><div class="cp-detalle" id="cp-detalle"><div class="cp-vacio">Cargando catálogo...</div></div></div>' +
      '</div>';
    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) cerrar(); });
    document.getElementById('cp-cerrar').addEventListener('click', cerrar);
    document.addEventListener('keydown', teclaEsc_);
    var buscar = document.getElementById('cp-buscar');
    buscar.addEventListener('input', function () { V.busqueda = buscar.value; pintarDetalle_(); });
    document.getElementById('cp-manual').addEventListener('change', function () {
      var id = Number(this.value);
      if (id) cargar_(id);
    });
    var btnIa = document.getElementById('cp-ia');
    if (btnIa) btnIa.addEventListener('click', function () { proponer_(''); });
    document.getElementById('cp-ia-toggle').addEventListener('click', function () { plegarIa_(!/cp-plegado/.test(document.getElementById('cp-ia-panel').className)); });
    document.getElementById('cp-ia-otra').addEventListener('click', function () {
      proponer_(document.getElementById('cp-ia-nota').value.trim());
    });
    cargar_(opts.manualId || null);
  }

  function teclaEsc_(e) {
    if (e.key === 'Escape') { if (document.getElementById('cp-lightbox')) cerrarFoto_(); else cerrar(); }
    else if (document.getElementById('cp-lightbox') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) moverFoto_(e.key === 'ArrowRight' ? 1 : -1);
  }

  // --- Falla y fotos de la orden (para que el técnico las vea mientras escoge)
  function pintarFalla_() {
    var r = V.datos || {};
    var caja = document.getElementById('cp-falla');
    if (!caja) return;
    var fotos = r.fotos || [];
    if (!V.opts.orden || (!r.falla && !fotos.length && !r.video)) { caja.className = 'cp-falla'; return; }
    document.getElementById('cp-falla-texto').innerHTML = '<b>Falla reportada</b>' + esc_(r.falla || '');
    document.getElementById('cp-fotos').innerHTML =
      fotos.map(function (f, i) { return '<img class="cp-foto" data-foto="' + i + '" src="' + esc_(u_(f.url)) + '" alt="Foto ' + (i + 1) + ' de la orden" title="Ver foto ' + (i + 1) + ' de ' + fotos.length + '">'; }).join('') +
      (r.video ? '<a class="cp-video" href="' + esc_(r.video) + '" target="_blank" rel="noopener">▶ Ver video</a>' : '');
    caja.className = 'cp-falla cp-mostrar';
    Array.prototype.forEach.call(caja.querySelectorAll('[data-foto]'), function (im) {
      im.addEventListener('click', function () { abrirFoto_(Number(im.getAttribute('data-foto'))); });
    });
  }

  function abrirFoto_(i) {
    var fotos = (V && V.datos && V.datos.fotos) || [];
    if (!fotos.length) return;
    cerrarFoto_();
    V.fotoActual = (i + fotos.length) % fotos.length;
    var lb = document.createElement('div');
    lb.className = 'cp-lightbox';
    lb.id = 'cp-lightbox';
    lb.innerHTML = '<img id="cp-lb-img" alt="Foto de la orden" src="' + esc_(u_(fotos[V.fotoActual].url)) + '">' +
      '<button type="button" class="cp-lb-btn cp-lb-cerrar" id="cp-lb-cerrar" title="Cerrar">&times;</button>' +
      (fotos.length > 1 ? '<button type="button" class="cp-lb-btn cp-lb-ant" id="cp-lb-ant">&#8249;</button><button type="button" class="cp-lb-btn cp-lb-sig" id="cp-lb-sig">&#8250;</button>' : '') +
      '<div class="cp-lb-cont" id="cp-lb-cont">' + (V.fotoActual + 1) + ' de ' + fotos.length + '</div>';
    document.body.appendChild(lb);
    lb.addEventListener('click', function (e) { if (e.target === lb) cerrarFoto_(); });
    document.getElementById('cp-lb-cerrar').addEventListener('click', cerrarFoto_);
    if (fotos.length > 1) {
      document.getElementById('cp-lb-ant').addEventListener('click', function () { moverFoto_(-1); });
      document.getElementById('cp-lb-sig').addEventListener('click', function () { moverFoto_(1); });
    }
  }

  function moverFoto_(d) {
    var fotos = (V && V.datos && V.datos.fotos) || [];
    if (!fotos.length || !document.getElementById('cp-lightbox')) return;
    V.fotoActual = (V.fotoActual + d + fotos.length) % fotos.length;
    document.getElementById('cp-lb-img').src = u_(fotos[V.fotoActual].url);
    document.getElementById('cp-lb-cont').textContent = (V.fotoActual + 1) + ' de ' + fotos.length;
  }

  function cerrarFoto_() {
    var lb = document.getElementById('cp-lightbox');
    if (lb) lb.parentNode.removeChild(lb);
  }

  function cerrar() {
    cerrarFoto_();
    var ov = document.getElementById('cp-overlay');
    if (ov) ov.parentNode.removeChild(ov);
    document.removeEventListener('keydown', teclaEsc_);
    V = null;
  }

  function aviso_(texto) {
    var el = document.getElementById('cp-aviso');
    if (!el) return;
    el.textContent = texto || '';
    el.className = 'cp-aviso' + (texto ? ' cp-mostrar' : '');
  }

  function cargar_(manualId) {
    var o = V.opts;
    var p = o.orden
      ? llamar_('getManualPartesOrden', o.code, o.usuario, o.orden, manualId || null)
      : llamar_('getManualPartes', o.code, o.usuario, manualId);
    var esteV = V;
    p.then(function (r) {
      if (V !== esteV) return;
      if (!r || !r.success) { aviso_((r && r.error) || 'No se pudo cargar el catálogo.'); pintarVacio_(''); return; }
      V.datos = r;
      V.manual = r.manual;
      V.propuesta = { secciones: [], piezas: {} };
      document.getElementById('cp-ia-panel').className = 'cp-ia-panel';
      pintarCabeza_();
      pintarFalla_();
      aviso_(r.aviso || '');
      if (!V.manual) {
        if (V.opts.proponerAlAbrir) aviso_((r.aviso ? r.aviso + ' ' : '') + 'La IA propone piezas a partir del catálogo de partes del modelo, por eso primero hay que tenerlo.');
        pintarVacio_('Sin catálogo para mostrar.');
        return;
      }
      V.seccionId = V.manual.secciones.length ? V.manual.secciones[0].id : null;
      V.vista = conPortada_(V.manual) ? 'inicio' : 'seccion';
      V.grupoClave = null;
      pintarSecciones_();
      pintarDetalle_();
      // Botón "✨ Proponer piezas con IA" de la orden: se pide la propuesta
      // en cuanto carga el catálogo (una sola vez).
      if (V.opts.proponerAlAbrir && V.opts.orden) { V.opts.proponerAlAbrir = false; proponer_(''); }
    }).catch(function (e) {
      if (V !== esteV) return;
      aviso_((e && e.message) || 'No se pudo cargar el catálogo. Revisa tu conexión.');
      pintarVacio_('');
    });
  }

  function pintarVacio_(t) {
    document.getElementById('cp-secciones').innerHTML = '';
    document.getElementById('cp-detalle').innerHTML = t ? '<div class="cp-vacio">' + esc_(t) + '</div>' : '';
  }

  function pintarCabeza_() {
    var r = V.datos;
    var m = V.manual;
    var tit = document.getElementById('cp-titulo');
    var eq = r.equipo;
    tit.innerHTML = 'Catálogo de partes' + (m ? ' — ' + esc_((m.marca + ' ' + m.modelo).trim()) : '') +
      '<span class="cp-equipo">' +
      (eq ? esc_([eq.codigo, eq.unidad, eq.serie ? 'Serie ' + eq.serie : '', V.opts.orden ? 'Orden ' + V.opts.orden : ''].filter(Boolean).join(' · ')) : '') +
      (m ? (eq ? ' · ' : '') + m.secciones.length + ' secciones' : '') + '</span>';
    var sel = document.getElementById('cp-manual');
    var disp = r.disponibles || [];
    sel.innerHTML = (m ? '' : '<option value="">Elegir catálogo...</option>') +
      disp.map(function (d) {
        return '<option value="' + d.id + '"' + (m && m.id === d.id ? ' selected' : '') + '>' + esc_((d.marca + ' ' + d.modelo).trim()) + '</option>';
      }).join('');
    sel.style.display = disp.length > (m ? 1 : 0) ? '' : 'none';
    var btnIa = document.getElementById('cp-ia');
    if (btnIa) btnIa.disabled = !m;
  }

  function pintarSecciones_() {
    var m = V.manual;
    var cont = document.getElementById('cp-secciones');
    var nombre = nombresGrupo_(m.secciones);
    var html = '';
    var boton = function (s, ia) {
      return '<button type="button" class="cp-sec' + (s.id === V.seccionId && !V.busqueda && V.vista === 'seccion' ? ' cp-activa' : '') + (ia ? ' cp-sec-ia' : '') +
        '" data-sec="' + s.id + '"' + (s.tituloOriginal ? ' title="' + esc_(s.tituloOriginal) + '"' : '') + '>' + (ia ? '✨ ' : '') + esc_(s.titulo) + (s.serie ? ' <small>' + esc_(s.serie) + '</small>' : '') + '</button>';
    };
    if (V.propuesta.secciones.length) {
      html += '<div class="cp-grupo">Propuestas por la IA</div>';
      V.propuesta.secciones.forEach(function (id) {
        var s = m.secciones.find(function (x) { return x.id === id; });
        if (s) html += boton(s, true);
      });
    }
    var grupos = gruposDe_(m.secciones);
    if (conPortada_(m)) html = '<button type="button" class="cp-inicio-btn" id="cp-ir-inicio">⌂ Todas las secciones</button>' + html;
    grupos.forEach(function (g) {
      html += '<div class="cp-grupo cp-grupo-btn" data-grupo="' + esc_(g.clave) + '"' + (g.original ? ' title="' + esc_(g.original) + '"' : ' title="Ver los diagramas del grupo"') + '>' + esc_(g.g) + '</div>';
      g.secs.forEach(function (s) { html += boton(s, false); });
    });
    cont.innerHTML = html;
    Array.prototype.forEach.call(cont.querySelectorAll('.cp-sec'), function (b) {
      b.addEventListener('click', function () { plegarIa_(true); irASeccion_(Number(b.getAttribute('data-sec')), null); });
    });
    Array.prototype.forEach.call(cont.querySelectorAll('[data-grupo]'), function (b) {
      b.addEventListener('click', function () { irAGrupo_(b.getAttribute('data-grupo')); });
    });
    var ini = document.getElementById('cp-ir-inicio');
    if (ini) ini.addEventListener('click', function () { irAGrupo_(null); });
  }

  // Portada (clave null) o diagramas de un grupo.
  function irAGrupo_(clave) {
    V.vista = clave ? 'grupo' : 'inicio';
    V.grupoClave = clave;
    if (V.busqueda) { V.busqueda = ''; document.getElementById('cp-buscar').value = ''; }
    pintarSecciones_();
    pintarDetalle_();
    document.getElementById('cp-detalle').scrollTop = 0;
  }

  function irASeccion_(id, piezaId) {
    V.vista = 'seccion';
    V.seccionId = id;
    V.resaltarPieza = piezaId || null;
    V.resaltarRef = null;
    if (V.busqueda) {
      V.busqueda = '';
      document.getElementById('cp-buscar').value = '';
    }
    pintarSecciones_();
    pintarDetalle_();
    var det = document.getElementById('cp-detalle');
    if (piezaId) {
      var fila = det.querySelector('tr[data-pieza="' + piezaId + '"]');
      if (fila && fila.scrollIntoView) fila.scrollIntoView({ block: document.getElementById('cp-dibujo') ? 'start' : 'center' });
    } else det.scrollTop = 0;
  }

  function filaPieza_(p, seccion, conSeccion) {
    var puede = !!V.opts.onAgregar;
    var motivo = V.propuesta.piezas[p.id];
    var inv = !p.codigo
      ? '<span class="cp-inv-no">No se vende sola</span>'
      : p.refaccionId
        ? '<span class="cp-inv-si" title="' + esc_(p.refaccionTexto) + '">✓ ' + esc_(p.refaccionCodigo || 'En catálogo') + '</span>' + (p.folioComercial ? '<br><span class="cp-notas">Folio ' + esc_(p.folioComercial) + '</span>' : '')
        : '<span class="cp-inv-no"' + (puede ? ' title="Si la agregas, se da de alta en Refacciones al guardar"' : '') + '>No está en Refacciones</span>';
    var notas = [p.serie ? 'Serie ' + p.serie : '', p.observaciones].filter(Boolean).join(' · ');
    var accion = '';
    if (puede) {
      var ya = V.agregadas[p.id];
      accion = '<button type="button" class="cp-agregar" data-agregar="' + p.id + '"' + (ya ? ' disabled' : '') + '>' + (ya ? '✓ Agregada' : 'Agregar') + '</button>';
    }
    var marcada = V.resaltarPieza === p.id || (!conSeccion && V.resaltarRef !== null && claveRef_(p.ref) === V.resaltarRef);
    return '<tr data-pieza="' + p.id + '" data-ref="' + esc_(claveRef_(p.ref)) + '" class="' + (motivo !== undefined ? 'cp-propuesta' : '') + (marcada ? ' cp-resaltada' : '') + '">' +
      (conSeccion ? '<td class="cp-col-sec"><button type="button" class="cp-ir" data-ir="' + seccion.id + '" data-ir-pieza="' + p.id + '">' + esc_(seccion.titulo) + '</button></td>' : '') +
      '<td class="cp-col-no">' + esc_(p.ref) + '</td>' +
      '<td class="cp-col-codigo">' + esc_(p.codigo || '—') +
        (V.opts.puedeEditarCodigo && p.codigo ? ' <button type="button" class="cp-editar-codigo" data-editar-codigo="' + p.id + '" title="Actualizar el código (el proveedor lo cambió)">✎</button>' : '') +
        (p.codigoAnterior ? '<br><span class="cp-notas" title="Código que traía el manual">antes: ' + esc_(p.codigoAnterior) + '</span>' : '') + '</td>' +
      '<td>' + (p.ref ? '<span class="cp-ref-movil">' + esc_(p.ref) + '</span>' : '') + esc_(p.descripcion) + (p.descripcionOriginal ? '<br><span class="cp-notas cp-original" title="Como viene en el catálogo">' + esc_(p.descripcionOriginal) + '</span>' : '') +
      (motivo ? '<span class="cp-motivo">✨ ' + esc_(motivo) + '</span>' : '') +
      (p.cantidad !== null && p.cantidad !== undefined ? '<span class="cp-sec-movil cp-notas">Lleva ' + esc_(p.cantidad) + '</span>' : '') +
      (conSeccion ? '<span class="cp-sec-movil"><button type="button" class="cp-ir" data-ir="' + seccion.id + '" data-ir-pieza="' + p.id + '">' + esc_(seccion.titulo) + '</button></span>' : '') + '</td>' +
      '<td class="cp-col-cant">' + (p.cantidad !== null && p.cantidad !== undefined ? esc_(p.cantidad) : '') + '</td>' +
      '<td class="cp-col-notas"><span class="cp-notas">' + esc_(notas) + '</span>' +
        (p.observacionesOriginal ? '<br><span class="cp-notas cp-original" title="Como viene en el catálogo">' + esc_(p.observacionesOriginal) + '</span>' : '') + '</td>' +
      '<td>' + inv + '</td>' +
      (puede ? '<td>' + accion + '</td>' : '') +
      '</tr>';
  }

  function encabezadoTabla_(conSeccion) {
    return '<table class="cp-tabla"><thead><tr>' + (conSeccion ? '<th class="cp-col-sec">Sección</th>' : '') +
      '<th class="cp-col-no">No.</th><th>No. de parte</th><th>Descripción</th><th class="cp-col-cant">Cant.</th><th class="cp-col-notas">Notas</th><th>Inventario</th>' +
      (V.opts.onAgregar ? '<th></th>' : '') + '</tr></thead><tbody>';
  }

  function pintarDetalle_() {
    var det = document.getElementById('cp-detalle');
    var m = V.manual;
    if (!m) return;
    var q = norm_(V.busqueda).trim();
    var html = '';
    if (q.length >= 2) {
      var qCodigo = q.replace(/[^0-9A-Z]/g, '');
      var palabras = q.split(/\s+/).filter(Boolean);
      var res = [];
      m.secciones.forEach(function (s) {
        var tit = norm_(s.titulo + ' ' + (s.tituloOriginal || ''));
        s.piezas.forEach(function (p) {
          var texto = norm_(p.descripcion + ' ' + p.observaciones + ' ' + (p.descripcionOriginal || '') + ' ' + (p.observacionesOriginal || '') + ' ' + p.codigo + ' ' + (p.codigoAnterior || '') + ' ' + p.refaccionCodigo + ' ' + p.folioComercial) + ' ' + tit;
          var porCodigo = qCodigo.length >= 4 && (p.codigo + ' ' + (p.codigoAnterior || '')).toUpperCase().replace(/[^0-9A-Z ]/g, '').split(' ').some(function (c) { return c.indexOf(qCodigo) !== -1; });
          if (porCodigo || palabras.every(function (w) { return texto.indexOf(w) !== -1; })) res.push({ p: p, s: s });
        });
      });
      html += '<h4>Resultados de "' + esc_(V.busqueda.trim()) + '"</h4><div class="cp-sub">' + res.length + ' pieza(s)' + (res.length > 200 ? ' — se muestran las primeras 200' : '') + '</div>';
      if (!res.length) html += '<div class="cp-vacio">No se encontró ninguna pieza. Prueba con otra palabra (p. ej. "reten", "junta", "filtro") o con el número de parte.</div>';
      else {
        html += encabezadoTabla_(true);
        res.slice(0, 200).forEach(function (x) { html += filaPieza_(x.p, x.s, true); });
        html += '</tbody></table>';
      }
    } else if (V.vista === 'inicio' || V.vista === 'grupo') {
      html += portada_(m);
    } else {
      var s = m.secciones.find(function (x) { return x.id === V.seccionId; }) || m.secciones[0];
      if (!s) { det.innerHTML = '<div class="cp-vacio">Este catálogo no tiene secciones.</div>'; return; }
      if (conPortada_(m)) {
        var gS = gruposDe_(m.secciones).find(function (g) { return g.secs.indexOf(s) !== -1; });
        html += '<div class="cp-migas"><button type="button" data-ir-grupo="">Todas las secciones</button> › ' +
          (gS ? '<button type="button" data-ir-grupo="' + esc_(gS.clave) + '">' + esc_(gS.g) + '</button> › ' : '') + esc_(s.titulo) + '</div>';
      }
      html += '<h4>' + esc_(s.titulo) + (s.tituloOriginal ? ' <small class="cp-original">(' + esc_(s.tituloOriginal) + ')</small>' : '') + '</h4><div class="cp-sub">' + esc_([s.codigo, s.grupo, s.aplica, s.serie].filter(Boolean).join(' · ')) + '</div>';
      if (s.imagenUrl) {
        html += '<div class="cp-dibujo-wrap"><div class="cp-dibujo-caja" id="cp-dibujo-caja"><img class="cp-dibujo" id="cp-dibujo" data-sec="' + s.id + '" alt="Dibujo de ' + esc_(s.titulo) + '" src="' + esc_(u_(s.imagenUrl)) + '" title="Toca un número para ir a la pieza; en otra parte, para acercar"><div id="cp-puntos"></div></div>' +
          '<div class="cp-dibujo-nota" id="cp-dibujo-nota"></div></div>';
      }
      html += encabezadoTabla_(false);
      s.piezas.forEach(function (p) { html += filaPieza_(p, s, false); });
      html += '</tbody></table>';
    }
    det.innerHTML = html;
    Array.prototype.forEach.call(det.querySelectorAll('[data-ir-grupo]'), function (b) {
      b.addEventListener('click', function () { irAGrupo_(b.getAttribute('data-ir-grupo') || null); });
    });
    Array.prototype.forEach.call(det.querySelectorAll('[data-tarjeta-sec]'), function (b) {
      b.addEventListener('click', function () { irASeccion_(Number(b.getAttribute('data-tarjeta-sec')), null); });
    });
    var img = document.getElementById('cp-dibujo');
    if (img) {
      img.addEventListener('click', function () { img.classList.toggle('cp-zoom'); posicionarPuntos_(); });
      img.addEventListener('load', posicionarPuntos_);
      cargarPuntos_(Number(img.getAttribute('data-sec')));
    }
    Array.prototype.forEach.call(det.querySelectorAll('[data-agregar]'), function (b) {
      b.addEventListener('click', function () { agregar_(Number(b.getAttribute('data-agregar')), b); });
    });
    Array.prototype.forEach.call(det.querySelectorAll('[data-editar-codigo]'), function (b) {
      b.addEventListener('click', function () { editarCodigo_(Number(b.getAttribute('data-editar-codigo')), b); });
    });
    Array.prototype.forEach.call(det.querySelectorAll('[data-ir]'), function (b) {
      b.addEventListener('click', function () { irASeccion_(Number(b.getAttribute('data-ir')), Number(b.getAttribute('data-ir-pieza'))); });
    });
  }

  // ---- Números del dibujo (dic-2026) ----
  function claveRef_(r) { return (r === null || r === undefined ? '' : String(r)).trim().toUpperCase().replace(/^0+(?=[0-9])/, ''); }
  function notaDibujo_(t) { var n = document.getElementById('cp-dibujo-nota'); if (n) n.textContent = t || ''; }
  function cargarPuntos_(secId, reintentar) {
    if (!secId) return;
    if (V.puntos[secId] && !reintentar) { pintarPuntos_(secId); return; }
    V.puntosError = V.puntosError || {};
    notaDibujo_('Ubicando los números del dibujo...');
    llamar_('getPuntosDibujoManual', V.opts.code, V.opts.usuario, secId, V.opts.orden || null, !!reintentar).then(function (r) {
      if (!V) return;
      V.puntos[secId] = (r && r.success && Array.isArray(r.puntos)) ? r.puntos : [];
      V.puntosError[secId] = (r && (r.error || (!r.success && r.error))) || (r && !r.success ? 'No se pudo.' : '');
      pintarPuntos_(secId);
    }).catch(function (e) { if (V) { V.puntos[secId] = []; V.puntosError[secId] = (e && e.message) || 'Sin conexión.'; pintarPuntos_(secId); } });
  }
  function pintarPuntos_(secId) {
    var img = document.getElementById('cp-dibujo'), cont = document.getElementById('cp-puntos');
    if (!img || !cont || Number(img.getAttribute('data-sec')) !== secId) return;
    var lista = V.puntos[secId] || [];
    cont.innerHTML = lista.map(function (p, i) {
      return '<button type="button" class="cp-punto' + (V.resaltarRef !== null && claveRef_(p.ref) === V.resaltarRef ? ' cp-activo' : '') + '" data-punto="' + i + '" data-ref="' + esc_(claveRef_(p.ref)) + '" title="Ir a la pieza ' + esc_(p.ref) + '" aria-label="Pieza ' + esc_(p.ref) + '"></button>';
    }).join('');
    Array.prototype.forEach.call(cont.querySelectorAll('[data-punto]'), function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); irARef_(b.getAttribute('data-ref')); });
    });
    var err = (V.puntosError || {})[secId];
    var n = document.getElementById('cp-dibujo-nota');
    if (n) {
      n.innerHTML = lista.length ? 'Toca un número del dibujo para ir a esa pieza.'
        : esc_(err ? 'No se pudieron ubicar los números del dibujo (' + err + ').' : 'No se encontraron números en este dibujo.') +
          ' <button type="button" class="cp-ir" id="cp-puntos-otra">Volver a intentar</button>';
      var b2 = document.getElementById('cp-puntos-otra');
      if (b2) b2.addEventListener('click', function () { cargarPuntos_(secId, true); });
    }
    posicionarPuntos_();
  }
  // Coloca cada marca sobre su número: el dibujo se ve con object-fit:contain
  // (puede tener franjas a los lados), así que se calcula dónde quedó la imagen.
  function posicionarPuntos_() {
    var img = document.getElementById('cp-dibujo'), cont = document.getElementById('cp-puntos');
    if (!img || !cont || !V) return;
    var lista = (V.puntos || {})[Number(img.getAttribute('data-sec'))] || [];
    var nw = img.naturalWidth, nh = img.naturalHeight, cw = img.clientWidth, ch = img.clientHeight;
    if (!nw || !nh || !cw || !ch) return;
    var esc = Math.min(cw / nw, ch / nh);
    var x0 = img.offsetLeft + (cw - nw * esc) / 2, y0 = img.offsetTop + (ch - nh * esc) / 2;
    Array.prototype.forEach.call(cont.querySelectorAll('[data-punto]'), function (b) {
      var p = lista[Number(b.getAttribute('data-punto'))];
      if (!p) return;
      b.style.left = Math.round(x0 + p.x * nw * esc) + 'px';
      b.style.top = Math.round(y0 + p.y * nh * esc) + 'px';
    });
  }
  // Marca la(s) pieza(s) con ese número y baja hasta la primera.
  function irARef_(clave) {
    V.resaltarRef = clave;
    V.resaltarPieza = null;
    var det = document.getElementById('cp-detalle');
    var filas = det.querySelectorAll('tr[data-pieza]');
    var primera = null;
    Array.prototype.forEach.call(filas, function (tr) {
      var si = tr.getAttribute('data-ref') === clave;
      tr.classList.toggle('cp-resaltada', si);
      if (si && !primera) primera = tr;
    });
    Array.prototype.forEach.call(det.querySelectorAll('.cp-punto'), function (b) { b.classList.toggle('cp-activo', b.getAttribute('data-ref') === clave); });
    if (primera && primera.scrollIntoView) primera.scrollIntoView({ block: 'start', behavior: 'smooth' });
    else notaDibujo_('El número ' + clave + ' no está en la lista de esta sección.');
  }

  // Portada estilo John Deere: tarjetas de los grupos (con el dibujo de su
  // primer diagrama) y, al entrar a un grupo, tarjetas de sus diagramas.
  function portada_(m) {
    var grupos = gruposDe_(m.secciones);
    var tarjeta = function (attrs, s, titulo, sub, tituloOriginal) {
      return '<button type="button" class="cp-tarjeta" ' + attrs + (tituloOriginal ? ' title="' + esc_(tituloOriginal) + '"' : '') + '>' +
        (s && s.imagenUrl ? '<img class="cp-tarjeta-img" loading="lazy" alt="" src="' + esc_(u_(s.imagenUrl)) + '">' : '<div class="cp-tarjeta-sin">Sin dibujo</div>') +
        '<span class="cp-tarjeta-tit">' + esc_(titulo) + '</span>' + (sub ? '<span class="cp-tarjeta-sub">' + esc_(sub) + '</span>' : '') + '</button>';
    };
    var html = '';
    if (V.vista === 'grupo') {
      var g = grupos.find(function (x) { return x.clave === V.grupoClave; });
      if (g) {
        html += '<div class="cp-migas"><button type="button" data-ir-grupo="">Todas las secciones</button> › ' + esc_(g.g) + '</div>';
        html += '<h4>' + esc_(g.g) + (g.original ? ' <small class="cp-original">(' + esc_(g.original) + ')</small>' : '') + '</h4>' +
          '<div class="cp-sub">' + g.secs.length + ' diagrama(s)</div><div class="cp-rejilla">';
        g.secs.forEach(function (s) {
          html += tarjeta('data-tarjeta-sec="' + s.id + '"', s, s.titulo, [s.serie, s.codigo].filter(Boolean).join(' · '), s.tituloOriginal);
        });
        return html + '</div>';
      }
    }
    var eq = V.datos && V.datos.equipo;
    html += '<h4>' + esc_((m.marca + ' ' + m.modelo).trim()) + '</h4>' +
      '<div class="cp-sub">' + (eq && eq.serie ? 'Serie del equipo: ' + esc_(eq.serie) + ' · ' : '') + 'Examinar las secciones (' + grupos.length + ') · ' + m.secciones.length + ' diagramas</div><div class="cp-rejilla">';
    grupos.forEach(function (g) {
      var conDibujo = g.secs.find(function (s) { return s.imagenUrl; });
      html += tarjeta('data-ir-grupo="' + esc_(g.clave) + '"', conDibujo, g.g, g.secs.length + ' diagrama(s)', g.original);
    });
    return html + '</div>';
  }

  function buscarPieza_(id) {
    var m = V.manual;
    for (var i = 0; i < m.secciones.length; i++) {
      var p = m.secciones[i].piezas.find(function (x) { return x.id === id; });
      if (p) return { p: p, s: m.secciones[i] };
    }
    return null;
  }

  // Nov-2026 (Panel): el proveedor cambió el código de la pieza. Se cambia en todos los manuales
  // y en la refacción ligada; el anterior queda como "antes".
  function editarCodigo_(id, boton) {
    var x = buscarPieza_(id);
    if (!x) return;
    var p = x.p;
    var nuevo = window.prompt('Código nuevo para "' + p.descripcion + '"\n(ahora: ' + p.codigo + (p.codigoAnterior ? ', antes: ' + p.codigoAnterior : '') + ').\n\nSe cambia en todos los catálogos donde salga ese código y en el No. de parte de la refacción ligada.', p.codigo);
    if (nuevo === null) return;
    nuevo = nuevo.trim().toUpperCase();
    if (!nuevo || nuevo === p.codigo) return;
    boton.disabled = true;
    llamar_('actualizarCodigoPiezaManual', V.opts.code, V.opts.usuario, id, nuevo).then(function (r) {
      if (!r || !r.success) { boton.disabled = false; window.alert((r && r.error) || 'No se pudo actualizar el código.'); return; }
      var viejoNorm = p.codigo.toUpperCase().replace(/[^0-9A-Z]/g, '');
      V.manual.secciones.forEach(function (s) {
        s.piezas.forEach(function (q) {
          if (q.codigo && q.codigo.toUpperCase().replace(/[^0-9A-Z]/g, '') === viejoNorm) { q.codigoAnterior = q.codigoAnterior || q.codigo; q.codigo = r.codigo; }
        });
      });
      aviso_('Código actualizado: ' + r.anterior + ' → ' + r.codigo + ' (' + r.piezas + ' pieza(s) en los catálogos' + (r.refaccion ? '; refacción ' + (r.refaccion.codigo || '') + ' con el No. de parte nuevo' : '; no estaba ligada a ninguna refacción') + ').');
      pintarDetalle_();
      if (typeof V.opts.onCodigoActualizado === 'function') V.opts.onCodigoActualizado(r);
    }).catch(function (e) { boton.disabled = false; window.alert('No se pudo actualizar el código: ' + e.message); });
  }

  function agregar_(id, boton) {
    var x = buscarPieza_(id);
    if (!x || !V.opts.onAgregar) return;
    var p = x.p;
    V.opts.onAgregar({
      piezaManualId: p.codigo ? p.id : null,
      refaccionId: p.refaccionId || null,
      texto: p.refaccionId ? p.refaccionTexto : ((p.codigo ? p.codigo + ' - ' : '') + p.descripcion + ' (' + (V.manual.marca + ' ' + V.manual.modelo).trim() + ')'),
      cantidad: 1,
      origen: 'catalogo',
    });
    V.agregadas[id] = true;
    // Todas las filas de esa pieza (puede verse en la propuesta y en la tabla).
    Array.prototype.forEach.call(document.querySelectorAll('[data-agregar="' + id + '"]'), function (b) {
      b.disabled = true;
      b.textContent = '✓ Agregada';
    });
  }

  // Las sugerencias de la IA se pueden ocultar para ver el dibujo completo
  // (se ocultan solas al ir a la sección de una pieza sugerida).
  function plegarIa_(plegar) {
    var panel = document.getElementById('cp-ia-panel');
    var btn = document.getElementById('cp-ia-toggle');
    if (!panel || !/cp-mostrar/.test(panel.className)) return;
    panel.className = 'cp-ia-panel cp-mostrar' + (plegar ? ' cp-plegado' : '');
    var n = Object.keys((V && V.propuesta && V.propuesta.piezas) || {}).length;
    if (btn) btn.textContent = plegar ? '▼ Ver sugerencias' + (n ? ' (' + n + ')' : '') : '▲ Ocultar sugerencias';
  }

  function proponer_(nota) {
    if (!V || !V.manual || !V.opts.orden) return;
    var panel = document.getElementById('cp-ia-panel');
    var resumen = document.getElementById('cp-ia-resumen');
    var lista = document.getElementById('cp-ia-lista');
    var btns = [document.getElementById('cp-ia'), document.getElementById('cp-ia-otra')];
    btns.forEach(function (b) { if (b) b.disabled = true; });
    panel.className = 'cp-ia-panel cp-mostrar';
    document.getElementById('cp-ia-toggle').style.display = 'none';
    resumen.textContent = 'La IA está revisando la falla y el catálogo... (tarda unos segundos)';
    lista.innerHTML = '';
    var esteV = V;
    llamar_('proponerPiezasManual', V.opts.code, V.opts.usuario, V.opts.orden, V.manual.id, nota || '')
      .then(function (r) {
        if (V !== esteV) return;
        btns.forEach(function (b) { if (b) b.disabled = false; });
        if (!r || !r.success) { resumen.textContent = (r && r.error) || 'No se pudo obtener la propuesta.'; return; }
        V.propuesta = { secciones: r.secciones || [], piezas: {} };
        (r.piezas || []).forEach(function (x) { V.propuesta.piezas[x.id] = x.motivo || ''; });
        resumen.textContent = (r.resumen ? r.resumen + ' ' : '') + (r.piezas && r.piezas.length ? 'Piezas sugeridas:' : 'Revisa las secciones marcadas con ✨.');
        if (r.piezas && r.piezas.length) {
          var html = encabezadoTabla_(true);
          r.piezas.forEach(function (x) {
            var e = buscarPieza_(x.id);
            if (e) html += filaPieza_(e.p, e.s, true);
          });
          lista.innerHTML = html + '</tbody></table>';
          Array.prototype.forEach.call(lista.querySelectorAll('[data-agregar]'), function (b) {
            b.addEventListener('click', function () { agregar_(Number(b.getAttribute('data-agregar')), b); });
          });
          Array.prototype.forEach.call(lista.querySelectorAll('[data-ir]'), function (b) {
            b.addEventListener('click', function () { plegarIa_(true); irASeccion_(Number(b.getAttribute('data-ir')), Number(b.getAttribute('data-ir-pieza'))); });
          });
          document.getElementById('cp-ia-toggle').style.display = '';
          plegarIa_(false);
        }
        if (V.propuesta.secciones.length) { V.seccionId = V.propuesta.secciones[0]; V.vista = 'seccion'; }
        pintarSecciones_();
        pintarDetalle_();
      })
      .catch(function (e) {
        if (V !== esteV) return;
        btns.forEach(function (b) { if (b) b.disabled = false; });
        resumen.textContent = (e && e.message) || 'No se pudo obtener la propuesta. Revisa tu conexión.';
      });
  }

  // =====================================================================
  // Subir PDF (Panel)
  // =====================================================================
  var pdfjsPromesa_ = null;
  function cargarPdfJs_() {
    if (!pdfjsPromesa_) {
      pdfjsPromesa_ = import('/vendor/pdfjs/pdf.min.mjs').then(function (m) {
        m.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        return m;
      });
      pdfjsPromesa_.catch(function () { pdfjsPromesa_ = null; });
    }
    return pdfjsPromesa_;
  }

  // Textos con posición de cada página (formato que espera ManualPartesParser).
  var pdfjsMod_ = null;
  function leerPdf(file, onProgreso) {
    return cargarPdfJs_().then(function (pdfjs) {
      pdfjsMod_ = pdfjs;
      return file.arrayBuffer().then(function (buf) {
        return pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
      });
    }).then(function (doc) {
      var paginas = [];
      var n = 0;
      function siguiente() {
        n++;
        if (n > doc.numPages) return Promise.resolve({ doc: doc, paginas: paginas });
        if (onProgreso) onProgreso('Leyendo página ' + n + ' de ' + doc.numPages + '...');
        return doc.getPage(n).then(function (pg) {
          var vp = pg.getViewport({ scale: 1 });
          return pg.getTextContent().then(function (tc) {
            paginas.push({
              numero: n,
              width: vp.width,
              height: vp.height,
              // Posición ya en la página como se ve (las páginas acostadas, como
              // las de John Deere, traen el texto girado).
              items: tc.items.filter(function (i) { return i.str && i.str.trim(); }).map(function (i) {
                var t = pdfjsMod_.Util.transform(vp.transform, i.transform);
                return { str: i.str, x: t[4], y: t[5], w: i.width };
              }),
            });
            return siguiente();
          });
        });
      }
      return siguiente();
    });
  }

  function recortarDibujo_(doc, seccion) {
    if (!seccion.dibujo || !seccion.paginaDibujo) return Promise.resolve(null);
    var escala = 2;
    return doc.getPage(seccion.paginaDibujo).then(function (pg) {
      var vp = pg.getViewport({ scale: escala });
      var lienzo = document.createElement('canvas');
      lienzo.width = Math.ceil(vp.width);
      lienzo.height = Math.ceil(vp.height);
      var ctx = lienzo.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, lienzo.width, lienzo.height);
      return pg.render({ canvasContext: ctx, viewport: vp }).promise.then(function () {
        var y0 = Math.max(0, Math.floor(seccion.dibujo.y0 * escala));
        var y1 = Math.min(lienzo.height, Math.ceil(seccion.dibujo.y1 * escala));
        var x0 = Math.floor(10 * escala);
        var ancho = lienzo.width - 2 * x0;
        var alto = Math.max(1, y1 - y0);
        var recorte = document.createElement('canvas');
        recorte.width = ancho;
        recorte.height = alto;
        var c2 = recorte.getContext('2d');
        c2.fillStyle = '#fff';
        c2.fillRect(0, 0, ancho, alto);
        c2.drawImage(lienzo, x0, y0, ancho, alto, 0, 0, ancho, alto);
        return recorte.toDataURL('image/jpeg', 0.82);
      });
    });
  }

  // Dic-2026: página completa (para el dibujo) + 4 partes ampliadas que se
  // traslapan (para que la IA lea la letra chica de las tablas en foto).
  function imagenesPagina_(doc, num) {
    return doc.getPage(num).then(function (pg) {
      var base = pg.getViewport({ scale: 1 });
      var escala = Math.min(4, 3400 / Math.max(base.width, base.height));
      var vp = pg.getViewport({ scale: escala });
      var lienzo = document.createElement('canvas');
      lienzo.width = Math.ceil(vp.width); lienzo.height = Math.ceil(vp.height);
      var ctx = lienzo.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, lienzo.width, lienzo.height);
      return pg.render({ canvasContext: ctx, viewport: vp }).promise.then(function () {
        var W = lienzo.width, H = lienzo.height;
        var corte = function (x, y, w, h, factor) {
          var c = document.createElement('canvas');
          c.width = Math.round(w * factor); c.height = Math.round(h * factor);
          var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
          g.drawImage(lienzo, x, y, w, h, 0, 0, c.width, c.height);
          return c.toDataURL('image/jpeg', 0.85);
        };
        var tw = Math.round(W * 0.56), th = Math.round(H * 0.56);
        return {
          completa: corte(0, 0, W, H, 0.5),
          partes: [corte(0, 0, tw, th, 1), corte(W - tw, 0, tw, th, 1), corte(0, H - th, tw, th, 1), corte(W - tw, H - th, tw, th, 1)],
        };
      });
    });
  }

  // Nov-2026: uno o varios PDF (o.files) -> un solo catálogo. Con o.manualId se
  // agregan al catálogo que ya existe; una sección con el mismo código en un
  // archivo más nuevo reemplaza a la vieja (lo hace el servidor al terminar).
  function subirPdf(o) {
    var progreso = o.onProgreso || function () {};
    var parser = window.ManualPartesParser;
    if (!parser) return Promise.reject(new Error('Falta el lector de catálogos (manualPartesParser.js). Recarga la página.'));
    var files = (o.files && o.files.length ? Array.prototype.slice.call(o.files) : (o.file ? [o.file] : []));
    if (!files.length) return Promise.reject(new Error('Elige el archivo PDF del catálogo.'));
    var leidos = [];
    var manualId = null;
    var parteBase = 0;
    var agregando = !!o.manualId;
    var nombres = files.map(function (f) { return f.name; }).join(', ');
    var paginas = 0;
    var total = 0;
    var leerUno = function (k) {
      if (k >= files.length) return Promise.resolve();
      var pref = files.length > 1 ? 'Archivo ' + (k + 1) + ' de ' + files.length + ' (' + files[k].name + '): ' : '';
      return leerPdf(files[k], function (t) { progreso(pref + t); }).then(function (r) {
        var secs = parser.leerCatalogo(r.paginas);
        // Dic-2026: catálogo "propio" (PDF de Word, tablas en foto): la IA lee cada página.
        if (!secs.length && o.ia !== false) {
          leidos.push({ doc: r.doc, ia: true, secciones: [] });
          paginas += r.doc.numPages;
          total += r.doc.numPages;
          return leerUno(k + 1);
        }
        if (!secs.length) {
          throw new Error((files.length > 1 ? 'En "' + files[k].name + '" no' : 'No') + ' se encontró ninguna tabla de piezas en el PDF. Por ahora se leen catálogos de Kubota ' +
            '(No. | Código de pieza | Descripción | Cant ...) y de John Deere (PDF del diagrama de partscatalog.deere.com: "Parts List" con "Part Number"). Si es de otra marca o formato, mándaselo a Claude para agregarlo.');
        }
        leidos.push({ doc: r.doc, secciones: secs, ingles: !!(parser.esJdIngles ? parser.esJdIngles(r.paginas) : (parser.esJohnDeere && parser.esJohnDeere(r.paginas))) });
        paginas += r.doc.numPages;
        total += secs.length;
        return leerUno(k + 1);
      });
    };
    return leerUno(0).then(function () {
      var conIa = leidos.some(function (L) { return L.ia; });
      progreso(conIa ? 'No es de Kubota ni de John Deere: la IA va a leer cada página (' + total + ' en total)...'
        : 'Se encontraron ' + total + ' secciones' + (files.length > 1 ? ' en ' + files.length + ' archivos' : '') + '. Guardando...');
      return agregando
        ? llamar_('agregarArchivosManualPartes', o.code, o.usuario, o.manualId)
        : llamar_('crearManualPartes', o.code, o.usuario, { modeloId: o.modeloId, nombreArchivo: nombres, paginas: paginas, series: o.series || [] });
    }).then(function (r) {
      if (!r || !r.success) throw new Error((r && r.error) || 'No se pudo empezar a guardar el catálogo.');
      manualId = r.id;
      parteBase = Number(r.parteBase) || 0;
      var f = 0, i = 0, n = 0;
      function guardarUna(intento) {
        if (f >= leidos.length) return Promise.resolve();
        var L = leidos[f];
        if (L.ia) {
          if (i >= L.doc.numPages) { f++; i = 0; return guardarUna(0); }
          progreso('Leyendo con IA la página ' + (i + 1) + ' de ' + L.doc.numPages + (leidos.length > 1 ? ' (archivo ' + (f + 1) + ')' : '') + '... ' + n + ' sección(es) hasta ahora');
          return imagenesPagina_(L.doc, i + 1).then(function (im) {
            return llamar_('leerPaginaCatalogoIa', o.code, o.usuario, manualId, { pagina: i + 1, parte: parteBase + f, agregando: agregando }, im.completa, im.partes);
          }).then(function (res) {
            if (!res || !res.success) throw new Error((res && res.error) || 'La IA no pudo leer la página ' + (i + 1) + '.');
            n += res.secciones || 0;
            i++;
            return guardarUna(0);
          }, function (err) {
            if (intento < 2) return guardarUna(intento + 1);
            throw err;
          });
        }
        if (i >= L.secciones.length) { f++; i = 0; return guardarUna(0); }
        var s = L.secciones[i];
        progreso('Guardando sección ' + (n + 1) + ' de ' + total + ': ' + s.titulo);
        return recortarDibujo_(L.doc, s).then(function (img) {
          var datos = { orden: i, codigo: s.codigo, titulo: s.titulo, aplica: s.aplica, serie: s.serie, grupo: s.grupo, piezas: s.piezas, parte: parteBase + f, agregando: agregando };
          return llamar_('guardarSeccionManualPartes', o.code, o.usuario, manualId, datos, img);
        }).then(function (res) {
          if (!res || !res.success) throw new Error((res && res.error) || 'No se pudo guardar la sección ' + s.titulo);
          i++; n++;
          return guardarUna(0);
        }, function (err) {
          if (intento < 2) return guardarUna(intento + 1); // reintenta (internet lento)
          throw err;
        });
      }
      return guardarUna(0);
    }).then(function () {
      progreso('Terminando...');
      return llamar_('terminarManualPartes', o.code, o.usuario, manualId, agregando ? { nombreArchivo: nombres, paginas: paginas } : null);
    }).then(function (r) {
      if (!r || !r.success) throw new Error((r && r.error) || 'No se pudo terminar de guardar el catálogo.');
      // Nov-2026: los catálogos en inglés (John Deere) se traducen al español
      // al subirlos. Si la traducción falla el catálogo ya quedó guardado:
      // se avisa y se puede repetir con el botón "Traducir".
      if (!leidos.some(function (L) { return L.ingles; }) || o.traducir === false) return r;
      return traducir({ manualId: manualId, code: o.code, usuario: o.usuario, onProgreso: progreso }).then(function (t) {
        r.traduccion = t;
        return r;
      }, function (e) {
        r.traduccionError = (e && e.message) || 'No se pudo traducir.';
        return r;
      });
    });
  }

  // Traduce al español un catálogo ya subido (en bloques, hasta terminar).
  function traducir(o) {
    var progreso = o.onProgreso || function () {};
    var hechos = 0;
    var vueltas = 0;
    function otra() {
      vueltas++;
      if (vueltas > 60) return Promise.reject(new Error('La traducción se quedó a medias. Presiona "Traducir" otra vez para seguir.'));
      return llamar_('traducirManualPartes', o.code, o.usuario, o.manualId).then(function (r) {
        if (!r || !r.success) throw new Error((r && r.error) || 'No se pudo traducir.');
        hechos += r.traducidos || 0;
        if (r.pendientes > 0) {
          progreso('Traduciendo al español... faltan ' + r.pendientes + ' textos');
          return otra();
        }
        return { textos: r.total, traducidosIa: hechos };
      });
    }
    progreso('Traduciendo al español...');
    return otra();
  }

  window.CatalogoPartes = { abrir: abrir, cerrar: cerrar, subirPdf: subirPdf, traducir: traducir, leerPdf: leerPdf, verFotos: verFotos };

  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', function () { if (V && V.puntos) posicionarPuntos_(); });

  // Visor de fotos suelto (lo usan el Panel y Taller para las fotos de la
  // orden): CatalogoPartes.verFotos([url, ...], indice)
  function verFotos(urls, indice) {
    inyectarCss_();
    var previo = V;
    V = { datos: { fotos: (urls || []).map(function (u) { return { url: u }; }) }, opts: {} };
    abrirFoto_(indice || 0);
    var lb = document.getElementById('cp-lightbox');
    var restaurar = function () { V = previo; document.removeEventListener('keydown', teclaSuelto); };
    var teclaSuelto = function (e) {
      if (e.key === 'Escape') { cerrarFoto_(); restaurar(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') moverFoto_(e.key === 'ArrowRight' ? 1 : -1);
    };
    if (!previo) document.addEventListener('keydown', teclaSuelto);
    if (lb) {
      var obs = new MutationObserver(function () { if (!document.getElementById('cp-lightbox')) { obs.disconnect(); restaurar(); } });
      obs.observe(document.body, { childList: true });
    }
  }
})();
