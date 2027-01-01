/* ============================================================================
 * e392 (dic-2026, Angie / Carlos): AYUDA de Reporte de Fallas.
 * Centro de ayuda (botón "?"), "¿Qué muestra esta sección?" y "¿Qué sigue?".
 * Sin internet y sin costo: todo el contenido vive aquí.
 *
 * FUENTE ÚNICA: este archivo. Panel.html e Index.html llevan una COPIA entre
 * las marcas AYUDA:INICIO y AYUDA:FIN (la app del celular trae la página
 * adentro y no puede bajar archivos aparte). Después de cambiarlo, corre:
 *     node server/scripts/incrustarAyuda.js
 * Las funciones de lógica (AyudaLogica) son puras y tienen pruebas en
 * tests/unitarias/test_ayuda.js.
 * ==========================================================================*/
(function(global){
'use strict';

// ---------------------------------------------------------------- lógica pura
function normalizar(t){
  return String(t === null || t === undefined ? '' : t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
}
function textoPlano(html){ return String(html || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' '); }
// Filtra temas por título, introducción y contenido (sin acentos ni mayúsculas). Todas las palabras deben aparecer.
function buscarTemas(temas, consulta, pagina){
  var pal = normalizar(consulta).split(' ').filter(Boolean);
  return (temas || []).filter(function(t){
    if(pagina && t.paginas && t.paginas.indexOf(pagina) === -1) return false;
    if(!pal.length) return true;
    var h = normalizar(t.titulo + ' ' + (t.intro || '') + ' ' + textoPlano(t.html));
    return pal.every(function(w){ return h.indexOf(w) !== -1; });
  });
}
// Ficha "¿Qué muestra esta sección?": la primera regla cuyo match coincide con el título o subtítulo.
function fichaDeSeccion(reglas, titulo, subtitulo, temaPorDefecto){
  var t = normalizar(titulo), s = normalizar(subtitulo);
  for(var i = 0; i < (reglas || []).length; i++){
    var r = reglas[i];
    if(r.match.test(t) || (s && r.match.test(s))) return { tema: r.tema, titulo: titulo, what: r.what, source: r.source, review: r.review, extra: r.extra || '' };
  }
  return { tema: temaPorDefecto || 'como-funciona', titulo: titulo, what: subtitulo || 'Esta sección forma parte del módulo. Consulta el tema para más detalle.', source: 'Lo que se captura en el Panel y en la app.', review: 'Que los datos estén completos y al día.', extra: '' };
}
// Pone el estado a cada paso: 0 pendientes = listo; el primero con pendientes = siguiente; los demás = advertencia.
function marcarPasos(pasos){
  var actual = -1;
  pasos.forEach(function(p, i){
    if(p.status === 'bloqueado') return;
    if(p.pendientes > 0){ if(actual === -1){ actual = i; p.status = 'siguiente'; } else p.status = 'advertencia'; }
    else p.status = 'listo';
  });
  return pasos;
}
function plural(n, uno, varios){ return n + ' ' + (n === 1 ? uno : varios); }
// "¿Qué sigue?" en Órdenes (filas de getReportesTaller).
function pasosOrdenes(filas){
  var abiertas = (filas || []).filter(function(r){ return !r.FechaSalida; });
  var sinRevisar = abiertas.filter(function(r){ return !r.ReporteClaro && !r.TerminadaEn; }).length;
  var sinProgramar = abiertas.filter(function(r){ return !r.FechaAtencion && !r.TerminadaEn; }).length;
  var refacciones = abiertas.filter(function(r){ return Number(r.RefaccionesNecesariasCount || 0) > Number(r.RefaccionesEntregadasCount || 0); }).length;
  var porConfirmar = abiertas.filter(function(r){ return r.TerminadaEn; }).length;
  return marcarPasos([
    { id: 'revisar', pendientes: sinRevisar, title: 'Revisar los reportes nuevos', text: sinRevisar ? plural(sinRevisar, 'orden abierta no está marcada', 'órdenes abiertas no están marcadas') + ' como "reporte claro". Revisa qué falla tiene el equipo.' : 'Todas las órdenes abiertas ya se revisaron.', action: { selector: '#pview-ordenes table', texto: 'Ir a la tabla' } },
    { id: 'programar', pendientes: sinProgramar, title: 'Programar la atención', text: sinProgramar ? plural(sinProgramar, 'orden no tiene', 'órdenes no tienen') + ' fecha de atención. Asigna cuándo se repara.' : 'Todas las órdenes abiertas tienen fecha de atención.', action: { selector: '#pview-ordenes table', texto: 'Ir a la tabla' } },
    { id: 'refacciones', pendientes: refacciones, title: 'Cotizar y entregar refacciones', text: refacciones ? plural(refacciones, 'orden espera', 'órdenes esperan') + ' refacciones (por cotizar, autorizar, comprar o entregar del almacén).' : 'No hay refacciones pendientes de entregar.', action: { selector: '#pview-ordenes table', texto: 'Ir a la tabla' } },
    { id: 'confirmar', pendientes: porConfirmar, title: 'Confirmar trabajos terminados', text: porConfirmar ? 'El taller terminó ' + plural(porConfirmar, 'orden', 'órdenes') + '. El jefe de taller debe confirmar para cerrarlas.' : 'No hay trabajos por confirmar.', action: { selector: '#ord-terminadas', texto: 'Ver por confirmar' } },
  ]);
}
// "¿Qué sigue?" en Aplicaciones (lista de getAplicaciones + productos del catálogo).
function pasosAplicaciones(lista, productos, hoy){
  var activos = (productos || []).filter(function(p){ return p.activo !== false; }).length;
  var abiertas = (lista || []).filter(function(a){ return a.estado === 'programada' || a.estado === 'en_proceso'; });
  var atrasadas = abiertas.filter(function(a){ return a.estado === 'programada' && a.avancePct === 0 && hoy && a.fecha < hoy; }).length;
  var sinCargas = abiertas.filter(function(a){ return a.estado === 'en_proceso' && !a.cargas; }).length;
  var enProceso = abiertas.filter(function(a){ return a.estado === 'en_proceso'; }).length;
  var faltaAlmacen = (lista || []).filter(function(a){ return a.estado === 'realizada' && /no alcanzó/i.test(a.notaAlmacen || ''); }).length;
  var pasos = [
    { id: 'catalogo', pendientes: activos ? 0 : 1, title: 'Dar de alta los productos', text: activos ? plural(activos, 'producto activo', 'productos activos') + ' en el catálogo.' : 'El catálogo está vacío: da de alta los productos (o tráelos de Comercial).', action: { selector: '#apl-btn-catalogo', texto: 'Abrir catálogo' } },
    { id: 'programar', pendientes: atrasadas, title: 'Aplicaciones por empezar', text: atrasadas ? plural(atrasadas, 'aplicación ya pasó', 'aplicaciones ya pasaron') + ' su fecha y no tienen avance. Revisa con el operador o cambia la fecha.' : 'Ninguna aplicación atrasada sin empezar.', action: { selector: '#apl-tabla', texto: 'Ver aplicaciones' } },
    { id: 'cargas', pendientes: sinCargas, title: 'Registrar las cargas de agua', text: sinCargas ? plural(sinCargas, 'aplicación en proceso no tiene', 'aplicaciones en proceso no tienen') + ' cargas. El operador las registra en la app (Avance) o se capturan en el detalle.' : 'Las aplicaciones en proceso tienen sus cargas.', action: { selector: '#apl-tabla', texto: 'Ver aplicaciones' } },
    { id: 'terminar', pendientes: enProceso, title: 'Terminar las aplicaciones', text: enProceso ? plural(enProceso, 'aplicación sigue', 'aplicaciones siguen') + ' en proceso. Se cierran solas cuando el GPS completa todos los cuadros.' : 'No hay aplicaciones en proceso.', action: { selector: '#apl-tabla', texto: 'Ver aplicaciones' } },
    { id: 'almacen', pendientes: faltaAlmacen, title: 'Revisar faltantes de almacén', text: faltaAlmacen ? plural(faltaAlmacen, 'aplicación realizada', 'aplicaciones realizadas') + ' no alcanzó existencia en el almacén. Revisa compras o existencias.' : 'Sin faltantes de almacén.', action: { selector: '#apl-tabla', texto: 'Ver aplicaciones' } },
  ];
  if(!activos) pasos.slice(1).forEach(function(p){ p.status = 'bloqueado'; p.text = 'Primero da de alta los productos.'; });
  return marcarPasos(pasos);
}
// "¿Qué sigue?" en Combustible agrícola (solicitudes y entregas).
function pasosDiesel(solicitudes, entregas){
  var porFirmar = (solicitudes || []).filter(function(s){ return s.Estado === 'por_firmar'; }).length;
  var porAutorizar = (solicitudes || []).filter(function(s){ return s.Estado === 'por_autorizar'; }).length;
  var sinConfirmar = (entregas || []).filter(function(e){ return !e.Eliminado && !e.ConfirmadaEn; }).length;
  return marcarPasos([
    { id: 'firmar', pendientes: porFirmar, title: 'Firmar solicitudes', text: porFirmar ? plural(porFirmar, 'solicitud espera', 'solicitudes esperan') + ' la firma del encargado de la huerta.' : 'No hay solicitudes por firmar.', action: { selector: '#dz-entregas-container', texto: 'Ver solicitudes' } },
    { id: 'autorizar', pendientes: porAutorizar, title: 'Autorizar solicitudes', text: porAutorizar ? plural(porAutorizar, 'solicitud firmada espera', 'solicitudes firmadas esperan') + ' autorización. Al autorizar se registra la entrega y sale el formato para la gasolinera.' : 'No hay solicitudes por autorizar.', action: { selector: '#dz-entregas-container', texto: 'Ver solicitudes' } },
    { id: 'confirmar', pendientes: sinConfirmar, title: 'Confirmación de la gasolinera', text: sinConfirmar ? plural(sinConfirmar, 'entrega no ha sido confirmada', 'entregas no han sido confirmadas') + ' por la gasolinera (ticket). Reenvía el formato si hace falta.' : 'Todas las entregas están confirmadas.', action: { selector: '#dz-entregas-container', texto: 'Ver entregas' } },
  ]);
}
var AyudaLogica = { normalizar: normalizar, buscarTemas: buscarTemas, fichaDeSeccion: fichaDeSeccion, marcarPasos: marcarPasos,
  pasosOrdenes: pasosOrdenes, pasosAplicaciones: pasosAplicaciones, pasosDiesel: pasosDiesel };
global.AyudaLogica = AyudaLogica;
if(typeof module !== 'undefined' && module.exports){ module.exports = AyudaLogica; }

// ---------------------------------------------------------------- contenido
function tabla(cab, filas){ return '<table class="ay-t"><thead><tr>' + cab.map(function(c){ return '<th>' + c + '</th>'; }).join('') + '</tr></thead><tbody>' + filas.map(function(f){ return '<tr>' + f.map(function(c){ return '<td>' + c + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>'; }
function pasos(lista){ return '<div class="ay-pasos">' + lista.map(function(p, i){ return '<div class="ay-paso"><b>' + (i + 1) + '</b><div>' + p + '</div></div>'; }).join('') + '</div>'; }
function caja(txt, tipo){ return '<div class="ay-caja ' + (tipo || '') + '">' + txt + '</div>'; }
function formulas(lista){ return '<div class="ay-formulas">' + lista.map(function(f){ return '<div class="ay-formula"><b>' + f[0] + '</b><span>' + f[1] + '</span></div>'; }).join('') + '</div>'; }
var P = ['panel'], A = ['app'], PA = ['panel', 'app'];
var TEMAS = [
  { id: 'como-funciona', titulo: 'Cómo funciona', paginas: PA, intro: 'El camino de una falla, de que se reporta a que el equipo vuelve a trabajar.', html:
    pasos(['<b>Se reporta</b> la falla desde la app (Reportar): equipo, qué le pasa, foto o audio.', '<b>Se revisa y programa</b> en el Panel → Órdenes: se marca "reporte claro" y la fecha de atención.', '<b>Refacciones:</b> se piden, se cotizan con proveedores, se autoriza el precio, sale la orden de compra (se carga sola en Comercial) o se entregan del almacén.', '<b>Reparación:</b> el mecánico la trabaja en Taller y la marca como terminada.', '<b>Cierre:</b> el jefe de taller la confirma en el Panel y se pone la fecha de salida.']) +
    caja('<b>Regla principal:</b> cada falla es una orden, y una orden no se cierra hasta que el jefe de taller confirma el trabajo. El costo de la orden es lo que se compró para ella más lo que salió del almacén.', 'clave') +
    '<h4>Otras partes de la operación</h4>' + pasos(['<b>Combustible:</b> el encargado solicita diesel, se autoriza, la gasolinera entrega y confirma; los operadores registran cada carga.', '<b>Preventivos:</b> el sistema crea la orden sola cuando el horómetro, el kilometraje o la fecha se acercan al servicio.', '<b>Avance de huerta y aplicaciones:</b> el operador activa su recorrido en la app y el GPS marca los cuadros trabajados.']) +
    caja('<b>Cómo usar la ayuda:</b> el botón <b>?</b> de arriba abre este centro de ayuda. Junto a los títulos verás <b>ⓘ</b> ("¿Qué muestra esta sección?"). En algunos módulos arriba aparece <b>"¿Qué sigue?"</b> con los pasos pendientes.') },
  { id: 'perfiles', titulo: 'Ayuda por perfil', paginas: PA, intro: 'Qué puede y debe hacer cada persona.', html:
    '<div class="ay-tarjetas">' + [
      ['Operador (app)', 'Reporta fallas de SUS equipos, carga diesel, registra movimientos y activa el avance de huerta. Ve sus reportes en "Mis reportes". Sus equipos asignados le salen aunque estén en otra huerta.'],
      ['Encargado de huerta', 'Solicita el diesel de su huerta y lo firma (app o Panel). En huertas con dos tanques elige Campo o Cosecha.'],
      ['Mecánico y soldador (Taller)', 'Ven sus órdenes, inician y pausan la reparación, piden material y marcan "trabajo terminado".'],
      ['Jefe de taller', 'Revisa órdenes, programa la atención y confirma los trabajos terminados para cerrarlos.'],
      ['Compras y almacén', 'Pide cotizaciones, compara, autoriza precios, genera la OC y entrega refacciones. Revisa existencias y mínimos.'],
      ['Técnico (aplicaciones)', 'Programa aplicaciones y fertilizaciones: productos, dosis, cuadros. Da seguimiento al avance y a las cargas.'],
      ['Inocuidad', 'Revisa y completa las bitácoras; las aplicaciones realizadas se registran solas.'],
      ['Ejecutivo', 'Consulta en la app las órdenes de sus huertas, el estado y el costo.'],
      ['Administrador', 'Da de alta usuarios y permisos por pestaña (Visualizar o Capturar), huertas permitidas, la llave del conector y las guías PDF.']
    ].map(function(t){ return '<div class="ay-tarjeta"><b>' + t[0] + '</b><p>' + t[1] + '</p></div>'; }).join('') + '</div>' +
    caja('<b>Separación por huerta y empresa:</b> cada usuario solo ve las huertas que tiene permitidas. Los costos, cuentas contables y órdenes de compra se separan por la empresa dueña del equipo (Chula Brand México, Del Golfo, Papayas).') },
  { id: 'ordenes', titulo: 'Órdenes', paginas: P, intro: 'Todas las fallas y servicios abiertos y cerrados.', html:
    '<p>Muestra cada orden con su equipo, huerta, falla, estado, refacciones y costo. Se separa en Órdenes, Soldadura, Automotriz, Terceros y Agencia según el permiso.</p>' +
    tabla(['Dato', 'Origen'], [['Falla, foto, audio', 'Reporte del operador en la app'], ['Huerta de la orden', 'El último movimiento del equipo (Movimientos)'], ['Odómetro / horómetro', 'La última carga de diesel o lectura'], ['Refacciones y costo', 'Cotizaciones autorizadas y salidas de almacén'], ['Terminada / confirmada', 'Taller y jefe de taller']]) +
    tabla(['Aviso', 'Qué revisa'], [['Plazo vencido / por vencer', 'Órdenes que pasaron o están por pasar los días de atención'], ['Trabajos por confirmar', 'Órdenes que el taller terminó y falta confirmar']]) +
    caja('<b>Antes de cerrar:</b> revisa que las refacciones estén entregadas y el trabajo realizado capturado; al confirmar se pone la fecha de salida y ya no aparece como abierta.', 'aviso') },
  { id: 'refacciones', titulo: 'Refacciones, cotizaciones y almacén', paginas: P, intro: 'De pedir una pieza a que se paga y se carga a la orden.', html:
    pasos(['Se agregan las refacciones necesarias a la orden (se buscan por nombre o número de parte).', 'Se manda la solicitud de cotización a los proveedores (liga por correo).', 'Se comparan y se autoriza el precio de cada pieza.', 'Sale la orden de compra al proveedor y el agente la carga en Comercial.', 'Llega la factura: se archiva y se convierte a compra.', 'Almacén marca la pieza como entregada.']) +
    tabla(['Dato', 'Origen'], [['Precio', 'Lo que cotizó el proveedor, con descuento, sin IVA'], ['Código en Comercial', 'Folio comercial de la refacción'], ['Existencia de almacén', 'Compras para almacén menos lo entregado a órdenes'], ['Costo en la orden', 'Primero en entrar, primero en salir']]) +
    caja('Una refacción <b>sin folio comercial</b> no va a OC en Comercial: se va directo al gasto.', 'aviso') },
  { id: 'combustible', titulo: 'Combustible (diesel y gasolina)', paginas: PA, intro: 'Entregas a la huerta, cargas a los equipos y saldo.', html:
    pasos(['El encargado <b>solicita</b> y firma el diesel.', 'En el Panel se <b>autoriza</b>: se registra la entrega y sale el formato para la gasolinera.', 'La gasolinera <b>entrega y confirma</b> con su ticket.', 'Los operadores <b>registran cada carga</b> en la app (equipo, litros, horómetro).']) +
    tabla(['Dato', 'Origen'], [['Entregas a la huerta', 'Solicitudes autorizadas o registro en el Panel'], ['Cargas', 'App del operador o Panel'], ['Horas y rendimiento', 'Horómetro de una carga contra la anterior'], ['Tanque (Campo/Cosecha)', 'Departamento del tractor o el que se elija']]) +
    caja('En huertas con <b>dos tanques</b> (Campo y Cosecha) cada tanque lleva su propio saldo. Lo de antes de separar sale aparte.', 'clave') },
  { id: 'preventivos', titulo: 'Preventivos y servicios', paginas: P, intro: 'Servicios por horas, kilómetros o fecha.', html:
    '<p>Cada modelo tiene sus reglas (servicio, cada cuántas horas o km, refacciones y aceite). El sistema compara con la lectura actual del equipo.</p>' +
    tabla(['Dato', 'Origen'], [['Lectura actual', 'Última carga de diesel, GPS o lectura capturada'], ['Último servicio', 'La última orden cerrada de esa regla'], ['Empresa', 'La empresa del equipo']]) +
    caja('Cuando falta poco para el servicio, la orden se <b>crea sola</b>. El aceite debe ir como refacción del catálogo para que salga del almacén.', 'aviso') },
  { id: 'avance', titulo: 'Avance de huerta', paginas: PA, intro: 'Qué cuadros se trabajaron, con qué tractor y quién.', html:
    pasos(['En el Panel se dibujan los cuadros y se asigna la actividad.', 'El operador elige su tractor y la actividad y toca <b>Iniciar avance</b>.', 'El GPS cuenta las pasadas dentro de cada cuadro.', 'El cuadro se completa al llegar al 95 % de las pasadas necesarias.', 'Al terminar el día toca <b>Terminar avance</b>.']) +
    caja('Si el operador no pudo activar la app, se registra un <b>avance a mano</b> en el Panel. Un recorrido de otro día ya no se retoma: se empieza uno nuevo.', 'aviso') },
  { id: 'aplicaciones', titulo: 'Aplicaciones y fertilizaciones', paginas: PA, intro: 'Programar la mezcla, aplicarla y registrarla.', html:
    pasos(['El técnico programa: huerta, cuadros (en el mapa), productos en orden de mezclado, dosis, agua por hectárea y equipo.', 'La aplicación <b>crea su actividad</b> en Avance Huerta.', 'El operador hace el recorrido y registra cada <b>carga</b> (turbina de 1,500 L) en la app.', 'Cuando todos los cuadros quedan completos se marca <b>Realizada</b>: se llena la bitácora de Inocuidad y el producto sale del almacén.']) +
    tabla(['Dato', 'Origen'], [['Hectáreas', 'Medida capturada del cuadro o su dibujo'], ['Volumen real', 'Litros cargados ÷ hectáreas aplicadas'], ['Diesel', 'Horas del GPS × litros por hora promedio del tractor (estimado)']]) +
    caja('"Cada dos calles" = 2 surcos por pasada; "calle seguida" = 1. En aguilón: aplicadores × surcos por aplicador.', 'clave') },
  { id: 'inocuidad', titulo: 'Inocuidad', paginas: P, intro: 'Bitácoras de campo, agroquímicos, fertilización y limpieza.', html:
    '<p>La bitácora de <b>actividades de campo</b> se arma sola con Avance Huerta. Las de agroquímicos y fertilización se llenan solas cuando una aplicación queda realizada; también se pueden capturar a mano. Todas salen en Excel y PDF con firmas.</p>' },
  { id: 'maquinaria', titulo: 'Maquinaria, llantas, seguros y verificaciones', paginas: P, intro: 'Catálogo de equipos y sus controles.', html:
    tabla(['Pestaña', 'Qué controla'], [['Maquinaria / Catálogo', 'Equipos, modelos, empresa, tipo, segmento, operador asignado'], ['Llantas', 'Montajes, costo, mano de obra y talachas'], ['Seguros', 'Pólizas, vigencias, pagos y siniestros'], ['Verificaciones', 'Verificación vehicular por semestre'], ['GPS', 'Recorridos de PosiTrace y salidas'], ['Movimientos', 'En qué huerta está cada equipo (manda la ubicación de las órdenes)']]) },
  { id: 'app', titulo: 'La app del celular', paginas: A, intro: 'Qué hace cada pestaña.', html:
    tabla(['Pestaña', 'Para qué'], [['Reportar', 'Reportar una falla de tu equipo (foto o audio ayudan mucho)'], ['Cargar Diesel', 'Registrar cada carga: equipo, litros y horómetro'], ['Movimientos', 'Avisar que un equipo cambia de huerta (queda confirmado al momento)'], ['Mis Reportes', 'Ver el estado de tus órdenes'], ['Avance Huerta', 'Activar tu recorrido con GPS; si es una aplicación, registrar las cargas'], ['Solicitar Diesel', 'El encargado pide y firma el diesel'], ['Taller', 'Mecánicos: iniciar, pausar y terminar reparaciones']]) +
    caja('<b>Sin señal:</b> el recorrido y las cargas de aplicación se guardan en el celular y se mandan solos cuando vuelve la señal.', 'clave') },
  { id: 'origen', titulo: 'Origen de los datos', paginas: PA, intro: 'De dónde sale cada resultado.', html:
    tabla(['Resultado', 'Sale de'], [['Órdenes abiertas', 'Reportes de la app, órdenes de preventivo y agencia'], ['Ubicación del equipo', 'Movimientos (el último)'], ['Lectura de horómetro / km', 'Cargas de combustible, GPS y lecturas capturadas'], ['Costo de una orden', 'Cotizaciones autorizadas + salidas de almacén'], ['Saldo de diesel de la huerta', 'Entregas − cargas'], ['Avance de cuadros', 'Recorridos GPS de la app + avances a mano'], ['Conciliación contable', 'Datos de CONTPAQi que manda el conector'], ['Productos de Comercial', 'Inventario que manda el conector']]) },
  { id: 'calculos', titulo: 'Cálculos', paginas: PA, intro: 'Las fórmulas principales.', html:
    formulas([['Saldo de diesel', 'Saldo anterior + entregas − cargas'], ['Horas de trabajo', 'Horómetro final − horómetro inicial'], ['Rendimiento', 'Litros ÷ horas de trabajo (L/h)'], ['Pasadas necesarias', 'Surcos del cuadro ÷ surcos por pasada'], ['Cuadro completo', 'Pasadas hechas ≥ 95 % de las necesarias'], ['Dosis por hectárea', 'ml/L × agua por ha ÷ 1000'], ['Producto total', 'Dosis por ha × hectáreas'], ['Producto por tanque', 'ml/L × capacidad del tanque ÷ 1000'], ['Tanques', 'Agua total ÷ capacidad (hacia arriba)'], ['Volumen real', 'Litros cargados ÷ ha aplicadas'], ['Precio autorizado', 'Precio cotizado − descuento (sin IVA)'], ['Conciliación en verde', 'Diferencia ≤ $1 o ≤ 0.5 %']]) +
    caja('<b>No se suma:</b> el IVA en los costos contables; lo que se carga a una orden desde el almacén no se vuelve a contar como compra de la orden.', 'aviso') },
  { id: 'problemas', titulo: 'Resolver problemas', paginas: PA, intro: 'Síntoma, causa probable y qué hacer.', html:
    tabla(['Síntoma', 'Causa probable', 'Qué hacer'], [
      ['"Tu usuario no tiene permiso de … en esta sección del Panel"', 'Falta el permiso de esa pestaña', 'Pide al administrador que te lo dé en Usuarios'],
      ['No sale mi equipo en la app', 'No está asignado a ti o no está en tu huerta', 'Que lo asignen en Panel → Operadores'],
      ['"Esta huerta no tiene cuadros dibujados en Avance Huerta"', 'Faltan los cuadros', 'Dibujarlos en Avance Huerta antes de programar'],
      ['El avance no se registró', 'La app no estaba activa o se quedó un recorrido de otro día', 'Registrar avance a mano; iniciar uno nuevo cada día'],
      ['"En … Campo y Cosecha llevan su diesel aparte"', 'Huerta con dos tanques', 'Elegir el tanque'],
      ['Los cambios no se ven', 'La página guardada es vieja', 'Ctrl+Shift+R en el Panel; en la app "Aplicar ahora"'],
      ['No aparecen productos de Comercial', 'El conector no los manda', 'Pedir que se incluyan en la configuración del conector']]) },
  { id: 'glosario', titulo: 'Glosario', paginas: PA, intro: 'Palabras que se usan en la app.', html:
    tabla(['Término', 'Qué significa'], [['Orden', 'Registro de una falla o servicio de un equipo'], ['OC', 'Orden de compra al proveedor'], ['Folio comercial', 'Código del producto en CONTPAQi Comercial'], ['Reporte claro', 'Marca de que la falla se entendió y se puede atender'], ['Paro total', 'El equipo no puede trabajar'], ['Preventivo', 'Servicio programado por horas, km o fecha'], ['Cuadro', 'Lote de la huerta dibujado en el mapa'], ['Pasada', 'Una vuelta del tractor a lo largo de los surcos'], ['Calle', 'Espacio entre dos surcos'], ['Turbina', 'Aspersora de tractor (1,500 L)'], ['Aguilón', 'Barra con mangueras; aplicación semimecanizada'], ['Conector', 'Programa en el servidor de CONTPAQi que manda datos al sistema'], ['Segmento', 'Centro de costo contable']]) },
];
// Fichas "¿Qué muestra esta sección?" (match contra título o subtítulo, sin acentos).
var FICHAS = [
  { match: /plazo de atencion/, tema: 'ordenes', what: 'Órdenes cuyo plazo para atenderse ya venció o está por vencer.', source: 'Fecha del reporte y días de atención de la orden.', review: 'Que se programen o se atiendan las más atrasadas.' },
  { match: /terminados por confirmar|por confirmar/, tema: 'ordenes', what: 'Trabajos que el taller marcó como terminados.', source: 'Botón "Trabajo finalizado" en Taller.', review: 'Que el trabajo esté bien y confirmarlo para cerrar la orden.' },
  { match: /solicitudes (y entregas )?de diesel/, tema: 'combustible', what: 'Las solicitudes de diesel de las huertas y en qué paso van.', source: 'App (Solicitar Diesel) o Panel.', review: 'Firmar, autorizar y revisar los litros.', extra: tabla(['Estado', 'Significa'], [['Por firmar', 'Falta la firma del encargado'], ['Por autorizar', 'Firmada; al autorizar se registra la entrega'], ['Autorizada', 'Ya tiene entrega y formato'], ['Rechazada', 'No se entregará']]) },
  { match: /diesel por huerta|control de diesel|tanque/, tema: 'combustible', what: 'Saldo, entregas y cargas de cada huerta (o de cada tanque).', source: 'Entregas a la huerta y cargas de los operadores.', review: 'Que el saldo final no sea negativo; si lo es, faltan entregas por registrar.' },
  { match: /diesel por departamento/, tema: 'combustible', what: 'Lo que cargó cada departamento y en qué huertas.', source: 'Cargas de diesel y departamento del tractor.', review: 'Cargas fuera de lo normal por departamento.' },
  { match: /entregas? (de diesel )?a (la )?huerta|salidas de bodega/, tema: 'combustible', what: 'Diesel entregado por la gasolinera a cada huerta.', source: 'Solicitudes autorizadas o registro en el Panel.', review: 'Que la gasolinera confirme con su ticket.' },
  { match: /operacion por area|equipos en falla|equipos en preventivo|distribucion de estados|estado por tipo|fallas reportadas hoy|panel general/, tema: 'como-funciona', what: 'Cómo están los equipos hoy: operando, trabajando con orden abierta, en paro o en preventivo.', source: 'Órdenes abiertas, preventivos, llantas y GPS.', review: 'Equipos en paro total y preventivos vencidos.' },
  { match: /recordatorios/, tema: 'como-funciona', what: 'Avisos por fecha: preventivos, seguros, aplicaciones, solicitudes y órdenes por confirmar.', source: 'Se calculan cada vez que abres el Inicio.', review: 'Atender primero lo rojo (vencido o hoy). "Entendido por hoy" lo oculta hasta mañana.' },
  { match: /guias? por empresa|guia pdf/, tema: 'perfiles', what: 'La guía en PDF de cada empresa.', source: 'La sube el administrador.', review: 'Que esté la versión más reciente.' },
  { match: /catalogo de actividades|cuadros de la huerta|seleccion de campo|avance/, tema: 'avance', what: 'Cuadros, actividades y avance de la huerta.', source: 'Cuadros dibujados, actividades asignadas y recorridos GPS.', review: 'Cuadros sin avance y recorridos de más.' },
  { match: /caminos/, tema: 'avance', what: 'Caminos entre cuadros y su avance en metros y horas.', source: 'Se generan solos de los cuadros; el avance sale del GPS.', review: 'Caminos sin actividad.' },
  { match: /aplicacion|aplicaciones|agroquimic|fertiliz/, tema: 'aplicaciones', what: 'Aplicaciones programadas, en proceso y realizadas.', source: 'Programación del técnico, recorridos GPS y cargas de la app.', review: 'Atrasadas, sin cargas y volumen real contra el programado.' },
  { match: /existencias|almacen/, tema: 'refacciones', what: 'Lo que hay en el almacén y a qué órdenes se cargó.', source: 'Compras para almacén y piezas entregadas.', review: 'Productos en el mínimo o debajo.' },
  { match: /conciliacion/, tema: 'calculos', what: 'Costos del sistema contra Contabilidad.', source: 'OC, combustible y llantas del sistema; pólizas que manda el conector.', review: 'Diferencias en rojo y documentos sin ligar.' },
  { match: /inocuidad|bitacora/, tema: 'inocuidad', what: 'Bitácoras de inocuidad.', source: 'Avance Huerta, aplicaciones y capturas.', review: 'Observaciones y firmas.' },
];
// Tema por pestaña del Panel / vista de la app (cuando la sección no tiene regla).
var TEMA_POR_VISTA = { 'pview-inicio': 'como-funciona', 'pview-ordenes': 'ordenes', 'pview-llantas': 'maquinaria', 'pview-diesel': 'combustible', 'pview-combustible-automotriz': 'combustible', 'pview-combustible-general': 'combustible',
  'pview-movimientos': 'maquinaria', 'pview-maquinaria': 'maquinaria', 'pview-catalogo': 'maquinaria', 'pview-mantenimiento': 'preventivos', 'pview-servicios-automotrices': 'preventivos', 'pview-refacciones': 'refacciones',
  'pview-insumos': 'refacciones', 'pview-seguros': 'maquinaria', 'pview-verificaciones': 'maquinaria', 'pview-gps': 'maquinaria', 'pview-avancehuerta': 'avance', 'pview-inocuidad': 'inocuidad', 'pview-aplicaciones': 'aplicaciones',
  'pview-indicadores': 'calculos', 'pview-operadores': 'perfiles', 'pview-mecanicos': 'perfiles', 'pview-conciliacion': 'calculos', 'pview-usuarios': 'perfiles',
  'view-inicio': 'app', 'view-form': 'app', 'view-diesel': 'combustible', 'view-movimientos': 'app', 'view-misreportes': 'app', 'view-avance': 'avance', 'view-solicitud': 'combustible', 'view-ejecutivo': 'app' };
AyudaLogica.TEMAS = TEMAS; AyudaLogica.FICHAS = FICHAS; AyudaLogica.TEMA_POR_VISTA = TEMA_POR_VISTA;

// ---------------------------------------------------------------- interfaz
if(typeof document === 'undefined') return;
var PAGINA = global.AYUDA_PAGINA || (/panel/i.test(location.pathname) ? 'panel' : 'app');
var esc = function(t){ return String(t === null || t === undefined ? '' : t).replace(/[&<>"']/g, function(c){ return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
var CSS = '.ay-btn-ayuda{position:fixed;top:10px;right:10px;z-index:9000;width:38px;height:38px;border-radius:50%;border:2px solid #d4a017;background:#1f5f3f;color:#fff;font:700 18px/1 sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.35)}' +
  '.ay-btn-ayuda:focus{outline:3px solid #ffd54f}.ay-btn-ayuda.ay-en-linea{position:static;margin-right:8px;vertical-align:middle}.ay-btn-ayuda.ay-en-header{position:absolute;top:8px;right:8px}' +
  'dialog.ay-dlg{width:min(980px,96vw);max-height:90vh;padding:0;border:0;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.5);color:#1c1e1f;background:#fff}' +
  'dialog.ay-dlg::backdrop{background:rgba(0,0,0,.55)}' +
  '.ay-cab{display:flex;gap:8px;align-items:center;padding:12px 16px;background:#1f5f3f;color:#fff}.ay-cab h2{margin:0;font:700 18px sans-serif;flex:1}' +
  '.ay-cab input{flex:1;max-width:340px;padding:7px 10px;border-radius:6px;border:0;font-size:14px}.ay-cab button{background:transparent;border:0;color:#fff;font-size:22px;cursor:pointer}' +
  '.ay-ctx{padding:6px 16px;background:#eef5ef;font:13px sans-serif;color:#1b3b26}' +
  '.ay-cuerpo{display:flex;min-height:420px;max-height:calc(90vh - 100px)}.ay-nav{width:230px;border-right:1px solid #ddd;overflow:auto;padding:6px 0;flex-shrink:0}' +
  '.ay-nav button{display:block;width:100%;text-align:left;padding:8px 14px;border:0;background:none;font:14px sans-serif;color:#1c1e1f;cursor:pointer}.ay-nav button[aria-current="true"]{background:#e3efe6;font-weight:700;border-left:4px solid #1f5f3f}' +
  '.ay-cont{flex:1;overflow:auto;padding:14px 20px;font:14px/1.5 sans-serif}.ay-cont h3{margin:0 0 4px;font-size:20px}.ay-cont .ay-intro{color:#555;margin:0 0 12px}.ay-cont h4{margin:16px 0 6px}' +
  '.ay-t{border-collapse:collapse;width:100%;min-width:0 !important;max-width:100%;margin:8px 0;font-size:13px}.ay-t th{background:#1f5f3f;color:#fff;text-align:left;padding:6px 8px}.ay-t td{border-bottom:1px solid #e3e3e3;padding:6px 8px;vertical-align:top}' +
  '.ay-pasos{display:grid;gap:8px;margin:8px 0}.ay-paso{display:flex;gap:10px;align-items:flex-start;background:#f6f8f6;border-radius:8px;padding:8px 10px}.ay-paso>b{background:#1f5f3f;color:#fff;border-radius:50%;min-width:26px;height:26px;display:flex;align-items:center;justify-content:center}' +
  '.ay-caja{border-left:5px solid #4a90d9;background:#eef4fb;padding:8px 12px;border-radius:6px;margin:10px 0}.ay-caja.clave{border-color:#d4a017;background:#fff8e1}.ay-caja.aviso{border-color:#e8871e;background:#fff3e6}' +
  '.ay-tarjetas{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px}.ay-tarjeta{border:1px solid #dfe7e1;border-radius:8px;padding:8px 10px}.ay-tarjeta p{margin:4px 0 0;font-size:13px}' +
  '.ay-formulas{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px}.ay-formula{border:1px solid #dfe7e1;border-radius:8px;padding:8px 10px}.ay-formula b{display:block}.ay-formula span{font-family:monospace;color:#1f5f3f}' +
  '.ay-ficha{border:2px solid #1f5f3f;border-radius:8px;padding:10px 14px;margin-bottom:14px;background:#f4faf5}.ay-ficha dt{font-weight:700;margin-top:6px}.ay-ficha dd{margin:0}' +
  '.ay-sec{margin-left:6px;width:22px;height:22px;border-radius:50%;border:1px solid #d4a017;background:#fff8e1;color:#7a5a00;font:700 12px/1 sans-serif;cursor:pointer;vertical-align:middle;padding:0}' +
  '.ay-sigue{border:1px solid #c8dccb;background:#f6faf6;border-radius:8px;padding:10px 12px;margin:0 0 12px;color:#1c1e1f;font:13px/1.4 sans-serif}.ay-sigue-cab{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}.ay-sigue-cab b{font-size:14px}' +
  '.ay-pasos-s{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:6px}.ay-ps{border:1px solid #dfe7e1;border-radius:6px;padding:6px 8px;background:#fff}.ay-ps.siguiente{border:2px solid #1f5f3f;background:#eaf5ec}.ay-ps.advertencia{border-color:#e8871e}.ay-ps.bloqueado{opacity:.6}' +
  '.ay-ps .ico{display:inline-block;width:18px;font-weight:700}.ay-ps.listo .ico{color:#2e7d32}.ay-ps.siguiente .ico{color:#1f5f3f}.ay-ps.advertencia .ico{color:#e8871e}.ay-ps p{margin:2px 0 4px}.ay-ps button{font-size:11px;padding:2px 8px;cursor:pointer}' +
  '.ay-resaltar{outline:3px solid #d4a017 !important;outline-offset:2px;transition:outline .3s}' +
  '@media (max-width:700px){.ay-cuerpo{flex-direction:column}.ay-nav{width:auto;max-height:140px;border-right:0;border-bottom:1px solid #ddd}.ay-btn-ayuda{top:6px;right:6px}}';
var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
var temasPagina = TEMAS.filter(function(t){ return t.paginas.indexOf(PAGINA) !== -1; });
var dlg, nav, cont, ctx, buscador, temaActual = null, fichaActual = null;
function crearDialogo(){
  dlg = document.createElement('dialog'); dlg.className = 'ay-dlg'; dlg.setAttribute('aria-label', 'Centro de ayuda');
  dlg.innerHTML = '<div class="ay-cab"><h2>Ayuda</h2><input type="search" placeholder="Buscar en la ayuda…" aria-label="Buscar en la ayuda"><button type="button" aria-label="Cerrar ayuda">✕</button></div>' +
    '<div class="ay-ctx" hidden></div><div class="ay-cuerpo"><nav class="ay-nav" aria-label="Temas de ayuda"></nav><div class="ay-cont" tabindex="0"></div></div>';
  document.body.appendChild(dlg);
  nav = dlg.querySelector('.ay-nav'); cont = dlg.querySelector('.ay-cont'); ctx = dlg.querySelector('.ay-ctx'); buscador = dlg.querySelector('input');
  dlg.querySelector('.ay-cab button').addEventListener('click', function(){ dlg.close(); });
  dlg.addEventListener('click', function(e){ if(e.target === dlg) dlg.close(); });
  buscador.addEventListener('input', function(){ pintarNav(); var l = buscarTemas(temasPagina, buscador.value); if(l.length && (!temaActual || l.indexOf(temaActual) === -1)){ fichaActual = null; mostrarTema(l[0].id); } });
}
function pintarNav(){
  var l = buscarTemas(temasPagina, buscador.value);
  nav.innerHTML = l.length ? l.map(function(t){ return '<button type="button" data-t="' + t.id + '"' + (temaActual && temaActual.id === t.id ? ' aria-current="true"' : '') + '>' + esc(t.titulo) + '</button>'; }).join('') : '<p style="padding:8px 14px;color:#777;">Sin resultados.</p>';
  nav.querySelectorAll('button').forEach(function(b){ b.addEventListener('click', function(){ fichaActual = null; mostrarTema(b.dataset.t); }); });
}
function mostrarTema(id){
  temaActual = temasPagina.find(function(t){ return t.id === id; }) || temasPagina[0];
  var f = fichaActual;
  cont.innerHTML = (f ? '<div class="ay-ficha"><b>¿Qué muestra “' + esc(f.titulo) + '”?</b><dl><dt>Qué muestra</dt><dd>' + esc(f.what) + '</dd><dt>De dónde vienen los datos</dt><dd>' + esc(f.source) + '</dd><dt>Qué revisar</dt><dd>' + esc(f.review) + '</dd></dl>' + (f.extra || '') + '</div>' : '') +
    '<h3>' + esc(temaActual.titulo) + '</h3><p class="ay-intro">' + esc(temaActual.intro) + '</p>' + temaActual.html;
  cont.scrollTop = 0;
  pintarNav();
}
function abrirAyuda(temaId, ficha, contexto){
  if(!dlg) crearDialogo();
  fichaActual = ficha || null;
  buscador.value = '';
  if(contexto){ ctx.hidden = false; ctx.textContent = 'Explicación relacionada con “' + contexto + '”. También puedes consultar cualquier otro tema.'; } else ctx.hidden = true;
  mostrarTema(temaId || temaDeVistaVisible() || 'como-funciona');
  if(!dlg.open){ if(dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); }
  cont.focus();
}
function temaDeVistaVisible(){
  var vistas = document.querySelectorAll('[id^="pview-"], [id^="view-"]');
  for(var i = 0; i < vistas.length; i++){ var v = vistas[i]; if(v.offsetParent !== null && TEMA_POR_VISTA[v.id]) return TEMA_POR_VISTA[v.id]; }
  return null;
}
// Botón "?" fijo.
var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'ay-btn-ayuda'; btn.textContent = '?'; btn.title = 'Ayuda'; btn.setAttribute('aria-label', 'Abrir la ayuda');
btn.addEventListener('click', function(){ var v = temaDeVistaVisible(); abrirAyuda(v, null, null); });
// En el Panel va junto a "Actualizar"; en la app, dentro del encabezado. Si no, fijo arriba a la derecha.
var junto = document.getElementById('btn-refresh'), cab = document.querySelector('body > header, header');
if(junto && junto.parentNode){ btn.classList.add('ay-en-linea'); junto.parentNode.insertBefore(btn, junto); }
else if(cab){ btn.classList.add('ay-en-header'); if(getComputedStyle(cab).position === 'static') cab.style.position = 'relative'; cab.appendChild(btn); }
else document.body.appendChild(btn);
// "¿Qué muestra esta sección?" en cada encabezado (también los que se pintan después).
var SELECTOR_TITULOS = PAGINA === 'panel'
  ? '.dz-resumen-header, .dz-entregas-header, .ini-sec h3, .ini-head h2, .ord-alertas-titulo, .ord-terminadas-titulo, .ay-titulo-seccion, [id^="pview-"] > h3'
  : '.mov-section-title, .ay-titulo-seccion';
function vistaDe(el){ var v = el.closest('[id^="pview-"], [id^="view-"]'); return v ? v.id : ''; }
function agregarBotonesSeccion(raiz){
  (raiz || document).querySelectorAll(SELECTOR_TITULOS).forEach(function(h){
    if(h.dataset.ayuda || h.closest('.maq-modal, dialog')) return;
    h.dataset.ayuda = '1';
    // El título es el texto propio del encabezado (sin los botones que traiga adentro).
    var titulo = Array.prototype.filter.call(h.childNodes, function(n){ return n.nodeType === 3; }).map(function(n){ return n.textContent; }).join(' ').replace(/\s+/g, ' ').trim() || (h.textContent || '').replace(/ⓘ/g, '').trim();
    if(!titulo) return;
    var b = document.createElement('button'); b.type = 'button'; b.className = 'ay-sec'; b.textContent = 'ⓘ';
    b.title = '¿Qué muestra esta sección?'; b.setAttribute('aria-label', '¿Qué muestra la sección ' + titulo + '?');
    b.addEventListener('click', function(e){
      e.stopPropagation();
      var sub = h.nextElementSibling && /subtext|sub\b/.test(h.nextElementSibling.className || '') ? h.nextElementSibling.textContent : '';
      var f = fichaDeSeccion(FICHAS, titulo, sub, TEMA_POR_VISTA[vistaDe(h)]);
      abrirAyuda(f.tema, f, titulo);
    });
    h.appendChild(b);
  });
}
agregarBotonesSeccion(document);
var pendiente = null;
new MutationObserver(function(){ if(pendiente) return; pendiente = setTimeout(function(){ pendiente = null; agregarBotonesSeccion(document); }, 400); }).observe(document.body, { childList: true, subtree: true });
// "¿Qué sigue?" (solo Panel): se vuelve a pintar cuando cambian los datos.
var ICONO = { listo: '✓', siguiente: '→', advertencia: '!', bloqueado: '•' };
function irA(selector){
  var el = null; String(selector || '').split(',').some(function(s){ el = document.querySelector(s.trim()); return el && el.offsetParent !== null; });
  if(!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if(el.tagName === 'BUTTON'){ el.focus(); }
  el.classList.add('ay-resaltar'); setTimeout(function(){ el.classList.remove('ay-resaltar'); }, 2500);
}
function pintarSigue(vistaId, pasosCalc, titulo){
  var vista = document.getElementById(vistaId); if(!vista) return;
  var caja = vista.querySelector(':scope > .ay-sigue');
  var firma = JSON.stringify(pasosCalc.map(function(p){ return [p.id, p.status, p.pendientes]; }));
  if(caja && caja.dataset.firma === firma) return;
  if(!caja){ caja = document.createElement('section'); caja.className = 'ay-sigue'; caja.setAttribute('aria-label', '¿Qué sigue? ' + titulo); vista.insertBefore(caja, vista.firstChild); }
  caja.dataset.firma = firma;
  var listos = pasosCalc.filter(function(p){ return p.status === 'listo'; }).length;
  caja.innerHTML = '<div class="ay-sigue-cab"><b>¿Qué sigue? · ' + esc(titulo) + '</b><span>' + listos + ' de ' + pasosCalc.length + ' listos</span></div><div class="ay-pasos-s">' + pasosCalc.map(function(p){
    return '<div class="ay-ps ' + p.status + '"><span class="ico" aria-hidden="true">' + ICONO[p.status] + '</span><b>' + esc(p.title) + '</b><p>' + esc(p.text) + '</p>' + (p.action && p.status !== 'listo' && p.status !== 'bloqueado' ? '<button type="button" data-sel="' + esc(p.action.selector) + '">' + esc(p.action.texto) + '</button>' : '') + '</div>';
  }).join('') + '</div>';
  caja.querySelectorAll('button[data-sel]').forEach(function(b){ b.addEventListener('click', function(){ irA(b.dataset.sel); }); });
}
function hoyMx(){ try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date()); } catch(e){ return new Date().toISOString().slice(0, 10); } }
function actualizarSigue(){
  try {
    if(PAGINA !== 'panel') return;
    // Las listas del Panel son variables globales (let/var) de la página.
    /* global ALL_RECORDS, APL, SOLD_LISTA, ALL_ENTREGAS, CARGADO */
    var vo = document.getElementById('pview-ordenes');
    if(vo && vo.offsetParent !== null && typeof ALL_RECORDS !== 'undefined' && ALL_RECORDS && ALL_RECORDS.length) pintarSigue('pview-ordenes', pasosOrdenes(ALL_RECORDS), 'Órdenes');
    var va = document.getElementById('pview-aplicaciones');
    if(va && va.offsetParent !== null && typeof APL !== 'undefined' && APL && APL.iniciado) pintarSigue('pview-aplicaciones', pasosAplicaciones(APL.lista || [], APL.productos || [], hoyMx()), 'Aplicaciones');
    var vd = document.getElementById('pview-diesel');
    if(vd && vd.offsetParent !== null && typeof SOLD_LISTA !== 'undefined') pintarSigue('pview-diesel', pasosDiesel(SOLD_LISTA || [], typeof ALL_ENTREGAS !== 'undefined' ? ALL_ENTREGAS || [] : []), 'Combustible');
  } catch(e){ /* la ayuda nunca debe romper la pantalla */ }
}
setInterval(actualizarSigue, 2500);
document.addEventListener('keydown', function(e){ if(e.key === 'F1'){ e.preventDefault(); btn.click(); } });
global.abrirAyuda = abrirAyuda;
})(typeof window !== 'undefined' ? window : globalThis);
