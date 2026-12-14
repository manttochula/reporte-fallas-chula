// Handlers equivalentes, uno a uno, a las funciones de Codigo.gs que el
// frontend llamaba con google.script.run.<funcion>(...). Cada función aquí
// recibe los mismos argumentos y regresa (o lanza) exactamente lo mismo que
// su contraparte en Apps Script, para que los 4 archivos HTML casi no
// tuvieran que cambiar.
require('dotenv').config();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const pool = require('./db');
const { siguienteFolio_, tieneAccesoModulo_, requiereClave_, tienePermisoPanel_ } = require('./helpers');
const { guardarArchivo_, guardarBuffer_, leerArchivoComoBuffer_ } = require('./storage');
const avisos = require('./avisos');
const exportarOc = require('./exportarOcContpaqi');
const ocProv = require('./ordenCompraProveedor');
const facComb = require('./facturasCombustible.js');
const {
  preguntarleAClaudeSobreImagen_,
  preguntarleAClaudeSobreImagenes_,
  preguntarleAClaudeTexto_,
  extraerJson_,
} = require('./ia');

const HISTORY_ACCESS_CODE = process.env.HISTORY_ACCESS_CODE || 'CHULA2026';
const TALLER_ACCESS_CODE = process.env.TALLER_ACCESS_CODE || 'Operacion';

// Las pestañas del Panel tal cual las conoce el usuario (mismos nombres
// que se guardan en usuarios.panel_permisos). Maquinaria y Catálogo
// comparten los mismos datos/acciones (ver getMaquinaria/guardarMaquinaria/
// eliminarMaquinaria) — por eso, para esas acciones, basta con tener
// permiso en CUALQUIERA de las dos. "combustible_automotriz" es aparte de
// "diesel": son pestañas y permisos independientes (autos vs. maquinaria
// agrícola) — ver combustible_automotriz en schema.sql. Mismo criterio para
// "servicios_automotrices" contra "mantenimiento" (Preventivos Agrícolas):
// mismo motor por debajo (mantenimiento_reglas/mantenimiento_servicios),
// pero pestañas y permisos independientes para poder dar uno sin el otro.
// "ordenes_soldadura"/"ordenes_automotriz"/"ordenes_llantas"/"ordenes_terceros"
// son permisos independientes de "ordenes" para los otros cuatro apartados
// de la pestaña Órdenes (Soldadura, Automotriz, Llantas y Ponches, y
// Reparaciones con terceros respectivamente) — "ordenes" sigue siendo el de
// Agrícola/principal, para no migrar a nadie. Un mismo usuario puede tener
// niveles distintos en cada uno (ej. visualizar en Soldadura pero capturar
// en Agrícola) — ver permisoDeSeccionOrden_/seccionDeFila_ más abajo, que
// traducen cada orden a cuál de los cinco le corresponde.
// "avance_huerta": pestaña nueva del Panel para ver el mapa de avance de
// cada huerta (ver sección "Avance de huerta" más abajo). 'capturar' en
// este permiso es, además, lo que se revisa (sin la clave compartida del
// Panel, ver requierePermisoAvanceHuerta_) para dejar calibrar el mapa
// desde el celular -- no cualquier operador puede recalibrar, solo a quien
// Carlos le dé este permiso.
// 'costo_refacciones' (nov-2026) no es pestaña: es el permiso para ver la columna
// "Costo refacciones" en Órdenes (lo ya registrado como gasto en Comercial).
const PESTANAS_PANEL = ['ordenes', 'ordenes_soldadura', 'ordenes_automotriz', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia', 'diesel', 'combustible_automotriz', 'movimientos', 'maquinaria', 'catalogo', 'mantenimiento', 'servicios_automotrices', 'refacciones', 'insumos', 'usuarios', 'avance_huerta', 'indicadores', 'seguros', 'verificaciones', 'costo_refacciones', 'gps', 'operadores'];

// Verifica primero la clave compartida del Panel (igual que antes, como
// primera barrera), y luego el permiso específico de ESE usuario para la(s)
// pestaña(s) dada(s), al nivel pedido ('visualizar' o 'capturar'). Lanza un
// error (mismo patrón que requiereClave_) si algo no cuadra.
async function requierePermisoPanel_(code, nombreUsuario, pestanas, nivelRequerido) {
  requiereClave_(code, TALLER_ACCESS_CODE);
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) throw new Error('No se identificó al usuario del Panel.');
  const [rows] = await pool.query(
    'SELECT panel_permisos FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombre]
  );
  if (rows.length === 0) throw new Error('Usuario no encontrado.');
  if (!tienePermisoPanel_(rows[0].panel_permisos, pestanas, nivelRequerido)) {
    throw new Error('Tu usuario no tiene permiso de ' + nivelRequerido + ' en esta sección del Panel.');
  }
}

// Variante de requierePermisoPanel_ SIN la clave compartida del Panel —
// para la calibración del mapa de Avance de huerta, que se hace desde el
// celular (Index.html), no desde el Panel de escritorio, y el celular no
// maneja ni manda esa clave compartida (mismo nivel de confianza que
// submitReporte: con haber iniciado sesión con su nombre ya basta). Aun
// así, calibrar SÍ exige tener el permiso 'avance_huerta' en 'capturar'
// configurado desde Usuarios — no cualquiera que reporta fallas puede
// recalibrar el mapa de todos.
async function requierePermisoAvanceHuerta_(nombreUsuario, nivelRequerido) {
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) throw new Error('No se identificó a la persona.');
  const [rows] = await pool.query(
    'SELECT panel_permisos FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombre]
  );
  if (rows.length === 0) throw new Error('Usuario no encontrado.');
  if (!tienePermisoPanel_(rows[0].panel_permisos, 'avance_huerta', nivelRequerido)) {
    throw new Error('Tu usuario no tiene permiso para calibrar el mapa de avance. Pide que te lo den desde el Panel (Usuarios).');
  }
}

// getReportesTaller/actualizarOrden las usan TANTO el Panel (pestaña
// Órdenes) COMO Taller.html (que es una app aparte, sin el sistema de
// permisos por pestaña del Panel — solo pide la clave compartida, igual
// que Movimientos; ver el comentario en schema.sql junto a panel_permisos).
// Cuando la llamada viene del Panel, PANEL_USUARIO siempre va como
// nombreUsuario y ese usuario tiene panel_permisos configurado, así que
// aplicamos el permiso por pestaña de siempre. Cuando viene de Taller (no
// manda nombreUsuario, o manda el nombre del mecánico solo para la
// bitácora de auditoría, pero ese nombre no tiene panel_permisos), basta
// con la clave compartida.
// "pestana" permite exigir el permiso de una sección específica de Órdenes
// ('ordenes', 'ordenes_soldadura' u 'ordenes_automotriz', o un arreglo con
// varias — ver permisoDeSeccionOrden_ más abajo); si no se manda, se
// comporta igual que antes (exige 'ordenes', Agrícola/principal).
async function requiereAccesoOrdenes_(code, nombreUsuario, nivelPanelRequerido, pestana) {
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) {
    requiereClave_(code, TALLER_ACCESS_CODE);
    return;
  }
  const [rows] = await pool.query(
    'SELECT panel_permisos FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombre]
  );
  const esUsuarioDePanel = rows.length > 0 && !!rows[0].panel_permisos;
  if (esUsuarioDePanel) {
    await requierePermisoPanel_(code, nombre, pestana || 'ordenes', nivelPanelRequerido);
  } else {
    requiereClave_(code, TALLER_ACCESS_CODE);
  }
}

// A qué permiso de Panel corresponde cada sección de la pestaña Órdenes.
// 'ordenes' sigue siendo el de Agrícola/principal (así nadie pierde acceso
// al agregarse los demás); cada una de las otras cuatro tiene el suyo,
// independiente.
function permisoDeSeccionOrden_(seccion) {
  if (seccion === 'soldadura') return 'ordenes_soldadura';
  if (seccion === 'automotriz') return 'ordenes_automotriz';
  if (seccion === 'llantas') return 'ordenes_llantas';
  if (seccion === 'terceros') return 'ordenes_terceros';
  if (seccion === 'agencia') return 'ordenes_agencia';
  return 'ordenes';
}

// Misma sección que seccionDeOrden_ del cliente (Panel.html) — a partir de
// una fila de la tabla reportes (columnas es_soldadura/es_automotriz/
// es_llantas/es_terceros). Orden de prioridad si por algún motivo más de
// una bandera estuviera activa a la vez: Soldadura > Automotriz > Llantas y
// Ponches > Reparaciones con terceros > Agrícola/principal. Las cinco
// secciones son mutuamente excluyentes en la práctica (el modal de
// crear/editar orden solo deja marcar una a la vez).
function seccionDeFila_(fila) {
  // Dic-2026: "Preventivos agencia" gana sobre las demás (un preventivo automotriz
  // que hace la agencia va en ese apartado, no en Automotriz).
  if (fila && Number(fila.es_agencia)) return 'agencia';
  if (fila && Number(fila.es_soldadura)) return 'soldadura';
  if (fila && Number(fila.es_automotriz)) return 'automotriz';
  if (fila && Number(fila.es_llantas)) return 'llantas';
  if (fila && Number(fila.es_terceros)) return 'terceros';
  return 'principal';
}

// Para acciones sobre una orden YA EXISTENTE identificada solo por su folio
// (ej. interpretar/guardar refacciones necesarias): busca a qué sección
// pertenece y exige el permiso de Panel de esa sección específica. Mismo
// mecanismo de siempre para Taller.html (requiereAccesoOrdenes_ ya resuelve
// ese caso sin distinguir sección). Lanza error si la orden no existe.
async function requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, nivelPanelRequerido) {
  const [rows] = await pool.query('SELECT es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (rows.length === 0) throw new Error('No se encontró la orden ' + orden + '.');
  await requiereAccesoOrdenes_(code, nombreUsuario, nivelPanelRequerido, permisoDeSeccionOrden_(seccionDeFila_(rows[0])));
}

// Restricción opcional, por usuario, de qué huertas puede ver/editar/crear
// en el Panel (columna usuarios.huertas_ordenes, ver db/schema.sql). Se
// llama "huertas_ordenes" por cómo empezó (solo para la pestaña Órdenes),
// pero ahora la misma lista se usa también para restringir Combustible
// Agrícola (cargas/entregas de diesel) y Preventivos Agrícolas (servicios
// por equipo) — una sola lista por usuario, no una distinta por pestaña.
// Regresa un arreglo de huertas (ya en mayúsculas/trim) si esa persona está
// restringida, o null si no lo está (ve/edita todas, el comportamiento de
// siempre). Se consulta por nombre, igual que panel_permisos — así que
// aplica tanto si la llamada viene del Panel como si por coincidencia
// alguien usa ese mismo nombre en Taller.
async function obtenerHuertasRestringidasUsuario_(nombreUsuario) {
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) return null;
  const [rows] = await pool.query(
    'SELECT huertas_ordenes FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombre]
  );
  if (!rows.length || !rows[0].huertas_ordenes) return null;
  try {
    const lista = JSON.parse(rows[0].huertas_ordenes);
    if (Array.isArray(lista) && lista.length > 0) {
      return lista.map((h) => (h || '').toString().trim().toUpperCase()).filter(Boolean);
    }
  } catch (err) {
    // JSON inválido en la columna: se trata igual que "sin restricción",
    // para no dejar a alguien bloqueado por un dato corrupto.
  }
  return null;
}

function huertaPermitida_(huertasRestringidas, huerta) {
  if (!huertasRestringidas) return true;
  const h = (huerta || '').toString().trim().toUpperCase();
  return huertasRestringidas.indexOf(h) !== -1;
}

// Deja constancia en la bitácora de auditoría de quién capturó, editó o
// eliminó una orden/carga de diesel/movimiento — sobrevive aunque el
// registro original se borre después. `detalle` es un texto libre breve
// (p.ej. "AF-307 — No arranca") para poder identificar el registro en la
// bitácora aunque ya no exista.
async function registrarAuditoria_(tabla, registro, accion, usuario, detalle) {
  try {
    await pool.query(
      'INSERT INTO auditoria (tabla, registro, accion, usuario, detalle) VALUES (?, ?, ?, ?, ?)',
      [tabla, String(registro), accion, (usuario || '').toString().trim() || 'Desconocido', detalle || null]
    );
  } catch (err) {
    // No dejamos que un problema al escribir la bitácora tumbe la acción
    // real (capturar/editar/eliminar) que el usuario sí necesita que pase.
    console.error('No se pudo registrar en la bitácora de auditoría:', err);
  }
}

// Columnas de `reportes` -> nombres de campo que ya espera el frontend
// (idénticos a los encabezados que usaba la hoja de Google Sheets).
// LEFT JOIN con mantenimiento_ordenes/mantenimiento_reglas: le dice al
// frontend (Taller) si esta orden viene de una regla de Mantenimiento
// preventivo (ReglaMantenimientoId), con qué lectura se generó
// (LecturaGeneracion) y con qué lectura se cerró la última vez
// (LecturaCierre), y de qué tipo es la regla (TipoPeriodicidadRegla:
// 'horas' | 'kilometros' | 'tiempo') para saber si tiene sentido pedir
// un horómetro/kilometraje al cerrarla. Todas las columnas de `reportes`
// se califican con el nombre de la tabla porque, una vez con los JOIN,
// varias columnas (orden, codigo_unidad, id...) existen en más de una
// tabla.
const REPORTE_SELECT = `
  SELECT
    reportes.orden                       AS Orden,
    reportes.codigo_unidad                AS CodigoUnidad,
    reportes.unidad                       AS Unidad,
    reportes.huerta                       AS Huerta,
    reportes.descripcion                  AS Descripcion,
    reportes.nombre                       AS Nombre,
    reportes.fecha                        AS Fecha,
    reportes.foto_url                     AS FotoURL,
    reportes.descripcion_audio_url        AS DescripcionAudioURL,
    reportes.trabajo_realizado            AS TrabajoRealizado,
    reportes.trabajo_realizado_audio_url  AS TrabajoRealizadoAudioURL,
    reportes.fecha_atencion                AS FechaAtencion,
    reportes.fecha_salida                  AS FechaSalida,
    reportes.refaccionamiento               AS Refaccionamiento,
    reportes.atendio_por                    AS AtendioPor,
    reportes.evidencia_url                   AS EvidenciaURL,
    reportes.visto_bueno                      AS VistoBueno,
    reportes.comentario_reportante              AS ComentarioReportante,
    reportes.modificado_por                       AS ModificadoPor,
    reportes.modificado_en                         AS ModificadoEn,
    reportes.observaciones_staff                    AS ObservacionesStaff,
    reportes.dias_atencion                           AS DiasAtencion,
    reportes.es_soldadura                             AS EsSoldadura,
    reportes.es_automotriz                             AS EsAutomotriz,
    reportes.es_llantas                                 AS EsLlantas,
    reportes.es_terceros                                 AS EsTerceros,
    reportes.es_agencia                                  AS EsAgencia,
    reportes.costo_reparacion                             AS CostoReparacion,
    reportes.en_proceso_sin_fecha                       AS EnProcesoSinFecha,
    reportes.semana_en_proceso                          AS SemanaEnProceso,
    reportes.reporte_claro                              AS ReporteClaro,
    reportes.reporte_claro_por                          AS ReporteClaroPor,
    reportes.terminada_en                               AS TerminadaEn,
    reportes.terminada_por                              AS TerminadaPor,
    reportes.lectura_terminada                          AS LecturaTerminada,
    reportes.regresada_motivo                           AS RegresadaMotivo,
    reportes.regresada_por                              AS RegresadaPor,
    reportes.regresada_en                               AS RegresadaEn,
    reportes.confirmada_por                             AS ConfirmadaPor,
    reportes.confirmada_en                              AS ConfirmadaEn,
    (SELECT COUNT(*) FROM reportes_refacciones_necesarias rrn WHERE rrn.orden = reportes.orden) AS RefaccionesNecesariasCount,
    (SELECT GROUP_CONCAT(CONCAT(rf.id, '|', rf.url) ORDER BY rf.id SEPARATOR ',') FROM reportes_fotos rf WHERE rf.orden = reportes.orden) AS FotosExtraTexto,
    (SELECT COUNT(*) FROM reportes_refacciones_necesarias rrn WHERE rrn.orden = reportes.orden AND rrn.entregado = 1) AS RefaccionesEntregadasCount,
    mo.regla_id                          AS ReglaMantenimientoId,
    mo.lectura_generacion                AS LecturaGeneracion,
    mo.lectura_cierre                    AS LecturaCierre,
    mr.tipo_periodicidad                 AS TipoPeriodicidadRegla,
    m.departamento                       AS Departamento,
    m.operador_asignado                  AS OperadorAsignado,
    m.admite_terceros                    AS AdmiteTerceros
  FROM reportes
  LEFT JOIN mantenimiento_ordenes mo ON mo.orden = reportes.orden
  LEFT JOIN mantenimiento_reglas mr ON mr.id = mo.regla_id
  LEFT JOIN maquinaria m ON m.codigo_unidad = reportes.codigo_unidad
`;

// LEFT JOIN (no INNER) a propósito: una carga de diesel vieja puede seguir
// apuntando a un codigo_unidad que ya se borró del Catálogo — con LEFT JOIN
// esa carga se sigue listando igual (solo con Departamento vacío), en vez
// de desaparecer de la lista.
// Empresa/Proveedor de una carga agrícola NO se capturan por carga (a
// diferencia de Combustible Automotriz) — se derivan de la Huerta que trae
// esa carga (d.huerta, texto libre histórico) contra el catálogo de Huertas
// y su Empresa/Proveedor asignados (huertas.empresa_id/proveedor_id, ver
// getHuertasCatalogo). Es un LEFT JOIN por nombre a propósito: si la huerta
// ya no existe en el catálogo, o no tiene Empresa/Proveedor asignado, la
// carga se sigue listando igual, solo con Empresa/Proveedor vacíos.
const DIESEL_SELECT = `
  SELECT
    d.id                AS Id,
    d.folio             AS Folio,
    d.codigo_unidad     AS CodigoUnidad,
    d.unidad            AS Unidad,
    d.huerta            AS Huerta,
    d.litros            AS Litros,
    d.lectura           AS Lectura,
    d.nombre            AS Nombre,
    d.operador          AS Operador,
    d.fecha             AS Fecha,
    d.codigo_implemento AS CodigoImplemento,
    d.implemento        AS Implemento,
    d.modificado_por    AS ModificadoPor,
    d.modificado_en     AS ModificadoEn,
    d.eliminado         AS Eliminado,
    d.eliminado_por     AS EliminadoPor,
    d.eliminado_en      AS EliminadoEn,
    m.departamento      AS Departamento,
    eh.nombre           AS Empresa,
    ph.nombre           AS Proveedor
  FROM diesel d
  LEFT JOIN maquinaria m ON m.codigo_unidad = d.codigo_unidad
  LEFT JOIN huertas h ON h.nombre = d.huerta
  LEFT JOIN empresas eh ON eh.id = h.empresa_id
  LEFT JOIN proveedores_combustible ph ON ph.id = h.proveedor_id
`;

// Mismo patrón que DIESEL_SELECT (LEFT JOIN a propósito, por si el vehículo
// ya se borró del Catálogo) pero para Combustible Automotriz: sin
// implemento, con precio_litro y total (que sí trae impreso el ticket).
const CA_SELECT = `
  SELECT
    c.id             AS Id,
    c.folio          AS Folio,
    c.codigo_unidad  AS CodigoUnidad,
    c.unidad         AS Unidad,
    c.litros         AS Litros,
    c.precio_litro   AS PrecioLitro,
    c.total          AS Total,
    c.lectura        AS Lectura,
    c.tipo_combustible AS TipoCombustible,
    c.empresa        AS Empresa,
    c.proveedor      AS Proveedor,
    c.nombre         AS Nombre,
    c.fecha          AS Fecha,
    c.modificado_por AS ModificadoPor,
    c.modificado_en  AS ModificadoEn,
    c.eliminado      AS Eliminado,
    c.eliminado_por  AS EliminadoPor,
    c.eliminado_en   AS EliminadoEn,
    m.departamento   AS Departamento
  FROM combustible_automotriz c
  LEFT JOIN maquinaria m ON m.codigo_unidad = c.codigo_unidad
`;

const MOVIMIENTO_SELECT = `
  SELECT
    id                  AS Id,
    folio               AS Folio,
    codigo_unidad       AS CodigoUnidad,
    unidad              AS Unidad,
    huerta_origen       AS HuertaOrigen,
    huerta_destino      AS HuertaDestino,
    usuario_salida      AS UsuarioSalida,
    fecha_salida        AS FechaSalida,
    comentario_salida   AS ComentarioSalida,
    odometro_salida     AS OdometroSalida,
    usuario_llegada     AS UsuarioLlegada,
    fecha_llegada       AS FechaLlegada,
    comentario_llegada  AS ComentarioLlegada,
    odometro_llegada    AS OdometroLlegada,
    estado              AS Estado,
    foto_salida_url     AS FotoSalidaURL,
    foto_llegada_url    AS FotoLlegadaURL,
    modificado_por      AS ModificadoPor,
    modificado_en       AS ModificadoEn
  FROM movimientos_maquinaria
`;

function isoOrNull(v) {
  if (v === null || v === undefined) return '';
  return v instanceof Date ? v.toISOString() : v;
}

// Convierte el valor de un <input type="datetime-local"> (ej. "2026-09-10T14:30")
// al formato que espera una columna DATETIME de MySQL ("2026-09-10 14:30:00").
function normalizarFechaLocal_(v) {
  if (!v) return null;
  let s = String(v).trim().replace('T', ' ');
  if (!s) return null;
  if (s.length === 16) s += ':00'; // "YYYY-MM-DD HH:MM" -> agrega segundos
  return s;
}

// Para columnas DATE (sin hora, como solicitud_cotizacion_respuesta_items.fecha_entrega):
// usa los getters LOCALES del Date (no getUTC*/toISOString), porque mysql2
// arma el objeto Date a medianoche en la hora local del proceso — si en vez
// de esto se usara toISOString(), en cualquier servidor que no esté en UTC
// (como una computadora en México) la fecha se recorrería un día para atrás.
function fechaSoloOrNull(v) {
  if (!v) return null;
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  return String(v).slice(0, 10);
}

// Calcula, a partir del precio unitario que cargó el proveedor, el precio ya
// con su descuento aplicado y el precio total (con IVA sobre ese precio ya
// descontado). El descuento (%) es UNO SOLO por respuesta/cotización
// completa; el IVA (%) sí lo captura el proveedor pieza por pieza. Si el
// precio todavía no se cargó (null), no hay nada que calcular.
function calcularPreciosCotizados(precioCotizado, descuentoPct, ivaPct) {
  if (precioCotizado === null || precioCotizado === undefined) {
    return { PrecioConDescuento: null, PrecioTotal: null };
  }
  const desc = (descuentoPct === null || descuentoPct === undefined) ? 0 : Number(descuentoPct);
  const iva = (ivaPct === null || ivaPct === undefined) ? 0 : Number(ivaPct);
  const precioConDescuento = Number(precioCotizado) * (1 - desc / 100);
  const precioTotal = precioConDescuento * (1 + iva / 100);
  return {
    // Sin descuento se respeta el precio tal cual (hasta 4 decimales, nov-2026:
    // al corregir el importe total se guarda un precio exacto como 90.9922).
    PrecioConDescuento: desc ? Math.round(precioConDescuento * 100) / 100 : Math.round(precioConDescuento * 10000) / 10000,
    PrecioTotal: Math.round(precioTotal * 100) / 100,
  };
}

function normalizaFilas(rows) {
  return rows.map((row) => {
    const obj = {};
    Object.keys(row).forEach((k) => {
      obj[k] = isoOrNull(row[k]);
    });
    return obj;
  });
}

// ---------------------------------------------------------------
// Reportes de falla
// ---------------------------------------------------------------

// Clasificación automática de la sección de Órdenes para un reporte NUEVO
// capturado desde el celular (Index.html, submitReporte abajo). Reemplaza
// las antiguas casillas manuales "Es trabajo de Soldadura"/"Es trabajo
// Automotriz" del formulario de Reportar -- ahora el servidor decide solo,
// sin pedirle nada extra a quien reporta ("automático y silencioso", como
// lo pidió Carlos). No aplica a crearOrdenPanel (el Panel sigue dejando
// elegir la sección a mano, eso no cambia).
//
// Orden de prioridad (cada paso solo se evalúa si el anterior no aplicó):
//   1) Reparaciones con terceros: SIEMPRE que el equipo esté habilitado en
//      el Catálogo ("Admite reparación con terceros"), sin importar la
//      descripción ni el tipo de unidad -- "siempre que el equipo sea
//      elegible", tal cual lo pidió Carlos. Por encima incluso de
//      Soldadura/Automotriz/Llantas.
//   2) Soldadura: si la descripción menciona palabras relacionadas (ver
//      PALABRAS_SOLDADURA_ abajo).
//   3) Automotriz: si el "Tipo de unidad" del equipo (Catálogo) tiene
//      categoría "automotriz" (columna tipos_unidad.categoria, asignada a
//      mano por Carlos en Catálogo → Tipos de unidad).
//   4) Llantas y Ponches: si la descripción menciona palabras relacionadas
//      (ver PALABRAS_LLANTAS_ abajo).
//   5) Agrícola/principal: si ninguna de las anteriores aplicó -- incluye
//      equipos sin tipo de unidad capturado, o con un tipo de unidad que
//      todavía no tiene categoría asignada en el Catálogo (nunca se quedan
//      sin poder reportar, solo caen en la sección de siempre).
// Mismo orden relativo que ya usaba seccionDeFila_ para Soldadura/
// Automotriz/Llantas/principal -- lo único nuevo es que Terceros ahora va
// primero en vez de entre Llantas y principal, por ser "siempre que el
// equipo sea elegible" en vez de depender de la descripción.
// Además de las palabras genéricas, se incluyen nombres de partes/fallas
// del tractor que casi siempre implican una reparación de soldadura aunque
// la descripción no diga "soldar" explícitamente (según Carlos): "tirón"
// (incluye "tirones"), "tercer punto" (del enganche de 3 puntos), y
// "abocard..." (abocardado/abocardada/se abocardó/etc. -- cuando un
// barreno o perno queda ovalado/agrandado, típicamente se repara soldando
// y volviendo a barrenar).
const PALABRAS_SOLDADURA_ = [
  'soldar', 'soldadura', 'soldado', 'soldada', 'soldador',
  'tiron', 'tercer punto', 'abocard',
];
const PALABRAS_LLANTAS_ = [
  'llanta', 'llantas', 'ponche', 'ponchada', 'ponchado', 'ponchadura',
  'rin', 'rines', 'neumatico', 'neumaticos', 'camara de aire', 'birlo', 'birlos',
];

function normalizarTextoBusqueda_(s) {
  return (s || '')
    .toString()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function descripcionContienePalabra_(descripcion, listaPalabras) {
  const texto = normalizarTextoBusqueda_(descripcion);
  if (!texto) return false;
  return listaPalabras.some((p) => texto.indexOf(normalizarTextoBusqueda_(p)) !== -1);
}

// Busca la categoría ('agricola'/'automotriz') del tipo de unidad de un
// equipo, comparando por nombre contra el catálogo "Tipos de unidad" (no
// hay llave foránea entre maquinaria.tipo_unidad y tipos_unidad -- es texto
// libre que debería coincidir con un nombre del catálogo, igual que ya
// pasa con el desplegable "Tipo de unidad" del modal de Catálogo). Regresa
// null si el equipo no tiene tipo de unidad, o si ese tipo de unidad no
// está en el catálogo, o si está pero sin categoría asignada todavía.
async function categoriaTipoUnidad_(tipoUnidadTexto) {
  const texto = (tipoUnidadTexto || '').toString().trim();
  if (!texto) return null;
  const [rows] = await pool.query(
    'SELECT categoria FROM tipos_unidad WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [texto]
  );
  return rows.length > 0 ? (rows[0].categoria || null) : null;
}

async function clasificarReporteAutomatico_(codigoUnidad, descripcion) {
  const codigo = (codigoUnidad || '').toString().trim();
  let tipoUnidad = '';
  let admiteTerceros = false;
  if (codigo) {
    const [rows] = await pool.query(
      'SELECT tipo_unidad, admite_terceros FROM maquinaria WHERE codigo_unidad = ?',
      [codigo]
    );
    if (rows.length > 0) {
      tipoUnidad = rows[0].tipo_unidad || '';
      admiteTerceros = !!Number(rows[0].admite_terceros);
    }
  }

  if (admiteTerceros) {
    return { esSoldadura: 0, esAutomotriz: 0, esLlantas: 0, esTerceros: 1 };
  }
  if (descripcionContienePalabra_(descripcion, PALABRAS_SOLDADURA_)) {
    return { esSoldadura: 1, esAutomotriz: 0, esLlantas: 0, esTerceros: 0 };
  }
  const categoria = await categoriaTipoUnidad_(tipoUnidad);
  if (categoria === 'automotriz') {
    return { esSoldadura: 0, esAutomotriz: 1, esLlantas: 0, esTerceros: 0 };
  }
  if (descripcionContienePalabra_(descripcion, PALABRAS_LLANTAS_)) {
    return { esSoldadura: 0, esAutomotriz: 0, esLlantas: 1, esTerceros: 0 };
  }
  return { esSoldadura: 0, esAutomotriz: 0, esLlantas: 0, esTerceros: 0 };
}

// ---------------------------------------------------------------
// Varias fotos por orden (oct-2026, Carlos: "que se puedan adjuntar varias
// imágenes en la orden y poder visualizarlas"). La foto/video principal
// sigue en reportes.foto_url; las demás (solo imágenes) en reportes_fotos.
// Se pueden mandar al reportar (Index.html) y agregar después desde el
// Panel (Ver orden) o Taller. El catálogo de partes las muestra junto a la
// propuesta de la IA, y la IA también las ve.
// ---------------------------------------------------------------
const MAX_FOTOS_EXTRA_ORDEN_ = 8;

async function guardarFotosExtraOrden_(orden, fotos, origen, subidoPor) {
  const lista = (Array.isArray(fotos) ? fotos : []).filter((f) => typeof f === 'string' && /^data:image\//.test(f));
  if (!lista.length) return [];
  const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM reportes_fotos WHERE orden = ?', [orden]);
  const caben = Math.max(0, MAX_FOTOS_EXTRA_ORDEN_ - Number(c.n));
  const guardadas = [];
  for (const f of lista.slice(0, caben)) {
    const url = await guardarArchivo_(f);
    const [r] = await pool.query(
      'INSERT INTO reportes_fotos (orden, url, origen, subido_por) VALUES (?, ?, ?, ?)',
      [orden, url, (origen || '').slice(0, 20) || null, (subidoPor || '').toString().trim().slice(0, 255) || null]
    );
    guardadas.push({ id: r.insertId, url });
  }
  return guardadas;
}

async function fotosDeOrden_(orden) {
  const [rows] = await pool.query('SELECT id, url FROM reportes_fotos WHERE orden = ? ORDER BY id', [orden]);
  return rows.map((r) => ({ id: r.id, url: r.url }));
}

async function agregarFotosOrden(code, nombreUsuario, orden, fotos) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'capturar');
  const lista = (Array.isArray(fotos) ? fotos : []).filter((f) => typeof f === 'string' && /^data:image\//.test(f));
  if (!lista.length) return { success: false, error: 'No se recibió ninguna foto.' };
  const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM reportes_fotos WHERE orden = ?', [orden]);
  if (Number(c.n) >= MAX_FOTOS_EXTRA_ORDEN_) return { success: false, error: 'Esta orden ya tiene el máximo de ' + MAX_FOTOS_EXTRA_ORDEN_ + ' fotos adicionales. Quita alguna para agregar otra.' };
  const guardadas = await guardarFotosExtraOrden_(orden, lista, 'panel', nombreUsuario);
  await agregarObservacionOrden_(orden, (nombreUsuario || 'Alguien') + ' agregó ' + guardadas.length + (guardadas.length === 1 ? ' foto.' : ' fotos.'));
  const omitidas = lista.length - guardadas.length;
  return { success: true, agregadas: guardadas.length, omitidas, fotos: await fotosDeOrden_(orden) };
}

async function eliminarFotoOrden(code, nombreUsuario, id) {
  const [rows] = await pool.query('SELECT id, orden FROM reportes_fotos WHERE id = ?', [Number(id) || 0]);
  if (!rows.length) return { success: false, error: 'No se encontró esa foto.' };
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, rows[0].orden, 'capturar');
  await pool.query('DELETE FROM reportes_fotos WHERE id = ?', [rows[0].id]);
  await agregarObservacionOrden_(rows[0].orden, (nombreUsuario || 'Alguien') + ' quitó una foto.');
  return { success: true, fotos: await fotosDeOrden_(rows[0].orden) };
}

// Fotos de una orden como data URL (para mandárselas a la IA). Solo imágenes.
async function fotosOrdenComoDataUrl_(orden, maximo) {
  const [rep] = await pool.query('SELECT foto_url FROM reportes WHERE orden = ?', [orden]);
  const urls = [];
  if (rep.length && rep[0].foto_url && !/^(VID|AUD):/.test(rep[0].foto_url)) urls.push(rep[0].foto_url);
  (await fotosDeOrden_(orden)).forEach((f) => urls.push(f.url));
  const salida = [];
  for (const u of urls.slice(0, maximo || 4)) {
    try {
      const buf = await leerArchivoComoBuffer_(u);
      if (!buf || buf.length > 4 * 1024 * 1024) continue;
      const ext = (u.split('.').pop() || '').toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      salida.push('data:' + mime + ';base64,' + buf.toString('base64'));
    } catch (e) { /* una foto que no se pudo leer no detiene la propuesta */ }
  }
  return salida;
}

// Dic-2026 (Carlos: "el mismo equipo tiene AF-026 y el otro AF026"): el celular
// traía su propia lista de nombres (vieja); el nombre se toma del Catálogo
// (Maquinaria) por el código. Si el código no está, se queda el que mandó.
async function nombreUnidadCatalogo_(codigo, nombreMandado) {
  const c = (codigo || '').toString().trim();
  if (c) {
    const [[m]] = await pool.query('SELECT unidad FROM maquinaria WHERE codigo_unidad = ?', [c]);
    if (m && m.unidad && String(m.unidad).trim()) return String(m.unidad).trim();
  }
  return (nombreMandado || '').toString();
}
// Lista de equipos para el celular (reemplaza la que trae guardada adentro).
async function getUnidadesApp() {
  const [rows] = await pool.query("SELECT codigo_unidad, unidad FROM maquinaria WHERE baja_fecha IS NULL AND unidad IS NOT NULL AND TRIM(unidad) <> '' ORDER BY unidad");
  return rows.map((r) => ({ v: String(r.codigo_unidad), l: String(r.unidad).trim() }));
}

async function submitReporte(data) {
  data = data || {};
  try {
    data.unidadLabel = await nombreUnidadCatalogo_(data.unidad, data.unidadLabel);
    let fotoUrl = '';
    if (data.foto) fotoUrl = await guardarArchivo_(data.foto);
    let descripcionAudioUrl = '';
    if (data.descripcionAudio) descripcionAudioUrl = await guardarArchivo_(data.descripcionAudio);

    const orden = await siguienteFolio_(pool, 'orden', 'OF', 5);
    const clasificacion = await clasificarReporteAutomatico_(data.unidad, data.descripcion);
    await pool.query(
      `INSERT INTO reportes
        (orden, codigo_unidad, unidad, huerta, descripcion, nombre, fecha, foto_url, descripcion_audio_url, es_soldadura, es_automotriz, es_llantas, es_terceros)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?)`,
      [orden, data.unidad || '', data.unidadLabel || '', data.huerta || '', data.descripcion || '', data.nombre || '', fotoUrl || null, descripcionAudioUrl || null, clasificacion.esSoldadura, clasificacion.esAutomotriz, clasificacion.esLlantas, clasificacion.esTerceros]
    );
    // Más fotos de la falla (oct-2026): además de la foto/video principal.
    const fotosExtra = await guardarFotosExtraOrden_(orden, data.fotosExtra, 'reporte', data.nombre);

    return { success: true, orden, fotoUrl, descripcionAudioUrl, fotosExtra };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Reparaciones con terceros solo se puede marcar si el equipo está dado de
// alta en el Catálogo con "Admite reparación con terceros" activo — el
// cliente ya oculta/deshabilita esa casilla cuando no aplica, pero el
// servidor siempre la vuelve a validar (mismo criterio de "no confiar solo
// en el cliente" que el resto del sistema).
async function equipoAdmiteTerceros_(codigoUnidad) {
  const codigo = (codigoUnidad || '').toString().trim();
  if (!codigo) return false;
  const [rows] = await pool.query('SELECT admite_terceros FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
  return rows.length > 0 && !!Number(rows[0].admite_terceros);
}

// Staff: crea una orden directamente desde el Panel (pestaña Órdenes →
// "Nueva orden"), sin pasar por el formulario "Reportar" del celular. A
// diferencia de submitReporte, aquí la foto es opcional (el Panel es de
// escritorio, no siempre hay una foto a la mano) y la fecha del reporte la
// elige quien la captura en vez de tomarse siempre como "ahora".
// Dic-2026: en un preventivo de agencia, además de las refacciones, la agencia
// cobra mano de obra y kilometraje. Van como dos "piezas" más de la orden
// (conceptos del catálogo de Refacciones, sin folio comercial), para que se
// pidan en la misma cotización, se autoricen y salgan en la OC de gastos.
const CONCEPTOS_AGENCIA_ = [{ noParte: 'MO-AGENCIA', descripcion: 'MANO DE OBRA (AGENCIA)' }, { noParte: 'KM-AGENCIA', descripcion: 'KILOMETRAJE (AGENCIA)' }];
async function idsConceptosAgencia_() {
  const ids = [];
  for (const c of CONCEPTOS_AGENCIA_) {
    let [[r]] = await pool.query('SELECT id FROM refacciones WHERE no_parte = ? ORDER BY id LIMIT 1', [c.noParte]);
    if (!r) {
      const codigo = await siguienteFolio_(pool, 'refaccion', 'REF', 5);
      const [ins] = await pool.query('INSERT INTO refacciones (no_parte, descripcion, codigo) VALUES (?, ?, ?)', [c.noParte, c.descripcion, codigo]);
      r = { id: ins.insertId };
    }
    ids.push(r.id);
  }
  return ids;
}
async function agregarConceptosAgencia_(orden, capturadoPor) {
  const ids = await idsConceptosAgencia_();
  const [ya] = await pool.query('SELECT refaccion_id FROM reportes_refacciones_necesarias WHERE orden = ? AND refaccion_id IN (?)', [orden, ids]);
  const faltan = ids.filter((id) => !ya.some((y) => y.refaccion_id === id));
  if (faltan.length) await pool.query('INSERT INTO reportes_refacciones_necesarias (orden, refaccion_id, texto_libre, cantidad, origen, capturado_por) VALUES ?',
    [faltan.map((id) => [orden, id, null, 1, 'agencia', (capturadoPor || '').toString().trim() || null])]);
}

async function crearOrdenPanel(code, nombreUsuario, data) {
  data = data || {};
  // El permiso depende de a qué sección va la orden nueva (la elige quien
  // la captura con las casillas "Es trabajo de Soldadura"/"Es trabajo
  // Automotriz"/"Llantas y Ponches"/"Reparaciones con terceros" del modal)
  // -- no siempre es 'ordenes' (Agrícola/principal).
  const seccionNueva = seccionDeFila_({
    es_soldadura: data.esSoldadura ? 1 : 0,
    es_automotriz: data.esAutomotriz ? 1 : 0,
    es_llantas: data.esLlantas ? 1 : 0,
    es_terceros: data.esTerceros ? 1 : 0,
    es_agencia: data.esAgencia ? 1 : 0,
  });
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionNueva), 'capturar');
  try {
    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const huerta = (data.huerta || '').toString().trim();
    const descripcion = (data.descripcion || '').toString().trim();
    const nombre = (data.nombre || '').toString().trim();
    const fecha = normalizarFechaLocal_(data.fecha);
    const esSoldadura = data.esSoldadura ? 1 : 0;
    const esAutomotriz = data.esAutomotriz ? 1 : 0;
    const esLlantas = data.esLlantas ? 1 : 0;
    const esTerceros = data.esTerceros ? 1 : 0;
    const esAgencia = data.esAgencia ? 1 : 0;

    if (!codigoUnidad || !unidadLabel) return { success: false, error: 'Selecciona la unidad.' };
    if (!huerta) return { success: false, error: 'Selecciona la huerta.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a crear órdenes en la huerta ' + huerta + '.' };
    }
    if (!descripcion) return { success: false, error: 'Escribe la descripción.' };
    if (!nombre) return { success: false, error: 'Escribe quién reportó.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha del reporte.' };
    if (esTerceros && !(await equipoAdmiteTerceros_(codigoUnidad))) {
      return { success: false, error: 'Este equipo no está habilitado en el Catálogo para "Reparaciones con terceros".' };
    }

    let fotoUrl = '';
    if (data.foto) fotoUrl = await guardarArchivo_(data.foto);

    const orden = await siguienteFolio_(pool, 'orden', 'OF', 5);
    await pool.query(
      `INSERT INTO reportes
        (orden, codigo_unidad, unidad, huerta, descripcion, nombre, fecha, foto_url, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orden, codigoUnidad, unidadLabel, huerta, descripcion, nombre, fecha, fotoUrl || null, esSoldadura, esAutomotriz, esLlantas, esTerceros, esAgencia]
    );
    if (esAgencia) await agregarConceptosAgencia_(orden, nombre);

    await registrarAuditoria_('reportes', orden, 'crear', nombreUsuario, unidadLabel + ' — ' + descripcion);

    return { success: true, orden };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function getReportes(code) {
  requiereClave_(code, HISTORY_ACCESS_CODE);
  const [rows] = await pool.query(REPORTE_SELECT + ' WHERE reportes.es_almacen = 0 ORDER BY reportes.id DESC');
  return normalizaFilas(rows);
}

async function getReportesTaller(code, nombreUsuario) {
  // Basta con tener 'visualizar' en CUALQUIERA de las cinco secciones para
  // poder entrar a la pestaña -- de cuáles en concreto sí puede ver, se
  // encarga el filtro de abajo (seccionesPermitidas).
  await requiereAccesoOrdenes_(code, nombreUsuario, 'visualizar', ['ordenes', 'ordenes_soldadura', 'ordenes_automotriz', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia']);

  // A un usuario de Panel (con panel_permisos propio) solo se le regresan
  // las secciones de Órdenes que sí puede ver -- así nunca le llega al
  // cliente una fila de una sección que no debería ver, sin tener que
  // repetir ese filtro en cada lugar que usa ALL_RECORDS (alertas, letrero
  // de pendientes, exportaciones, etc.). Taller.html (sin nombreUsuario, o
  // con un nombre sin fila propia de panel_permisos) sigue viendo las cinco,
  // igual que siempre -- Taller.html no distingue secciones.
  const nombre = (nombreUsuario || '').toString().trim();
  let seccionesPermitidas = null;
  let veCosto = false;
  if (nombre) {
    const [filaUsuario] = await pool.query(
      'SELECT panel_permisos, modulos FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
      [nombre]
    );
    // Dic-2026 (Carlos): el soldador (módulo Soldadura, sin Panel) solo ve las órdenes de soldadura.
    if (filaUsuario.length > 0 && !filaUsuario[0].panel_permisos && tieneAccesoModulo_(filaUsuario[0].modulos, 'soldadura')) {
      seccionesPermitidas = ['soldadura'];
    }
    if (filaUsuario.length > 0 && filaUsuario[0].panel_permisos) {
      veCosto = tienePermisoPanel_(filaUsuario[0].panel_permisos, 'costo_refacciones', 'visualizar');
      seccionesPermitidas = ['principal', 'soldadura', 'automotriz', 'llantas', 'terceros', 'agencia'].filter((seccion) =>
        tienePermisoPanel_(filaUsuario[0].panel_permisos, permisoDeSeccionOrden_(seccion), 'visualizar')
      );
    }
  }

  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const condiciones = ['reportes.es_almacen = 0']; // Dic-2026: las "órdenes de almacén" (compras sin orden) no son órdenes de trabajo
  const params = [];
  if (huertasRestringidas) {
    condiciones.push('UPPER(TRIM(reportes.huerta)) IN (?)');
    params.push(huertasRestringidas);
  }
  if (seccionesPermitidas) {
    // Mismo orden de prioridad que seccionDeFila_: Soldadura > Automotriz >
    // Llantas y Ponches > Reparaciones con terceros > Agrícola/principal.
    const porSeccion = [];
    if (seccionesPermitidas.includes('principal')) porSeccion.push('(reportes.es_soldadura = 0 AND reportes.es_automotriz = 0 AND reportes.es_llantas = 0 AND reportes.es_terceros = 0 AND reportes.es_agencia = 0)');
    if (seccionesPermitidas.includes('soldadura')) porSeccion.push('(reportes.es_soldadura = 1 AND reportes.es_agencia = 0)');
    if (seccionesPermitidas.includes('automotriz')) porSeccion.push('(reportes.es_automotriz = 1 AND reportes.es_soldadura = 0 AND reportes.es_agencia = 0)');
    if (seccionesPermitidas.includes('llantas')) porSeccion.push('(reportes.es_llantas = 1 AND reportes.es_soldadura = 0 AND reportes.es_automotriz = 0 AND reportes.es_agencia = 0)');
    if (seccionesPermitidas.includes('terceros')) porSeccion.push('(reportes.es_terceros = 1 AND reportes.es_soldadura = 0 AND reportes.es_automotriz = 0 AND reportes.es_llantas = 0 AND reportes.es_agencia = 0)');
    if (seccionesPermitidas.includes('agencia')) porSeccion.push('reportes.es_agencia = 1');
    // requiereAccesoOrdenes_ ya garantizó arriba al menos una sección
    // visible, así que porSeccion nunca queda vacío aquí.
    condiciones.push('(' + porSeccion.join(' OR ') + ')');
  }
  const where = condiciones.length ? ' WHERE ' + condiciones.join(' AND ') : '';
  const [rows] = await pool.query(REPORTE_SELECT + where + ' ORDER BY reportes.id DESC', params);
  const filas = normalizaFilas(rows);
  await agregarTiemposAFilas_(filas);
  // Costo de refacciones (nov-2026): solo a quien tiene el permiso; nunca sale del servidor si no.
  if (veCosto) {
    const costos = await costoRefaccionesPorOrden_();
    filas.forEach((f) => { const c = costos[f.Orden]; f.CostoRefacciones = c ? c.total : null; f.CostoRefaccionesDetalle = c ? c.detalle : ''; });
  }
  return filas;
}

// Costo de refacciones por orden = total de las facturas de sus OC al proveedor que YA
// quedaron registradas como GASTOS EN PESOS en Comercial (gasto_estado = 'convertido').
async function costoRefaccionesPorOrden_() {
  const [rows] = await pool.query(
    `SELECT o.orden, o.serie, o.folio, o.factura_serie, o.factura_folio, COALESCE(o.factura_total, o.total) AS total, p.nombre AS proveedor
       FROM ordenes_compra o LEFT JOIN proveedores p ON p.id = o.proveedor_id
      WHERE o.gasto_estado = 'convertido' AND o.estado <> 'cancelada' AND o.orden IS NOT NULL
      ORDER BY o.orden, o.id`);
  const res = {};
  for (const r of rows) {
    const c = res[r.orden] || (res[r.orden] = { total: 0, detalle: [] });
    const t = Number(r.total) || 0;
    c.total = Math.round((c.total + t) * 100) / 100;
    const fac = ((r.factura_serie || '') + ' ' + (r.factura_folio || '')).trim();
    c.detalle.push('Gasto ' + (fac || (r.serie + ' ' + r.folio)) + ' · ' + (r.proveedor || '') + ' · $' + t.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  }
  // Dic-2026: lo que se le cargó del almacén (compras sin orden, primero en entrar).
  const [cons] = await pool.query(
    `SELECT c.orden, c.cantidad, c.precio_unitario, c.iva_pct, ref.descripcion
       FROM stock_consumos c LEFT JOIN refacciones ref ON ref.id = c.refaccion_id ORDER BY c.orden, c.id`);
  for (const r of cons) {
    const c = res[r.orden] || (res[r.orden] = { total: 0, detalle: [] });
    const t = costoConsumo_(r);
    c.total = Math.round((c.total + t) * 100) / 100;
    c.detalle.push('Almacén: ' + Number(r.cantidad) + ' ' + (r.descripcion || '') + ' · $' + t.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  }
  Object.values(res).forEach((c) => { c.detalle = c.detalle.join('\n'); });
  return res;
}

// ============================================================
// Compras para almacén sin orden (dic-2026, Carlos: "a DIMASUR y SAMEI les
// compramos aceite: cotizarlo sin una orden y conforme se vaya registrando que
// se ocupó, cargar el costo a cada orden").
// - La cotización se liga a una "orden de almacén" (ALM-00001, es_almacen = 1,
//   cerrada, no sale en Órdenes) para reusar OC al proveedor, CONTPAQi, factura
//   y conversión tal cual.
// - Cada pieza AUTORIZADA de esas cotizaciones es un "lote" (cantidad × precio).
// - Cuando almacén marca "entregada" esa pieza en una orden, se le carga a la
//   orden con primero en entrar (stock_consumos). Si la orden tiene su propia
//   cotización autorizada de esa pieza, no se toma del almacén.
// ============================================================
function costoConsumo_(r) {
  return Math.round(Number(r.cantidad) * Number(r.precio_unitario) * (1 + Number(r.iva_pct || 0) / 100) * 100) / 100;
}
async function lotesAlmacen_(refaccionIds) {
  const filtro = Array.isArray(refaccionIds) ? (refaccionIds.length ? ' AND sci.refaccion_id IN (?)' : ' AND 1 = 0') : '';
  const [rows] = await pool.query(
    `SELECT ri.id AS loteId, sci.refaccion_id AS refaccionId, sci.cantidad, ri.precio_cotizado AS precio, r.descuento_pct AS descuentoPct, ri.iva_pct AS ivaPct,
            s.creado_en AS fecha, s.folio, s.orden AS ordenAlmacen, p.nombre AS proveedor,
            COALESCE((SELECT SUM(c.cantidad) FROM stock_consumos c WHERE c.lote_id = ri.id), 0) AS consumido
       FROM solicitud_cotizacion_respuesta_items ri
       JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
       JOIN reportes rep ON rep.orden = s.orden AND rep.es_almacen = 1
       LEFT JOIN proveedores p ON p.id = s.proveedor_id
      WHERE ri.autorizado = 1 AND s.estado <> 'cancelada'${filtro}
      ORDER BY s.creado_en, ri.id`, filtro && refaccionIds.length ? [refaccionIds] : []);
  return rows.map((x) => {
    const precio = calcularPreciosCotizados(x.precio === null ? null : Number(x.precio), x.descuentoPct, null).PrecioConDescuento;
    const cantidad = Number(x.cantidad) || 0, consumido = Number(x.consumido) || 0;
    return { loteId: x.loteId, refaccionId: x.refaccionId, cantidad, consumido, queda: Math.round((cantidad - consumido) * 1000) / 1000, precio: precio === null ? 0 : Number(precio),
      ivaPct: x.ivaPct === null ? null : Number(x.ivaPct), fecha: isoOrNull(x.fecha), folio: x.folio || '', ordenAlmacen: x.ordenAlmacen, proveedor: x.proveedor || '' };
  });
}
// Ajusta lo cargado del almacén a una orden según sus piezas ENTREGADAS.
async function sincronizarConsumosOrden_(orden, usuario) {
  if (!orden) return { cambios: [] };
  const [[rep]] = await pool.query('SELECT es_almacen FROM reportes WHERE orden = ?', [orden]);
  if (!rep || Number(rep.es_almacen)) return { cambios: [] };
  const [ent] = await pool.query(
    'SELECT refaccion_id, SUM(cantidad) AS cant FROM reportes_refacciones_necesarias WHERE orden = ? AND entregado = 1 AND refaccion_id IS NOT NULL GROUP BY refaccion_id', [orden]);
  const [act] = await pool.query('SELECT refaccion_id, SUM(cantidad) AS cant FROM stock_consumos WHERE orden = ? GROUP BY refaccion_id', [orden]);
  const ids = Array.from(new Set(ent.map((e) => e.refaccion_id).concat(act.map((a) => a.refaccion_id))));
  if (!ids.length) return { cambios: [] };
  const lotes = await lotesAlmacen_(ids);
  const conLotes = new Set(lotes.map((l) => l.refaccionId));
  // Piezas que la orden compró por su cuenta (cotización propia autorizada): no se toman del almacén.
  const [propias] = await pool.query(
    `SELECT DISTINCT sci.refaccion_id FROM solicitud_cotizacion_respuesta_items ri
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
      WHERE ri.autorizado = 1 AND s.estado <> 'cancelada' AND s.orden = ?`, [orden]);
  const propiasSet = new Set(propias.map((x) => x.refaccion_id));
  const [refs] = await pool.query('SELECT id, descripcion FROM refacciones WHERE id IN (?)', [ids]);
  const nombre = (id) => ((refs.find((r) => r.id === id) || {}).descripcion || 'pieza');
  const cambios = [];
  for (const id of ids) {
    const deseado = conLotes.has(id) && !propiasSet.has(id) ? Number((ent.find((e) => e.refaccion_id === id) || {}).cant || 0) : 0;
    let actual = Number((act.find((a) => a.refaccion_id === id) || {}).cant || 0);
    if (Math.abs(deseado - actual) < 0.0005) continue;
    if (deseado > actual) {
      let falta = Math.round((deseado - actual) * 1000) / 1000;
      let costo = 0; const usados = [];
      for (const l of lotes.filter((x) => x.refaccionId === id && x.queda > 0)) {
        if (falta <= 0) break;
        const toma = Math.min(falta, l.queda);
        await pool.query('INSERT INTO stock_consumos (lote_id, orden, refaccion_id, cantidad, precio_unitario, iva_pct, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [l.loteId, orden, id, toma, l.precio, l.ivaPct, (usuario || '').toString().slice(0, 255) || null]);
        l.queda = Math.round((l.queda - toma) * 1000) / 1000; falta = Math.round((falta - toma) * 1000) / 1000;
        costo += costoConsumo_({ cantidad: toma, precio_unitario: l.precio, iva_pct: l.ivaPct }); usados.push(l.folio + ' ' + l.proveedor);
      }
      const cargado = Math.round((deseado - actual - falta) * 1000) / 1000;
      if (cargado > 0) cambios.push('Se cargó del almacén ' + cargado + ' ' + nombre(id) + ' ($' + costo.toFixed(2) + ', ' + Array.from(new Set(usados)).join(', ') + ').');
      if (falta > 0) cambios.push('No alcanzó la existencia del almacén para ' + falta + ' ' + nombre(id) + ': esa parte no tiene costo cargado.');
    } else {
      let sobra = Math.round((actual - deseado) * 1000) / 1000;
      const [cs] = await pool.query('SELECT id, cantidad FROM stock_consumos WHERE orden = ? AND refaccion_id = ? ORDER BY id DESC', [orden, id]);
      for (const c of cs) {
        if (sobra <= 0) break;
        const q = Number(c.cantidad);
        if (q <= sobra + 0.0005) { await pool.query('DELETE FROM stock_consumos WHERE id = ?', [c.id]); sobra = Math.round((sobra - q) * 1000) / 1000; }
        else { await pool.query('UPDATE stock_consumos SET cantidad = ? WHERE id = ?', [Math.round((q - sobra) * 1000) / 1000, c.id]); sobra = 0; }
      }
      cambios.push('Se regresó al almacén ' + Math.round((actual - deseado) * 1000) / 1000 + ' ' + nombre(id) + ' (ya no está entregada).');
    }
  }
  for (const c of cambios) await agregarObservacionOrden_(orden, c);
  return { cambios };
}
async function crearOrdenAlmacen_(empresaId, usuario, descripcion) {
  const orden = await siguienteFolio_(pool, 'orden_almacen', 'ALM', 5);
  await pool.query(
    `INSERT INTO reportes (orden, codigo_unidad, unidad, huerta, descripcion, nombre, fecha, fecha_salida, es_almacen, almacen_empresa_id)
     VALUES (?, '', 'ALMACÉN', 'ALMACEN', ?, ?, NOW(), NOW(), 1, ?)`,
    [orden, (descripcion || 'Compra para almacén').slice(0, 1000), (usuario || 'Panel').toString().slice(0, 255), empresaId]);
  return orden;
}
// Segmento de una unidad: el del equipo (Catálogo de maquinaria) o, si no tiene, el de la
// cuenta contable de su tipo de unidad para su empresa.
async function segmentosDeUnidades_(codigos) {
  const lista = Array.from(new Set((codigos || []).filter(Boolean)));
  if (!lista.length) return {};
  const [r] = await pool.query(
    `SELECT m.codigo_unidad, m.segmento AS ms, cc.segmento AS cs FROM maquinaria m
       LEFT JOIN tipos_unidad t ON LOWER(TRIM(t.nombre)) = LOWER(TRIM(m.tipo_unidad))
       LEFT JOIN cuentas_contables cc ON cc.id = ${sqlCuentaTipoEmpresa_('t', 'm')}
      WHERE m.codigo_unidad IN (?)`, [lista]);
  const out = {};
  r.forEach((x) => { out[x.codigo_unidad] = String(x.ms || x.cs || '').trim(); });
  return out;
}
// Dic-2026: reparte la cantidad de una compra nueva de almacén por el segmento de las
// unidades a las que se cargó lo comprado antes (lo que no se ha "arrastrado" todavía).
// Regresa [{ cantidad, segmento }] (lo que sobra va al final, sin segmento) y los ids de consumos.
async function repartoSegmentosAlmacen_(refaccionId, cantidad) {
  const [cons] = await pool.query(
    `SELECT c.id, c.cantidad, rp.codigo_unidad FROM stock_consumos c LEFT JOIN reportes rp ON rp.orden = c.orden
      WHERE c.refaccion_id = ? AND c.arrastrado_en IS NULL ORDER BY c.id`, [Number(refaccionId)]);
  if (!cons.length) return { partes: [{ cantidad, segmento: '' }], consumos: [] };
  const seg = await segmentosDeUnidades_(cons.map((c) => c.codigo_unidad));
  const porSeg = new Map();
  cons.forEach((c) => { const k = seg[c.codigo_unidad] || ''; porSeg.set(k, (porSeg.get(k) || 0) + Number(c.cantidad)); });
  const conSeg = Array.from(porSeg.entries()).filter(([k]) => k).sort((a, b) => b[1] - a[1]);
  const partes = [];
  let queda = Number(cantidad);
  for (const [k, q] of conSeg) {
    if (queda <= 0) break;
    const toma = Math.round(Math.min(q, queda) * 1000) / 1000;
    partes.push({ cantidad: toma, segmento: k.slice(0, 20) });
    queda = Math.round((queda - toma) * 1000) / 1000;
  }
  if (queda > 0) partes.push({ cantidad: queda, segmento: '' });
  return { partes, consumos: cons.map((c) => c.id) };
}
// Panel: existencias de las compras de almacén, con mínimo y avisos.
async function getExistenciasAlmacen(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const lotes = await lotesAlmacen_(null);
  const ids = Array.from(new Set(lotes.map((l) => l.refaccionId)));
  const [emps] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  const empresas = emps.map((e) => ({ id: e.id, nombre: (e.nombre || '').split(',')[0] }));
  if (!ids.length) return { success: true, productos: [], empresas };
  const [refs] = await pool.query('SELECT id, codigo, no_parte, descripcion, folio_comercial, stock_minimo FROM refacciones WHERE id IN (?)', [ids]);
  const [cons] = await pool.query(
    `SELECT c.refaccion_id, c.orden, c.cantidad, c.precio_unitario, c.iva_pct, c.creado_en, c.arrastrado_en, rep.unidad, rep.codigo_unidad
       FROM stock_consumos c LEFT JOIN reportes rep ON rep.orden = c.orden WHERE c.refaccion_id IN (?) ORDER BY c.id DESC`, [ids]);
  const segU = await segmentosDeUnidades_(cons.map((c) => c.codigo_unidad));
  const productos = refs.map((r) => {
    const ls = lotes.filter((l) => l.refaccionId === r.id);
    const comprado = ls.reduce((a, l) => a + l.cantidad, 0), consumido = ls.reduce((a, l) => a + l.consumido, 0);
    const queda = Math.round((comprado - consumido) * 1000) / 1000;
    const minimo = r.stock_minimo === null ? null : Number(r.stock_minimo);
    return { refaccionId: r.id, codigo: r.codigo || '', noParte: r.no_parte || '', descripcion: r.descripcion || '', folioComercial: r.folio_comercial || '',
      comprado: Math.round(comprado * 1000) / 1000, consumido: Math.round(consumido * 1000) / 1000, queda, minimo, bajo: minimo !== null && queda <= minimo,
      lotes: ls.map((l) => ({ folio: l.folio, proveedor: l.proveedor, fecha: l.fecha, cantidad: l.cantidad, consumido: l.consumido, queda: l.queda, precio: l.precio, ivaPct: l.ivaPct })).reverse(),
      consumos: cons.filter((c) => c.refaccion_id === r.id).slice(0, 30).map((c) => ({ orden: c.orden, unidad: c.unidad || '', cantidad: Number(c.cantidad), costo: costoConsumo_(c), fecha: isoOrNull(c.creado_en),
        segmento: segU[c.codigo_unidad] || '', arrastradoEn: c.arrastrado_en || '' })),
      // Lo que va en la siguiente compra, por segmento (consumos todavía no arrastrados).
      siguienteReparto: (() => { const m = {}; cons.filter((c) => c.refaccion_id === r.id && !c.arrastrado_en).forEach((c) => { const k = segU[c.codigo_unidad] || 'sin segmento'; m[k] = Math.round(((m[k] || 0) + Number(c.cantidad)) * 1000) / 1000; }); return m; })() };
  }).sort((a, b) => (b.bajo - a.bajo) || a.descripcion.localeCompare(b.descripcion, 'es'));
  return { success: true, productos, empresas };
}
async function guardarStockMinimo(code, nombreUsuario, refaccionId, minimo) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const m = minimo === '' || minimo === null || minimo === undefined ? null : Number(minimo);
  if (m !== null && !(m >= 0)) return { success: false, error: 'El mínimo debe ser un número de 0 o más.' };
  const [u] = await pool.query('UPDATE refacciones SET stock_minimo = ? WHERE id = ?', [m, Number(refaccionId) || 0]);
  if (!u.affectedRows) return { success: false, error: 'No se encontró la refacción.' };
  await registrarAuditoria_('refacciones', String(refaccionId), 'stock_minimo', nombreUsuario, m === null ? 'sin mínimo' : 'mínimo ' + m);
  return { success: true };
}

// ============================================================
// Tiempo de reparación (nov-2026, Carlos): "obtener el dato de cuánto
// tiempo en promedio hacen por cada orden... un botón de inicio de
// reparación y una vez que se acabe... trabajo finalizado u otro que diga
// queda pendiente... antes de que se den por completadas... un aviso...
// para que lo confirme el jefe de taller desde el Panel".
// - Cada mecánico su reloj (ordenes_tiempos); "Queda pendiente" pausa y el
//   tiempo de la orden es la suma de los ratos trabajados.
// - "Trabajo finalizado" deja la orden POR CONFIRMAR (terminada_en); la
//   Fecha de salida la pone la confirmación del jefe de taller en el Panel.
// - momentoMs: la hora del celular al tocar el botón (se pudo tocar sin
//   señal y enviarse después). No se aceptan horas futuras ni de hace más
//   de 30 días.
// ============================================================
const TIEMPO_MAX_ATRASO_MS = 30 * 86400000;
function momentoReparacion_(momentoMs) {
  const ahora = Date.now();
  const m = Number(momentoMs);
  if (!Number.isFinite(m) || m <= 0) return new Date(ahora);
  if (m > ahora) return new Date(ahora);
  if (ahora - m > TIEMPO_MAX_ATRASO_MS) return null;
  return new Date(m);
}

// Agrega a cada fila de Órdenes sus ratos de trabajo y el tiempo trabajado.
async function agregarTiemposAFilas_(filas) {
  if (!filas.length) return filas;
  const [ts] = await pool.query(
    'SELECT id, orden, mecanico, inicio, fin, cierre, nota FROM ordenes_tiempos WHERE orden IN (?) ORDER BY inicio, id',
    [filas.map((f) => f.Orden)]);
  const porOrden = {};
  ts.forEach((t) => { (porOrden[t.orden] = porOrden[t.orden] || []).push(t); });
  const ahora = Date.now();
  filas.forEach((f) => {
    const lista = porOrden[f.Orden] || [];
    f.Tiempos = lista.map((t) => ({ id: t.id, mecanico: t.mecanico, inicio: isoOrNull(t.inicio), fin: isoOrNull(t.fin), cierre: t.cierre || null, nota: t.nota || '' }));
    f.SegundosTrabajados = Math.round(lista.reduce((s, t) => s + Math.max(0, ((t.fin ? new Date(t.fin).getTime() : ahora) - new Date(t.inicio).getTime()) / 1000), 0));
  });
  return filas;
}

async function ordenParaReparacion_(code, nombreUsuario, orden) {
  const [rows] = await pool.query(
    'SELECT orden, huerta, unidad, descripcion, fecha_salida, terminada_en, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (!rows.length) throw new Error('No se encontró la orden ' + orden);
  await requiereAccesoOrdenes_(code, nombreUsuario, 'capturar', permisoDeSeccionOrden_(seccionDeFila_(rows[0])));
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) throw new Error('Tu usuario no tiene acceso a esta orden.');
  return rows[0];
}

async function iniciarReparacion(code, nombreUsuario, orden, momentoMs) {
  const mecanico = (nombreUsuario || '').toString().trim();
  if (!mecanico) return { success: false, error: 'Falta quién inicia la reparación.' };
  const o = await ordenParaReparacion_(code, mecanico, orden);
  if (o.fecha_salida) return { success: false, error: 'Esta orden ya está cerrada.' };
  if (o.terminada_en) return { success: false, error: 'Esta orden ya se marcó como terminada; está esperando que el jefe de taller la confirme.' };
  const momento = momentoReparacion_(momentoMs);
  if (!momento) return { success: false, error: 'La hora de inicio es de hace más de 30 días.' };
  const [abierta] = await pool.query('SELECT id FROM ordenes_tiempos WHERE orden = ? AND LOWER(TRIM(mecanico)) = LOWER(?) AND fin IS NULL', [orden, mecanico]);
  if (abierta.length) return { success: true, yaIniciada: true };
  // Un mecánico trabaja una orden a la vez: si tenía otra abierta, queda en pausa.
  const [otras] = await pool.query('SELECT id, orden, inicio FROM ordenes_tiempos WHERE LOWER(TRIM(mecanico)) = LOWER(?) AND fin IS NULL', [mecanico]);
  for (const t of otras) {
    const fin = new Date(Math.max(new Date(t.inicio).getTime(), momento.getTime()));
    await pool.query("UPDATE ordenes_tiempos SET fin = ?, cierre = 'pendiente', nota = ? WHERE id = ?", [fin, 'Se pausó sola al iniciar ' + orden, t.id]);
  }
  await pool.query('INSERT INTO ordenes_tiempos (orden, mecanico, inicio) VALUES (?, ?, ?)', [orden, mecanico, momento]);
  await registrarAuditoria_('reportes', orden, 'inicia_reparacion', mecanico, o.unidad || '');
  return { success: true, pausadas: otras.map((t) => t.orden) };
}

async function pausarReparacion(code, nombreUsuario, orden, momentoMs, nota) {
  const mecanico = (nombreUsuario || '').toString().trim();
  if (!mecanico) return { success: false, error: 'Falta quién pausa la reparación.' };
  await ordenParaReparacion_(code, mecanico, orden);
  const momento = momentoReparacion_(momentoMs);
  if (!momento) return { success: false, error: 'La hora es de hace más de 30 días.' };
  const [abiertas] = await pool.query('SELECT id, inicio FROM ordenes_tiempos WHERE orden = ? AND LOWER(TRIM(mecanico)) = LOWER(?) AND fin IS NULL', [orden, mecanico]);
  if (!abiertas.length) return { success: true, sinAbierta: true };
  const texto = (nota || '').toString().trim().slice(0, 500) || null;
  for (const t of abiertas) {
    const fin = new Date(Math.max(new Date(t.inicio).getTime(), momento.getTime()));
    await pool.query("UPDATE ordenes_tiempos SET fin = ?, cierre = 'pendiente', nota = ? WHERE id = ?", [fin, texto, t.id]);
  }
  await registrarAuditoria_('reportes', orden, 'pausa_reparacion', mecanico, texto || '');
  return { success: true };
}

// campos: { TrabajoRealizado (obligatorio), LecturaServicio, evidenciaFoto }
async function finalizarReparacion(code, nombreUsuario, orden, momentoMs, campos) {
  const mecanico = (nombreUsuario || '').toString().trim();
  if (!mecanico) return { success: false, error: 'Falta quién finaliza la reparación.' };
  const o = await ordenParaReparacion_(code, mecanico, orden);
  if (o.fecha_salida) return { success: false, error: 'Esta orden ya está cerrada.' };
  if (o.terminada_en) return { success: true, yaTerminada: true };
  campos = campos || {};
  const trabajo = (campos.TrabajoRealizado || '').toString().trim();
  if (!trabajo) return { success: false, error: 'Escribe qué se hizo antes de dar "Trabajo finalizado".' };
  const momento = momentoReparacion_(momentoMs);
  if (!momento) return { success: false, error: 'La hora es de hace más de 30 días.' };
  const [ts] = await pool.query('SELECT id, inicio, fin FROM ordenes_tiempos WHERE orden = ?', [orden]);
  if (!ts.length) return { success: false, error: 'Primero da "Iniciar reparación".' };
  for (const t of ts.filter((x) => !x.fin)) {
    const fin = new Date(Math.max(new Date(t.inicio).getTime(), momento.getTime()));
    await pool.query("UPDATE ordenes_tiempos SET fin = ?, cierre = 'finalizado' WHERE id = ?", [fin, t.id]);
  }
  // Trabajo realizado y evidencia como siempre (sin Fecha de salida: esa la pone la confirmación).
  const guardado = await actualizarOrden(code, mecanico, orden, Object.assign({ TrabajoRealizado: trabajo }, campos.evidenciaFoto ? { evidenciaFoto: campos.evidenciaFoto } : {}));
  if (!guardado || !guardado.success) return guardado;
  const lectura = campos.LecturaServicio === '' || campos.LecturaServicio === undefined || campos.LecturaServicio === null ? null : Number(campos.LecturaServicio);
  await pool.query(
    'UPDATE reportes SET terminada_en = ?, terminada_por = ?, lectura_terminada = ?, regresada_motivo = NULL, regresada_por = NULL, regresada_en = NULL WHERE orden = ?',
    [momento, mecanico, Number.isFinite(lectura) ? lectura : null, orden]);
  await registrarAuditoria_('reportes', orden, 'termina_reparacion', mecanico, trabajo.slice(0, 200));
  return { success: true, evidenciaUrl: guardado.evidenciaUrl || '' };
}

// Panel (jefe de taller): confirma la orden terminada -> Fecha de salida =
// el día en que se finalizó, Atendió = los mecánicos que trabajaron.
async function confirmarOrdenTerminada(code, nombreUsuario, orden) {
  const [rows] = await pool.query('SELECT terminada_en, terminada_por, lectura_terminada, fecha_salida, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (!rows.length) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionDeFila_(rows[0])), 'capturar');
  const r = rows[0];
  if (r.fecha_salida) return { success: false, error: 'Esta orden ya estaba cerrada.' };
  if (!r.terminada_en) return { success: false, error: 'El mecánico todavía no ha dado "Trabajo finalizado".' };
  const [mecs] = await pool.query('SELECT mecanico FROM ordenes_tiempos WHERE orden = ? GROUP BY mecanico ORDER BY MIN(inicio)', [orden]);
  const atendio = mecs.length ? mecs.map((m) => m.mecanico).join(', ') : (r.terminada_por || '');
  const campos = { FechaSalida: fechaMx_(new Date(r.terminada_en)), AtendioPor: atendio.slice(0, 255) };
  if (r.lectura_terminada !== null && r.lectura_terminada !== undefined) campos.LecturaServicio = Number(r.lectura_terminada);
  const res = await actualizarOrden(code, nombreUsuario, orden, campos);
  if (!res || !res.success) return res;
  await pool.query('UPDATE reportes SET confirmada_por = ?, confirmada_en = NOW() WHERE orden = ?', [(nombreUsuario || '').toString().slice(0, 255), orden]);
  await registrarAuditoria_('reportes', orden, 'confirma_terminada', nombreUsuario, 'Salida ' + campos.FechaSalida + ' · ' + atendio);
  return { success: true, fechaSalida: campos.FechaSalida, atendioPor: campos.AtendioPor };
}

// Panel: no está de acuerdo -> regresa a En proceso con el motivo (el mecánico lo ve en Taller).
async function regresarOrdenTerminada(code, nombreUsuario, orden, motivo) {
  const [rows] = await pool.query('SELECT terminada_en, fecha_salida, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (!rows.length) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionDeFila_(rows[0])), 'capturar');
  const texto = (motivo || '').toString().trim().slice(0, 500);
  if (!texto) return { success: false, error: 'Escribe por qué la regresas.' };
  if (rows[0].fecha_salida) return { success: false, error: 'Esta orden ya está cerrada.' };
  if (!rows[0].terminada_en) return { success: false, error: 'Esta orden no está esperando confirmación.' };
  await pool.query('UPDATE reportes SET terminada_en = NULL, terminada_por = NULL, regresada_motivo = ?, regresada_por = ?, regresada_en = NOW() WHERE orden = ?',
    [texto, (nombreUsuario || '').toString().slice(0, 255), orden]);
  await registrarAuditoria_('reportes', orden, 'regresa_terminada', nombreUsuario, texto);
  return { success: true };
}

async function actualizarOrden(code, nombreUsuario, orden, campos) {
  // El permiso depende de a qué sección pertenece ESTA orden (Agrícola,
  // Soldadura o Automotriz) -- se busca antes de entrar al try para que un
  // error de permiso se propague igual que antes (no se devuelva como
  // {success:false}).
  const [filaSeccion] = await pool.query('SELECT es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (filaSeccion.length === 0) throw new Error('No se encontró la orden ' + orden);
  await requiereAccesoOrdenes_(code, nombreUsuario, 'capturar', permisoDeSeccionOrden_(seccionDeFila_(filaSeccion[0])));
  campos = campos || {};
  try {
    const [existe] = await pool.query('SELECT id, unidad, descripcion, huerta, fecha_atencion FROM reportes WHERE orden = ?', [orden]);
    if (existe.length === 0) throw new Error('No se encontró la orden ' + orden);
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, existe[0].huerta)) {
      throw new Error('Tu usuario no tiene acceso a esta orden (huerta ' + (existe[0].huerta || 'sin huerta') + ').');
    }

    const sets = [];
    const values = [];
    const mapaCampos = {
      FechaAtencion: 'fecha_atencion',
      FechaSalida: 'fecha_salida',
      Refaccionamiento: 'refaccionamiento',
      AtendioPor: 'atendio_por',
      TrabajoRealizado: 'trabajo_realizado',
    };
    Object.keys(mapaCampos).forEach((campo) => {
      if (Object.prototype.hasOwnProperty.call(campos, campo)) {
        sets.push(mapaCampos[campo] + ' = ?');
        values.push(campos[campo] === '' ? null : campos[campo]);
      }
    });

    // En cuanto se asigna una Fecha de atención de verdad (desde cualquiera
    // de los flujos que llaman a actualizarOrden: fila de la tabla de
    // Órdenes o letrero de avisos), la orden deja de estar "en proceso sin
    // fecha" — ver marcarOrdenEnProceso más abajo.
    if (Object.prototype.hasOwnProperty.call(campos, 'FechaAtencion') && campos.FechaAtencion) {
      sets.push('en_proceso_sin_fecha = 0');
    }

    let evidenciaUrl = '';
    if (campos.evidenciaFoto) {
      evidenciaUrl = await guardarArchivo_(campos.evidenciaFoto);
      sets.push('evidencia_url = ?');
      values.push(evidenciaUrl);
    }

    // Foto/video ORIGINAL del reportante (foto_url) — capturado o corregido
    // por Taller/Panel directamente desde el modal de la orden, no solo por
    // quien reportó la falla desde su formulario.
    let fotoUrl = '';
    if (campos.fotoOriginal) {
      fotoUrl = await guardarArchivo_(campos.fotoOriginal);
      sets.push('foto_url = ?');
      values.push(fotoUrl);
    }

    let trabajoAudioUrl = '';
    if (campos.trabajoRealizadoAudio) {
      trabajoAudioUrl = await guardarArchivo_(campos.trabajoRealizadoAudio);
      sets.push('trabajo_realizado_audio_url = ?');
      values.push(trabajoAudioUrl);
    }

    if (sets.length > 0) {
      values.push(orden);
      await pool.query(`UPDATE reportes SET ${sets.join(', ')} WHERE orden = ?`, values);
    }
    // Indicadores: si se puso o cambió la Fecha de atención, queda en el
    // historial de programación de la orden.
    if (Object.prototype.hasOwnProperty.call(campos, 'FechaAtencion') && campos.FechaAtencion
        && fechaYmd_(campos.FechaAtencion) !== fechaYmd_(existe[0].fecha_atencion)) {
      await registrarProgramacionOrden_(orden, campos.FechaAtencion, 'fecha_atencion', nombreUsuario);
    }

    // Si esta orden se generó desde una regla de Mantenimiento preventivo
    // (ver generarOrdenMantenimiento) y Taller la está cerrando ahora
    // (FechaSalida), actualizamos el "último registro" para que el próximo
    // servicio se recalcule a partir de aquí. Desde que las reglas son por
    // MODELO, ese "último registro" vive por EQUIPO en
    // mantenimiento_servicios (no en la regla, que ahora es compartida por
    // todos los equipos del modelo); las reglas antiguas (por equipo, ya
    // desactivadas) se quedan actualizando mantenimiento_reglas directo,
    // por compatibilidad.
    if (campos.FechaSalida) {
      const [ligas] = await pool.query(
        `SELECT o.regla_id AS ReglaId, o.lectura_generacion AS LecturaGeneracion, o.codigo_unidad AS CodigoUnidad,
                r.modelo_id AS ModeloId
           FROM mantenimiento_ordenes o
           INNER JOIN mantenimiento_reglas r ON r.id = o.regla_id
          WHERE o.orden = ?`,
        [orden]
      );
      if (ligas.length > 0) {
        const liga = ligas[0];

        // La lectura (horómetro/kilometraje) que manda es la que Taller
        // captura AL CERRAR la orden (LecturaServicio) — la lectura real
        // del equipo el día que se hizo el servicio. Si Taller no la
        // captura (campo opcional, o la regla es por tiempo), se sigue
        // usando de respaldo lectura_generacion (la que tenía el equipo
        // cuando se GENERÓ la orden), igual que antes. Usar solo esa
        // última era el problema: si pasa tiempo entre que se genera la
        // orden y que el servicio se hace de verdad, se queda vieja y el
        // "próximo servicio" no se recalcula bien.
        const lecturaServicioNum = (campos.LecturaServicio === '' || campos.LecturaServicio === undefined || campos.LecturaServicio === null)
          ? null : Number(campos.LecturaServicio);
        const lecturaServicio = (lecturaServicioNum !== null && !Number.isNaN(lecturaServicioNum)) ? lecturaServicioNum : null;
        const lecturaFinal = lecturaServicio !== null ? lecturaServicio : liga.LecturaGeneracion;

        await pool.query('UPDATE mantenimiento_ordenes SET lectura_cierre = ? WHERE orden = ?', [lecturaServicio, orden]);

        if (liga.ModeloId && liga.CodigoUnidad) {
          // Regla nueva (por modelo): actualiza el histórico de ESE equipo.
          await pool.query(
            `INSERT INTO mantenimiento_servicios (regla_id, codigo_unidad, ultima_fecha, ultima_lectura)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
              ultima_fecha = VALUES(ultima_fecha),
              ultima_lectura = COALESCE(VALUES(ultima_lectura), ultima_lectura)`,
            [liga.ReglaId, liga.CodigoUnidad, campos.FechaSalida, lecturaFinal !== null && lecturaFinal !== undefined ? lecturaFinal : null]
          );
        } else {
          // Regla antigua (por equipo, ya desactivada) — compatibilidad.
          const setsRegla = ['ultima_fecha = ?'];
          const valuesRegla = [campos.FechaSalida];
          if (lecturaFinal !== null && lecturaFinal !== undefined) {
            setsRegla.push('ultima_lectura = ?');
            valuesRegla.push(lecturaFinal);
          }
          valuesRegla.push(liga.ReglaId);
          await pool.query(`UPDATE mantenimiento_reglas SET ${setsRegla.join(', ')} WHERE id = ?`, valuesRegla);
        }
      }
    }

    await registrarAuditoria_('reportes', orden, 'editar', nombreUsuario, (existe[0].unidad || '') + ' — ' + (existe[0].descripcion || ''));

    return { success: true, evidenciaUrl, trabajoAudioUrl, fotoUrl };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff (solo Panel): marca una orden como "En proceso" sin todavía
// asignarle una Fecha de atención — para que el jefe de taller la vea de
// inmediato en su lista de pendientes en Taller.html (que se filtra por
// estadoDe() === 'En proceso') y la oficina le asigne la fecha real más
// adelante, cuando la tenga. Taller.html NO puede llamar a esta función
// (no tiene botón para ello) ni poner la Fecha de atención directamente;
// eso sigue siendo exclusivo del Panel.
async function marcarOrdenEnProceso(code, nombreUsuario, orden, semanaCodigo) {
  const [filaSeccion] = await pool.query('SELECT es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (filaSeccion.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionDeFila_(filaSeccion[0])), 'capturar');
  try {
    const [rows] = await pool.query(
      'SELECT id, unidad, descripcion, huerta, fecha_atencion, fecha_salida FROM reportes WHERE orden = ?',
      [orden]
    );
    if (rows.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta orden (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    if (rows[0].fecha_salida) {
      return { success: false, error: 'Esta orden ya está Completada.' };
    }
    if (rows[0].fecha_atencion) {
      return { success: false, error: 'Esta orden ya tiene Fecha de atención asignada.' };
    }
    // Semana en que se planea atender (Indicadores, oct-2026). Opcional
    // para no romper llamadas viejas; el Panel siempre la manda.
    let semana = null;
    const codigoSemana = (semanaCodigo || '').toString().trim();
    if (codigoSemana) {
      const [sem] = await pool.query('SELECT codigo, fecha_inicio, fecha_fin FROM semanas WHERE codigo = ?', [codigoSemana]);
      if (sem.length === 0) return { success: false, error: 'La semana ' + codigoSemana + ' no está en el catálogo de semanas.' };
      semana = sem[0];
    }
    const [antes] = await pool.query('SELECT semana_en_proceso FROM reportes WHERE orden = ?', [orden]);
    const semanaAnterior = antes.length ? antes[0].semana_en_proceso : null;
    await pool.query('UPDATE reportes SET en_proceso_sin_fecha = 1, semana_en_proceso = COALESCE(?, semana_en_proceso) WHERE orden = ?', [semana ? semana.codigo : null, orden]);
    if (semana && semana.codigo !== semanaAnterior) {
      await registrarProgramacionOrden_(orden, semana.fecha_inicio, 'en_proceso', nombreUsuario);
    }
    await agregarObservacionOrden_(
      orden,
      (semanaAnterior && semana && semanaAnterior !== semana.codigo
        ? 'Reprogramada "En proceso" de la semana ' + semanaAnterior + ' a la ' + semana.codigo
        : 'Marcada "En proceso"' + (semana ? ' para la semana ' + semana.codigo : '')) +
      ' (todavía sin Fecha de atención) por ' + (nombreUsuario || 'alguien del Panel') + '.'
    );
    await registrarAuditoria_('reportes', orden, 'marcar-en-proceso', nombreUsuario, (rows[0].unidad || '') + ' — ' + (rows[0].descripcion || ''));
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}


// ------------------------------------------------------------------
// INDICADORES (oct-2026): cumplimiento semanal de órdenes. Petición de
// Carlos: de las órdenes que se programaron para una semana (por Fecha de
// atención dentro de esa semana, o marcadas "En proceso" para esa semana),
// qué porcentaje se cerró (Fecha de salida) en esa misma semana.
//  - Si se reprograma a otra semana, cuenta en todas las semanas en que se
//    programó (en las anteriores como no cumplida).
//  - Si se cerró ANTES de la semana programada: dato aparte ("cerradas
//    antes, fuera de programación"), no cuenta como cumplida.
// ------------------------------------------------------------------
function fechaYmd_(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) return null;
    return valor.getFullYear() + '-' + String(valor.getMonth() + 1).padStart(2, '0') + '-' + String(valor.getDate()).padStart(2, '0');
  }
  const m = valor.toString().trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : null;
}

// Guarda en el historial de programación que la orden quedó programada
// para "fecha" (no repite si es la misma fecha que la última vez).
async function registrarProgramacionOrden_(orden, fecha, origen, usuario) {
  const ymd = fechaYmd_(fecha);
  if (!orden || !ymd) return false;
  const [ultima] = await pool.query('SELECT fecha_programada FROM ordenes_programacion WHERE orden = ? ORDER BY id DESC LIMIT 1', [orden]);
  if (ultima.length && fechaYmd_(ultima[0].fecha_programada) === ymd) return false;
  await pool.query(
    'INSERT INTO ordenes_programacion (orden, fecha_programada, origen, registrado_por) VALUES (?, ?, ?, ?)',
    [orden, ymd, origen, (usuario || '').toString().trim() || null]
  );
  return true;
}

const SECCIONES_INDICADOR = [
  { clave: 'principal', nombre: 'Agrícola' },
  { clave: 'soldadura', nombre: 'Soldadura' },
  { clave: 'automotriz', nombre: 'Automotriz' },
  { clave: 'llantas', nombre: 'Llantas y Ponches' },
  { clave: 'terceros', nombre: 'Reparaciones con terceros' },
  { clave: 'agencia', nombre: 'Preventivos agencia' },
];
const PERMISOS_VER_SEMANAS = ['indicadores', 'ordenes', 'ordenes_soldadura', 'ordenes_automotriz', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia', 'diesel'];   // diesel: tablero por huerta (nov-2026)

function semanaDeFila_(f) {
  return { id: f.id, codigo: f.codigo, inicio: fechaYmd_(f.fecha_inicio), fin: fechaYmd_(f.fecha_fin) };
}

// Catálogo de semanas (para el indicador y para "Marcar en proceso").
async function getSemanas(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PERMISOS_VER_SEMANAS, 'visualizar');
  const [rows] = await pool.query('SELECT id, codigo, fecha_inicio, fecha_fin FROM semanas ORDER BY fecha_inicio');
  return { success: true, semanas: rows.map(semanaDeFila_), hoy: fechaYmd_(new Date()) };
}

async function guardarSemana(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'capturar');
  const d = datos || {};
  const id = d.id ? Number(d.id) : null;
  const codigo = (d.codigo || '').toString().trim().toUpperCase();
  const inicio = fechaYmd_(d.inicio);
  const fin = fechaYmd_(d.fin);
  if (!codigo) return { success: false, error: 'Escribe el número de semana (ej. S01-2027).' };
  if (codigo.length > 20) return { success: false, error: 'El número de semana es demasiado largo.' };
  if (!inicio || !fin) return { success: false, error: 'Pon la fecha de inicio y la de cierre.' };
  if (fin < inicio) return { success: false, error: 'La fecha de cierre no puede ser antes del inicio.' };
  const dias = Math.round((new Date(fin + 'T00:00:00') - new Date(inicio + 'T00:00:00')) / 86400000) + 1;
  if (dias > 14) return { success: false, error: 'Una semana no puede durar más de 14 días (' + dias + ').' };
  const [repetida] = await pool.query('SELECT id FROM semanas WHERE codigo = ? AND (? IS NULL OR id <> ?)', [codigo, id, id]);
  if (repetida.length) return { success: false, error: 'Ya existe la semana ' + codigo + '.' };
  const [encimada] = await pool.query(
    'SELECT codigo FROM semanas WHERE fecha_inicio <= ? AND fecha_fin >= ? AND (? IS NULL OR id <> ?) LIMIT 1',
    [fin, inicio, id, id]
  );
  if (encimada.length) return { success: false, error: 'Esas fechas se enciman con la semana ' + encimada[0].codigo + '.' };
  if (id) {
    const [r] = await pool.query('UPDATE semanas SET codigo = ?, fecha_inicio = ?, fecha_fin = ? WHERE id = ?', [codigo, inicio, fin, id]);
    if (!r.affectedRows) return { success: false, error: 'No se encontró esa semana.' };
    await registrarAuditoria_('semanas', String(id), 'editar', nombreUsuario, codigo + ' ' + inicio + ' a ' + fin);
    return { success: true, id };
  }
  const [r] = await pool.query('INSERT INTO semanas (codigo, fecha_inicio, fecha_fin) VALUES (?, ?, ?)', [codigo, inicio, fin]);
  await registrarAuditoria_('semanas', String(r.insertId), 'crear', nombreUsuario, codigo + ' ' + inicio + ' a ' + fin);
  return { success: true, id: r.insertId };
}

async function eliminarSemana(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'capturar');
  const [rows] = await pool.query('SELECT codigo FROM semanas WHERE id = ?', [Number(id)]);
  if (!rows.length) return { success: false, error: 'No se encontró esa semana.' };
  const [uso] = await pool.query('SELECT COUNT(*) n FROM reportes WHERE semana_en_proceso = ?', [rows[0].codigo]);
  if (uso[0].n > 0) return { success: false, error: 'No se puede eliminar: hay ' + uso[0].n + ' orden(es) marcadas "En proceso" para la ' + rows[0].codigo + '.' };
  await pool.query('DELETE FROM semanas WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('semanas', String(id), 'eliminar', nombreUsuario, rows[0].codigo);
  return { success: true };
}

// Cálculo puro (sin BD) del indicador -- se prueba aparte.
//   semanas: [{codigo, inicio, fin}] (YYYY-MM-DD), en orden
//   programaciones: [{orden, fecha}]   (historial, cualquier orden)
//   ordenes: { [orden]: {seccion, fechaSalida, unidad, huerta, descripcion} }
function calcularIndicadorCumplimiento_(semanas, programaciones, ordenes) {
  const resultado = [];
  semanas.forEach((sem) => {
    const enSemana = {};
    programaciones.forEach((p) => {
      if (p.fecha >= sem.inicio && p.fecha <= sem.fin && ordenes[p.orden]) {
        if (!enSemana[p.orden]) enSemana[p.orden] = [];
        enSemana[p.orden].push(p);
      }
    });
    const totales = {};
    const nuevo = () => ({ programadas: 0, cumplidas: 0, cerradasAntes: 0, cerradasDespues: 0, pendientes: 0, reprogramadas: 0 });
    totales.todas = nuevo();
    SECCIONES_INDICADOR.forEach((s) => { totales[s.clave] = nuevo(); });
    const detalle = [];
    Object.keys(enSemana).sort().forEach((orden) => {
      const o = ordenes[orden];
      const salida = o.fechaSalida || null;
      // ¿Se volvió a programar después para una fecha POSTERIOR a esta semana?
      const posteriores = programaciones.filter((p) => p.orden === orden && p.fecha > sem.fin).map((p) => p.fecha).sort();
      let resultadoOrden;
      if (salida && salida >= sem.inicio && salida <= sem.fin) resultadoOrden = 'cumplida';
      else if (salida && salida < sem.inicio) resultadoOrden = 'cerrada_antes';
      else if (salida && salida > sem.fin) resultadoOrden = 'cerrada_despues';
      else resultadoOrden = 'pendiente';
      const reprogramada = resultadoOrden !== 'cumplida' && resultadoOrden !== 'cerrada_antes' && posteriores.length > 0;
      [totales.todas, totales[o.seccion] || totales.principal].forEach((t) => {
        t.programadas++;
        if (resultadoOrden === 'cumplida') t.cumplidas++;
        else if (resultadoOrden === 'cerrada_antes') t.cerradasAntes++;
        else if (resultadoOrden === 'cerrada_despues') t.cerradasDespues++;
        else t.pendientes++;
        if (reprogramada) t.reprogramadas++;
      });
      detalle.push({
        orden,
        seccion: o.seccion,
        unidad: o.unidad || '',
        huerta: o.huerta || '',
        descripcion: o.descripcion || '',
        fechasProgramadas: enSemana[orden].map((p) => p.fecha).sort(),
        origen: enSemana[orden][enSemana[orden].length - 1].origen || '',
        fechaSalida: salida,
        resultado: resultadoOrden,
        reprogramadaA: reprogramada ? posteriores[0] : null,
      });
    });
    Object.keys(totales).forEach((k) => {
      const t = totales[k];
      // % de cumplimiento: cerradas dentro de la semana / programadas.
      t.porcentaje = t.programadas ? Math.round((t.cumplidas / t.programadas) * 10000) / 100 : null;
    });
    resultado.push({ codigo: sem.codigo, inicio: sem.inicio, fin: sem.fin, totales, detalle });
  });
  return resultado;
}

// Indicador para un rango de semanas del catálogo (códigos desde/hasta).
async function getIndicadorCumplimientoSemanal(code, nombreUsuario, desdeCodigo, hastaCodigo) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'visualizar');
  const [todas] = await pool.query('SELECT id, codigo, fecha_inicio, fecha_fin FROM semanas ORDER BY fecha_inicio');
  const lista = todas.map(semanaDeFila_);
  if (!lista.length) return { success: false, error: 'El catálogo de semanas está vacío.' };
  let i = lista.findIndex((s) => s.codigo === desdeCodigo);
  let j = lista.findIndex((s) => s.codigo === hastaCodigo);
  if (i === -1 || j === -1) {
    // Por defecto: las últimas 8 semanas hasta la actual.
    const hoy = fechaYmd_(new Date());
    let actual = lista.findIndex((s) => s.inicio <= hoy && s.fin >= hoy);
    if (actual === -1) actual = lista.length - 1;
    if (j === -1) j = actual;
    if (i === -1) i = Math.max(0, j - 7);
  }
  if (i > j) { const t = i; i = j; j = t; }
  if (j - i > 104) return { success: false, error: 'Elige un rango de máximo 2 años.' };
  const rango = lista.slice(i, j + 1);
  const desde = rango[0].inicio;
  const hasta = rango[rango.length - 1].fin;
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  // Órdenes programadas en el rango (y su historial completo, para saber si se reprogramaron).
  const [progs] = await pool.query(
    `SELECT p.orden, p.fecha_programada, p.origen FROM ordenes_programacion p
      WHERE p.orden IN (SELECT DISTINCT orden FROM ordenes_programacion WHERE fecha_programada BETWEEN ? AND ?)
      ORDER BY p.id`,
    [desde, hasta]
  );
  const folios = Array.from(new Set(progs.map((p) => p.orden)));
  const ordenes = {};
  if (folios.length) {
    const [rows] = await pool.query(
      `SELECT orden, unidad, codigo_unidad, huerta, descripcion, fecha_salida, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia
         FROM reportes WHERE orden IN (?)`,
      [folios]
    );
    rows.forEach((r) => {
      if (!huertaPermitida_(huertasRestringidas, r.huerta)) return;
      ordenes[r.orden] = {
        seccion: seccionDeFila_(r),
        fechaSalida: fechaYmd_(r.fecha_salida),
        unidad: r.unidad || r.codigo_unidad || '',
        huerta: r.huerta || '',
        descripcion: r.descripcion || '',
      };
    });
  }
  const programaciones = progs.map((p) => ({ orden: p.orden, fecha: fechaYmd_(p.fecha_programada), origen: p.origen }));
  return {
    success: true,
    secciones: SECCIONES_INDICADOR,
    semanas: calcularIndicadorCumplimiento_(rango, programaciones, ordenes),
    catalogo: lista,
  };
}

// ------------------------------------------------------------
// Indicador de PREPARACIÓN DE TIERRAS (oct-2026, petición de Carlos):
// por semana del catálogo,
//  - número de FALLAS de la maquinaria del departamento PREPARACION
//    (órdenes correctivas: sin las preventivas automáticas);
//  - cuántos de esos reportes fueron CLAROS (los marca Carlos en el Panel:
//    reportes.reporte_claro 1 = claro, 0 = no claro, NULL = sin revisar)
//    -- "al momento que envían los reportes les falta claridad para que el
//    área mecánica lo pueda interpretar";
//  - COSTO DE MANO DE OBRA: salario diario del operador (catálogo
//    operadores_salario) × días que hizo al menos un recorrido de Avance de
//    huerta con un equipo de preparación;
//  - COSTO DE DIESEL: litros cargados a esos equipos × precio por litro
//    promedio de las entregas a granel de la semana (o la más reciente con
//    precio, si esa semana no hubo);
//  - costo total = mano de obra + diesel.
// Las fechas se toman en la hora de México (el servidor y la base van en UTC).
// ------------------------------------------------------------
const ZONA_INDICADOR_PREP = 'America/Mexico_City';
function fechaMx_(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-CA', { timeZone: ZONA_INDICADOR_PREP }); // YYYY-MM-DD
}
function nombreClave_(t) { return (t || '').toString().trim().replace(/\s+/g, ' ').toUpperCase(); }
function redondear2_(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// Cálculo puro (sin base de datos), para poder probarlo aparte.
//  semanas: [{codigo, inicio, fin}] (YYYY-MM-DD)
//  fallas: [{orden, fecha (YYYY-MM-DD), unidad, codigoUnidad, huerta, descripcion, nombre, claro (1|0|null)}]
//  dias: [{operador, fecha, codigoUnidad, unidad}] -- un registro por recorrido
//  cargas: [{fecha, litros, codigoUnidad, unidad}]
//  entregas: [{fecha, litros, precioLitro}] (solo las que tienen precio)
//  salarios: {NOMBRE_EN_MAYUSCULAS: salarioDiario}
function calcularIndicadorPreparacion_(semanas, fallas, dias, cargas, entregas, salarios) {
  const entregasOrd = (entregas || []).filter((e) => Number(e.precioLitro) > 0 && Number(e.litros) > 0)
    .slice().sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
  const precioSemana = (s) => {
    const dentro = entregasOrd.filter((e) => e.fecha >= s.inicio && e.fecha <= s.fin);
    if (dentro.length) {
      const litros = dentro.reduce((t, e) => t + Number(e.litros), 0);
      const total = dentro.reduce((t, e) => t + Number(e.litros) * Number(e.precioLitro), 0);
      return { precio: redondear2_(total / litros), origen: 'semana' };
    }
    const antes = entregasOrd.filter((e) => e.fecha <= s.fin);
    if (antes.length) {
      const ult = antes[antes.length - 1];
      return { precio: redondear2_(ult.precioLitro), origen: 'anterior', fecha: ult.fecha };
    }
    return { precio: null, origen: null };
  };
  const salarioDe = (nombre) => {
    const v = (salarios || {})[nombreClave_(nombre)];
    return Number.isFinite(Number(v)) && v !== null && v !== undefined ? Number(v) : null;
  };
  const resultado = (semanas || []).map((s) => {
    const enSemana = (f) => f && f >= s.inicio && f <= s.fin;
    const fs = (fallas || []).filter((f) => enSemana(f.fecha));
    const claros = fs.filter((f) => f.claro === 1).length;
    const noClaros = fs.filter((f) => f.claro === 0).length;
    const revisados = claros + noClaros;
    // Días-operador: un día por operador por fecha (aunque haya hecho varios recorridos).
    const porOperador = {};
    const porEquipo = {};
    const equipoDe = (cod, unidad) => {
      const k = cod || unidad || '(sin equipo)';
      if (!porEquipo[k]) porEquipo[k] = { codigoUnidad: cod || null, unidad: unidad || cod || '(sin equipo)', fallas: 0, litros: 0, diasOperador: 0, _dias: {} };
      return porEquipo[k];
    };
    (dias || []).filter((d) => enSemana(d.fecha)).forEach((d) => {
      const k = nombreClave_(d.operador);
      if (!k) return;
      if (!porOperador[k]) porOperador[k] = { operador: (d.operador || '').toString().trim(), fechas: {} };
      porOperador[k].fechas[d.fecha] = true;
      const eq = equipoDe(d.codigoUnidad, d.unidad);
      eq._dias[k + '|' + d.fecha] = true;
    });
    const operadores = Object.keys(porOperador).sort().map((k) => {
      const o = porOperador[k];
      const nDias = Object.keys(o.fechas).length;
      const salario = salarioDe(o.operador);
      return { operador: o.operador, dias: nDias, salarioDiario: salario, costo: salario === null ? null : redondear2_(salario * nDias) };
    });
    const diasOperador = operadores.reduce((t, o) => t + o.dias, 0);
    const manoObra = redondear2_(operadores.reduce((t, o) => t + (o.costo || 0), 0));
    const sinSalario = operadores.filter((o) => o.salarioDiario === null).map((o) => o.operador);
    fs.forEach((f) => { equipoDe(f.codigoUnidad, f.unidad).fallas += 1; });
    const cs = (cargas || []).filter((c) => enSemana(c.fecha));
    cs.forEach((c) => { equipoDe(c.codigoUnidad, c.unidad).litros += Number(c.litros) || 0; });
    const litros = redondear2_(cs.reduce((t, c) => t + (Number(c.litros) || 0), 0));
    const p = precioSemana(s);
    const costoDiesel = p.precio === null ? null : redondear2_(litros * p.precio);
    const equipos = Object.keys(porEquipo).map((k) => {
      const e = porEquipo[k];
      return {
        codigoUnidad: e.codigoUnidad, unidad: e.unidad, fallas: e.fallas, litros: redondear2_(e.litros),
        costoDiesel: p.precio === null ? null : redondear2_(e.litros * p.precio),
        diasOperador: Object.keys(e._dias).length,
      };
    }).sort((a, b) => (b.fallas - a.fallas) || (b.litros - a.litros) || String(a.unidad).localeCompare(String(b.unidad), 'es', { numeric: true }));
    return {
      codigo: s.codigo, inicio: s.inicio, fin: s.fin,
      fallas: fs.length, claros, noClaros, sinRevisar: fs.length - revisados,
      porcentajeClaros: revisados ? redondear2_((claros / revisados) * 100) : null,
      diasOperador, manoObra, sinSalario,
      litros, precioLitro: p.precio, precioOrigen: p.origen, precioFecha: p.fecha || null, costoDiesel,
      costoTotal: redondear2_(manoObra + (costoDiesel || 0)),
      detalle: {
        fallas: fs.slice().sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0)),
        operadores, equipos,
      },
    };
  });
  return resultado;
}

// Indicador de tiempo de reparación (nov-2026, Carlos: "cuánto tiempo en
// promedio hacen por cada orden"). Órdenes cerradas (Fecha de salida) en el
// rango de semanas que tienen ratos de trabajo de Taller (Iniciar /
// Pendiente / Finalizado). Por orden: horas trabajadas (suma de todos los
// mecánicos), duración de principio a fin y lo de cada mecánico. Los
// promedios por mes / tipo / mecánico / unidad los arma el Panel.
async function getIndicadorTiemposReparacion(code, nombreUsuario, desdeCodigo, hastaCodigo) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'visualizar');
  const [todas] = await pool.query('SELECT id, codigo, fecha_inicio, fecha_fin FROM semanas ORDER BY fecha_inicio');
  const lista = todas.map(semanaDeFila_);
  if (!lista.length) return { success: false, error: 'El catálogo de semanas está vacío.' };
  let i = lista.findIndex((x) => x.codigo === desdeCodigo);
  let j = lista.findIndex((x) => x.codigo === hastaCodigo);
  if (i === -1 || j === -1) {
    const hoy = fechaMx_(new Date());
    let actual = lista.findIndex((x) => x.inicio <= hoy && x.fin >= hoy);
    if (actual === -1) actual = lista.length - 1;
    if (j === -1) j = actual;
    if (i === -1) i = Math.max(0, j - 7);
  }
  if (i > j) { const t = i; i = j; j = t; }
  const desde = lista[i].inicio, hasta = lista[j].fin;
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const [ords] = await pool.query(
    // También las terminadas que esperan confirmación (nov-2026, Carlos), sin importar las semanas.
    `SELECT r.orden, r.unidad, r.codigo_unidad, r.huerta, r.descripcion, r.fecha_salida, r.terminada_en, r.es_soldadura, r.es_automotriz, r.es_llantas, r.es_terceros, r.es_agencia
       FROM reportes r
      WHERE (r.fecha_salida BETWEEN ? AND ? OR (r.fecha_salida IS NULL AND r.terminada_en IS NOT NULL))
        AND EXISTS (SELECT 1 FROM ordenes_tiempos t WHERE t.orden = r.orden)` +
      (huertasRestringidas ? ' AND UPPER(TRIM(r.huerta)) IN (?)' : '') + ' ORDER BY r.fecha_salida, r.orden',
    huertasRestringidas ? [desde, hasta, huertasRestringidas] : [desde, hasta]);
  const [ts] = ords.length
    ? await pool.query('SELECT orden, mecanico, inicio, fin FROM ordenes_tiempos WHERE orden IN (?) AND fin IS NOT NULL ORDER BY inicio', [ords.map((o) => o.orden)])
    : [[]];
  const ordenes = ords.map((o) => {
    const suyos = ts.filter((t) => t.orden === o.orden);
    const mecs = {};
    let seg = 0, primero = null, ultimo = null;
    suyos.forEach((t) => {
      const a = new Date(t.inicio).getTime(), b = new Date(t.fin).getTime();
      const d = Math.max(0, (b - a) / 1000);
      seg += d;
      mecs[t.mecanico] = (mecs[t.mecanico] || 0) + d;
      if (primero === null || a < primero) primero = a;
      if (ultimo === null || b > ultimo) ultimo = b;
    });
    return {
      orden: o.orden, unidad: o.unidad || o.codigo_unidad || '', codigoUnidad: o.codigo_unidad || '', huerta: o.huerta || '', descripcion: o.descripcion || '',
      fechaSalida: fechaSoloOrNull(o.fecha_salida), porConfirmar: !o.fecha_salida, terminadaEn: isoOrNull(o.terminada_en), seccion: seccionDeFila_(o),
      mes: (fechaSoloOrNull(o.fecha_salida) || (o.terminada_en ? fechaMx_(new Date(o.terminada_en)) : '')).slice(0, 7),
      horas: Math.round(seg / 36) / 100, duracionHoras: primero !== null ? Math.round((ultimo - primero) / 36000) / 100 : 0, ratos: suyos.length,
      mecanicos: Object.keys(mecs).map((m) => ({ nombre: m, horas: Math.round(mecs[m] / 36) / 100 })),
    };
  });
  // Reparaciones con el reloj corriendo ahora (para corregir si alguien no dio "Queda pendiente").
  const [abiertas] = await pool.query(
    `SELECT t.id, t.orden, t.mecanico, t.inicio, r.unidad, r.codigo_unidad, r.huerta, r.es_soldadura, r.es_automotriz, r.es_llantas, r.es_terceros, r.es_agencia
       FROM ordenes_tiempos t JOIN reportes r ON r.orden = t.orden
      WHERE t.fin IS NULL` + (huertasRestringidas ? ' AND UPPER(TRIM(r.huerta)) IN (?)' : '') + ' ORDER BY t.inicio',
    huertasRestringidas ? [huertasRestringidas] : []);
  const ahora = Date.now();
  const enCurso = abiertas.map((t) => ({
    orden: t.orden, unidad: t.unidad || t.codigo_unidad || '', huerta: t.huerta || '', mecanico: t.mecanico, seccion: seccionDeFila_(t),
    inicio: isoOrNull(t.inicio), horas: Math.round((ahora - new Date(t.inicio).getTime()) / 36000) / 100,
  }));
  return { success: true, desde, hasta, ordenes, enCurso };
}

// ---- Corregir tiempos desde el Panel (nov-2026, Carlos) ----
// Solo en Indicadores (el mecánico no ve tiempos). Permiso: Indicadores capturar.
async function getTiemposOrden(code, nombreUsuario, orden) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'visualizar');
  const [[r]] = await pool.query('SELECT orden, unidad, codigo_unidad, descripcion, fecha_salida, terminada_en FROM reportes WHERE orden = ?', [orden]);
  if (!r) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  const [ts] = await pool.query('SELECT id, mecanico, inicio, fin, cierre, nota FROM ordenes_tiempos WHERE orden = ? ORDER BY inicio, id', [orden]);
  return {
    success: true, orden: r.orden, unidad: r.unidad || r.codigo_unidad || '', descripcion: r.descripcion || '', fechaSalida: fechaSoloOrNull(r.fecha_salida), terminadaEn: isoOrNull(r.terminada_en),
    tiempos: ts.map((t) => ({ id: t.id, mecanico: t.mecanico, inicio: isoOrNull(t.inicio), fin: isoOrNull(t.fin), cierre: t.cierre || null, nota: t.nota || '' })),
  };
}

// tiempos: [{ id? , mecanico, inicio (ISO), fin (ISO o vacío = sigue trabajando), nota }]
// Reemplaza los ratos de la orden con esta lista (los que no vengan se borran).
async function corregirTiemposOrden(code, nombreUsuario, orden, tiempos) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'capturar');
  const [[r]] = await pool.query('SELECT orden, fecha_salida, terminada_en FROM reportes WHERE orden = ?', [orden]);
  if (!r) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  const lista = Array.isArray(tiempos) ? tiempos : [];
  const ahora = Date.now() + 60000;
  const cerrada = !!(r.fecha_salida || r.terminada_en);
  const limpios = [];
  for (let k = 0; k < lista.length; k++) {
    const t = lista[k] || {};
    const n = k + 1;
    const mecanico = String(t.mecanico || '').trim().slice(0, 255);
    const inicio = new Date(t.inicio);
    const fin = t.fin ? new Date(t.fin) : null;
    if (!mecanico) return { success: false, error: 'Renglón ' + n + ': falta el mecánico.' };
    if (isNaN(inicio.getTime())) return { success: false, error: 'Renglón ' + n + ': revisa la hora de inicio.' };
    if (fin && isNaN(fin.getTime())) return { success: false, error: 'Renglón ' + n + ': revisa la hora de fin.' };
    if (inicio.getTime() > ahora || (fin && fin.getTime() > ahora)) return { success: false, error: 'Renglón ' + n + ': no puede ser una hora futura.' };
    if (fin && fin <= inicio) return { success: false, error: 'Renglón ' + n + ': el fin debe ser después del inicio.' };
    if (!fin && cerrada) return { success: false, error: 'Renglón ' + n + ': la orden ya se terminó; ponle hora de fin.' };
    limpios.push({ id: Number(t.id) || 0, mecanico, inicio, fin, nota: String(t.nota || '').trim().slice(0, 500) || null });
  }
  const abiertasPorMec = {};
  for (const t of limpios) if (!t.fin) { const k = t.mecanico.toLowerCase(); if (abiertasPorMec[k]) return { success: false, error: t.mecanico + ' tiene dos ratos sin hora de fin.' }; abiertasPorMec[k] = true; }
  const [actuales] = await pool.query('SELECT id FROM ordenes_tiempos WHERE orden = ?', [orden]);
  const ids = new Set(actuales.map((x) => x.id));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const quedan = limpios.filter((t) => t.id && ids.has(t.id)).map((t) => t.id);
    if (quedan.length) await conn.query('DELETE FROM ordenes_tiempos WHERE orden = ? AND id NOT IN (?)', [orden, quedan]);
    else await conn.query('DELETE FROM ordenes_tiempos WHERE orden = ?', [orden]);
    for (const t of limpios) {
      const cierre = t.fin ? (cerrada ? 'finalizado' : 'pendiente') : null;
      if (t.id && ids.has(t.id)) {
        await conn.query('UPDATE ordenes_tiempos SET mecanico = ?, inicio = ?, fin = ?, cierre = COALESCE(IF(? IS NULL, NULL, cierre), ?), nota = ? WHERE id = ?',
          [t.mecanico, t.inicio, t.fin, t.fin, cierre, t.nota, t.id]);
      } else {
        await conn.query('INSERT INTO ordenes_tiempos (orden, mecanico, inicio, fin, cierre, nota) VALUES (?, ?, ?, ?, ?, ?)', [orden, t.mecanico, t.inicio, t.fin, cierre, t.nota]);
      }
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  const horas = limpios.reduce((sum, t) => sum + ((t.fin ? t.fin.getTime() : Date.now()) - t.inicio.getTime()) / 3600000, 0);
  await registrarAuditoria_('ordenes_tiempos', orden, 'corrige_tiempos', nombreUsuario, limpios.length + ' rato(s) · ' + (Math.round(horas * 100) / 100) + ' h');
  return { success: true };
}

async function getIndicadorPreparacion(code, nombreUsuario, desdeCodigo, hastaCodigo) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'visualizar');
  const [todas] = await pool.query('SELECT id, codigo, fecha_inicio, fecha_fin FROM semanas ORDER BY fecha_inicio');
  const lista = todas.map(semanaDeFila_);
  if (!lista.length) return { success: false, error: 'El catálogo de semanas está vacío.' };
  let i = lista.findIndex((s) => s.codigo === desdeCodigo);
  let j = lista.findIndex((s) => s.codigo === hastaCodigo);
  if (i === -1 || j === -1) {
    const hoy = fechaMx_(new Date());
    let actual = lista.findIndex((s) => s.inicio <= hoy && s.fin >= hoy);
    if (actual === -1) actual = lista.length - 1;
    if (j === -1) j = actual;
    if (i === -1) i = Math.max(0, j - 7);
  }
  if (i > j) { const t = i; i = j; j = t; }
  if (j - i > 104) return { success: false, error: 'Elige un rango de máximo 2 años.' };
  const rango = lista.slice(i, j + 1);
  // Margen de un día a cada lado: las fechas se pasan a hora de México en JS.
  const desde = new Date(rango[0].inicio + 'T00:00:00Z');
  desde.setUTCDate(desde.getUTCDate() - 1);
  const hasta = new Date(rango[rango.length - 1].fin + 'T23:59:59Z');
  hasta.setUTCDate(hasta.getUTCDate() + 1);
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);

  const [rFallas] = await pool.query(
    `SELECT r.orden, r.fecha, r.unidad, r.codigo_unidad, r.huerta, r.descripcion, r.nombre, r.reporte_claro, r.reporte_claro_por
       FROM reportes r
       JOIN maquinaria m ON m.codigo_unidad = r.codigo_unidad
       LEFT JOIN mantenimiento_ordenes mo ON mo.orden = r.orden
      WHERE UPPER(m.departamento) = 'PREPARACION' AND mo.orden IS NULL AND r.fecha BETWEEN ? AND ?`,
    [desde, hasta]
  );
  const fallas = rFallas.filter((r) => huertaPermitida_(huertasRestringidas, r.huerta)).map((r) => ({
    orden: r.orden, fecha: fechaMx_(r.fecha), unidad: r.unidad || r.codigo_unidad || '', codigoUnidad: r.codigo_unidad,
    huerta: r.huerta || '', descripcion: r.descripcion || '', nombre: r.nombre || '',
    claro: r.reporte_claro === null || r.reporte_claro === undefined ? null : Number(r.reporte_claro),
    claroPor: r.reporte_claro_por || null,
  }));
  const [rDias] = await pool.query(
    `SELECT a.nombre, a.fecha_inicio, a.codigo_unidad, m.unidad, a.huerta
       FROM avance_huerta a JOIN maquinaria m ON m.codigo_unidad = a.codigo_unidad
      WHERE UPPER(m.departamento) = 'PREPARACION' AND a.fecha_inicio BETWEEN ? AND ?`,
    [desde, hasta]
  );
  const dias = rDias.filter((r) => huertaPermitida_(huertasRestringidas, r.huerta))
    .map((r) => ({ operador: r.nombre, fecha: fechaMx_(r.fecha_inicio), codigoUnidad: r.codigo_unidad, unidad: r.unidad }));
  const [rCargas] = await pool.query(
    `SELECT d.fecha, d.litros, d.codigo_unidad, d.unidad, d.huerta
       FROM diesel d JOIN maquinaria m ON m.codigo_unidad = d.codigo_unidad
      WHERE UPPER(m.departamento) = 'PREPARACION' AND d.fecha BETWEEN ? AND ?`,
    [desde, hasta]
  );
  const cargas = rCargas.filter((r) => huertaPermitida_(huertasRestringidas, r.huerta))
    .map((r) => ({ fecha: fechaMx_(r.fecha), litros: Number(r.litros), codigoUnidad: r.codigo_unidad, unidad: r.unidad }));
  // Precio: entregas a granel con precio del rango, más la última con precio de antes del rango.
  const [rEnt] = await pool.query(
    `(SELECT fecha, litros, precio_litro FROM diesel_entregas WHERE precio_litro > 0 AND fecha BETWEEN ? AND ?)
     UNION ALL
     (SELECT fecha, litros, precio_litro FROM diesel_entregas WHERE precio_litro > 0 AND fecha < ? ORDER BY fecha DESC LIMIT 1)`,
    [desde, hasta, desde]
  );
  const entregas = rEnt.map((r) => ({ fecha: fechaMx_(r.fecha), litros: Number(r.litros), precioLitro: Number(r.precio_litro) }));
  const [rSal] = await pool.query('SELECT nombre, salario_diario FROM operadores_salario');
  const salarios = {};
  rSal.forEach((r) => { salarios[nombreClave_(r.nombre)] = Number(r.salario_diario); });
  const semanas = calcularIndicadorPreparacion_(rango, fallas, dias, cargas, entregas, salarios);
  return { success: true, semanas, hoy: fechaMx_(new Date()) };
}

// "Reporte claro" -- lo marca Carlos (o quien tenga permiso de capturar en
// Indicadores u Órdenes) desde el Panel. valor: 'claro' | 'no_claro' | null (sin revisar).
async function marcarReporteClaro(code, nombreUsuario, orden, valor) {
  await requierePermisoPanel_(code, nombreUsuario, ['indicadores', 'ordenes'], 'capturar');
  const folio = (orden || '').toString().trim();
  if (!folio) return { success: false, error: 'Falta la orden.' };
  const v = valor === 'claro' ? 1 : valor === 'no_claro' ? 0 : null;
  if (valor !== null && valor !== undefined && valor !== '' && v === null) return { success: false, error: 'Valor inválido.' };
  const [r] = await pool.query(
    'UPDATE reportes SET reporte_claro = ?, reporte_claro_por = ?, reporte_claro_en = ? WHERE orden = ?',
    [v, v === null ? null : nombreUsuario, v === null ? null : new Date(), folio]
  );
  if (!r.affectedRows) return { success: false, error: 'No se encontró la orden ' + folio + '.' };
  await registrarAuditoria_('reportes', folio, 'editar', nombreUsuario, 'Reporte claro: ' + (v === 1 ? 'Sí' : v === 0 ? 'No' : 'sin revisar'));
  return { success: true, orden: folio, claro: v };
}

// Catálogo de salarios de operadores (para el costo de mano de obra).
async function getSalariosOperadores(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'visualizar');
  const [rows] = await pool.query('SELECT id, nombre, salario_diario, actualizado_por, actualizado_en FROM operadores_salario ORDER BY nombre');
  // Sugerencias: operadores que han usado equipos de preparación (últimos 120 días) y todavía no tienen salario.
  const [ops] = await pool.query(
    `SELECT DISTINCT a.nombre FROM avance_huerta a JOIN maquinaria m ON m.codigo_unidad = a.codigo_unidad
      WHERE UPPER(m.departamento) = 'PREPARACION' AND a.fecha_inicio >= NOW() - INTERVAL 120 DAY`
  );
  const conSalario = new Set(rows.map((r) => nombreClave_(r.nombre)));
  const sinSalario = Array.from(new Set(ops.map((o) => (o.nombre || '').toString().trim()).filter(Boolean)))
    .filter((n) => !conSalario.has(nombreClave_(n))).sort((a, b) => a.localeCompare(b, 'es'));
  return {
    success: true,
    salarios: rows.map((r) => ({ id: r.id, nombre: r.nombre, salarioDiario: Number(r.salario_diario), actualizadoPor: r.actualizado_por, actualizadoEn: r.actualizado_en })),
    sinSalario,
  };
}
async function guardarSalarioOperador(code, nombreUsuario, id, nombre, salarioDiario) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'capturar');
  const n = (nombre || '').toString().trim().replace(/\s+/g, ' ');
  const s = Number(salarioDiario);
  if (!n) return { success: false, error: 'Escribe el nombre del operador (igual que en sus recorridos).' };
  if (!Number.isFinite(s) || s <= 0 || s > 100000) return { success: false, error: 'El salario diario debe ser un número mayor a 0.' };
  const [dup] = await pool.query('SELECT id FROM operadores_salario WHERE UPPER(TRIM(nombre)) = ? AND id <> ?', [nombreClave_(n), Number(id) || 0]);
  if (dup.length) return { success: false, error: 'Ese operador ya tiene salario capturado; edítalo en la lista.' };
  if (Number(id)) {
    const [r] = await pool.query('UPDATE operadores_salario SET nombre = ?, salario_diario = ?, actualizado_por = ? WHERE id = ?', [n, redondear2_(s), nombreUsuario, Number(id)]);
    if (!r.affectedRows) return { success: false, error: 'No se encontró ese registro.' };
  } else {
    await pool.query('INSERT INTO operadores_salario (nombre, salario_diario, actualizado_por) VALUES (?, ?, ?)', [n, redondear2_(s), nombreUsuario]);
  }
  await registrarAuditoria_('operadores_salario', n, Number(id) ? 'editar' : 'capturar', nombreUsuario, 'Salario diario: $' + redondear2_(s));
  return { success: true };
}
async function eliminarSalarioOperador(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'indicadores', 'capturar');
  const [rows] = await pool.query('SELECT nombre FROM operadores_salario WHERE id = ?', [Number(id) || 0]);
  if (!rows.length) return { success: false, error: 'No se encontró ese registro.' };
  await pool.query('DELETE FROM operadores_salario WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('operadores_salario', rows[0].nombre, 'eliminar', nombreUsuario, 'Se quitó el salario');
  return { success: true };
}


async function getMisOrdenes(nombre) {
  if (!nombre) return [];
  const [rows] = await pool.query(REPORTE_SELECT + ' WHERE LOWER(TRIM(reportes.nombre)) = LOWER(TRIM(?)) ORDER BY reportes.id DESC', [nombre]);
  return normalizaFilas(rows);
}

// ---- Apartado "Ejecutivo" de la app (dic-2026, Carlos) ----
// "Para el personal ejecutivo: ver las órdenes que se están trabajando en las
// huertas que tienen a su cargo, su estatus, cuándo las van a reparar y el costo".
// Costo = refacciones/servicios autorizados en las cotizaciones (con descuento e IVA)
// + taller externo (reportes.costo_reparacion). Abiertas + cerradas de los últimos N días.
async function getOrdenesEjecutivo(nombre, token, diasCerradas) {
  const [[u]] = await pool.query('SELECT * FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [String(nombre || '')]);
  if (!u || !Number(u.app_ejecutivo) || Number(u.app_inactivo)) return { success: false, error: 'Tu usuario no tiene el apartado Ejecutivo.' };
  if (!token || !u.ejecutivo_token || String(token) !== u.ejecutivo_token) return { success: false, sinLlave: true, error: 'Vuelve a entrar con tu contraseña (Cambiar usuario) para ver las órdenes.' };
  const huertas = huertasEfectivasDeFila_(u);
  if (!huertas.length) return { success: true, huertas: [], ordenes: [] };
  const dias = Math.min(Math.max(Number(diasCerradas) || 30, 1), 120);
  const [ords] = await pool.query(
    `SELECT r.orden, r.codigo_unidad, r.unidad, r.huerta, r.descripcion, r.nombre, r.fecha, r.fecha_atencion, r.fecha_salida, r.semana_en_proceso,
            r.terminada_en, r.regresada_motivo, r.regresada_en, r.trabajo_realizado, r.costo_reparacion, r.atendio_por,
            r.es_soldadura, r.es_automotriz, r.es_llantas, r.es_terceros, r.es_agencia, s.fecha_inicio AS sem_ini, s.fecha_fin AS sem_fin
       FROM reportes r LEFT JOIN semanas s ON s.codigo = r.semana_en_proceso
      WHERE UPPER(TRIM(r.huerta)) IN (?) AND (r.fecha_salida IS NULL OR r.fecha_salida >= DATE_SUB(CURDATE(), INTERVAL ? DAY))
      ORDER BY r.fecha_salida IS NOT NULL, r.fecha DESC`, [huertas.map((h) => h.toUpperCase()), dias]);
  if (!ords.length) return { success: true, huertas, dias, ordenes: [] };
  const lista = ords.map((o) => o.orden);
  const [nec] = await pool.query(
    `SELECT rn.orden, rn.refaccion_id, COALESCE(ref.descripcion, rn.texto_libre) AS pieza, rn.cantidad, COALESCE(rn.entregado, 0) AS entregado
       FROM reportes_refacciones_necesarias rn LEFT JOIN refacciones ref ON ref.id = rn.refaccion_id WHERE rn.orden IN (?) ORDER BY rn.id`, [lista]);
  const [aut] = await pool.query(
    `SELECT s.orden, sci.refaccion_id, ref.descripcion AS pieza, sci.cantidad, ri.precio_cotizado AS precio, ri.iva_pct, r.descuento_pct, ri.fecha_entrega, p.nombre AS proveedor
       FROM solicitud_cotizacion_respuesta_items ri
       JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
       LEFT JOIN refacciones ref ON ref.id = sci.refaccion_id
       LEFT JOIN proveedores p ON p.id = s.proveedor_id
      WHERE ri.autorizado = 1 AND s.estado <> 'cancelada' AND s.orden IN (?) ORDER BY ri.id`, [lista]);
  const [enCot] = await pool.query(
    `SELECT DISTINCT s.orden, sci.refaccion_id FROM solicitudes_cotizacion s JOIN solicitud_cotizacion_items sci ON sci.solicitud_id = s.id
      WHERE s.estado <> 'cancelada' AND s.orden IN (?)`, [lista]);
  const [tie] = await pool.query('SELECT orden, mecanico, fin, nota FROM ordenes_tiempos WHERE orden IN (?) ORDER BY inicio', [lista]);
  const [consAlm] = await pool.query('SELECT orden, cantidad, precio_unitario, iva_pct FROM stock_consumos WHERE orden IN (?)', [lista]); // dic-2026: lo cargado del almacén
  const hoy = fechaSoloOrNull(new Date());
  const ordenes = ords.map((o) => {
    const autO = aut.filter((a) => a.orden === o.orden);
    const montoDe = (a) => Math.round(Number(a.precio || 0) * Number(a.cantidad || 1) * (1 - Number(a.descuento_pct || 0) / 100) * (1 + Number(a.iva_pct || 0) / 100) * 100) / 100;
    const costoRef = Math.round((autO.reduce((t, a) => t + montoDe(a), 0) + consAlm.filter((c) => c.orden === o.orden).reduce((t, c) => t + costoConsumo_(c), 0)) * 100) / 100;
    const costoExt = o.costo_reparacion === null || o.costo_reparacion === undefined ? 0 : Number(o.costo_reparacion);
    const autPorRef = {};
    autO.forEach((a) => { autPorRef[a.refaccion_id] = a; });
    const cot = new Set(enCot.filter((x) => x.orden === o.orden).map((x) => String(x.refaccion_id)));
    const piezas = nec.filter((n) => n.orden === o.orden).map((n) => {
      const a = n.refaccion_id ? autPorRef[n.refaccion_id] : null;
      const llega = a && a.fecha_entrega ? fechaSoloOrNull(a.fecha_entrega) : null;
      let estado;
      if (Number(n.entregado)) estado = 'entregada';
      else if (a) estado = 'autorizada';
      else if (n.refaccion_id && cot.has(String(n.refaccion_id))) estado = 'cotizando';
      else estado = 'por_cotizar';
      return { pieza: String(n.pieza || '').trim() || '(sin descripción)', cantidad: Number(n.cantidad) || 1, estado, llega, monto: a ? montoDe(a) : null, proveedor: a ? a.proveedor || '' : '' };
    });
    // Piezas autorizadas que no están en la lista de necesarias (p. ej. capturadas en texto libre).
    autO.filter((a) => !nec.some((n) => n.orden === o.orden && n.refaccion_id === a.refaccion_id)).forEach((a) => {
      piezas.push({ pieza: String(a.pieza || '').trim(), cantidad: Number(a.cantidad) || 1, estado: 'autorizada', llega: a.fecha_entrega ? fechaSoloOrNull(a.fecha_entrega) : null, monto: montoDe(a), proveedor: a.proveedor || '' });
    });
    const tO = tie.filter((t) => t.orden === o.orden);
    const trabajando = tO.filter((t) => !t.fin).map((t) => t.mecanico);
    const pendientes = piezas.filter((p) => p.estado !== 'entregada');
    const llegadas = pendientes.filter((p) => p.llega).map((p) => p.llega).sort();
    let estatus, clave;
    if (o.fecha_salida) { estatus = 'Reparada'; clave = 'cerrada'; }
    else if (o.terminada_en) { estatus = 'Terminada, por confirmar'; clave = 'terminada'; }
    else if (trabajando.length) { estatus = 'En reparación'; clave = 'reparando'; }
    else if (pendientes.some((p) => p.estado === 'por_cotizar' || p.estado === 'cotizando')) { estatus = 'Esperando cotización de refacciones'; clave = 'cotizando'; }
    else if (pendientes.length) { estatus = 'Esperando refacciones'; clave = 'refacciones'; }
    else if (tO.length) { estatus = 'En pausa'; clave = 'pausa'; }
    else if (o.fecha_atencion || o.semana_en_proceso) { estatus = 'Programada'; clave = 'programada'; }
    else { estatus = 'Sin programar'; clave = 'sin_programar'; }
    const fa = o.fecha_atencion ? fechaSoloOrNull(o.fecha_atencion) : null;
    const ultimaPausa = tO.filter((t) => t.fin && t.nota).slice(-1)[0];
    const tipo = o.es_agencia ? 'Agencia' : o.es_terceros ? 'Taller externo' : o.es_llantas ? 'Llantas' : o.es_soldadura ? 'Soldadura' : o.es_automotriz ? 'Automotriz' : 'Agrícola';
    return {
      orden: o.orden, unidad: o.unidad || o.codigo_unidad, codigoUnidad: o.codigo_unidad, huerta: o.huerta, descripcion: o.descripcion || '', reporto: o.nombre || '', tipo,
      fecha: isoOrNull(o.fecha), fechaSalida: o.fecha_salida ? fechaSoloOrNull(o.fecha_salida) : null,
      estatus, clave, trabajando, nota: ultimaPausa ? ultimaPausa.nota : '', regresada: o.regresada_motivo && !o.terminada_en ? o.regresada_motivo : '',
      programada: fa, semana: o.semana_en_proceso ? { codigo: o.semana_en_proceso, inicio: o.sem_ini ? fechaSoloOrNull(o.sem_ini) : null, fin: o.sem_fin ? fechaSoloOrNull(o.sem_fin) : null } : null,
      atrasada: !!(fa && !o.fecha_salida && fa < hoy),
      llegadaRefacciones: llegadas.length ? llegadas[llegadas.length - 1] : null,
      piezas, trabajo: o.fecha_salida || o.terminada_en ? (o.trabajo_realizado || '') : '', atendio: o.atendio_por || '',
      costo: { refacciones: costoRef, externo: costoExt, total: Math.round((costoRef + costoExt) * 100) / 100 },
    };
  });
  return { success: true, huertas, dias, ordenes };
}

async function guardarVistoBueno(nombre, orden, vistoBueno, comentario) {
  try {
    const [rows] = await pool.query('SELECT nombre FROM reportes WHERE orden = ?', [orden]);
    if (rows.length === 0) throw new Error('No se encontró la orden.');
    const nombreOriginal = (rows[0].nombre || '').toString().trim().toLowerCase();
    if (nombreOriginal !== (nombre || '').toString().trim().toLowerCase()) {
      throw new Error('Esta orden no te pertenece.');
    }
    await pool.query('UPDATE reportes SET visto_bueno = ?, comentario_reportante = ? WHERE orden = ?', [
      vistoBueno ? 'Si' : null,
      comentario || null,
      orden,
    ]);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Agrega una línea (con fecha) al historial de observaciones de una orden,
// sin borrar las anteriores — igual idea que el "Editado por X · fecha" de
// diesel/movimientos, pero aquí se guarda cada línea (no solo la última),
// porque el pedido original fue justo "poner observación de modificación"
// como bitácora de qué se le fue cambiando a la orden con el tiempo.
async function agregarObservacionOrden_(orden, texto) {
  const [rows] = await pool.query('SELECT observaciones_staff FROM reportes WHERE orden = ?', [orden]);
  if (rows.length === 0) return;
  const previo = rows[0].observaciones_staff || '';
  const fecha = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const marca = pad(fecha.getDate()) + '/' + pad(fecha.getMonth() + 1) + '/' + fecha.getFullYear() + ' ' + pad(fecha.getHours()) + ':' + pad(fecha.getMinutes());
  const linea = '[' + marca + '] ' + texto;
  const nuevo = previo ? previo + '\n' + linea : linea;
  await pool.query('UPDATE reportes SET observaciones_staff = ? WHERE orden = ?', [nuevo, orden]);
}

// Cuando un movimiento de maquinaria queda "confirmado" (llegada
// confirmada), actualiza automáticamente la huerta de cualquier orden
// ABIERTA (sin fecha_salida) que tenga esa misma unidad, para que
// Mantenimiento/Órdenes reflejen dónde está el equipo de verdad — y deja
// constancia en observaciones_staff de por qué cambió. Solo toca órdenes
// cuya huerta sea distinta a la nueva (si ya coincide, no hace nada). No
// se mete con órdenes ya cerradas (esas quedan como constancia histórica
// de dónde estaba el equipo cuando se atendieron).
async function sincronizarUbicacionOrdenesAbiertas_(codigoUnidad, huertaNueva, origenTexto, usuario) {
  if (!codigoUnidad || !huertaNueva) return;
  const [abiertas] = await pool.query(
    'SELECT orden, huerta FROM reportes WHERE codigo_unidad = ? AND fecha_salida IS NULL',
    [codigoUnidad]
  );
  for (const r of abiertas) {
    const huertaVieja = r.huerta || '';
    if (huertaVieja.trim().toLowerCase() === huertaNueva.trim().toLowerCase()) continue;
    await pool.query('UPDATE reportes SET huerta = ?, modificado_por = ?, modificado_en = NOW() WHERE orden = ?', [
      huertaNueva,
      usuario || null,
      r.orden,
    ]);
    await agregarObservacionOrden_(
      r.orden,
      'Ubicación actualizada automáticamente a ' + huertaNueva + ' (antes ' + (huertaVieja || 'sin huerta') + ') por ' + origenTexto + (usuario ? ', confirmado por ' + usuario : '') + '.'
    );
  }
}

// Staff: corrige una orden ya registrada, desde el Panel (huerta,
// descripción, fechas, etc. — no el código/unidad, para no desligarla de
// mantenimiento_ordenes/diesel). Deja constancia de quién y cuándo
// (modificado_por/modificado_en) y agrega una línea a observaciones_staff,
// igual que editarMovimiento/editarCargaDiesel.
async function editarOrden(code, nombreUsuario, orden, data) {
  data = data || {};
  const [filaSeccion] = await pool.query('SELECT es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (filaSeccion.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  const seccionAnterior = seccionDeFila_(filaSeccion[0]);
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionAnterior), 'capturar');
  // Este modal también puede cambiar las casillas de Soldadura/Automotriz/
  // Llantas y Ponches/Reparaciones con terceros (mover la orden a otra
  // sección) -- si la sección destino es distinta, también se exige permiso
  // de capturar ahí, para que nadie pueda "mover" una orden a una sección
  // donde no tiene permiso de editar.
  const seccionNueva = seccionDeFila_({
    es_soldadura: data.esSoldadura ? 1 : 0,
    es_automotriz: data.esAutomotriz ? 1 : 0,
    es_llantas: data.esLlantas ? 1 : 0,
    es_terceros: data.esTerceros ? 1 : 0,
    // Si el cliente no manda esAgencia (versión vieja del Panel), se conserva.
    es_agencia: Object.prototype.hasOwnProperty.call(data, 'esAgencia') ? (data.esAgencia ? 1 : 0) : Number(filaSeccion[0].es_agencia || 0),
  });
  if (seccionNueva !== seccionAnterior) {
    await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionNueva), 'capturar');
  }
  try {
    const [rows] = await pool.query('SELECT * FROM reportes WHERE orden = ?', [orden]);
    if (rows.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
    const anterior = rows[0];
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, anterior.huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta orden (huerta ' + (anterior.huerta || 'sin huerta') + ').' };
    }

    const huerta = (data.huerta || '').toString().trim();
    const descripcion = (data.descripcion || '').toString().trim();
    const nombre = (data.nombre || '').toString().trim();
    const fecha = normalizarFechaLocal_(data.fecha);
    const fechaAtencion = (data.fechaAtencion || '').toString().trim() || null;
    const fechaSalida = (data.fechaSalida || '').toString().trim() || null;
    const refaccionamiento = (data.refaccionamiento || '').toString().trim() || null;
    const atendioPor = (data.atendioPor || '').toString().trim() || null;
    const trabajoRealizado = (data.trabajoRealizado || '').toString().trim() || null;
    const vistoBueno = data.vistoBueno ? 'Si' : null;
    const esSoldadura = data.esSoldadura ? 1 : 0;
    const esAutomotriz = data.esAutomotriz ? 1 : 0;
    const esLlantas = data.esLlantas ? 1 : 0;
    const esTerceros = data.esTerceros ? 1 : 0;
    const esAgencia = Object.prototype.hasOwnProperty.call(data, 'esAgencia') ? (data.esAgencia ? 1 : 0) : Number(anterior.es_agencia || 0);
    const nota = (data.nota || '').toString().trim();

    if (!huerta) return { success: false, error: 'Selecciona la huerta.' };
    if (!descripcion) return { success: false, error: 'Escribe la descripción.' };
    if (!nombre) return { success: false, error: 'Escribe quién reportó.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha del reporte.' };
    if (esTerceros && !(await equipoAdmiteTerceros_(anterior.codigo_unidad))) {
      return { success: false, error: 'Este equipo no está habilitado en el Catálogo para "Reparaciones con terceros".' };
    }

    let diasAtencion = null;
    const diasAtencionRaw = (data.diasAtencion === undefined || data.diasAtencion === null)
      ? ''
      : data.diasAtencion.toString().trim();
    if (diasAtencionRaw !== '') {
      const diasNum = Number(diasAtencionRaw);
      if (!Number.isInteger(diasNum) || diasNum < 0) {
        return { success: false, error: 'Los días de atención deben ser un número entero de 0 o más.' };
      }
      diasAtencion = diasNum;
    }

    const modificadoPor = (nombreUsuario || '').toString().trim() || null;

    // En cuanto este editor asigna una Fecha de atención de verdad, la orden
    // deja de estar "en proceso sin fecha" (ver marcarOrdenEnProceso). Si no
    // se está asignando fecha aquí, se deja la bandera como estaba.
    const enProcesoSinFecha = fechaAtencion ? 0 : (anterior.en_proceso_sin_fecha ? 1 : 0);

    await pool.query(
      `UPDATE reportes SET huerta = ?, descripcion = ?, nombre = ?, fecha = ?, fecha_atencion = ?, fecha_salida = ?,
        refaccionamiento = ?, atendio_por = ?, trabajo_realizado = ?, visto_bueno = ?, dias_atencion = ?, es_soldadura = ?, es_automotriz = ?, es_llantas = ?, es_terceros = ?, es_agencia = ?, en_proceso_sin_fecha = ?, modificado_por = ?, modificado_en = NOW()
       WHERE orden = ?`,
      [huerta, descripcion, nombre, fecha, fechaAtencion, fechaSalida, refaccionamiento, atendioPor, trabajoRealizado, vistoBueno, diasAtencion, esSoldadura, esAutomotriz, esLlantas, esTerceros, esAgencia, enProcesoSinFecha, modificadoPor, orden]
    );
    if (esAgencia && !Number(anterior.es_agencia || 0)) await agregarConceptosAgencia_(orden, modificadoPor);

    // Indicadores: si se puso o cambió la Fecha de atención, queda en el
    // historial de programación de la orden.
    if (fechaAtencion && fechaYmd_(fechaAtencion) !== fechaYmd_(anterior.fecha_atencion)) {
      await registrarProgramacionOrden_(orden, fechaAtencion, 'fecha_atencion', modificadoPor);
    }

    // Bitácora: qué campos cambiaron de verdad, más la nota libre si el
    // usuario escribió una.
    const cambios = [];
    if ((anterior.huerta || '') !== huerta) cambios.push('huerta: "' + (anterior.huerta || '') + '" → "' + huerta + '"');
    if ((anterior.descripcion || '') !== descripcion) cambios.push('descripción');
    if ((anterior.nombre || '') !== nombre) cambios.push('nombre: "' + (anterior.nombre || '') + '" → "' + nombre + '"');
    if ((anterior.refaccionamiento || '') !== (refaccionamiento || '')) cambios.push('refaccionamiento');
    if ((anterior.atendio_por || '') !== (atendioPor || '')) cambios.push('atendió: "' + (anterior.atendio_por || '') + '" → "' + (atendioPor || '') + '"');
    if ((anterior.trabajo_realizado || '') !== (trabajoRealizado || '')) cambios.push('trabajo realizado');
    if ((anterior.visto_bueno || null) !== vistoBueno) cambios.push('visto bueno: ' + (vistoBueno ? 'Sí' : 'quitado'));
    if (Number(anterior.es_soldadura || 0) !== esSoldadura) cambios.push('Área de Soldadura: ' + (esSoldadura ? 'marcada' : 'quitada'));
    if (Number(anterior.es_automotriz || 0) !== esAutomotriz) cambios.push('Automotriz: ' + (esAutomotriz ? 'marcada' : 'quitada'));
    if (Number(anterior.es_llantas || 0) !== esLlantas) cambios.push('Llantas y Ponches: ' + (esLlantas ? 'marcada' : 'quitada'));
    if (Number(anterior.es_terceros || 0) !== esTerceros) cambios.push('Reparaciones con terceros: ' + (esTerceros ? 'marcada' : 'quitada'));
    if (Number(anterior.es_agencia || 0) !== esAgencia) cambios.push('Preventivos agencia: ' + (esAgencia ? 'marcada' : 'quitada'));
    if ((anterior.dias_atencion === null ? null : Number(anterior.dias_atencion)) !== diasAtencion) {
      cambios.push('días de atención: ' + (anterior.dias_atencion === null || anterior.dias_atencion === undefined ? 'sin definir' : anterior.dias_atencion) + ' → ' + (diasAtencion === null ? 'sin definir' : diasAtencion));
    }

    let textoObs = 'Editado por ' + (modificadoPor || 'alguien del Panel');
    if (cambios.length > 0) textoObs += ' — cambió: ' + cambios.join(', ');
    if (nota) textoObs += '. Nota: ' + nota;
    await agregarObservacionOrden_(orden, textoObs);

    // Si esta orden se generó desde una regla de Mantenimiento preventivo
    // (ver generarOrdenMantenimiento) y aquí se está cerrando (fechaSalida),
    // actualiza el "último registro" para que el próximo servicio se
    // recalcule a partir de aquí — misma lógica que actualizarOrden (la que
    // usa Taller), para que cerrar una orden preventiva desde el Panel
    // también alimente el cálculo del siguiente preventivo, no solo cuando
    // se cierra desde Taller.
    if (fechaSalida) {
      const [ligas] = await pool.query(
        `SELECT o.regla_id AS ReglaId, o.lectura_generacion AS LecturaGeneracion, o.codigo_unidad AS CodigoUnidad,
                r.modelo_id AS ModeloId
           FROM mantenimiento_ordenes o
           INNER JOIN mantenimiento_reglas r ON r.id = o.regla_id
          WHERE o.orden = ?`,
        [orden]
      );
      if (ligas.length > 0) {
        const liga = ligas[0];
        const lecturaServicioNum = (data.lecturaServicio === '' || data.lecturaServicio === undefined || data.lecturaServicio === null)
          ? null : Number(data.lecturaServicio);
        const lecturaServicio = (lecturaServicioNum !== null && !Number.isNaN(lecturaServicioNum)) ? lecturaServicioNum : null;
        const lecturaFinal = lecturaServicio !== null ? lecturaServicio : liga.LecturaGeneracion;

        await pool.query('UPDATE mantenimiento_ordenes SET lectura_cierre = ? WHERE orden = ?', [lecturaServicio, orden]);

        if (liga.ModeloId && liga.CodigoUnidad) {
          await pool.query(
            `INSERT INTO mantenimiento_servicios (regla_id, codigo_unidad, ultima_fecha, ultima_lectura)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
              ultima_fecha = VALUES(ultima_fecha),
              ultima_lectura = COALESCE(VALUES(ultima_lectura), ultima_lectura)`,
            [liga.ReglaId, liga.CodigoUnidad, fechaSalida, lecturaFinal !== null && lecturaFinal !== undefined ? lecturaFinal : null]
          );
        } else {
          const setsRegla = ['ultima_fecha = ?'];
          const valuesRegla = [fechaSalida];
          if (lecturaFinal !== null && lecturaFinal !== undefined) {
            setsRegla.push('ultima_lectura = ?');
            valuesRegla.push(lecturaFinal);
          }
          valuesRegla.push(liga.ReglaId);
          await pool.query(`UPDATE mantenimiento_reglas SET ${setsRegla.join(', ')} WHERE id = ?`, valuesRegla);
        }
      }
    }

    await registrarAuditoria_('reportes', orden, 'editar', nombreUsuario, (anterior.unidad || '') + ' — ' + descripcion);

    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: borra una orden por completo (desde el Panel). También limpia su
// liga con mantenimiento_ordenes si venía de una regla de Mantenimiento
// preventivo, para no dejar una referencia suelta a una orden que ya no
// existe.
async function eliminarOrden(code, nombreUsuario, orden, motivo) {
  const [filaSeccion] = await pool.query('SELECT es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (filaSeccion.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(seccionDeFila_(filaSeccion[0])), 'capturar');
  try {
    const [rows] = await pool.query('SELECT id, unidad, descripcion, huerta FROM reportes WHERE orden = ?', [orden]);
    if (rows.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta orden (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    // Nov-2026: copia completa antes de borrar (Panel → Órdenes eliminadas → Restaurar).
    const mot = (motivo || '').toString().trim().slice(0, 1000);
    const [repTodo] = await pool.query('SELECT * FROM reportes WHERE orden = ?', [orden]);
    const [mantTodo] = await pool.query('SELECT * FROM mantenimiento_ordenes WHERE orden = ?', [orden]);
    const [fotosTodo] = await pool.query('SELECT * FROM reportes_fotos WHERE orden = ?', [orden]);
    await pool.query('DELETE FROM stock_consumos WHERE orden = ?', [orden]); // lo cargado del almacén regresa a existencia
    await pool.query('INSERT INTO ordenes_eliminadas (orden, unidad, huerta, descripcion, seccion, motivo, datos, eliminado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [orden, rows[0].unidad || null, rows[0].huerta || null, rows[0].descripcion || null, seccionDeFila_(filaSeccion[0]), mot || null,
        JSON.stringify({ reportes: repTodo, mantenimiento_ordenes: mantTodo, reportes_fotos: fotosTodo }), (nombreUsuario || '').toString().trim() || 'Desconocido']);
    await pool.query('DELETE FROM mantenimiento_ordenes WHERE orden = ?', [orden]);
    await pool.query('DELETE FROM reportes_fotos WHERE orden = ?', [orden]);
    await pool.query('DELETE FROM reportes WHERE orden = ?', [orden]);
    await registrarAuditoria_('reportes', orden, 'eliminar', nombreUsuario, (rows[0].unidad || '') + ' — ' + (rows[0].descripcion || '') + (mot ? ' · Motivo: ' + mot : ''));
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---- Operadores de la app (nov-2026, Carlos) ----
// Pestaña "Operadores" del Panel (permiso propio): alta simple de quien solo
// reporta fallas y registra avance de huerta en el celular. Módulo Reportar,
// pestañas del celular solo Reportar falla + Avance huerta, su huerta y sus
// tractores (maquinaria.usuario_asignado_app). No toca usuarios del Panel/Taller.
const OPERADOR_PESTANAS_VISIBLES_ = ['form', 'avance'];   // las de siempre si no se dice otra cosa
// Nov-2026: qué puede hacer en la app (se elige por operador).
const PESTANAS_OPERADOR_APP_ = [
  { id: 'form', label: 'Reportar falla' }, { id: 'avance', label: 'Avance huerta' }, { id: 'diesel', label: 'Cargar diésel' },
  { id: 'solicitud', label: 'Solicitar diésel' }, { id: 'misreportes', label: 'Mis reportes' }, { id: 'movimientos', label: 'Movimientos' },
  // Dic-2026: no es de PESTANAS_CELULAR_TODAS_ (va en usuarios.app_ejecutivo; nadie la ve si no se le marca).
  { id: 'ejecutivo', label: 'Ejecutivo (órdenes de sus huertas)' },
];
const PESTANAS_CELULAR_TODAS_ = ['form', 'diesel', 'movimientos', 'misreportes', 'avance', 'solicitud'];
const MODULOS_EQUIPOS_APP_ = ['form', 'diesel', 'avance'];
function parseEquiposApp_(v) {
  let o = {};
  try { o = v ? JSON.parse(v) : {}; } catch (e) { o = {}; }
  const out = {};
  MODULOS_EQUIPOS_APP_.forEach((m) => { out[m] = Array.isArray(o && o[m]) ? o[m].map(String) : []; });
  return out;
}
const esSoloOperador_ = (modulos) => { const m = String(modulos || '').split(',').map((x) => x.trim()).filter(Boolean); return !m.length || m.every((x) => x === 'Reportar'); };
// Dic-2026 (Carlos): ver la contraseña de los operadores de la app. Llave:
// CLAVE_CIFRADO_APP (variable en Render) o, si no hay, una llave generada y
// guardada en configuracion. El texto cifrado dice cuál llave usó (env|db).
async function llaveCifradoOperador_(origen) {
  if (origen === 'env') return process.env.CLAVE_CIFRADO_APP ? crypto.createHash('sha256').update(process.env.CLAVE_CIFRADO_APP).digest() : null;
  let [[c]] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'clave_cifrado_operadores'");
  if (!c) {
    await pool.query("INSERT IGNORE INTO configuracion (clave, valor) VALUES ('clave_cifrado_operadores', ?)", [crypto.randomBytes(32).toString('base64')]);
    [[c]] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'clave_cifrado_operadores'");
  }
  return Buffer.from(c.valor, 'base64');
}
async function cifrarClaveOperador_(texto) {
  const origen = process.env.CLAVE_CIFRADO_APP ? 'env' : 'db';
  const llave = await llaveCifradoOperador_(origen);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', llave, iv);
  const datos = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return ['v1', origen, iv.toString('base64'), c.getAuthTag().toString('base64'), datos.toString('base64')].join(':');
}
async function descifrarClaveOperador_(guardado) {
  const p = String(guardado || '').split(':');
  if (p.length !== 5 || p[0] !== 'v1') return null;
  const llave = await llaveCifradoOperador_(p[1]);
  if (!llave) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', llave, Buffer.from(p[2], 'base64'));
    d.setAuthTag(Buffer.from(p[3], 'base64'));
    return Buffer.concat([d.update(Buffer.from(p[4], 'base64')), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
async function verPasswordOperadorApp(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'operadores', 'capturar');
  const [[u]] = await pool.query('SELECT nombre, modulos, password_cifrada FROM usuarios WHERE id = ?', [Number(id) || 0]);
  if (!u) return { success: false, error: 'Ese operador ya no existe.' };
  if (!esSoloOperador_(u.modulos)) return { success: false, error: 'Solo se puede ver la contraseña de operadores de la app.' };
  const clave = u.password_cifrada ? await descifrarClaveOperador_(u.password_cifrada) : null;
  if (!clave) return { success: false, error: 'No está disponible: se puso antes de que se guardara para verla. Ponle una contraseña nueva (Editar → Contraseña nueva).' };
  await registrarAuditoria_('usuarios', u.nombre, 'ver_contrasena', nombreUsuario, 'Vio la contraseña del operador');
  return { success: true, password: clave };
}

async function getOperadoresApp(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'operadores', 'visualizar');
  const [us] = await pool.query('SELECT id, nombre, nombre_completo, huerta, huertas_adicionales, pestanas_celular_ocultas, equipos_app, modulos, app_inactivo, app_ejecutivo, password_hash, password_cifrada, creado_en FROM usuarios ORDER BY nombre');
  const [asig] = await pool.query('SELECT codigo_unidad, unidad, usuario_asignado_app FROM maquinaria WHERE usuario_asignado_app IS NOT NULL AND usuario_asignado_app <> \'\'');
  const [huertas] = await pool.query('SELECT nombre FROM huertas ORDER BY nombre');
  const eq = await equiposAvanceHuerta_();
  const operadores = us.filter((u) => u.nombre && esSoloOperador_(u.modulos)).map((u) => ({
    id: u.id, nombre: u.nombre, nombreCompleto: u.nombre_completo || '', huerta: u.huerta || '', huertas: huertasEfectivasDeFila_(u), activo: !Number(u.app_inactivo), tieneClave: !!u.password_hash, claveVisible: !!u.password_cifrada,
    pestanas: PESTANAS_CELULAR_TODAS_.filter((p) => !parseHuertasJson_(u.pestanas_celular_ocultas).includes(p)).concat(Number(u.app_ejecutivo) ? ['ejecutivo'] : []),
    tractores: asig.filter((a) => String(a.usuario_asignado_app).trim().toLowerCase() === String(u.nombre).trim().toLowerCase()).map((a) => a.codigo_unidad),
    equiposModulo: parseEquiposApp_(u.equipos_app),
  }));
  // Dic-2026: equipos para elegir por módulo (Reportar: todos; Diésel: los de diésel; Avance: tractores/retro).
  const [todas] = await pool.query('SELECT codigo_unidad, unidad, usa_diesel FROM maquinaria WHERE baja_fecha IS NULL ORDER BY codigo_unidad');
  const enAvance = new Set(eq.equipos.map((e) => e.codigo));
  const asignadoA = {};
  asig.forEach((a) => { asignadoA[a.codigo_unidad] = a.usuario_asignado_app; });
  return { success: true, operadores, huertas: huertas.map((h) => h.nombre), pestanasApp: PESTANAS_OPERADOR_APP_,
    tractores: eq.equipos.map((e) => ({ codigo: e.codigo, unidad: e.unidad, asignadoA: asignadoA[e.codigo] || '' })),
    // Dic-2026: también los implementos (IA..., p. ej. subsuelos) para Reportar falla y Cargar diésel.
    unidades: todas.map((u) => ({ codigo: u.codigo_unidad, unidad: u.unidad || '', diesel: !!Number(u.usa_diesel), avance: enAvance.has(u.codigo_unidad) && !String(u.unidad || '').trim().toUpperCase().startsWith('IA') })),
    otrosUsuarios: us.filter((u) => u.nombre && !esSoloOperador_(u.modulos)).map((u) => u.nombre) };
}
// data: { id (para editar), nombre, nombreCompleto, password, huerta, tractores: [codigo], activo }
async function guardarOperadorApp(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'operadores', 'capturar');
  data = data || {};
  const nombre = (data.nombre || '').toString().trim().replace(/\s+/g, ' ').slice(0, 100);
  if (nombre.length < 2) return { success: false, error: 'Escribe el nombre con el que va a entrar (ej. JUAN PEREZ).' };
  const id = Number(data.id) || 0;
  const pass = (data.password || '').toString();
  if (pass && pass.length < 4) return { success: false, error: 'La contraseña debe tener al menos 4 caracteres.' };
  // Varias huertas (nov-2026): la primera es la principal, las demás van en huertas_adicionales.
  const listaHuertas = Array.from(new Set((Array.isArray(data.huertas) ? data.huertas : [data.huerta]).map((h) => (h || '').toString().trim().slice(0, 255)).filter(Boolean)));
  const huerta = listaHuertas[0] || '';
  const adicionalesStr = listaHuertas.length > 1 ? JSON.stringify(listaHuertas.slice(1)) : null;
  const visibles = Array.isArray(data.pestanas) ? data.pestanas.filter((p) => PESTANAS_CELULAR_TODAS_.includes(p)) : OPERADOR_PESTANAS_VISIBLES_;
  const ejecutivo = Array.isArray(data.pestanas) ? (data.pestanas.includes('ejecutivo') ? 1 : 0) : null;   // null = no se toca
  if (!visibles.length && !ejecutivo) return { success: false, error: 'Elige al menos una cosa que pueda hacer en la app (Reportar falla, Avance huerta, Cargar diésel…).' };
  const [mismo] = await pool.query('SELECT id, modulos FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
  if (mismo.length && mismo[0].id !== id) {
    return { success: false, error: esSoloOperador_(mismo[0].modulos) ? 'Ya hay un operador con ese nombre.' : 'Ese nombre ya es un usuario del Panel o del Taller; usa otro nombre (o edítalo en Usuarios).' };
  }
  let anterior = null;
  if (id) {
    const [a] = await pool.query('SELECT id, nombre, modulos FROM usuarios WHERE id = ?', [id]);
    if (!a.length) return { success: false, error: 'Ese operador ya no existe.' };
    if (!esSoloOperador_(a[0].modulos)) return { success: false, error: 'Ese usuario también entra al Panel o al Taller: edítalo en Usuarios.' };
    anterior = a[0];
  } else if (!pass) return { success: false, error: 'Asigna una contraseña al operador nuevo.' };
  const tractores = Array.from(new Set((Array.isArray(data.tractores) ? data.tractores : []).map((c) => (c || '').toString().trim()).filter(Boolean)));
  if (tractores.length) {
    const [ex] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad IN (?)', [tractores]);
    const faltan = tractores.filter((c) => !ex.some((x) => x.codigo_unidad === c));
    if (faltan.length) return { success: false, error: 'Estos equipos no están en Maquinaria: ' + faltan.join(', ') };
  }
  const ocultas = JSON.stringify(PESTANAS_CELULAR_TODAS_.filter((p) => !visibles.includes(p)));
  // Dic-2026: equipos por módulo (Reportar falla, Cargar diésel, Avance huerta).
  let equiposAppStr = null;
  if (data.equiposModulo && typeof data.equiposModulo === 'object') {
    const em = {};
    const todosCod = [];
    MODULOS_EQUIPOS_APP_.forEach((m) => {
      em[m] = Array.from(new Set((Array.isArray(data.equiposModulo[m]) ? data.equiposModulo[m] : []).map((c) => (c || '').toString().trim()).filter(Boolean)));
      todosCod.push(...em[m]);
    });
    if (todosCod.length) {
      const [ex] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad IN (?)', [Array.from(new Set(todosCod))]);
      const faltan = Array.from(new Set(todosCod)).filter((c) => !ex.some((x) => x.codigo_unidad === c));
      if (faltan.length) return { success: false, error: 'Estos equipos no están en Maquinaria: ' + faltan.join(', ') };
      equiposAppStr = JSON.stringify(em);
    }
  } else if (id) {
    const [[prev]] = await pool.query('SELECT equipos_app FROM usuarios WHERE id = ?', [id]);
    equiposAppStr = prev ? prev.equipos_app : null;   // la llamada vieja (sin equiposModulo) no lo borra
  }
  const inactivo = data.activo === false ? 1 : 0;
  const nombreCompleto = (data.nombreCompleto || '').toString().trim().slice(0, 255) || null;
  const conn = await pool.getConnection();
  let nuevoId = id;
  try {
    await conn.beginTransaction();
    if (id) {
      await conn.query('UPDATE usuarios SET nombre = ?, nombre_completo = ?, huerta = ?, huertas_adicionales = ?, modulos = ?, pestanas_celular_ocultas = ?, equipos_app = ?, app_inactivo = ?' + (pass ? ', password_hash = ?, password_cifrada = ?' : '') + ' WHERE id = ?',
        [nombre, nombreCompleto, huerta, adicionalesStr, 'Reportar', ocultas, equiposAppStr, inactivo].concat(pass ? [await bcrypt.hash(pass, 10), await cifrarClaveOperador_(pass)] : [], [id]));
      // Si le cambiaron el nombre, sus tractores lo siguen
      if (anterior && anterior.nombre !== nombre) await conn.query('UPDATE maquinaria SET usuario_asignado_app = ? WHERE LOWER(TRIM(usuario_asignado_app)) = LOWER(TRIM(?))', [nombre, anterior.nombre]);
    } else {
      const [r] = await conn.query('INSERT INTO usuarios (nombre, nombre_completo, huerta, huertas_adicionales, password_hash, password_cifrada, modulos, pestanas_celular_ocultas, equipos_app, app_inactivo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [nombre, nombreCompleto, huerta, adicionalesStr, await bcrypt.hash(pass, 10), await cifrarClaveOperador_(pass), 'Reportar', ocultas, equiposAppStr, inactivo]);
      nuevoId = r.insertId;
    }
    await conn.query('UPDATE maquinaria SET usuario_asignado_app = NULL WHERE LOWER(TRIM(usuario_asignado_app)) = LOWER(TRIM(?))' + (tractores.length ? ' AND codigo_unidad NOT IN (?)' : ''), [nombre].concat(tractores.length ? [tractores] : []));
    if (tractores.length) await conn.query('UPDATE maquinaria SET usuario_asignado_app = ? WHERE codigo_unidad IN (?)', [nombre, tractores]);
    if (ejecutivo !== null) await conn.query('UPDATE usuarios SET app_ejecutivo = ? WHERE id = ?', [ejecutivo, nuevoId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally { conn.release(); }
  await registrarAuditoria_('usuarios', nombre, id ? 'editar_operador' : 'crear_operador', nombreUsuario,
    (listaHuertas.join(', ') || 'sin huerta') + ' · app: ' + visibles.concat(ejecutivo ? ['ejecutivo'] : []).join(', ') + ' · tractores: ' + (tractores.join(', ') || 'todos') + (inactivo ? ' · DESACTIVADO' : '') + (pass ? ' · contraseña nueva' : ''));
  return { success: true, id: nuevoId };
}

// ---- Órdenes eliminadas (nov-2026) ----
const PERMISOS_ORDENES_ = ['ordenes', 'ordenes_soldadura', 'ordenes_automotriz', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia'];
async function getOrdenesEliminadas(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PERMISOS_ORDENES_, 'visualizar');
  const [rows] = await pool.query(
    `SELECT id, orden, unidad, huerta, descripcion, seccion, motivo, eliminado_por, eliminado_en, restaurado_por, restaurado_en
       FROM ordenes_eliminadas ORDER BY eliminado_en DESC, id DESC LIMIT 1000`);
  // Las que se borraron antes de guardar copia: solo quedó la auditoría (sin restaurar).
  const [aud] = await pool.query(
    `SELECT a.registro, a.accion, a.usuario, a.detalle, a.creado_en FROM auditoria a
      WHERE a.tabla = 'reportes' AND a.accion IN ('eliminar', 'auto-cancelar')
        AND NOT EXISTS (SELECT 1 FROM ordenes_eliminadas e WHERE e.orden = a.registro AND ABS(TIMESTAMPDIFF(SECOND, e.eliminado_en, a.creado_en)) < 120)
      ORDER BY a.creado_en DESC LIMIT 1000`);
  const [existen] = await pool.query('SELECT orden FROM reportes WHERE orden IN (?)', [rows.map((r) => r.orden).concat(aud.map((a) => a.registro)).concat([''])]);
  const vivas = new Set(existen.map((x) => x.orden));
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const lista = rows.map((r) => ({ id: r.id, orden: r.orden, unidad: r.unidad || '', huerta: r.huerta || '', descripcion: r.descripcion || '', seccion: r.seccion || 'principal',
    motivo: r.motivo || '', eliminadoPor: r.eliminado_por || '', eliminadoEn: isoOrNull(r.eliminado_en), restauradoPor: r.restaurado_por || '', restauradoEn: isoOrNull(r.restaurado_en),
    existe: vivas.has(r.orden), copia: true }))
    .concat(aud.map((a) => {
      const det = String(a.detalle || '');
      const i = det.indexOf(' — ');
      const auto = a.accion === 'auto-cancelar';
      return { id: null, orden: a.registro, unidad: i >= 0 ? det.slice(0, i) : det, huerta: '', descripcion: auto ? '(servicio preventivo)' : (i >= 0 ? det.slice(i + 3).replace(/ · Motivo: .*$/, '') : ''), seccion: '',
        motivo: auto ? (i >= 0 ? det.slice(i + 3) : 'Se canceló sola') : ((/ · Motivo: (.*)$/.exec(det) || [])[1] || ''), eliminadoPor: a.usuario || '', eliminadoEn: isoOrNull(a.creado_en), restauradoPor: '', restauradoEn: null, existe: vivas.has(a.registro), copia: false };
    }))
    .filter((x) => !x.huerta || huertaPermitida_(huertasRestringidas, x.huerta))
    .sort((a, b) => String(b.eliminadoEn || '').localeCompare(String(a.eliminadoEn || '')));
  return { success: true, ordenes: lista };
}
// Dic-2026 (OF-00722): una orden borrada sin copia (antes de nov-2026 o cancelada
// sola por el preventivo) se recrea con el mismo folio para que sus
// cotizaciones/OC vuelvan a tener orden. Unidad: la de la bitácora.
async function recrearOrdenSinCopia(code, nombreUsuario, orden) {
  await requierePermisoPanel_(code, nombreUsuario, PERMISOS_ORDENES_, 'capturar');
  orden = String(orden || '').trim();
  const [ya] = await pool.query('SELECT id FROM reportes WHERE orden = ?', [orden]);
  if (ya.length) return { success: false, error: 'La orden ' + orden + ' ya existe.' };
  const [aud] = await pool.query("SELECT accion, detalle, creado_en FROM auditoria WHERE tabla = 'reportes' AND registro = ? AND accion IN ('eliminar', 'auto-cancelar') ORDER BY id DESC LIMIT 1", [orden]);
  if (!aud.length) return { success: false, error: 'No hay registro de que se haya eliminado la orden ' + orden + '.' };
  const det = String(aud[0].detalle || '');
  const i = det.indexOf(' — ');
  const unidadTxt = (i >= 0 ? det.slice(0, i) : det).trim();
  const [mq] = await pool.query('SELECT codigo_unidad, unidad FROM maquinaria WHERE TRIM(unidad) = ? OR codigo_unidad = ? LIMIT 1', [unidadTxt, unidadTxt]);
  const cod = mq.length ? mq[0].codigo_unidad : '';
  const [ult] = cod ? await pool.query("SELECT huerta FROM reportes WHERE codigo_unidad = ? AND huerta IS NOT NULL AND huerta <> '' ORDER BY fecha DESC LIMIT 1", [cod]) : [[]];
  const [sol] = await pool.query('SELECT MIN(creado_en) AS f FROM solicitudes_cotizacion WHERE orden = ?', [orden]);
  const fecha = (sol[0] && sol[0].f) || aud[0].creado_en || new Date();
  const fTxt = new Date(aud[0].creado_en).toLocaleString('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'short', timeStyle: 'short' });
  const descripcion = aud[0].accion === 'auto-cancelar'
    ? 'SERVICIO PREVENTIVO (orden recreada: se había cancelado sola el ' + fTxt + ')'
    : ((i >= 0 ? det.slice(i + 3).replace(/ · Motivo: .*$/, '') : '') || 'Orden recreada') + ' (recreada)';
  await pool.query('INSERT INTO reportes (orden, codigo_unidad, unidad, huerta, descripcion, nombre, fecha) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [orden, cod, mq.length ? mq[0].unidad : unidadTxt, (ult[0] && ult[0].huerta) || '', descripcion, (nombreUsuario || '').toString().trim() || 'Desconocido', fecha]);
  await agregarObservacionOrden_(orden, (nombreUsuario || 'Alguien') + ' recreó esta orden (se había ' + (aud[0].accion === 'auto-cancelar' ? 'cancelado sola' : 'eliminado') + ' sin copia). Revisa huerta y descripción.');
  await registrarAuditoria_('reportes', orden, 'recrear', nombreUsuario, unidadTxt);
  return { success: true, orden, unidadEncontrada: !!cod };
}
// Las fechas del JSON vienen como texto ISO: se regresan a Date para que mysql2 las guarde igual.
function valorRestaurar_(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) ? new Date(v) : (v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v); }
async function restaurarOrdenEliminada(code, nombreUsuario, id) {
  const [[e]] = await pool.query('SELECT * FROM ordenes_eliminadas WHERE id = ?', [Number(id) || 0]);
  if (!e) return { success: false, error: 'No se encontró esa orden eliminada.' };
  await requierePermisoPanel_(code, nombreUsuario, permisoDeSeccionOrden_(e.seccion), 'capturar');
  if (e.restaurado_en) return { success: false, error: 'Esa orden ya se restauró.' };
  const [ya] = await pool.query('SELECT id FROM reportes WHERE orden = ?', [e.orden]);
  if (ya.length) return { success: false, error: 'Ya existe otra orden con el folio ' + e.orden + '; no se puede restaurar encima.' };
  let datos; try { datos = JSON.parse(e.datos || '{}'); } catch (err) { return { success: false, error: 'La copia de la orden está dañada.' }; }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const tabla of ['reportes', 'mantenimiento_ordenes', 'reportes_fotos']) {
      const filas = Array.isArray(datos[tabla]) ? datos[tabla] : [];
      if (!filas.length) continue;
      const [colsBd] = await conn.query('SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ?', [tabla]);
      const validas = new Set(colsBd.map((x) => x.c));
      for (const f of filas) {
        const cols = Object.keys(f).filter((k) => validas.has(k));
        let [dup] = cols.includes('id') ? await conn.query('SELECT id FROM ' + tabla + ' WHERE id = ?', [f.id]) : [[]];
        const usar = dup.length ? cols.filter((k) => k !== 'id') : cols;   // si el id ya se ocupó, toma uno nuevo
        await conn.query('INSERT INTO ' + tabla + ' (' + usar.map((k) => '`' + k + '`').join(', ') + ') VALUES (' + usar.map(() => '?').join(', ') + ')', usar.map((k) => valorRestaurar_(f[k])));
      }
    }
    await conn.query('UPDATE ordenes_eliminadas SET restaurado_por = ?, restaurado_en = NOW() WHERE id = ?', [(nombreUsuario || '').toString().trim() || 'Desconocido', e.id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    return { success: false, error: 'No se pudo restaurar: ' + err.message };
  } finally { conn.release(); }
  await registrarAuditoria_('reportes', e.orden, 'restaurar', nombreUsuario, (e.unidad || '') + ' — ' + (e.descripcion || ''));
  return { success: true, orden: e.orden };
}

// ---------------------------------------------------------------
// Diesel
// ---------------------------------------------------------------

async function submitDiesel(data) {
  data = data || {};
  try {
    data.unidadLabel = await nombreUnidadCatalogo_(data.unidad, data.unidadLabel);
    if (data.implemento) data.implementoLabel = await nombreUnidadCatalogo_(data.implemento, data.implementoLabel);
    const folio = await siguienteFolio_(pool, 'diesel', 'DSL', 5);
    await pool.query(
      `INSERT INTO diesel
        (folio, codigo_unidad, unidad, huerta, litros, lectura, nombre, fecha, codigo_implemento, implemento)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?)`,
      [
        folio,
        data.unidad || '',
        data.unidadLabel || '',
        data.huerta || '',
        data.litros || 0,
        data.lectura === '' || data.lectura === undefined ? null : data.lectura,
        data.nombre || '',
        data.implemento || null,
        data.implementoLabel || null,
      ]
    );
    return { success: true, folio };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function getCargasDiesel(code, nombreUsuario, incluirEliminados) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const condicionesDiesel = [];
  const paramsDiesel = [];
  if (!incluirEliminados) condicionesDiesel.push('d.eliminado = 0');
  if (huertasRestringidas) {
    condicionesDiesel.push('UPPER(TRIM(d.huerta)) IN (?)');
    paramsDiesel.push(huertasRestringidas);
  }
  const whereDiesel = condicionesDiesel.length > 0 ? ' WHERE ' + condicionesDiesel.join(' AND ') : '';
  const [rows] = await pool.query(
    DIESEL_SELECT + whereDiesel + ' ORDER BY d.id DESC',
    paramsDiesel
  );

  // Rendimiento máximo aceptable configurado por equipo (litros por hora de
  // labor), para poder marcar en rojo las capturas cuyo rendimiento calculado
  // salió por encima de ese límite. NULL/ausente = sin límite configurado.
  const [maqRows] = await pool.query('SELECT codigo_unidad AS CodigoUnidad, rendimiento_max AS RendimientoMax, horas_max AS HorasMax FROM maquinaria');
  const rendimientoMaxPorUnidad = {};
  const horasMaxPorUnidad = {};
  maqRows.forEach((m) => {
    rendimientoMaxPorUnidad[m.CodigoUnidad] = m.RendimientoMax === null || m.RendimientoMax === undefined ? null : Number(m.RendimientoMax);
    horasMaxPorUnidad[m.CodigoUnidad] = m.HorasMax === null || m.HorasMax === undefined ? null : Number(m.HorasMax);
  });

  // Para cada carga, buscamos cuál fue la lectura (odómetro/horómetro)
  // registrada la vez anterior para esa MISMA unidad, y calculamos cuántas
  // horas/kilómetros de labor pasaron entre esa lectura y la actual. Esto
  // se hace agrupando por unidad y ordenando cada grupo cronológicamente
  // (no por id, por si alguna carga se capturó fuera de orden), sin alterar
  // el orden general en el que se devuelven las filas (más reciente primero).
  const porUnidad = {};
  rows.forEach((r) => {
    const clave = r.CodigoUnidad || '';
    if (!porUnidad[clave]) porUnidad[clave] = [];
    porUnidad[clave].push(r);
  });

  const anteriorPorId = {};
  Object.keys(porUnidad).forEach((clave) => {
    const grupo = porUnidad[clave].slice().sort((a, b) => {
      const fa = a.Fecha ? new Date(a.Fecha).getTime() : 0;
      const fb = b.Fecha ? new Date(b.Fecha).getTime() : 0;
      if (fa !== fb) return fa - fb;
      return (a.Id || 0) - (b.Id || 0);
    });
    let lecturaPrevia = null;
    grupo.forEach((r) => {
      const lecturaActual = r.Lectura === null || r.Lectura === undefined || r.Lectura === '' ? null : Number(r.Lectura);
      const lecturaActualValida = lecturaActual !== null && !Number.isNaN(lecturaActual);

      let lecturaAnterior = null;
      let horasLabor = null;
      if (lecturaPrevia !== null && lecturaActualValida) {
        lecturaAnterior = lecturaPrevia;
        horasLabor = lecturaActual - lecturaPrevia;
      }
      anteriorPorId[r.Id] = { lecturaAnterior, horasLabor };

      if (lecturaActualValida) lecturaPrevia = lecturaActual;
    });
  });

  const normalizadas = normalizaFilas(rows);
  normalizadas.forEach((r) => {
    const extra = anteriorPorId[r.Id] || { lecturaAnterior: null, horasLabor: null };
    r.LecturaAnterior = extra.lecturaAnterior;
    r.HorasLabor = extra.horasLabor;

    // Rendimiento = litros entre horas de labor. Solo se calcula si hay
    // horas de labor positivas (si no hay lectura anterior, o las horas
    // salieron en 0 o negativas por una lectura capturada fuera de orden,
    // no se puede calcular un rendimiento confiable).
    const litros = r.Litros === null || r.Litros === undefined || r.Litros === '' ? null : Number(r.Litros);
    const horas = extra.horasLabor;
    if (litros !== null && !Number.isNaN(litros) && horas !== null && horas !== undefined && horas > 0) {
      r.Rendimiento = Math.round((litros / horas) * 100) / 100;
    } else {
      r.Rendimiento = null;
    }
    r.RendimientoMax = Object.prototype.hasOwnProperty.call(rendimientoMaxPorUnidad, r.CodigoUnidad)
      ? rendimientoMaxPorUnidad[r.CodigoUnidad]
      : null;
    r.HorasMax = Object.prototype.hasOwnProperty.call(horasMaxPorUnidad, r.CodigoUnidad)
      ? horasMaxPorUnidad[r.CodigoUnidad]
      : null;
  });
  return normalizadas;
}

// Staff: captura manualmente una carga de diesel NUEVA desde el Panel (a
// diferencia de submitDiesel(), que es la que usa Taller.html — esta es
// aparte para no tocar ese flujo). El campo "Cargó" siempre se llena con el
// usuario que inició sesión en el Panel, igual que en editarCargaDiesel.
async function crearCargaDieselPanel(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  try {
    const huerta = (data.huerta || '').toString().trim();
    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const litros = Number(data.litros);
    const lectura = (data.lectura === '' || data.lectura === undefined || data.lectura === null) ? null : Number(data.lectura);
    const fecha = normalizarFechaLocal_(data.fecha);
    const codigoImplemento = (data.implemento || '').toString().trim() || null;
    const implementoLabel = (data.implementoLabel || '').toString().trim() || null;
    const nombre = (nombreUsuario || '').toString().trim();
    const operador = (data.operador || '').toString().trim() || null;

    if (!huerta) return { success: false, error: 'Selecciona la huerta.' };
    if (!codigoUnidad) return { success: false, error: 'Selecciona la unidad.' };
    if (!litros || litros <= 0) return { success: false, error: 'Escribe una cantidad de litros válida.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha.' };
    if (!nombre) return { success: false, error: 'No se pudo identificar quién captura la carga.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a capturar diesel en la huerta ' + huerta + '.' };
    }

    const folio = await siguienteFolio_(pool, 'diesel', 'DSL', 5);
    const [result] = await pool.query(
      `INSERT INTO diesel
        (folio, codigo_unidad, unidad, huerta, litros, lectura, nombre, operador, fecha, codigo_implemento, implemento)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [folio, codigoUnidad, unidadLabel, huerta, litros, lectura, nombre, operador, fecha, codigoImplemento, implementoLabel]
    );
    await registrarAuditoria_('diesel', result.insertId, 'crear', nombreUsuario, unidadLabel + ' — ' + litros + ' L');
    return { success: true, id: result.insertId, folio };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: corrige una carga de diesel ya registrada, desde el Panel. Deja
// constancia de quién y cuándo la modificó (modificado_por/modificado_en) —
// nombreUsuario es el usuario que inició sesión en el Panel (ver
// validarUsuario), no el "nombre" original de quien cargó el diesel.
async function editarCargaDiesel(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, codigo_unidad, unidad, huerta FROM diesel WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta carga (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    const codigoUnidadOriginal = rows[0].codigo_unidad;

    const huerta = (data.huerta || '').toString().trim();
    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const litros = Number(data.litros);
    const lectura = (data.lectura === '' || data.lectura === undefined || data.lectura === null) ? null : Number(data.lectura);
    const fecha = normalizarFechaLocal_(data.fecha);
    const codigoImplemento = (data.implemento || '').toString().trim() || null;
    const implementoLabel = (data.implementoLabel || '').toString().trim() || null;
    const operador = (data.operador || '').toString().trim() || null;

    if (!huerta) return { success: false, error: 'Selecciona la huerta.' };
    if (!codigoUnidad) return { success: false, error: 'Selecciona la unidad.' };
    if (!litros || litros <= 0) return { success: false, error: 'Escribe una cantidad de litros válida.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha.' };
    if (!huertaPermitida_(huertasRestringidas, huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a mover esta carga a la huerta ' + huerta + '.' };
    }

    const modificadoPor = (nombreUsuario || '').toString().trim() || null;

    await pool.query(
      `UPDATE diesel SET codigo_unidad = ?, unidad = ?, huerta = ?, litros = ?, lectura = ?, operador = ?, fecha = ?,
        codigo_implemento = ?, implemento = ?, modificado_por = ?, modificado_en = NOW()
       WHERE id = ?`,
      [codigoUnidad, unidadLabel, huerta, litros, lectura, operador, fecha, codigoImplemento, implementoLabel, modificadoPor, idNum]
    );
    await registrarAuditoria_('diesel', idNum, 'editar', nombreUsuario, unidadLabel + ' — ' + litros + ' L');
    // Si esta carga traía la lectura que se estaba usando como "lectura
    // actual" de algún preventivo (p. ej. se había capturado mal y disparó
    // una orden automática), al corregirla puede que ese equipo ya no esté
    // vencido — revisa y cancela esas órdenes. Se revisan tanto la unidad
    // original como la nueva, por si la carga se reasignó de equipo.
    await cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidadOriginal, nombreUsuario);
    if (codigoUnidad !== codigoUnidadOriginal) {
      await cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidad, nombreUsuario);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: elimina (borrado suave) una carga de diesel desde el Panel. No
// borra la fila — la marca eliminado=1 con quién y cuándo, para que se
// pueda ver/restaurar después con "Mostrar eliminados" (ver
// getCargasDiesel/restaurarCargaDiesel). getCargasDiesel calcula
// "Anterior" y "Horas de labor" al vuelo cada vez que se piden las cargas
// ACTIVAS, así que en cuanto se elimina una captura de en medio, la
// siguiente carga de esa misma unidad automáticamente vuelve a
// compararse contra la que quedó antes de ella (ya no contra la que se
// acaba de eliminar).
async function eliminarCargaDiesel(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, codigo_unidad, unidad, litros, huerta, eliminado FROM diesel WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta carga (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    if (rows[0].eliminado) return { success: false, error: 'Esa carga ya estaba eliminada.' };
    const eliminadoPor = (nombreUsuario || '').toString().trim() || null;
    await pool.query(
      'UPDATE diesel SET eliminado = 1, eliminado_por = ?, eliminado_en = NOW() WHERE id = ?',
      [eliminadoPor, idNum]
    );
    await registrarAuditoria_('diesel', idNum, 'eliminar', nombreUsuario, (rows[0].unidad || '') + ' — ' + rows[0].litros + ' L');
    // Si esta carga era la que se estaba usando como "lectura actual" de
    // algún preventivo, al borrarla el equipo puede volver a su lectura
    // anterior (o quedarse sin ninguna) y dejar de estar vencido.
    await cancelarOrdenesPreventivasYaNoVencidas_(rows[0].codigo_unidad, nombreUsuario);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: revierte una eliminación de carga de diesel (botón "Restaurar",
// visible solo con "Mostrar eliminados" activo).
async function restaurarCargaDiesel(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, unidad, litros, huerta, eliminado FROM diesel WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta carga (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    if (!rows[0].eliminado) return { success: false, error: 'Esa carga no estaba eliminada.' };
    await pool.query('UPDATE diesel SET eliminado = 0, eliminado_por = NULL, eliminado_en = NULL WHERE id = ?', [idNum]);
    await registrarAuditoria_('diesel', idNum, 'restaurar', nombreUsuario, (rows[0].unidad || '') + ' — ' + rows[0].litros + ' L');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Debe coincidir con la constante HUERTAS de public/Panel.html — se usa
// aquí solo como ayuda para que la IA tenga contra qué comparar el nombre
// de huerta que lea en el encabezado de la bitácora.
const HUERTAS_DIESEL_ = [
  'ALMA LUCIA', 'AURORA', 'BRILLANTE', 'GUADALUPE', 'LA CRUZ', 'MATA CAZUELA',
  'MATA DE GALLO', 'NIDO DE AGUILA', 'ORGANITO', 'PASO LIMON', 'RANCHO NUEVO',
  'SAN CENOVIO', 'SAN JOACHIN', 'SANTA EULALIA',
];

// Staff (Panel, pestaña Diesel): recibe una o varias fotos de bitácoras
// "Control Diesel" llenadas a mano (igual que en Combustible Automotriz, se
// puede mandar varias de un jalón) y le pide a la IA que las lea TODAS en
// un solo llamado y regrese, por cada renglón con datos de CUALQUIERA de
// las fotos, los campos que ya usa una carga de diesel normal (fecha,
// unidad, huerta, litros, lectura/horómetro) — todos juntos en una sola
// lista, sin agrupar por foto (la tabla de revisión no distingue de qué
// foto salió cada renglón, igual que antes cuando solo se admitía una).
// NO guarda nada todavía — regresa los renglones para que el capturista
// los revise, corrija lo que haga falta y los guarde con
// guardarCargasDieselLote().
async function leerBitacoraDiesel(code, nombreUsuario, fotosDataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  if (!Array.isArray(fotosDataUrl) || fotosDataUrl.length === 0) {
    throw new Error('No se recibió ninguna foto.');
  }

  const [maqRows] = await pool.query(
    `SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad FROM maquinaria WHERE usa_diesel = 1 AND baja_fecha IS NULL ORDER BY unidad`
  );
  if (maqRows.length === 0) {
    throw new Error(
      'Todavía no hay ningún equipo marcado como "Funciona con diesel" en el Catálogo, así que no hay ' +
        'con qué comparar los tractores de la bitácora. Marca primero esos equipos en el Catálogo.'
    );
  }
  // Implementos (accesorios que se enganchan a un tractor, p.ej. "IA058-
  // CHAPEADORA.15") — mismo criterio que usa el modal de captura manual
  // (equiposDieselPermitidos/implementos en Panel.html): cualquier equipo
  // del Catálogo cuyo código empiece con "IA", sin filtrar por "Funciona
  // con diesel" (el implemento en sí no carga diesel, el tractor sí).
  const [implRows] = await pool.query(
    `SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad FROM maquinaria
     WHERE UPPER(TRIM(COALESCE(unidad, codigo_unidad))) LIKE 'IA%' AND baja_fecha IS NULL ORDER BY unidad`
  );
  const listaEquipos = maqRows.map((m) => '- ' + m.CodigoUnidad + ' (' + m.Unidad + ')').join('\n');
  const listaImplementos = implRows.map((m) => '- ' + m.CodigoUnidad + ' (' + m.Unidad + ')').join('\n');
  const listaHuertas = HUERTAS_DIESEL_.join(', ');

  // Fecha de hoy (servidor), en AAAA-MM-DD: se le pasa a la IA como
  // referencia para inferir el año (y a veces el mes) de las fechas de la
  // bitácora, que casi nunca se anotan completas a mano.
  const hoy = new Date();
  const hoyIso =
    hoy.getFullYear() + '-' + String(hoy.getMonth() + 1).padStart(2, '0') + '-' + String(hoy.getDate()).padStart(2, '0');

  // Formato de salida compacto (arreglo de arreglos, con el orden de
  // columnas fijo, en vez de un objeto con llaves repetidas en cada
  // renglón) — la IA tiene que escribir menos para bitácoras de varios
  // renglones, lo que ayuda a que termine más rápido.
  //
  // La fecha SÍ se le vuelve a pedir a la IA (se había quitado, pero el
  // capturista prefiere ver el día que trae cada renglón y decidir él
  // mismo cuáles quitar de la captura — por ejemplo, días que ya había
  // capturado antes de una bitácora que se llena varios días seguidos —
  // en vez de que el sistema le asigne un día por default y tenga que
  // corregirlo a mano renglón por renglón). No se descarta ningún renglón
  // por su fecha: todos se muestran para que el capturista los revise y
  // quite los que no quiera con la ✕ — ver el frontend de "Capturar
  // bitácora por foto" / guardarCargasDieselLote.
  const n = fotosDataUrl.length;
  const prompt =
    'Te mando ' + n + ' foto(s) (cada una está marcada arriba como "Foto #N:") de bitácoras de "Control Diesel" ' +
    'llenadas a mano en papel por personal de campo — cada foto es una hoja de bitácora, y puede traer varios ' +
    'renglones. Cada renglón representa una carga de diesel a un tractor.\n\n' +
    'Léelas todas con cuidado y regresa ÚNICAMENTE un arreglo JSON de arreglos (sin texto antes ni después, sin ' +
    'explicación, sin marcar código) con TODOS los renglones que tengan datos de TODAS las fotos juntos en una ' +
    'sola lista (ignora los renglones vacíos; no agrupes ni separes la respuesta por foto, ni marques de cuál ' +
    'foto salió cada renglón). Cada renglón es un arreglo de EXACTAMENTE 8 posiciones, en este orden:\n\n' +
    '1. La fecha de ese renglón (columna FECHA), en formato "AAAA-MM-DD". La bitácora normalmente NO trae el ' +
    'año, y a veces la fecha solo se anota una vez al inicio de un grupo de renglones del mismo día (los ' +
    'siguientes renglones sin fecha propia son del mismo día que el último que sí la tenía, DENTRO DE LA MISMA ' +
    'FOTO — nunca le copies la fecha a un renglón de una foto distinta). Hoy es ' +
    hoyIso +
    '; esta bitácora normalmente se captura pocos días después de llenarse, así que usa esa fecha como ' +
    'referencia para inferir el año (y el mes, si solo viene el día). Si de verdad no se puede leer ni ' +
    'inferir, usa null — no inventes una fecha.\n' +
    '2. Tal cual está escrito el tractor/código en la columna "TRACTOR" (ej. "AF=571"), sin interpretar.\n' +
    '3. El "codigo_unidad" (la parte ANTES del paréntesis) de la siguiente lista de equipos conocidos que ' +
    'mejor corresponda a la posición 2. En la bitácora el tractor casi siempre se anota abreviado o distinto ' +
    'a como está en el catálogo (por ejemplo solo un número corto, sin letras ni guiones) — compara con ' +
    'cuidado la posición 2 contra CADA equipo de la lista, tanto contra su codigo_unidad como contra su ' +
    'nombre entre paréntesis, buscando coincidencias parciales o números en común, antes de decidir que no ' +
    'hay ninguno. Solo usa "" si de verdad no hay ningún equipo de la lista que pueda corresponder.\n' +
    '4. El número de la columna de horómetro FINAL, o null si no se puede leer.\n' +
    '5. El número de la columna "TOTAL LITROS", como número (o null si no se puede leer).\n' +
    '6. Si la bitácora trae un encabezado de HUERTA que aplica a toda la hoja, el nombre de esta lista de ' +
    'huertas conocidas que mejor corresponda; si no se puede determinar, usa "".\n' +
    '7. Tal cual está escrito en la columna IMPLEMENTO o APERO de ese renglón (el accesorio que traía ' +
    'enganchado el tractor, por ejemplo una chapeadora, aspersora, subsuelo, rastra, fertilizadora, etc.), sin ' +
    'interpretar — usa "" si esa bitácora no tiene esa columna o el renglón no trae nada anotado ahí.\n' +
    '8. El "codigo_unidad" (empieza con "IA") de la siguiente lista de implementos conocidos que mejor ' +
    'corresponda a la posición 7, con el mismo criterio de comparación que usaste para la posición 3 (coincidencias ' +
    'parciales, abreviado, etc.); usa "" si la posición 7 vino vacía o no hay ningún implemento de la lista que ' +
    'corresponda.\n\n' +
    'Ejemplo de un renglón: ["2026-09-16","AF=571","AF-571-L3800",1234.5,25,"SANTA EULALIA","Chapeadora","IA058-CHAPEADORA.15"]\n\n' +
    'Lista de equipos conocidos (codigo_unidad y nombre) que ya cargan diesel:\n' +
    listaEquipos +
    '\n\nLista de implementos conocidos (codigo_unidad y nombre):\n' +
    listaImplementos +
    '\n\nLista de huertas conocidas:\n' +
    listaHuertas +
    '\n\nResponde SOLO con el arreglo JSON de arreglos (todos los renglones de todas las fotos juntos), nada más.';

  const textoRespuesta = await preguntarleAClaudeSobreImagenes_(fotosDataUrl, prompt);
  const filas = extraerJson_(textoRespuesta);
  if (!Array.isArray(filas)) throw new Error('La IA no regresó una lista de renglones.');

  const mapaEquipos = {};
  maqRows.forEach((m) => {
    mapaEquipos[m.CodigoUnidad] = m.Unidad;
  });
  const mapaImplementos = {};
  implRows.forEach((m) => {
    mapaImplementos[m.CodigoUnidad] = m.Unidad;
  });

  // AAAA-MM-DD válido (no revisa que el día/mes existan de verdad — con eso
  // basta para decidir si se usa o se descarta, el frontend ya trae su
  // propio manejo de fechas raras vía el selector "Otro día...").
  const FECHA_VALIDA_RE = /^\d{4}-\d{2}-\d{2}$/;

  const normalizadas = filas.map((f) => {
    // Compatibilidad: si por alguna razón la IA regresa el formato viejo
    // sin fecha (5 posiciones) en vez de las 6-8 que se le piden ahora, no
    // se rompe — simplemente esos renglones quedan sin fecha (el frontend
    // les asigna un día por default) en vez de tronar toda la lectura.
    // Igual para el implemento (posiciones 7-8): si la IA regresó el
    // formato viejo de 6 posiciones sin implemento, esos renglones
    // simplemente quedan sin implemento detectado (se puede elegir a mano).
    const esArreglo = Array.isArray(f);
    const tieneFecha = esArreglo && f.length >= 6;
    const offset = tieneFecha ? 1 : 0;
    const rawFecha = tieneFecha ? f[0] : f && f.fecha;
    const rawTractorTexto = esArreglo ? f[offset] : f && f.tractorTexto;
    const rawCodigoUnidad = esArreglo ? f[offset + 1] : f && f.codigoUnidad;
    const rawHorometroFinal = esArreglo ? f[offset + 2] : f && f.horometroFinal;
    const rawLitros = esArreglo ? f[offset + 3] : f && f.litros;
    const rawHuerta = esArreglo ? f[offset + 4] : f && f.huerta;
    const tieneImplemento = esArreglo && f.length >= offset + 7;
    const rawImplementoTexto = tieneImplemento ? f[offset + 5] : f && f.implementoTexto;
    const rawCodigoImplemento = tieneImplemento ? f[offset + 6] : f && f.codigoImplemento;

    const fechaLeida = (rawFecha || '').toString().trim();
    const codigoUnidad = (rawCodigoUnidad || '').toString().trim();
    const coincide = Object.prototype.hasOwnProperty.call(mapaEquipos, codigoUnidad);
    const codigoImplemento = (rawCodigoImplemento || '').toString().trim();
    const coincideImplemento = Object.prototype.hasOwnProperty.call(mapaImplementos, codigoImplemento);
    const litros = rawLitros === null || rawLitros === undefined || rawLitros === '' ? null : Number(rawLitros);
    const horometroFinal =
      rawHorometroFinal === null || rawHorometroFinal === undefined || rawHorometroFinal === ''
        ? null
        : Number(rawHorometroFinal);
    const huertaLeida = (rawHuerta || '').toString().trim().toUpperCase();
    return {
      // Cadena vacía si la IA no pudo leer/inferir la fecha de este
      // renglón — el frontend la detecta y le asigna un día por default
      // (en vez de dejarlo sin nada), para no perder el renglón.
      fecha: FECHA_VALIDA_RE.test(fechaLeida) ? fechaLeida : '',
      tractorTexto: (rawTractorTexto || '').toString().trim(),
      codigoUnidad: coincide ? codigoUnidad : '',
      unidadLabel: coincide ? mapaEquipos[codigoUnidad] : '',
      lectura: horometroFinal !== null && !Number.isNaN(horometroFinal) ? horometroFinal : null,
      litros: litros !== null && !Number.isNaN(litros) ? litros : null,
      huerta: HUERTAS_DIESEL_.indexOf(huertaLeida) !== -1 ? huertaLeida : '',
      implementoTexto: (rawImplementoTexto || '').toString().trim(),
      codigoImplemento: coincideImplemento ? codigoImplemento : '',
      implementoLabel: coincideImplemento ? mapaImplementos[codigoImplemento] : '',
    };
  });

  return { success: true, filas: normalizadas };
}

// Staff (Panel): guarda de un jalón varias cargas de diesel a la vez (las
// que vinieron de revisar/corregir la lectura por IA de una bitácora en
// foto — ver leerBitacoraDiesel). Cada renglón se valida y se guarda por
// separado con la misma lógica que crearCargaDieselPanel, así que un
// renglón con datos incompletos no impide que se guarden los demás; el
// capturista siempre queda logueado como quien cargó ("nombre"), igual que
// en la captura manual.
async function guardarCargasDieselLote(code, nombreUsuario, cargas) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  if (!Array.isArray(cargas) || cargas.length === 0) {
    return { success: false, error: 'No hay renglones para guardar.' };
  }
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) return { success: false, error: 'No se pudo identificar quién captura la carga.' };
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);

  const guardadas = [];
  const errores = [];
  for (let i = 0; i < cargas.length; i++) {
    const data = cargas[i] || {};
    try {
      const huerta = (data.huerta || '').toString().trim();
      const codigoUnidad = (data.unidad || '').toString().trim();
      const unidadLabel = (data.unidadLabel || '').toString().trim();
      const codigoImplemento = (data.implemento || '').toString().trim() || null;
      const implementoLabel = codigoImplemento ? (data.implementoLabel || '').toString().trim() || null : null;
      const litros = Number(data.litros);
      const lectura =
        data.lectura === '' || data.lectura === undefined || data.lectura === null ? null : Number(data.lectura);
      const fecha = normalizarFechaLocal_(data.fecha);

      if (!huerta) throw new Error('Falta la huerta.');
      if (!huertaPermitida_(huertasRestringidas, huerta)) throw new Error('Tu usuario no tiene acceso a la huerta ' + huerta + '.');
      if (!codigoUnidad) throw new Error('Falta seleccionar la unidad.');
      if (!litros || Number.isNaN(litros) || litros <= 0) throw new Error('Litros inválidos.');
      if (!fecha) throw new Error('Fecha inválida.');

      const folio = await siguienteFolio_(pool, 'diesel', 'DSL', 5);
      const [result] = await pool.query(
        `INSERT INTO diesel (folio, codigo_unidad, unidad, huerta, litros, lectura, nombre, fecha, codigo_implemento, implemento)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [folio, codigoUnidad, unidadLabel, huerta, litros, lectura, nombre, fecha, codigoImplemento, implementoLabel]
      );
      await registrarAuditoria_('diesel', result.insertId, 'crear', nombreUsuario, unidadLabel + ' — ' + litros + ' L (bitácora foto)');
      guardadas.push({ index: i, id: result.insertId, folio });
    } catch (err) {
      errores.push({ index: i, error: err.message || err.toString() });
    }
  }
  return { success: errores.length === 0, guardadas, errores };
}

// ---------------------------------------------------------------
// Combustible Automotriz (autos/camionetas — aparte de diesel, que es solo
// para maquinaria agrícola). No maneja huerta ni implemento; sí guarda
// precio por litro y total, porque el ticket de la gasolinera los trae
// impresos. "lectura" es el odómetro (KM). Mismo patrón de borrado suave
// que diesel.
// ---------------------------------------------------------------

async function getCombustibleAutomotriz(code, nombreUsuario, incluirEliminados) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'visualizar');
  const [rows] = await pool.query(
    CA_SELECT + (incluirEliminados ? '' : ' WHERE c.eliminado = 0') + ' ORDER BY c.id DESC'
  );
  return normalizaFilas(rows);
}

// Busca en el Catálogo el "Tipo de combustible" (gasolina/diesel) marcado
// para este vehículo, para copiarlo a la carga que se esté guardando (ver
// la nota junto a maquinaria.combustible_automotriz_tipo en
// db/schema.sql). Si el vehículo no existe o no tiene nada marcado, se usa
// 'gasolina' — así ninguna carga se guarda con el campo vacío.
async function obtenerTipoCombustibleAutomotriz_(codigoUnidad) {
  if (!codigoUnidad) return 'gasolina';
  const [rows] = await pool.query('SELECT combustible_automotriz_tipo FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
  const tipo = rows.length ? String(rows[0].combustible_automotriz_tipo || '').toLowerCase() : '';
  return tipo === 'diesel' ? 'diesel' : 'gasolina';
}

// Staff: captura manualmente una carga de gasolina NUEVA desde el Panel. El
// campo "Cargó" siempre se llena con el usuario que inició sesión en el
// Panel, igual que en crearCargaDieselPanel/editarCargaGasolina. Si no
// viene el total pero sí litros y precio por litro, se calcula solo.
async function crearCargaGasolinaPanel(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  data = data || {};
  try {
    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const litros = Number(data.litros);
    const precioLitro =
      data.precioLitro === '' || data.precioLitro === undefined || data.precioLitro === null ? null : Number(data.precioLitro);
    let total = data.total === '' || data.total === undefined || data.total === null ? null : Number(data.total);
    if ((total === null || Number.isNaN(total)) && precioLitro !== null && !Number.isNaN(precioLitro) && litros) {
      total = Math.round(litros * precioLitro * 100) / 100;
    }
    const lectura = data.lectura === '' || data.lectura === undefined || data.lectura === null ? null : Number(data.lectura);
    const fecha = normalizarFechaLocal_(data.fecha);
    const nombre = (nombreUsuario || '').toString().trim();
    const empresa = (data.empresa || '').toString().trim() || null;
    const proveedor = (data.proveedor || '').toString().trim() || null;

    if (!codigoUnidad) return { success: false, error: 'Selecciona el vehículo.' };
    if (!litros || litros <= 0) return { success: false, error: 'Escribe una cantidad de litros válida.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha.' };
    if (!nombre) return { success: false, error: 'No se pudo identificar quién captura la carga.' };

    const tipoCombustible = await obtenerTipoCombustibleAutomotriz_(codigoUnidad);
    const folio = await siguienteFolio_(pool, 'combustible_automotriz', 'GAS', 5);
    const [result] = await pool.query(
      `INSERT INTO combustible_automotriz
        (folio, codigo_unidad, unidad, litros, precio_litro, total, lectura, tipo_combustible, empresa, proveedor, nombre, fecha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [folio, codigoUnidad, unidadLabel, litros, precioLitro, total, lectura, tipoCombustible, empresa, proveedor, nombre, fecha]
    );
    await registrarAuditoria_('combustible_automotriz', result.insertId, 'crear', nombreUsuario, unidadLabel + ' — ' + litros + ' L');
    return { success: true, id: result.insertId, folio };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: corrige una carga de gasolina ya registrada, desde el Panel.
async function editarCargaGasolina(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  data = data || {};
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, codigo_unidad, unidad FROM combustible_automotriz WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de gasolina.' };
    const codigoUnidadOriginal = rows[0].codigo_unidad;

    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const litros = Number(data.litros);
    const precioLitro =
      data.precioLitro === '' || data.precioLitro === undefined || data.precioLitro === null ? null : Number(data.precioLitro);
    let total = data.total === '' || data.total === undefined || data.total === null ? null : Number(data.total);
    if ((total === null || Number.isNaN(total)) && precioLitro !== null && !Number.isNaN(precioLitro) && litros) {
      total = Math.round(litros * precioLitro * 100) / 100;
    }
    const lectura = data.lectura === '' || data.lectura === undefined || data.lectura === null ? null : Number(data.lectura);
    const fecha = normalizarFechaLocal_(data.fecha);
    const empresa = (data.empresa || '').toString().trim() || null;
    const proveedor = (data.proveedor || '').toString().trim() || null;

    if (!codigoUnidad) return { success: false, error: 'Selecciona el vehículo.' };
    if (!litros || litros <= 0) return { success: false, error: 'Escribe una cantidad de litros válida.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha.' };

    const modificadoPor = (nombreUsuario || '').toString().trim() || null;
    // Se recalcula por si al editar también se cambió el vehículo — así la
    // carga queda marcada con el tipo de combustible del vehículo correcto.
    const tipoCombustible = await obtenerTipoCombustibleAutomotriz_(codigoUnidad);

    await pool.query(
      `UPDATE combustible_automotriz SET codigo_unidad = ?, unidad = ?, litros = ?, precio_litro = ?, total = ?,
        lectura = ?, tipo_combustible = ?, empresa = ?, proveedor = ?, fecha = ?, modificado_por = ?, modificado_en = NOW()
       WHERE id = ?`,
      [codigoUnidad, unidadLabel, litros, precioLitro, total, lectura, tipoCombustible, empresa, proveedor, fecha, modificadoPor, idNum]
    );
    await registrarAuditoria_('combustible_automotriz', idNum, 'editar', nombreUsuario, unidadLabel + ' — ' + litros + ' L');
    // Si esta carga traía la lectura (odómetro) que se estaba usando como
    // "lectura actual" de algún servicio de Servicios Automotrices, al
    // corregirla puede que ese vehículo ya no esté vencido — revisa y
    // cancela esas órdenes (mismo criterio que editarCargaDiesel). Se
    // revisan tanto el vehículo original como el nuevo, por si la carga se
    // reasignó de vehículo.
    await cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidadOriginal, nombreUsuario);
    if (codigoUnidad !== codigoUnidadOriginal) {
      await cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidad, nombreUsuario);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: elimina (borrado suave) una carga de gasolina desde el Panel.
async function eliminarCargaGasolina(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, codigo_unidad, unidad, litros, eliminado FROM combustible_automotriz WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de gasolina.' };
    if (rows[0].eliminado) return { success: false, error: 'Esa carga ya estaba eliminada.' };
    const eliminadoPor = (nombreUsuario || '').toString().trim() || null;
    await pool.query(
      'UPDATE combustible_automotriz SET eliminado = 1, eliminado_por = ?, eliminado_en = NOW() WHERE id = ?',
      [eliminadoPor, idNum]
    );
    await registrarAuditoria_('combustible_automotriz', idNum, 'eliminar', nombreUsuario, (rows[0].unidad || '') + ' — ' + rows[0].litros + ' L');
    // Si esta carga era la que se estaba usando como "lectura actual" de
    // algún servicio, al borrarla el vehículo puede volver a su lectura
    // anterior (o quedarse sin ninguna) y dejar de estar vencido.
    await cancelarOrdenesPreventivasYaNoVencidas_(rows[0].codigo_unidad, nombreUsuario);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: revierte una eliminación de carga de gasolina.
async function restaurarCargaGasolina(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la carga.' };
    const [rows] = await pool.query('SELECT id, unidad, litros, eliminado FROM combustible_automotriz WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa carga de gasolina.' };
    if (!rows[0].eliminado) return { success: false, error: 'Esa carga no estaba eliminada.' };
    await pool.query('UPDATE combustible_automotriz SET eliminado = 0, eliminado_por = NULL, eliminado_en = NULL WHERE id = ?', [idNum]);
    await registrarAuditoria_('combustible_automotriz', idNum, 'restaurar', nombreUsuario, (rows[0].unidad || '') + ' — ' + rows[0].litros + ' L');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff (Panel, pestaña Combustible Automotriz): recibe VARIAS fotos y le
// pide a la IA que las lea TODAS en un solo llamado. Cada foto puede traer
// un solo ticket o VARIOS tickets físicos juntos en una misma imagen (por
// ejemplo, varios tickets acomodados sobre una mesa y fotografiados de un
// jalón) — la IA identifica cada ticket individual por separado y regresa
// un renglón por cada uno (no uno por foto), con los campos de una carga de
// gasolina (de qué foto salió, fecha, vehículo, odómetro, litros, precio
// por litro, total). NO guarda nada todavía — regresa los renglones para
// que el capturista los revise, corrija lo que haga falta y los guarde con
// guardarCargasGasolinaLote().
async function leerTicketsGasolina(code, nombreUsuario, fotosDataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  if (!Array.isArray(fotosDataUrl) || fotosDataUrl.length === 0) {
    throw new Error('No se recibió ninguna foto.');
  }

  const [maqRows] = await pool.query(
    `SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad FROM maquinaria WHERE usa_gasolina = 1 AND baja_fecha IS NULL ORDER BY unidad`
  );
  if (maqRows.length === 0) {
    throw new Error(
      'Todavía no hay ningún vehículo marcado como "Funciona con gasolina" en el Catálogo, así que no hay ' +
        'con qué comparar los tickets. Marca primero esos vehículos en el Catálogo.'
    );
  }
  const listaVehiculos = maqRows.map((m) => '- ' + m.CodigoUnidad + ' (' + m.Unidad + ')').join('\n');

  const hoy = new Date();
  const hoyIso =
    hoy.getFullYear() + '-' + String(hoy.getMonth() + 1).padStart(2, '0') + '-' + String(hoy.getDate()).padStart(2, '0');

  const n = fotosDataUrl.length;
  const prompt =
    'Te mando ' + n + ' foto(s) (cada una está marcada arriba como "Foto #N:"). Cada foto puede traer UN SOLO ' +
    'ticket de gasolinera, o VARIOS tickets físicos distintos fotografiados juntos en una sola imagen (por ' +
    'ejemplo, varios tickets de papel acomodados uno junto a otro sobre una mesa o un escritorio, como en un ' +
    'montón o una fila) — revisa cada foto con cuidado buscando TODOS los tickets individuales que aparezcan en ' +
    'ella, no asumas que cada foto trae exactamente uno. Cada ticket individual es UNA carga de gasolina a UN ' +
    'vehículo. Léelos con cuidado y regresa ÚNICAMENTE un arreglo JSON de arreglos (sin texto antes ni después, ' +
    'sin explicación, sin marcar código), con UN RENGLÓN POR CADA TICKET INDIVIDUAL que identifiques en total ' +
    '(sumando los de todas las fotos) — si una foto trae 3 tickets, esa foto aporta 3 renglones; si algún ' +
    'ticket no se puede leer bien, de todos modos regresa su renglón con lo que sí se pudo leer y null en lo ' +
    'demás; nunca omitas un ticket que hayas detectado. Cada renglón es un arreglo de EXACTAMENTE 8 posiciones, ' +
    'en este orden:\n\n' +
    '1. El número de foto (1 a ' + n + ') en la que aparece este ticket, tal cual la etiqueta "Foto #N" de arriba ' +
    '— como número entero.\n' +
    '2. La fecha de compra del ticket (el campo tipo "Fecha Compra"), en formato "AAAA-MM-DD" (el ticket casi ' +
    'siempre trae el año completo impreso, no hay que inferirlo — solo reordénala a AAAA-MM-DD si viene como ' +
    'DD/MM/AAAA). Hoy es ' + hoyIso + ' por si acaso hace falta de referencia. Si de verdad no se puede leer, usa null.\n' +
    '3. Tal cual esté escrita a mano (normalmente una nota agregada después, junto al total) la identificación ' +
    'del vehículo — por ejemplo "AF 530" — sin interpretar. Si no hay ninguna nota a mano legible, usa "".\n' +
    '4. El "codigo_unidad" (la parte ANTES del paréntesis) de la siguiente lista de vehículos conocidos que ' +
    'mejor corresponda a la posición 3 — compara con cuidado, buscando coincidencias parciales o números en ' +
    'común, antes de decidir que no hay ninguno. Solo usa "" si de verdad no hay ningún vehículo de la lista que ' +
    'pueda corresponder, o si la posición 3 quedó vacía.\n' +
    '5. El número del campo "Odómetro" (kilometraje del vehículo), como número, o null si no se puede leer.\n' +
    '6. La cantidad de litros cargados (columna "Cantidad", en el renglón del producto de combustible que ' +
    'aparezca en el ticket — puede ser Magna, Premium O Diesel; usa el renglón que corresponda, no asumas que ' +
    'siempre es Magna/Premium), como número, o null si no se puede leer.\n' +
    '7. El precio por litro (columna tipo "$xLts"), como número, o null si no se puede leer.\n' +
    '8. El total pagado (columna "Pesos" o "Total"), como número, o null si no se puede leer.\n\n' +
    'Ejemplo de un renglón (ticket que salió en la Foto #2): [2,"2026-09-14","AF 530","AF-530-KIA",238728,64.844,23.85,1546.53]\n\n' +
    'Lista de vehículos conocidos (codigo_unidad y nombre) que ya cargan combustible aquí (algunos cargan ' +
    'gasolina y otros diesel, pero eso no cambia cómo se lee el ticket):\n' +
    listaVehiculos +
    '\n\nResponde SOLO con el arreglo JSON de arreglos, un renglón por cada ticket individual detectado, nada más.';

  const textoRespuesta = await preguntarleAClaudeSobreImagenes_(fotosDataUrl, prompt);
  const filas = extraerJson_(textoRespuesta);
  if (!Array.isArray(filas)) throw new Error('La IA no regresó una lista de renglones.');

  const mapaVehiculos = {};
  maqRows.forEach((m) => {
    mapaVehiculos[m.CodigoUnidad] = m.Unidad;
  });

  const FECHA_VALIDA_RE = /^\d{4}-\d{2}-\d{2}$/;
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const num = Number(v);
    return Number.isNaN(num) ? null : num;
  };

  const normalizadas = filas.map((f) => {
    const esArreglo = Array.isArray(f);
    const rawFotoIndice = esArreglo ? f[0] : f && (f.fotoIndice != null ? f.fotoIndice : f.foto);
    const rawFecha = esArreglo ? f[1] : f && f.fecha;
    const rawNota = esArreglo ? f[2] : f && f.nota;
    const rawCodigoUnidad = esArreglo ? f[3] : f && f.codigoUnidad;
    const rawLectura = esArreglo ? f[4] : f && f.lectura;
    const rawLitros = esArreglo ? f[5] : f && f.litros;
    const rawPrecioLitro = esArreglo ? f[6] : f && f.precioLitro;
    const rawTotal = esArreglo ? f[7] : f && f.total;

    const fechaLeida = (rawFecha || '').toString().trim();
    const codigoUnidad = (rawCodigoUnidad || '').toString().trim();
    const coincide = Object.prototype.hasOwnProperty.call(mapaVehiculos, codigoUnidad);

    // El número de foto que regresa la IA es 1-based ("Foto #1" es la
    // primera); aquí lo pasamos a índice 0-based dentro de fotosDataUrl
    // para que el frontend pueda mostrar la miniatura correcta. Si la IA no
    // lo mandó o mandó algo fuera de rango, usamos la foto 0 como respaldo
    // en vez de tronar — de todos modos el capturista ve la tabla completa
    // y puede corregir cualquier dato mal leído.
    const fotoNum = Number(rawFotoIndice);
    const fotoIdx = Number.isInteger(fotoNum) && fotoNum >= 1 && fotoNum <= n ? fotoNum - 1 : 0;

    return {
      fotoIdx: fotoIdx,
      fecha: FECHA_VALIDA_RE.test(fechaLeida) ? fechaLeida : '',
      notaVehiculo: (rawNota || '').toString().trim(),
      codigoUnidad: coincide ? codigoUnidad : '',
      unidadLabel: coincide ? mapaVehiculos[codigoUnidad] : '',
      lectura: numOrNull(rawLectura),
      litros: numOrNull(rawLitros),
      precioLitro: numOrNull(rawPrecioLitro),
      total: numOrNull(rawTotal),
    };
  });

  return { success: true, filas: normalizadas };
}

// Staff (Panel): guarda de un jalón varias cargas de gasolina a la vez (las
// que vinieron de revisar/corregir la lectura por IA de varios tickets en
// foto — ver leerTicketsGasolina). Cada renglón se valida y se guarda por
// separado con la misma lógica que crearCargaGasolinaPanel, así que un
// renglón con datos incompletos no impide que se guarden los demás.
async function guardarCargasGasolinaLote(code, nombreUsuario, cargas) {
  await requierePermisoPanel_(code, nombreUsuario, 'combustible_automotriz', 'capturar');
  if (!Array.isArray(cargas) || cargas.length === 0) {
    return { success: false, error: 'No hay renglones para guardar.' };
  }
  const nombre = (nombreUsuario || '').toString().trim();
  if (!nombre) return { success: false, error: 'No se pudo identificar quién captura la carga.' };

  const guardadas = [];
  const errores = [];
  for (let i = 0; i < cargas.length; i++) {
    const data = cargas[i] || {};
    try {
      const codigoUnidad = (data.unidad || '').toString().trim();
      const unidadLabel = (data.unidadLabel || '').toString().trim();
      const litros = Number(data.litros);
      const precioLitro =
        data.precioLitro === '' || data.precioLitro === undefined || data.precioLitro === null ? null : Number(data.precioLitro);
      let total = data.total === '' || data.total === undefined || data.total === null ? null : Number(data.total);
      if ((total === null || Number.isNaN(total)) && precioLitro !== null && !Number.isNaN(precioLitro) && litros) {
        total = Math.round(litros * precioLitro * 100) / 100;
      }
      const lectura =
        data.lectura === '' || data.lectura === undefined || data.lectura === null ? null : Number(data.lectura);
      const fecha = normalizarFechaLocal_(data.fecha);
      const empresa = (data.empresa || '').toString().trim() || null;
      const proveedor = (data.proveedor || '').toString().trim() || null;

      if (!codigoUnidad) throw new Error('Falta seleccionar el vehículo.');
      if (!litros || Number.isNaN(litros) || litros <= 0) throw new Error('Litros inválidos.');
      if (!fecha) throw new Error('Fecha inválida.');

      const tipoCombustible = await obtenerTipoCombustibleAutomotriz_(codigoUnidad);
      const folio = await siguienteFolio_(pool, 'combustible_automotriz', 'GAS', 5);
      const [result] = await pool.query(
        `INSERT INTO combustible_automotriz (folio, codigo_unidad, unidad, litros, precio_litro, total, lectura, tipo_combustible, empresa, proveedor, nombre, fecha)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [folio, codigoUnidad, unidadLabel, litros, precioLitro, total, lectura, tipoCombustible, empresa, proveedor, nombre, fecha]
      );
      await registrarAuditoria_(
        'combustible_automotriz',
        result.insertId,
        'crear',
        nombreUsuario,
        unidadLabel + ' — ' + litros + ' L (ticket foto)'
      );
      guardadas.push({ index: i, id: result.insertId, folio });
    } catch (err) {
      errores.push({ index: i, error: err.message || err.toString() });
    }
  }
  return { success: errores.length === 0, guardadas, errores };
}

// ---------------------------------------------------------------
// Usuarios / acceso
// ---------------------------------------------------------------

// Datos de "huerta" que necesita Reportar (Index.html) para una persona:
// su huerta única de siempre (usuarios.huerta, la misma que usan
// Movimientos/Diesel — no se toca), la lista opcional de varias huertas
// (usuarios.huertas_reportar, ver db/schema.sql) y si ve las casillas
// opcionales de Soldadura/Automotriz. Se comparte entre getHuertaPorUsuario
// (recarga de página, sesión ya guardada en localStorage) y validarUsuario
// (login recién hecho), para no repetir el mismo JSON.parse en los dos
// lados.
// Convierte un valor opcional de formulario (puede venir vacío, undefined
// o no numérico) a número o null — usado por los campos de odómetro de
// Movimientos (ver odometro_salida/odometro_llegada en db/schema.sql).
function numeroOpcional_(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

// Arreglo de huertas (ver huertas_adicionales en db/schema.sql) tal cual
// viene guardado, limpio de vacíos/espacios.
function parseHuertasJson_(crudo) {
  try {
    const lista = crudo ? JSON.parse(crudo) : [];
    return Array.isArray(lista) ? lista.map((h) => (h || '').toString().trim()).filter(Boolean) : [];
  } catch (err) {
    return [];
  }
}

// Todas las huertas en las que esta persona "está asignada" de verdad: su
// huerta única de siempre (usuarios.huerta) más, opcionalmente, las
// adicionales que le haya dado el admin (usuarios.huertas_adicionales, ver
// db/schema.sql) — sin duplicados, con la huerta única primero. Si no tiene
// huerta única pero sí adicionales (caso raro), igual se usan esas. Esta es
// la lista que de verdad importa para: qué equipo ve en Reportar/Diesel
// (recomputarUnidadesFiltradas en el cliente), de qué huertas ve "llegadas
// pendientes" y desde cuál de ellas puede registrar una salida en
// Movimientos (ver getMovimientosDeUsuario/confirmarLlegadaMovimiento/
// submitMovimientoSalida más abajo).
function huertasEfectivasDeFila_(usuario) {
  const huertaUnica = (usuario && usuario.huerta) ? usuario.huerta.toString().trim() : '';
  const adicionales = parseHuertasJson_(usuario && usuario.huertas_adicionales);
  const todas = huertaUnica ? [huertaUnica, ...adicionales] : adicionales;
  const vistas = new Set();
  return todas.filter((h) => {
    const key = h.toUpperCase();
    if (vistas.has(key)) return false;
    vistas.add(key);
    return true;
  });
}

// Equipo (maquinaria) asignado específicamente a esta persona por su
// nombre de usuario de la app (ver maquinaria.usuario_asignado_app en
// db/schema.sql) — separado del catálogo libre de Operadores. Vacío =
// esta persona no tiene nada asignado -> en Index.html se sigue viendo
// todo el equipo, igual que siempre.
async function equiposAsignadosUsuario_(nombre) {
  if (!nombre) return [];
  const [rows] = await pool.query(
    'SELECT codigo_unidad FROM maquinaria WHERE usuario_asignado_app IS NOT NULL AND LOWER(TRIM(usuario_asignado_app)) = LOWER(TRIM(?))',
    [nombre]
  );
  return rows.map((r) => r.codigo_unidad);
}

async function datosReportarUsuario_(usuario) {
  return {
    huerta: usuario.huerta || '',
    huertas: huertasEfectivasDeFila_(usuario),
    huertasReportar: parseHuertasJson_(usuario.huertas_reportar),
    veCasillaSoldadura: !!usuario.ve_casilla_soldadura,
    veCasillaAutomotriz: !!usuario.ve_casilla_automotriz,
    // Pestañas del celular (Index.html) que esta persona NO debe ver —
    // ver pestanas_celular_ocultas en db/schema.sql. Vacío/ausente = las
    // ve todas, igual que siempre.
    pestanasCelularOcultas: parseHuertasJson_(usuario.pestanas_celular_ocultas),
    // Equipo asignado a esta persona (ver equiposAsignadosUsuario_ arriba)
    // — en Index.html restringe, en TODA la app, qué unidades puede
    // elegir (Reportar, Diesel, Movimientos, Avance Huerta). Vacío = ve
    // todo el equipo, igual que siempre.
    equiposAsignados: await equiposAsignadosUsuario_(usuario.nombre),
    // Dic-2026: equipos por parte de la app ({form, diesel, avance}); lista vacía = se usa equiposAsignados.
    equiposModulo: parseEquiposApp_(usuario.equipos_app),
    ejecutivo: !!Number(usuario.app_ejecutivo),
    // Módulos (nov-2026): la app del celular decide si muestra Reportar,
    // Taller o los dos. Sin módulos capturados = Reportar (como siempre).
    modulos: usuario.nombre
      ? (String(usuario.modulos || '').split(',').map((m) => m.trim()).filter(Boolean).length
        ? String(usuario.modulos).split(',').map((m) => m.trim()).filter(Boolean) : ['Reportar'])
      : [],
  };
}

async function getHuertaPorUsuario(nombre) {
  if (!nombre) return datosReportarUsuario_({});
  const [rows] = await pool.query(
    'SELECT nombre, modulos, huerta, huertas_adicionales, huertas_reportar, ve_casilla_soldadura, ve_casilla_automotriz, pestanas_celular_ocultas, equipos_app, app_inactivo, app_ejecutivo FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombre]
  );
  const datos = await datosReportarUsuario_(rows.length ? rows[0] : {});
  if (rows.length && Number(rows[0].app_inactivo)) datos.inactivo = true;   // la app cierra la sesión
  return datos;
}

async function getNombresUsuarios(modulo) {
  const [rows] = await pool.query('SELECT nombre, modulos, app_inactivo FROM usuarios');
  return rows.filter((r) => r.nombre && !Number(r.app_inactivo) && tieneAccesoModulo_(r.modulos, modulo)).map((r) => r.nombre);
}

async function validarUsuario(nombre, password, modulo) {
  if (!nombre || !password) {
    return { success: false, error: 'Selecciona tu nombre y escribe tu contraseña.' };
  }
  const [rows] = await pool.query('SELECT * FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
  if (rows.length === 0) return { success: false, error: 'Usuario no encontrado.' };
  const usuario = rows[0];
  if (!usuario.password_hash) {
    return { success: false, error: 'Este usuario no tiene contraseña asignada. Pide al taller que te la configure en el Panel.' };
  }
  const ok = await bcrypt.compare(String(password), usuario.password_hash);
  if (!ok) return { success: false, error: 'Contraseña incorrecta.' };
  if (modulo && !tieneAccesoModulo_(usuario.modulos, modulo)) {
    return { success: false, error: 'Tu usuario no tiene acceso a este módulo.' };
  }
  if (Number(usuario.app_inactivo)) return { success: false, error: 'Tu usuario está desactivado. Pide al encargado que lo active.' };
  const resultado = { success: true, ...(await datosReportarUsuario_(usuario)) };
  // Dic-2026: el ejecutivo recibe una llave para pedir sus órdenes con costos.
  if (Number(usuario.app_ejecutivo)) {
    let tk = usuario.ejecutivo_token;
    if (!tk) { tk = crypto.randomBytes(24).toString('hex'); await pool.query('UPDATE usuarios SET ejecutivo_token = ? WHERE id = ?', [tk, usuario.id]); }
    resultado.ejecutivoToken = tk;
  }
  // Para el Panel, además del ok/error del login, ya regresamos de una vez
  // los permisos por pestaña de esta persona — así el frontend sabe qué
  // pestañas mostrarle y en cuáles solo puede ver (sin tener que pedirlos
  // aparte justo después de entrar).
  if (modulo === 'Panel') {
    try {
      resultado.panelPermisos = usuario.panel_permisos ? JSON.parse(usuario.panel_permisos) : {};
    } catch (err) {
      resultado.panelPermisos = {};
    }
    // Huertas a las que esta persona queda restringida en el Panel —
    // Órdenes, Combustible Agrícola y Preventivos Agrícolas (ver
    // obtenerHuertasRestringidasUsuario_) — se manda aquí solo para que el
    // Panel pueda, de forma cosmética, limitar de una vez el desplegable de
    // filtro por huerta a lo que de verdad le toca ver; el servidor vuelve
    // a validar esto en cada llamada, sin confiar en nada que mande el
    // cliente.
    try {
      const lista = usuario.huertas_ordenes ? JSON.parse(usuario.huertas_ordenes) : [];
      resultado.huertasOrdenes = Array.isArray(lista) ? lista : [];
    } catch (err) {
      resultado.huertasOrdenes = [];
    }
    // Si esta persona puede ver el letrero de Órdenes "sin fecha de
    // atención" (independiente de si puede ver la pestaña Órdenes en sí —
    // ver usuarios.ver_letrero_ord_pend, configurable desde Usuarios).
    // DEFAULT 1 en la columna: alguien sin este dato (cuenta vieja) lo sigue
    // viendo igual que siempre, hasta que alguien lo desmarque a propósito.
    resultado.veLetreroOrdPend = usuario.ver_letrero_ord_pend === undefined || usuario.ver_letrero_ord_pend === null
      ? true
      : !!usuario.ver_letrero_ord_pend;
    // Qué cuadros de la pestaña Diesel del Panel NO debe ver esta persona
    // (ver DZ_CUADROS en Panel.html) — permiso asignado desde Usuarios,
    // igual que huertasOrdenes. Vacío/ausente = los ve todos.
    try {
      const lista = usuario.diesel_cuadros_ocultos ? JSON.parse(usuario.diesel_cuadros_ocultos) : [];
      resultado.dieselCuadrosOcultos = Array.isArray(lista) ? lista : [];
    } catch (err) {
      resultado.dieselCuadrosOcultos = [];
    }
  }
  return resultado;
}

// Valida y limpia el objeto de permisos del Panel que manda el frontend
// (ver PESTANAS_PANEL arriba) antes de guardarlo — solo deja pasar
// pestañas conocidas y valores 'visualizar'/'capturar' (cualquier otra
// cosa, incluido null/vacío, se descarta y esa pestaña queda sin acceso).
function limpiarPanelPermisos_(panelPermisos) {
  const limpio = {};
  if (panelPermisos && typeof panelPermisos === 'object') {
    PESTANAS_PANEL.forEach((pestana) => {
      const nivel = panelPermisos[pestana];
      if (nivel === 'visualizar' || nivel === 'capturar') limpio[pestana] = nivel;
    });
  }
  return limpio;
}

async function getUsuarios(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'usuarios', 'visualizar');
  const [rows] = await pool.query('SELECT nombre, nombre_completo, huerta, huertas_adicionales, password_hash, modulos, panel_permisos, huertas_ordenes, ver_letrero_ord_pend, huertas_reportar, ve_casilla_soldadura, ve_casilla_automotriz, diesel_cuadros_ocultos, pestanas_celular_ocultas FROM usuarios ORDER BY nombre');
  return rows
    .filter((r) => r.nombre)
    .map((r) => ({
      Nombre: r.nombre,
      NombreCompleto: r.nombre_completo || '',
      Huerta: r.huerta || '',
      HuertasAdicionales: parseHuertasJson_(r.huertas_adicionales),
      TieneClave: !!(r.password_hash && r.password_hash.trim()),
      Modulos: (r.modulos || '').split(',').map((m) => m.trim()).filter(Boolean),
      PanelPermisos: (() => {
        try { return r.panel_permisos ? JSON.parse(r.panel_permisos) : {}; } catch (err) { return {}; }
      })(),
      HuertasOrdenes: (() => {
        try {
          const lista = r.huertas_ordenes ? JSON.parse(r.huertas_ordenes) : [];
          return Array.isArray(lista) ? lista : [];
        } catch (err) { return []; }
      })(),
      VeLetreroOrdPend: r.ver_letrero_ord_pend === undefined || r.ver_letrero_ord_pend === null ? true : !!r.ver_letrero_ord_pend,
      HuertasReportar: (() => {
        try {
          const lista = r.huertas_reportar ? JSON.parse(r.huertas_reportar) : [];
          return Array.isArray(lista) ? lista : [];
        } catch (err) { return []; }
      })(),
      VeCasillaSoldadura: !!r.ve_casilla_soldadura,
      VeCasillaAutomotriz: !!r.ve_casilla_automotriz,
      DieselCuadrosOcultos: (() => {
        try {
          const lista = r.diesel_cuadros_ocultos ? JSON.parse(r.diesel_cuadros_ocultos) : [];
          return Array.isArray(lista) ? lista : [];
        } catch (err) { return []; }
      })(),
      PestanasCelularOcultas: parseHuertasJson_(r.pestanas_celular_ocultas),
    }));
}

// `huertasOrdenes` (opcional): arreglo de nombres de huerta que restringe
// qué puede ver/editar/crear esta persona en Órdenes, Combustible Agrícola
// y Preventivos Agrícolas del Panel (ver obtenerHuertasRestringidasUsuario_).
// Un arreglo vacío o ausente
// guarda NULL — sin restricción, ve todas las huertas, igual que siempre.
// `veLetreroOrdPend` (opcional, default true): si esta persona ve el
// letrero de Órdenes "sin fecha de atención" — independiente de si puede
// ver la pestaña Órdenes. Solo se guarda false cuando el formulario manda
// explícitamente false (checkbox desmarcado); cualquier otro valor
// (undefined, true) guarda "sí lo ve", para no sorprender con un cambio
// de comportamiento a quien no toque esta casilla.
// `huertasReportar` (opcional): arreglo de varias huertas para el
// formulario Reportar (ver datosReportarUsuario_ arriba). Vacío/ausente
// guarda NULL — sigue usando la huerta única de `huerta`, igual que
// siempre. `veCasillaSoldadura`/`veCasillaAutomotriz` (opcional, default
// false): si esta persona ve esas casillas en Reportar — a propósito
// default false, hay que activarlas por persona.
// `dieselCuadrosOcultos` (opcional): arreglo de ids de cuadro (ver
// DZ_CUADROS en Panel.html) que esta persona NO debe ver en la pestaña
// Diesel del Panel. Vacío/ausente guarda NULL — los ve todos, igual que
// siempre.
// `huertasAdicionales` (opcional): arreglo de huertas EXTRA a la huerta
// única de `huerta` (ver huertas_adicionales en db/schema.sql y
// huertasEfectivasDeFila_ arriba). Vacío/ausente guarda NULL — sigue
// teniendo una sola huerta, igual que siempre. Si tiene 2+ huertas en
// total (la única + estas), cambia qué equipo ve en Reportar/Diesel, de
// qué huertas ve llegadas pendientes en Movimientos y desde cuál puede
// registrar una salida.
// `pestanasCelularOcultas` (opcional): arreglo de ids de pestaña del
// celular (ver PESTANAS_CELULAR en Panel.html / pestanas_celular_ocultas
// en db/schema.sql) que esta persona NO debe ver en Index.html.
// Vacío/ausente guarda NULL — las ve todas, igual que siempre.
async function guardarUsuario(code, nombreUsuario, nombre, huerta, password, modulos, panelPermisos, huertasOrdenes, veLetreroOrdPend, huertasReportar, veCasillaSoldadura, veCasillaAutomotriz, dieselCuadrosOcultos, huertasAdicionales, pestanasCelularOcultas, nombreCompleto) {
  await requierePermisoPanel_(code, nombreUsuario, 'usuarios', 'capturar');
  if (!nombre) return { success: false, error: 'Falta el nombre.' };
  const modulosStr = Array.isArray(modulos) ? modulos.join(',') : (modulos || '').toString();
  const panelPermisosStr = JSON.stringify(limpiarPanelPermisos_(panelPermisos));
  const huertasOrdenesLimpio = Array.isArray(huertasOrdenes)
    ? huertasOrdenes.map((h) => (h || '').toString().trim()).filter(Boolean)
    : [];
  const huertasOrdenesStr = huertasOrdenesLimpio.length > 0 ? JSON.stringify(huertasOrdenesLimpio) : null;
  const veLetreroOrdPendInt = veLetreroOrdPend === false ? 0 : 1;
  const huertasReportarLimpio = Array.isArray(huertasReportar)
    ? huertasReportar.map((h) => (h || '').toString().trim()).filter(Boolean)
    : [];
  const huertasReportarStr = huertasReportarLimpio.length > 0 ? JSON.stringify(huertasReportarLimpio) : null;
  const veCasillaSoldaduraInt = veCasillaSoldadura === true ? 1 : 0;
  const veCasillaAutomotrizInt = veCasillaAutomotriz === true ? 1 : 0;
  const dieselCuadrosOcultosLimpio = Array.isArray(dieselCuadrosOcultos)
    ? dieselCuadrosOcultos.map((c) => (c || '').toString().trim()).filter(Boolean)
    : [];
  const dieselCuadrosOcultosStr = dieselCuadrosOcultosLimpio.length > 0 ? JSON.stringify(dieselCuadrosOcultosLimpio) : null;
  const huertasAdicionalesLimpio = Array.isArray(huertasAdicionales)
    ? huertasAdicionales.map((h) => (h || '').toString().trim()).filter(Boolean)
    : [];
  const huertasAdicionalesStr = huertasAdicionalesLimpio.length > 0 ? JSON.stringify(huertasAdicionalesLimpio) : null;
  const pestanasCelularOcultasLimpio = Array.isArray(pestanasCelularOcultas)
    ? pestanasCelularOcultas.map((p) => (p || '').toString().trim()).filter(Boolean)
    : [];
  const pestanasCelularOcultasStr = pestanasCelularOcultasLimpio.length > 0 ? JSON.stringify(pestanasCelularOcultasLimpio) : null;
  try {
    const [existe] = await pool.query('SELECT id, password_hash FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
    if (existe.length === 0) {
      if (!password) return { success: false, error: 'Asigna una contraseña al crear un usuario nuevo.' };
      const hash = await bcrypt.hash(String(password), 10);
      await pool.query(
        'INSERT INTO usuarios (nombre, huerta, password_hash, modulos, panel_permisos, huertas_ordenes, ver_letrero_ord_pend, huertas_reportar, ve_casilla_soldadura, ve_casilla_automotriz, diesel_cuadros_ocultos, huertas_adicionales, pestanas_celular_ocultas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [nombre, huerta || '', hash, modulosStr, panelPermisosStr, huertasOrdenesStr, veLetreroOrdPendInt, huertasReportarStr, veCasillaSoldaduraInt, veCasillaAutomotrizInt, dieselCuadrosOcultosStr, huertasAdicionalesStr, pestanasCelularOcultasStr]
      );
    } else {
      if (password) {
        const hash = await bcrypt.hash(String(password), 10);
        await pool.query(
          'UPDATE usuarios SET password_cifrada = NULL, huerta = ?, password_hash = ?, modulos = ?, panel_permisos = ?, huertas_ordenes = ?, ver_letrero_ord_pend = ?, huertas_reportar = ?, ve_casilla_soldadura = ?, ve_casilla_automotriz = ?, diesel_cuadros_ocultos = ?, huertas_adicionales = ?, pestanas_celular_ocultas = ? WHERE id = ?',
          [huerta || '', hash, modulosStr, panelPermisosStr, huertasOrdenesStr, veLetreroOrdPendInt, huertasReportarStr, veCasillaSoldaduraInt, veCasillaAutomotrizInt, dieselCuadrosOcultosStr, huertasAdicionalesStr, pestanasCelularOcultasStr, existe[0].id]
        );
      } else {
        await pool.query(
          'UPDATE usuarios SET huerta = ?, modulos = ?, panel_permisos = ?, huertas_ordenes = ?, ver_letrero_ord_pend = ?, huertas_reportar = ?, ve_casilla_soldadura = ?, ve_casilla_automotriz = ?, diesel_cuadros_ocultos = ?, huertas_adicionales = ?, pestanas_celular_ocultas = ? WHERE id = ?',
          [huerta || '', modulosStr, panelPermisosStr, huertasOrdenesStr, veLetreroOrdPendInt, huertasReportarStr, veCasillaSoldaduraInt, veCasillaAutomotrizInt, dieselCuadrosOcultosStr, huertasAdicionalesStr, pestanasCelularOcultasStr, existe[0].id]
        );
      }
    }
    // Nov-2026: nombre completo (sale en los formatos, p. ej. la solicitud de diesel).
    if (nombreCompleto !== undefined && nombreCompleto !== null) {
      await pool.query('UPDATE usuarios SET nombre_completo = ? WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [(nombreCompleto || '').toString().trim().replace(/\s+/g, ' ').slice(0, 255) || null, nombre]);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarUsuario(code, nombreUsuario, nombre) {
  await requierePermisoPanel_(code, nombreUsuario, 'usuarios', 'capturar');
  try {
    await pool.query('DELETE FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---------------------------------------------------------------
// Movimientos de maquinaria entre huertas
// ---------------------------------------------------------------

// Última huerta_destino CONFIRMADA por unidad = "dónde está ahora" ese
// equipo. Las unidades sin ningún movimiento confirmado no aparecen aquí
// (se consideran "sin ubicar" y el frontend las deja visibles para todos).
async function getUbicacionesUnidades() {
  const [rows] = await pool.query(`
    SELECT m.codigo_unidad AS CodigoUnidad, m.huerta_destino AS Huerta
    FROM movimientos_maquinaria m
    INNER JOIN (
      SELECT codigo_unidad, MAX(id) AS max_id
      FROM movimientos_maquinaria
      WHERE estado = 'confirmado'
      GROUP BY codigo_unidad
    ) ult ON ult.codigo_unidad = m.codigo_unidad AND ult.max_id = m.id
  `);
  return rows;
}

async function submitMovimientoSalida(data) {
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Falta el usuario que reporta la salida.' };
    if (!data.unidad || !data.huertaDestino) {
      return { success: false, error: 'Selecciona la unidad y la huerta de destino.' };
    }

    const [urows] = await pool.query('SELECT huerta, huertas_adicionales FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
    const huertasUsuario = huertasEfectivasDeFila_(urows[0] || {});
    if (!huertasUsuario.length) return { success: false, error: 'Tu usuario no tiene una huerta asignada. Pídele al Panel que te la configure.' };

    let huertaOrigen = '';
    if (huertasUsuario.length > 1) {
      // Con 2+ huertas asignadas, debe elegir explícitamente desde cuál sale.
      const origenPedido = (data.huertaOrigen || '').toString().trim();
      if (!origenPedido) return { success: false, error: 'Selecciona la huerta de origen.' };
      huertaOrigen = huertasUsuario.find((h) => h.toLowerCase() === origenPedido.toLowerCase()) || '';
      if (!huertaOrigen) return { success: false, error: 'La huerta de origen elegida no es una de tus huertas asignadas.' };
    } else {
      huertaOrigen = huertasUsuario[0];
    }
    if (huertaOrigen.trim().toLowerCase() === data.huertaDestino.trim().toLowerCase()) {
      return { success: false, error: 'La huerta de destino debe ser diferente a tu huerta de origen.' };
    }

    // Si el equipo ya tiene una ubicación registrada por un movimiento
    // confirmado anterior, debe coincidir con la huerta de quien reporta.
    const [ubic] = await pool.query(
      `SELECT m.huerta_destino AS huerta
       FROM movimientos_maquinaria m
       INNER JOIN (
         SELECT codigo_unidad, MAX(id) AS max_id FROM movimientos_maquinaria
         WHERE estado = 'confirmado' AND codigo_unidad = ? GROUP BY codigo_unidad
       ) ult ON ult.codigo_unidad = m.codigo_unidad AND ult.max_id = m.id`,
      [data.unidad]
    );
    if (ubic.length && ubic[0].huerta && ubic[0].huerta.trim().toLowerCase() !== huertaOrigen.trim().toLowerCase()) {
      return { success: false, error: 'Según el sistema, ese equipo no está actualmente en tu huerta (está en ' + ubic[0].huerta + ').' };
    }

    // No permitir un segundo movimiento pendiente simultáneo para la misma unidad.
    const [pend] = await pool.query("SELECT id FROM movimientos_maquinaria WHERE codigo_unidad = ? AND estado = 'pendiente'", [data.unidad]);
    if (pend.length) return { success: false, error: 'Este equipo ya tiene un movimiento pendiente de confirmación.' };

    let fotoSalidaUrl = '';
    if (data.foto) fotoSalidaUrl = await guardarArchivo_(data.foto);

    // Odómetro al salir (opcional — no todo equipo tiene, ver
    // db/schema.sql junto a odometro_salida/odometro_llegada).
    const odometroSalidaValido = numeroOpcional_(data.odometroSalida);

    const folio = await siguienteFolio_(pool, 'movimiento', 'MOV', 5);
    await pool.query(
      `INSERT INTO movimientos_maquinaria
        (folio, codigo_unidad, unidad, huerta_origen, huerta_destino, usuario_salida, fecha_salida, comentario_salida, odometro_salida, estado, foto_salida_url)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?, 'pendiente', ?)`,
      [folio, data.unidad, data.unidadLabel || '', huertaOrigen, data.huertaDestino, nombre, data.comentario || null, odometroSalidaValido, fotoSalidaUrl || null]
    );
    return { success: true, folio, fotoUrl: fotoSalidaUrl };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Para la pantalla del módulo Movimientos: lo que le falta confirmar a la
// huerta del usuario (llegadas pendientes) y sus propias salidas recientes.
async function getMovimientosDeUsuario(nombre) {
  if (!nombre) return { huerta: '', huertas: [], pendientesLlegada: [], misSalidas: [] };
  const [urows] = await pool.query('SELECT huerta, huertas_adicionales FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
  const huerta = (urows[0] && urows[0].huerta) || '';
  const huertas = huertasEfectivasDeFila_(urows[0] || {});
  let pendientes = [];
  if (huertas.length) {
    const huertasLower = huertas.map((h) => h.toLowerCase());
    const placeholders = huertasLower.map(() => '?').join(',');
    [pendientes] = await pool.query(
      MOVIMIENTO_SELECT + ` WHERE estado = 'pendiente' AND LOWER(TRIM(huerta_destino)) IN (${placeholders}) ORDER BY id DESC`,
      huertasLower
    );
  }
  const [misSalidas] = await pool.query(
    MOVIMIENTO_SELECT + ' WHERE LOWER(TRIM(usuario_salida)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 20',
    [nombre]
  );
  return { huerta, huertas, pendientesLlegada: normalizaFilas(pendientes), misSalidas: normalizaFilas(misSalidas) };
}

async function confirmarLlegadaMovimiento(folio, nombre, comentario, foto, odometroLlegada) {
  try {
    if (!folio || !nombre) return { success: false, error: 'Faltan datos para confirmar la llegada.' };
    const [rows] = await pool.query('SELECT * FROM movimientos_maquinaria WHERE folio = ?', [folio]);
    if (!rows.length) return { success: false, error: 'No se encontró ese movimiento.' };
    const mov = rows[0];
    if (mov.estado === 'confirmado') return { success: false, error: 'Este movimiento ya había sido confirmado.' };

    const [urows] = await pool.query('SELECT huerta, huertas_adicionales FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
    const huertasUsuario = huertasEfectivasDeFila_(urows[0] || {}).map((h) => h.toLowerCase());
    if (!huertasUsuario.includes((mov.huerta_destino || '').trim().toLowerCase())) {
      return { success: false, error: 'Solo alguien de ' + mov.huerta_destino + ' puede confirmar esta llegada.' };
    }

    let fotoLlegadaUrl = '';
    if (foto) fotoLlegadaUrl = await guardarArchivo_(foto);

    // Odómetro al llegar (opcional, igual que al salir).
    const odometroLlegadaValido = numeroOpcional_(odometroLlegada);

    await pool.query(
      "UPDATE movimientos_maquinaria SET estado = 'confirmado', usuario_llegada = ?, fecha_llegada = NOW(), comentario_llegada = ?, foto_llegada_url = ?, odometro_llegada = ? WHERE folio = ?",
      [nombre, comentario || null, fotoLlegadaUrl || null, odometroLlegadaValido, folio]
    );

    await sincronizarUbicacionOrdenesAbiertas_(mov.codigo_unidad, mov.huerta_destino, 'el movimiento ' + folio, nombre);

    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Historial completo, para la pestaña "Movimientos" del Panel.
async function getMovimientosHistorial(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'movimientos', 'visualizar');
  const [rows] = await pool.query(MOVIMIENTO_SELECT + ' ORDER BY id DESC');
  return normalizaFilas(rows);
}

// Staff: captura un movimiento de maquinaria manualmente desde el Panel
// (pestaña Movimientos), para dejar registrado algo que ya pasó o que no
// se alcanzó a reportar desde el módulo Movimientos.html. A diferencia de
// submitMovimientoSalida (self-service, usado por esa app desde el
// celular) aquí el capturista del Panel elige la huerta de origen y
// destino libremente — no se valida que coincida con la huerta de quien
// reporta, porque quien captura en el Panel no necesariamente es quien
// está físicamente ahí. Igual que submitMovimientoSalida, no se permite un
// segundo movimiento pendiente simultáneo para la misma unidad. Se puede
// capturar directamente como "confirmado" (si ya se sabe que llegó) dando
// también usuario/fecha de llegada — mismo criterio que editarMovimiento.
async function crearMovimientoPanel(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'movimientos', 'capturar');
  data = data || {};
  try {
    const codigoUnidad = (data.unidad || '').toString().trim();
    const unidadLabel = (data.unidadLabel || '').toString().trim();
    const huertaOrigen = (data.huertaOrigen || '').toString().trim();
    const huertaDestino = (data.huertaDestino || '').toString().trim();
    const usuarioSalida = (data.usuarioSalida || '').toString().trim();
    const fechaSalida = normalizarFechaLocal_(data.fechaSalida);
    const comentarioSalida = (data.comentarioSalida || '').toString().trim() || null;
    const odometroSalida = numeroOpcional_(data.odometroSalida);
    const usuarioLlegada = (data.usuarioLlegada || '').toString().trim() || null;
    const fechaLlegada = normalizarFechaLocal_(data.fechaLlegada);
    const comentarioLlegada = (data.comentarioLlegada || '').toString().trim() || null;
    const odometroLlegada = numeroOpcional_(data.odometroLlegada);
    const estado = (data.estado || 'pendiente').toString().trim();

    if (!codigoUnidad) return { success: false, error: 'Selecciona la unidad.' };
    if (!huertaOrigen || !huertaDestino) return { success: false, error: 'Selecciona la huerta de origen y destino.' };
    if (!usuarioSalida) return { success: false, error: 'Escribe el usuario de salida.' };
    if (!fechaSalida) return { success: false, error: 'Selecciona la fecha de salida.' };
    if (estado !== 'pendiente' && estado !== 'confirmado') return { success: false, error: 'Estado inválido.' };
    if (estado === 'confirmado' && (!usuarioLlegada || !fechaLlegada)) {
      return { success: false, error: 'Para capturarlo ya confirmado, escribe también el usuario y la fecha de llegada.' };
    }

    const [maquinas] = await pool.query('SELECT unidad FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
    if (!maquinas.length) return { success: false, error: 'No se encontró esa unidad en el catálogo.' };
    const unidadFinal = unidadLabel || maquinas[0].unidad;

    const [pend] = await pool.query("SELECT id FROM movimientos_maquinaria WHERE codigo_unidad = ? AND estado = 'pendiente'", [codigoUnidad]);
    if (pend.length) return { success: false, error: 'Ese equipo ya tiene un movimiento pendiente de confirmación.' };

    const folio = await siguienteFolio_(pool, 'movimiento', 'MOV', 5);
    const [result] = await pool.query(
      `INSERT INTO movimientos_maquinaria
        (folio, codigo_unidad, unidad, huerta_origen, huerta_destino, usuario_salida, fecha_salida, comentario_salida, odometro_salida,
         usuario_llegada, fecha_llegada, comentario_llegada, odometro_llegada, estado)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [folio, codigoUnidad, unidadFinal, huertaOrigen, huertaDestino, usuarioSalida, fechaSalida, comentarioSalida, odometroSalida,
        usuarioLlegada, fechaLlegada, comentarioLlegada, odometroLlegada, estado]
    );

    if (estado === 'confirmado') {
      await sincronizarUbicacionOrdenesAbiertas_(codigoUnidad, huertaDestino, 'un movimiento capturado manualmente', nombreUsuario);
    }

    await registrarAuditoria_('movimientos_maquinaria', result.insertId, 'crear', nombreUsuario, unidadFinal + ' — ' + huertaOrigen + ' → ' + huertaDestino);

    return { success: true, id: result.insertId, folio };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: corrige un movimiento de maquinaria ya registrado, desde el
// Panel. Deja constancia de quién y cuándo lo modificó
// (modificado_por/modificado_en) — nombreUsuario es el usuario que inició
// sesión en el Panel (ver validarUsuario), no usuario_salida/usuario_llegada.
async function editarMovimiento(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'movimientos', 'capturar');
  data = data || {};
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador del movimiento.' };
    const [rows] = await pool.query('SELECT id, codigo_unidad, unidad FROM movimientos_maquinaria WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró ese movimiento.' };

    const huertaOrigen = (data.huertaOrigen || '').toString().trim();
    const huertaDestino = (data.huertaDestino || '').toString().trim();
    const usuarioSalida = (data.usuarioSalida || '').toString().trim();
    const fechaSalida = normalizarFechaLocal_(data.fechaSalida);
    const comentarioSalida = (data.comentarioSalida || '').toString().trim() || null;
    const odometroSalida = numeroOpcional_(data.odometroSalida);
    const usuarioLlegada = (data.usuarioLlegada || '').toString().trim() || null;
    const fechaLlegada = normalizarFechaLocal_(data.fechaLlegada);
    const comentarioLlegada = (data.comentarioLlegada || '').toString().trim() || null;
    const odometroLlegada = numeroOpcional_(data.odometroLlegada);
    const estado = (data.estado || '').toString().trim();

    if (!huertaOrigen || !huertaDestino) return { success: false, error: 'Selecciona la huerta de origen y destino.' };
    if (!usuarioSalida) return { success: false, error: 'Escribe el usuario de salida.' };
    if (!fechaSalida) return { success: false, error: 'Selecciona la fecha de salida.' };
    if (estado !== 'pendiente' && estado !== 'confirmado') return { success: false, error: 'Estado inválido.' };
    if (estado === 'confirmado' && (!usuarioLlegada || !fechaLlegada)) {
      return { success: false, error: 'Para marcarlo como confirmado, captura el usuario y la fecha de llegada.' };
    }

    const modificadoPor = (nombreUsuario || '').toString().trim() || null;

    await pool.query(
      `UPDATE movimientos_maquinaria SET huerta_origen = ?, huerta_destino = ?, usuario_salida = ?, fecha_salida = ?,
        comentario_salida = ?, odometro_salida = ?, usuario_llegada = ?, fecha_llegada = ?, comentario_llegada = ?, odometro_llegada = ?, estado = ?,
        modificado_por = ?, modificado_en = NOW()
       WHERE id = ?`,
      [huertaOrigen, huertaDestino, usuarioSalida, fechaSalida, comentarioSalida, odometroSalida, usuarioLlegada, fechaLlegada, comentarioLlegada, odometroLlegada, estado, modificadoPor, idNum]
    );

    if (estado === 'confirmado') {
      await sincronizarUbicacionOrdenesAbiertas_(rows[0].codigo_unidad, huertaDestino, 'una corrección al movimiento', modificadoPor);
    }

    await registrarAuditoria_('movimientos_maquinaria', idNum, 'editar', nombreUsuario, (rows[0].unidad || '') + ' — ' + huertaOrigen + ' → ' + huertaDestino);

    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: borra un movimiento de maquinaria por completo (desde el Panel).
async function eliminarMovimiento(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'movimientos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador del movimiento.' };
    const [rows] = await pool.query('SELECT id, unidad, huerta_origen, huerta_destino FROM movimientos_maquinaria WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró ese movimiento.' };
    await pool.query('DELETE FROM movimientos_maquinaria WHERE id = ?', [idNum]);
    await registrarAuditoria_('movimientos_maquinaria', idNum, 'eliminar', nombreUsuario, (rows[0].unidad || '') + ' — ' + rows[0].huerta_origen + ' → ' + rows[0].huerta_destino);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---------------------------------------------------------------
// Catálogo de maquinaria: departamento (CAMPO/COSECHA/PREPARACION),
// ficha técnica y estatus automático (según si hay una orden abierta
// en Taller para esa unidad).
// ---------------------------------------------------------------

// Referencias de los gastos en Comercial (lista fija de Carlos, nov-2026).
const REFERENCIAS_COMERCIAL_ = ['VRZ', 'PROV', 'MTY', 'LIMONES', 'CARIGE'];
const FORMA_PAGO_COMERCIAL_DEFAULT_ = 'BAJIO SPEI';
const MAQUINARIA_SELECT = `
  SELECT
    m.codigo_unidad   AS CodigoUnidad,
    m.unidad          AS Unidad,
    m.departamento    AS Departamento,
    m.marca           AS MarcaTexto,
    m.marca_id        AS MarcaId,
    mca.nombre        AS MarcaNombre,
    m.modelo          AS ModeloTexto,
    m.modelo_id       AS ModeloId,
    mdo.nombre        AS ModeloNombre,
    m.anio            AS Anio,
    m.color           AS Color,
    m.serie           AS Serie,
    m.placa           AS Placa,
    m.tipo_unidad     AS TipoUnidad,
    m.observaciones   AS Observaciones,
    m.usa_diesel      AS UsaDiesel,
    m.usa_gasolina    AS UsaGasolina,
    m.combustible_automotriz_tipo AS CombustibleAutomotrizTipo,
    m.operador_asignado AS OperadorAsignado,
    m.usuario_asignado_app AS UsuarioAsignadoApp,
    m.admite_terceros AS AdmiteTerceros,
    m.preventivo_agencia AS PreventivoAgencia,
    DATE_FORMAT(m.preventivo_agencia_hasta, '%Y-%m-%d') AS PreventivoAgenciaHasta,
    m.empresa_id      AS EmpresaId,
    m.referencia_comercial AS ReferenciaComercial, m.huerta_contable AS HuertaContable, m.segmento AS SegmentoContable,
    emp.nombre        AS Empresa,
    DATE_FORMAT(m.baja_fecha, '%Y-%m-%d') AS BajaFecha, m.baja_motivo AS BajaMotivo, m.baja_por AS BajaPor
  FROM maquinaria m
  LEFT JOIN empresas emp ON emp.id = m.empresa_id
  LEFT JOIN marcas_refacciones mca ON mca.id = m.marca_id
  LEFT JOIN modelos_refacciones mdo ON mdo.id = m.modelo_id
`;

function esImplemento_(unidad) {
  return (unidad || '').trim().toUpperCase().startsWith('IA');
}

async function getUbicacionesActuales_() {
  const [rows] = await pool.query(`
    SELECT m.codigo_unidad AS CodigoUnidad, m.huerta_destino AS Huerta
    FROM movimientos_maquinaria m
    INNER JOIN (
      SELECT codigo_unidad, MAX(id) AS max_id
      FROM movimientos_maquinaria
      WHERE estado = 'confirmado'
      GROUP BY codigo_unidad
    ) ult ON ult.codigo_unidad = m.codigo_unidad AND ult.max_id = m.id
  `);
  const map = {};
  rows.forEach((r) => { map[r.CodigoUnidad] = r.Huerta; });
  return map;
}

async function getMaquinaria(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo'], 'visualizar');

  const [rows] = await pool.query(MAQUINARIA_SELECT + ' ORDER BY m.unidad');
  const ubicMap = await getUbicacionesActuales_();

  // Estatus automático: si el equipo tiene una orden SIN cerrar en Taller
  // (fecha_salida vacía), se muestra "En mantenimiento" con la descripción
  // de esa falla; si no, "En trabajo" (con la nota manual, si tiene).
  const [abiertos] = await pool.query(`
    SELECT codigo_unidad AS CodigoUnidad, descripcion AS Descripcion
    FROM reportes
    WHERE fecha_salida IS NULL
    ORDER BY id DESC
  `);
  const abiertoMap = {};
  abiertos.forEach((r) => {
    if (!abiertoMap[r.CodigoUnidad]) abiertoMap[r.CodigoUnidad] = r.Descripcion;
  });

  return normalizaFilas(rows).map((r) => {
    const enMantenimiento = Object.prototype.hasOwnProperty.call(abiertoMap, r.CodigoUnidad);
    return {
      ...r,
      // Nombre a mostrar: el del catálogo de marcas/modelos si el equipo
      // ya está ligado, si no, el texto libre que se haya capturado antes
      // de que existiera ese catálogo (mismo patrón que Proveedor en
      // refacciones).
      Marca: r.MarcaNombre || r.MarcaTexto || '',
      Modelo: r.ModeloNombre || r.ModeloTexto || '',
      Huerta: ubicMap[r.CodigoUnidad] || '',
      Estatus: enMantenimiento ? 'En mantenimiento' : 'En trabajo',
      ObservacionMostrada: enMantenimiento ? abiertoMap[r.CodigoUnidad] : (r.Observaciones || ''),
      EsImplemento: esImplemento_(r.Unidad),
    };
  });
}

// Lista de personas con cuenta de acceso a la app (módulo 'Reportar') para
// el combo "Usuario de la app asignado" del modal de Maquinaria en el
// Panel — a propósito separada del catálogo libre de Operadores (ver
// usuario_asignado_app en db/schema.sql): aquí solo aparecen nombres que
// de verdad existen como cuenta, para que el filtro de equipo en
// Index.html (equiposAsignadosUsuario_) nunca falle por una mala escritura.
async function getUsuariosOperadoresApp(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo'], 'visualizar');
  const [rows] = await pool.query('SELECT nombre, modulos FROM usuarios ORDER BY nombre');
  return rows
    .filter((r) => r.nombre && tieneAccesoModulo_(r.modulos, 'Reportar'))
    .map((r) => r.nombre);
}

async function guardarMaquinaria(code, nombreUsuario, codigoUnidad, data) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo'], 'capturar');
  data = data || {};
  const unidad = (data.unidad || '').toString().trim();
  if (!unidad) return { success: false, error: 'Falta el nombre/etiqueta de la unidad.' };
  // Dic-2026 (Carlos: "le doy guardar pero no se guarda"): antes solo aceptaba
  // CAMPO/COSECHA/PREPARACION y cualquier otro (LIMONES, TALLER, EMPAQUE...) se
  // guardaba vacío. Ahora vale cualquiera del Catálogo → Departamentos.
  let departamento = null;
  const depPedido = (data.departamento || '').toString().trim();
  if (depPedido) {
    const [[dep]] = await pool.query('SELECT nombre FROM departamentos WHERE UPPER(TRIM(nombre)) = UPPER(?)', [depPedido]);
    if (dep) departamento = String(dep.nombre).trim().toUpperCase();
    else if (['CAMPO', 'COSECHA', 'PREPARACION'].indexOf(depPedido.toUpperCase()) !== -1) departamento = depPedido.toUpperCase();
    else return { success: false, error: 'El departamento "' + depPedido + '" no está en Catálogo → Departamentos.' };
  }

  const usaDiesel = data.usaDiesel ? 1 : 0;
  const usaGasolina = data.usaGasolina ? 1 : 0;
  // Solo aplica cuando usaGasolina = 1: algunas unidades automotrices en
  // realidad cargan diesel (no gasolina) — ver la nota en db/schema.sql
  // junto a la columna combustible_automotriz_tipo. 'gasolina' por default.
  const combustibleAutomotrizTipo = String(data.combustibleAutomotrizTipo || '').toLowerCase() === 'diesel' ? 'diesel' : 'gasolina';

  const marcaId = (data.marcaId === '' || data.marcaId === undefined || data.marcaId === null)
    ? null : Number(data.marcaId);
  let modeloId = (data.modeloId === '' || data.modeloId === undefined || data.modeloId === null)
    ? null : Number(data.modeloId);
  // El modelo elegido debe pertenecer a la marca elegida (por si el
  // frontend manda algo desfasado, igual que en guardarRefaccion).
  if (marcaId && modeloId) {
    const [modeloValido] = await pool.query(
      'SELECT id FROM modelos_refacciones WHERE id = ? AND marca_id = ?',
      [modeloId, marcaId]
    );
    if (modeloValido.length === 0) modeloId = null;
  } else {
    modeloId = null;
  }

  let codigo = (codigoUnidad || '').toString().trim();
  try {
    if (!codigo) {
      codigo = await siguienteFolio_(pool, 'maquinaria_nueva', 'EQ', 5);
    }
    // Las columnas "marca"/"modelo" (texto libre) ya no se escriben desde
    // aquí: se dejan como quedaron (respaldo de lo que se había capturado
    // antes de este catálogo), y el nombre a mostrar se resuelve en
    // getMaquinaria a partir de marca_id/modelo_id primero.
    const operadorAsignado = (data.operadorAsignado || '').toString().trim() || null;
    // A qué USUARIO de la app (cuenta real de Usuarios) se asigna este
    // equipo — ver usuario_asignado_app en db/schema.sql. Validamos que de
    // verdad sea una cuenta existente con acceso a 'Reportar' (si ya no lo
    // es -- se borró o se le quitó el acceso --, se guarda igual para no
    // sorprender con un valor "corregido" solo al editar otra cosa del
    // equipo; getUsuariosOperadoresApp ya no se lo ofrecerá para elegir).
    const usuarioAsignadoApp = (data.usuarioAsignadoApp || '').toString().trim() || null;
    // Admite Reparaciones con terceros (pestaña Órdenes): marca qué equipos
    // pueden usar esa categoría al crear/editar una orden — ver es_terceros
    // en db/schema.sql y la validación en crearOrdenPanel/editarOrden.
    const admiteTerceros = data.admiteTerceros ? 1 : 0;
    // Empresa a la que se factura lo de este equipo (oct-2026). Si no viene
    // en data (versión vieja del Panel), se conserva la que tenía.
    let empresaId;
    if (Object.prototype.hasOwnProperty.call(data, 'empresaId')) {
      empresaId = data.empresaId === '' || data.empresaId === null ? null : Number(data.empresaId);
      if (empresaId) {
        const [e] = await pool.query('SELECT id FROM empresas WHERE id = ?', [empresaId]);
        if (!e.length) return { success: false, error: 'Esa empresa ya no existe en el catálogo.' };
      }
    } else if (codigo) {
      const [actual] = await pool.query('SELECT empresa_id FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
      empresaId = actual.length ? actual[0].empresa_id : null;
    } else {
      empresaId = null;
    }

    await pool.query(
      `INSERT INTO maquinaria
        (codigo_unidad, unidad, departamento, marca_id, modelo_id, anio, color, serie, placa, tipo_unidad, observaciones, usa_diesel, usa_gasolina, combustible_automotriz_tipo, operador_asignado, usuario_asignado_app, admite_terceros, empresa_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        unidad = VALUES(unidad), departamento = VALUES(departamento), marca_id = VALUES(marca_id),
        modelo_id = VALUES(modelo_id), anio = VALUES(anio), color = VALUES(color), serie = VALUES(serie),
        placa = VALUES(placa), tipo_unidad = VALUES(tipo_unidad), observaciones = VALUES(observaciones),
        usa_diesel = VALUES(usa_diesel), usa_gasolina = VALUES(usa_gasolina),
        combustible_automotriz_tipo = VALUES(combustible_automotriz_tipo),
        operador_asignado = VALUES(operador_asignado),
        usuario_asignado_app = VALUES(usuario_asignado_app),
        admite_terceros = VALUES(admite_terceros),
        empresa_id = VALUES(empresa_id)`,
      [
        codigo,
        unidad,
        departamento,
        marcaId,
        modeloId,
        data.anio || null,
        data.color || null,
        data.serie || null,
        data.placa || null,
        data.tipoUnidad || null,
        data.observaciones || null,
        usaDiesel,
        usaGasolina,
        combustibleAutomotrizTipo,
        operadorAsignado,
        usuarioAsignadoApp,
        admiteTerceros,
        empresaId || null,
      ]
    );
    // Dic-2026: sus preventivos los hace la agencia (garantía), opcionalmente hasta una fecha.
    if (Object.prototype.hasOwnProperty.call(data, 'preventivoAgencia')) {
      const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(data.preventivoAgenciaHasta || '')) ? data.preventivoAgenciaHasta : null;
      await pool.query('UPDATE maquinaria SET preventivo_agencia = ?, preventivo_agencia_hasta = ? WHERE codigo_unidad = ?', [data.preventivoAgencia ? 1 : 0, data.preventivoAgencia ? hasta : null, codigo]);
    }
    // "Referencia" del gasto en Comercial (nov-2026). Si no viene (Panel viejo), se conserva.
    if (Object.prototype.hasOwnProperty.call(data, 'referenciaComercial')) {
      const ref = String(data.referenciaComercial || '').trim().toUpperCase();
      if (ref && REFERENCIAS_COMERCIAL_.indexOf(ref) === -1) return { success: false, error: 'Referencia en Comercial no válida: ' + ref + '.' };
      await pool.query('UPDATE maquinaria SET referencia_comercial = ? WHERE codigo_unidad = ?', [ref || null, codigo]);
    }
    // Huerta y segmento de la nota contable de combustible (nov-2026).
    if (Object.prototype.hasOwnProperty.call(data, 'huertaContable') || Object.prototype.hasOwnProperty.call(data, 'segmentoContable')) {
      await pool.query('UPDATE maquinaria SET huerta_contable = ?, segmento = ? WHERE codigo_unidad = ?',
        [String(data.huertaContable || '').trim().toUpperCase().slice(0, 150) || null, String(data.segmentoContable || '').trim().slice(0, 20) || null, codigo]);
    }
    return { success: true, codigoUnidad: codigo };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarMaquinaria(code, nombreUsuario, codigoUnidad) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo'], 'capturar');
  await pool.query('DELETE FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
  return { success: true };
}

// ---------------------------------------------------------------
// Nov-2026 (Carlos): dar de baja / reactivar un equipo. Con baja ya no sale
// en las listas para elegir equipo ni en Seguros; su historial se queda.
// Si estaba en una póliza vigente, sale de ella a la fecha de baja y se
// calcula la devolución estimada de la prima no devengada (proporcional a
// los días que faltaban); el Panel arma el correo al agente para pedirla.
// ---------------------------------------------------------------
async function darDeBajaUnidad(code, nombreUsuario, codigoUnidad, datos) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo', 'seguros'], 'capturar');
  datos = datos || {};
  const codigo = (codigoUnidad || '').toString().trim();
  const fecha = (datos.fecha || '').toString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { success: false, error: 'Captura la fecha de baja.' };
  const motivo = (datos.motivo || '').toString().trim().slice(0, 255);
  if (!motivo) return { success: false, error: 'Escribe el motivo de la baja.' };
  const [[m]] = await pool.query('SELECT codigo_unidad, unidad, serie, placa, baja_fecha FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
  if (!m) return { success: false, error: 'No se encontró el equipo.' };
  if (m.baja_fecha) return { success: false, error: 'Ese equipo ya está dado de baja.' };
  const usuario = (nombreUsuario || '').toString().trim().slice(0, 255);
  await pool.query('UPDATE maquinaria SET baja_fecha = ?, baja_motivo = ?, baja_por = ? WHERE codigo_unidad = ?', [fecha, motivo, usuario || null, codigo]);
  // Pólizas que lo cubrían después de esa fecha
  const [pu] = await pool.query(
    `SELECT u.poliza_id, u.inciso, u.prima, DATE_FORMAT(u.alta, '%Y-%m-%d') AS alta, u.descripcion_poliza, u.serie_poliza,
            p.aseguradora, p.numero_poliza, DATE_FORMAT(p.vigencia_inicio, '%Y-%m-%d') AS inicio, DATE_FORMAT(p.vigencia_fin, '%Y-%m-%d') AS fin,
            p.prima_total, p.agente_nombre, p.agente_correo, e.nombre AS empresa,
            (SELECT COUNT(*) FROM seguros_poliza_unidades x WHERE x.poliza_id = p.id) AS unidades
     FROM seguros_poliza_unidades u JOIN seguros_polizas p ON p.id = u.poliza_id LEFT JOIN empresas e ON e.id = p.empresa_id
     WHERE u.codigo_unidad = ? AND u.baja_fecha IS NULL AND p.eliminado = 0 AND p.cancelada = 0 AND p.vigencia_fin > ?`,
    [codigo, fecha]);
  const dias = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  const polizas = [];
  for (const x of pu) {
    const desde = x.alta && x.alta > x.inicio ? x.alta : x.inicio;
    const total = Math.max(1, dias(desde, x.fin));
    const restantes = Math.max(0, Math.min(total, dias(fecha < desde ? desde : fecha, x.fin)));
    // Prima del vehículo; si no se tiene, la de la póliza entre sus unidades
    const prima = x.prima !== null ? Number(x.prima) : (x.prima_total !== null && Number(x.unidades) ? Number(x.prima_total) / Number(x.unidades) : null);
    const devolucion = prima === null ? null : Math.round(prima * restantes / total * 100) / 100;
    await pool.query('UPDATE seguros_poliza_unidades SET baja_fecha = ?, devolucion_estimada = ? WHERE poliza_id = ? AND codigo_unidad = ?', [fecha, devolucion, x.poliza_id, codigo]);
    await registrarAuditoria_('seguros_polizas', x.poliza_id, 'editar', nombreUsuario, 'Baja de ' + codigo + ' el ' + fecha + ' (' + motivo + ')' + (devolucion !== null ? '; devolución estimada $' + devolucion.toFixed(2) : ''));
    polizas.push({ polizaId: x.poliza_id, aseguradora: x.aseguradora, numeroPoliza: x.numero_poliza, inciso: x.inciso || '', vigenciaFin: x.fin, desde,
      prima, diasRestantes: restantes, diasTotales: total, devolucion, agenteNombre: x.agente_nombre || '', agenteCorreo: x.agente_correo || '', empresa: x.empresa || '',
      descripcion: x.descripcion_poliza || '', serie: x.serie_poliza || m.serie || '' });
  }
  await registrarAuditoria_('maquinaria', codigo, 'editar', nombreUsuario, 'Baja del equipo el ' + fecha + ': ' + motivo);
  return { success: true, unidad: { codigo, unidad: m.unidad, serie: m.serie || '', placa: m.placa || '' }, fecha, motivo, polizas };
}

async function reactivarUnidad(code, nombreUsuario, codigoUnidad) {
  await requierePermisoPanel_(code, nombreUsuario, ['maquinaria', 'catalogo', 'seguros'], 'capturar');
  const codigo = (codigoUnidad || '').toString().trim();
  const [r] = await pool.query('UPDATE maquinaria SET baja_fecha = NULL, baja_motivo = NULL, baja_por = NULL WHERE codigo_unidad = ? AND baja_fecha IS NOT NULL', [codigo]);
  if (!r.affectedRows) return { success: false, error: 'Ese equipo no está dado de baja.' };
  await registrarAuditoria_('maquinaria', codigo, 'editar', nombreUsuario, 'Equipo reactivado (se quitó la baja)');
  return { success: true };
}

async function getResumenHuertas(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'maquinaria', 'visualizar');

  const ubicMap = await getUbicacionesActuales_();
  const [maquinas] = await pool.query('SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad FROM maquinaria');
  const unidadPorCodigo = {};
  maquinas.forEach((m) => { unidadPorCodigo[m.CodigoUnidad] = m.Unidad; });

  const porHuerta = {};
  function huertaBucket(h) {
    const key = (h || '').trim().toUpperCase();
    if (!porHuerta[key]) porHuerta[key] = { huerta: h, equipos: 0, tractores: 0, implementos: 0, reportes: 0 };
    return porHuerta[key];
  }

  Object.keys(ubicMap).forEach((codigo) => {
    const huerta = ubicMap[codigo];
    if (!huerta) return;
    const bucket = huertaBucket(huerta);
    bucket.equipos += 1;
    if (esImplemento_(unidadPorCodigo[codigo])) bucket.implementos += 1;
    else bucket.tractores += 1;
  });

  const [reportesAbiertos] = await pool.query(
    "SELECT huerta AS Huerta, COUNT(*) AS n FROM reportes WHERE fecha_salida IS NULL GROUP BY huerta"
  );
  reportesAbiertos.forEach((r) => {
    if (!r.Huerta) return;
    huertaBucket(r.Huerta).reportes = Number(r.n);
  });

  const [entregado] = await pool.query('SELECT huerta AS Huerta, SUM(litros) AS total FROM diesel_entregas WHERE eliminado = 0 GROUP BY huerta');
  const [cargado] = await pool.query('SELECT huerta AS Huerta, SUM(litros) AS total FROM diesel WHERE eliminado = 0 GROUP BY huerta');
  const entregadoMap = {};
  entregado.forEach((r) => { entregadoMap[(r.Huerta || '').trim().toUpperCase()] = Number(r.total) || 0; });
  const cargadoMap = {};
  cargado.forEach((r) => { cargadoMap[(r.Huerta || '').trim().toUpperCase()] = Number(r.total) || 0; });

  // Que aparezca cualquier huerta con diesel entregado/cargado, aunque
  // todavía no tenga ningún equipo ubicado ahí.
  Object.keys(entregadoMap).concat(Object.keys(cargadoMap)).forEach((key) => {
    if (!porHuerta[key]) porHuerta[key] = { huerta: key, equipos: 0, tractores: 0, implementos: 0, reportes: 0 };
  });

  return Object.keys(porHuerta)
    .map((key) => {
      const b = porHuerta[key];
      const entregadoTotal = entregadoMap[key] || 0;
      const cargadoTotal = cargadoMap[key] || 0;
      return {
        Huerta: b.huerta,
        Equipos: b.equipos,
        Tractores: b.tractores,
        Implementos: b.implementos,
        Reportes: b.reportes || 0,
        DieselEntregado: entregadoTotal,
        DieselCargado: cargadoTotal,
        DieselDisponible: entregadoTotal - cargadoTotal,
      };
    })
    .sort((a, b) => a.Huerta.localeCompare(b.Huerta, 'es'));
}

// ---------------------------------------------------------------
// Diesel entregado a huertas (a granel), para poder calcular cuánto le
// queda disponible a cada una: entregado - cargado.
// ---------------------------------------------------------------

// Deriva precioLitro/total de lo que mandó el formulario — mismo patrón que
// crearCargaGasolinaPanel: ambos son opcionales (no siempre se conoce el
// precio al momento de entregar), y si se manda litros+precio pero no
// total, se calcula solo.
function derivarCostoEntrega_(data, litros) {
  const precioLitro =
    data.precioLitro === '' || data.precioLitro === undefined || data.precioLitro === null ? null : Number(data.precioLitro);
  let total = data.total === '' || data.total === undefined || data.total === null ? null : Number(data.total);
  if ((total === null || Number.isNaN(total)) && precioLitro !== null && !Number.isNaN(precioLitro) && litros) {
    total = Math.round(litros * precioLitro * 100) / 100;
  }
  return {
    precioLitro: precioLitro === null || Number.isNaN(precioLitro) ? null : precioLitro,
    total: total === null || Number.isNaN(total) ? null : total,
  };
}

async function submitDieselEntrega(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  try {
    if (!data.huerta || !data.litros) {
      return { success: false, error: 'Selecciona la huerta y captura los litros entregados.' };
    }
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, data.huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a registrar entregas en la huerta ' + data.huerta + '.' };
    }
    const { precioLitro, total } = derivarCostoEntrega_(data, Number(data.litros));
    const folio = await siguienteFolio_(pool, 'entrega', 'ENT', 5);
    const token = require('crypto').randomBytes(16).toString('hex');
    const [ins] = await pool.query(
      `INSERT INTO diesel_entregas (folio, huerta, litros, nombre, fecha, comentario, precio_litro, total, token)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?)`,
      [folio, data.huerta, data.litros, data.nombre || '', data.comentario || null, precioLitro, total, token]
    );
    return { success: true, folio, id: ins.insertId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---- Nov-2026 (Carlos): solicitudes de diesel con firma del encargado ----
// El encargado la pide desde la app o se captura en el Panel; se firma (dibujada)
// y queda como pre-registro de la entrega "por autorizar". Al autorizar en el
// Panel se crea la entrega a la huerta (con su formato para la gasolinera).
function filaSolicitudDiesel_(r) {
  return {
    Id: r.id, Folio: r.folio, Huerta: r.huerta, Litros: Number(r.litros), FechaRequerida: fechaSoloOrNull(r.fecha_requerida),
    Solicito: r.solicito_nombre || r.solicito || '', Origen: r.origen, Estado: r.estado, FirmaUrl: r.firma_url || '', FirmadaPor: r.firmada_por || '', FirmadaEn: isoOrNull(r.firmada_en),
    AutorizadaPor: r.autorizada_por || '', AutorizadaEn: isoOrNull(r.autorizada_en), RechazoMotivo: r.rechazo_motivo || '',
    EntregaId: r.entrega_id || null, EntregaFolio: r.entrega_folio || '', CreadoEn: isoOrNull(r.creado_en),
  };
}
function validarDatosSolicitudDiesel_(data) {
  const huerta = (data.huerta || '').toString().trim();
  const litros = Number(data.litros);
  const fecha = (data.fechaRequerida || '').toString().trim();
  if (!huerta) return { error: 'Elige la huerta.' };
  if (!(litros > 0) || litros > 100000) return { error: 'Escribe los litros que se necesitan.' };
  if (fecha && !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { error: 'La fecha no es válida.' };
  return { huerta, litros: Math.round(litros * 100) / 100, fecha: fecha || null };
}
function firmaValida_(firma) { return /^data:image\/(png|jpeg);base64,/.test((firma || '').toString()) && firma.length < 3 * 1024 * 1024; }
// Nombre completo del usuario (Usuarios → "Nombre completo"); si no tiene, el nombre corto.
async function nombreCompletoUsuario_(nombre) {
  const [[u]] = await pool.query('SELECT nombre, nombre_completo FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [(nombre || '').toString()]);
  return u ? (u.nombre_completo || u.nombre) : (nombre || '').toString().trim();
}
async function insertarSolicitudDiesel_(v, solicito, origen, firma, firmante) {
  const completo = await nombreCompletoUsuario_(solicito);
  firmante = await nombreCompletoUsuario_(firmante || solicito);
  const folio = await siguienteFolio_(pool, 'solicitud_diesel', 'SD', 5);
  let firmaUrl = null;
  if (firma) firmaUrl = await guardarArchivo_(firma);
  const [ins] = await pool.query(
    `INSERT INTO solicitudes_diesel (folio, huerta, litros, fecha_requerida, solicito, solicito_nombre, origen, estado, firma_url, firmada_por, firmada_en)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [folio, v.huerta, v.litros, v.fecha, solicito.slice(0, 255), completo.slice(0, 255), origen, firmaUrl ? 'por_autorizar' : 'por_firmar', firmaUrl, firmaUrl ? firmante.slice(0, 255) : null, firmaUrl ? new Date() : null]);
  return { success: true, id: ins.insertId, folio, estado: firmaUrl ? 'por_autorizar' : 'por_firmar' };
}
// App (Index.html): el encargado pide y firma en el celular.
async function crearSolicitudDieselApp(data) {
  data = data || {};
  const nombre = (data.nombre || '').toString().trim();
  const [us] = await pool.query('SELECT * FROM usuarios WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombre]);
  if (!nombre || !us.length) return { success: false, error: 'Vuelve a iniciar sesión en la app.' };
  const v = validarDatosSolicitudDiesel_(data);
  if (v.error) return { success: false, error: v.error };
  const permitidas = huertasEfectivasDeFila_(us[0]);
  if (permitidas.length && !permitidas.some((h) => (h || '').toUpperCase() === v.huerta.toUpperCase())) return { success: false, error: 'No tienes acceso a la huerta ' + v.huerta + '.' };
  if (!firmaValida_(data.firma)) return { success: false, error: 'Firma la solicitud.' };
  return insertarSolicitudDiesel_(v, us[0].nombre, 'app', data.firma, us[0].nombre);
}
async function getMisSolicitudesDiesel(nombre) {
  const [rows] = await pool.query(
    `SELECT s.*, e.folio AS entrega_folio FROM solicitudes_diesel s LEFT JOIN diesel_entregas e ON e.id = s.entrega_id
      WHERE LOWER(TRIM(s.solicito)) = LOWER(TRIM(?)) ORDER BY s.id DESC LIMIT 30`, [(nombre || '').toString()]);
  return rows.map(filaSolicitudDiesel_);
}
// Panel
async function crearSolicitudDiesel(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  const v = validarDatosSolicitudDiesel_(data);
  if (v.error) return { success: false, error: v.error };
  const restr = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  if (!huertaPermitida_(restr, v.huerta)) return { success: false, error: 'Tu usuario no tiene acceso a la huerta ' + v.huerta + '.' };
  const encargado = (data.encargado || '').toString().trim();
  if (!encargado) return { success: false, error: 'Escribe el nombre del encargado que solicita.' };
  if (data.firma && !firmaValida_(data.firma)) return { success: false, error: 'La firma no es válida.' };
  return insertarSolicitudDiesel_(v, encargado, 'panel', data.firma || null, encargado);
}
async function getSolicitudesDiesel(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  const restr = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const [rows] = await pool.query(
    `SELECT s.*, e.folio AS entrega_folio FROM solicitudes_diesel s LEFT JOIN diesel_entregas e ON e.id = s.entrega_id
      WHERE (s.estado IN ('por_firmar', 'por_autorizar') OR s.creado_en > NOW() - INTERVAL 60 DAY)` + (restr ? ' AND UPPER(TRIM(s.huerta)) IN (?)' : '') + ' ORDER BY s.id DESC LIMIT 300', restr ? [restr] : []);
  return rows.map(filaSolicitudDiesel_);
}
async function firmarSolicitudDiesel(code, nombreUsuario, id, firma, firmante) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  if (!firmaValida_(firma)) return { success: false, error: 'Firma la solicitud.' };
  const [[s]] = await pool.query('SELECT id, estado, solicito, solicito_nombre FROM solicitudes_diesel WHERE id = ?', [Number(id) || 0]);
  if (!s) return { success: false, error: 'No se encontró la solicitud.' };
  if (s.estado !== 'por_firmar') return { success: false, error: 'Esa solicitud ya está firmada.' };
  const url = await guardarArchivo_(firma);
  const quienFirma = await nombreCompletoUsuario_((firmante || '').toString().trim() || s.solicito);
  await pool.query("UPDATE solicitudes_diesel SET firma_url = ?, firmada_por = ?, firmada_en = NOW(), estado = 'por_autorizar' WHERE id = ? AND estado = 'por_firmar'",
    [url, (quienFirma || s.solicito_nombre || s.solicito).slice(0, 255), s.id]);
  return { success: true };
}
// Autorizar = registrar la entrega a la huerta (con los litros que se autoricen).
async function autorizarSolicitudDiesel(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  const [[s]] = await pool.query('SELECT * FROM solicitudes_diesel WHERE id = ?', [Number(id) || 0]);
  if (!s) return { success: false, error: 'No se encontró la solicitud.' };
  if (s.estado === 'por_firmar') return { success: false, error: 'Primero la tiene que firmar el encargado.' };
  if (s.estado !== 'por_autorizar') return { success: false, error: 'Esa solicitud ya se ' + (s.estado === 'autorizada' ? 'autorizó.' : 'rechazó.') };
  const litros = data.litros !== undefined && data.litros !== '' ? Number(data.litros) : Number(s.litros);
  if (!(litros > 0)) return { success: false, error: 'Escribe los litros que se autorizan.' };
  const quien = (nombreUsuario || '').toString().trim();
  const comentario = ['Solicitud ' + s.folio + ' de ' + (s.solicito_nombre || s.solicito), (data.comentario || '').toString().trim()].filter(Boolean).join(' · ');
  const r = await submitDieselEntrega(code, nombreUsuario, { huerta: s.huerta, litros, nombre: (data.nombre || '').toString().trim() || await nombreCompletoUsuario_(quien), comentario, precioLitro: data.precioLitro, total: data.total });
  if (!r.success) return r;
  await pool.query('UPDATE diesel_entregas SET solicitud_id = ? WHERE id = ?', [s.id, r.id]);
  const [u] = await pool.query("UPDATE solicitudes_diesel SET estado = 'autorizada', autorizada_por = ?, autorizada_en = NOW(), entrega_id = ? WHERE id = ? AND estado = 'por_autorizar'", [quien, r.id, s.id]);
  if (!u.affectedRows) return { success: false, error: 'La solicitud cambió mientras tanto; revisa la lista.' };
  await registrarAuditoria_('solicitudes_diesel', s.folio, 'autorizada', quien, r.folio + ' · ' + litros + ' L');
  return { success: true, entregaId: r.id, entregaFolio: r.folio };
}
async function rechazarSolicitudDiesel(code, nombreUsuario, id, motivo) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  const m = (motivo || '').toString().trim().slice(0, 255);
  if (!m) return { success: false, error: 'Escribe el motivo.' };
  const [u] = await pool.query("UPDATE solicitudes_diesel SET estado = 'rechazada', rechazo_motivo = ?, autorizada_por = ?, autorizada_en = NOW() WHERE id = ? AND estado IN ('por_firmar', 'por_autorizar')",
    [m, (nombreUsuario || '').toString().trim(), Number(id) || 0]);
  if (!u.affectedRows) return { success: false, error: 'Esa solicitud ya no está pendiente.' };
  return { success: true };
}

// ---- Nov-2026 (Carlos): formato de la entrega para la gasolinera ----
// Datos de la entrega + gasolinera (proveedor de la huerta) y sus correos.
async function datosFormatoEntrega_(where, valor) {
  const [[e]] = await pool.query(
    `SELECT d.id, d.folio, d.huerta, d.litros, d.nombre, d.fecha, d.comentario, d.token, h.proveedor_id,
            d.confirmada_en, d.confirmada_por, d.ticket_url, d.confirmacion_comentario,
            sd.folio AS solicitud_folio, sd.firma_url AS solicitud_firma, sd.firmada_por AS solicitud_firmo, h.autorizados_cargar,
            p.nombre AS gasolinera, p.correos AS correos, e.nombre AS empresa
       FROM diesel_entregas d
       LEFT JOIN huertas h ON UPPER(TRIM(h.nombre)) = UPPER(TRIM(d.huerta))
       LEFT JOIN proveedores_combustible p ON p.id = h.proveedor_id
       LEFT JOIN empresas e ON e.id = h.empresa_id
       LEFT JOIN solicitudes_diesel sd ON sd.id = d.solicitud_id
      WHERE d.${where} = ? AND d.eliminado = 0`, [valor]);
  return e || null;
}
async function getFormatoEntregaDiesel(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  const e = await datosFormatoEntrega_('id', Number(id) || 0);
  if (!e) return { success: false, error: 'No se encontró esa entrega.' };
  if (!e.token) {   // entregas de antes de este formato
    e.token = require('crypto').randomBytes(16).toString('hex');
    await pool.query('UPDATE diesel_entregas SET token = ? WHERE id = ?', [e.token, e.id]);
  }
  const correos = limpiarCorreos_(e.correos);
  return {
    success: true, id: e.id, folio: e.folio, huerta: e.huerta, litros: Number(e.litros), nombre: e.nombre || '', fecha: isoOrNull(e.fecha), comentario: e.comentario || '',
    gasolinera: e.gasolinera || '', empresa: (e.empresa || '').split(',')[0], correos, token: e.token,
    confirmadaEn: isoOrNull(e.confirmada_en), confirmadaPor: e.confirmada_por || '', ticketUrl: e.ticket_url || '',
    autorizados: parseHuertasJson_(e.autorizados_cargar),
    aviso: !e.proveedor_id ? 'La huerta ' + e.huerta + ' no tiene gasolinera (proveedor) asignada en Catálogo → Huertas.' : (!correos.length ? 'La gasolinera ' + e.gasolinera + ' no tiene correos: agrégalos en Catálogo → Proveedores (de combustible).' : ''),
  };
}
// Pública (sin clave, con el token del enlace): la gasolinera ve la entrega y su formato,
// adjunta el ticket y confirma que entregó (public/Entrega.html).
async function getEntregaPublica(token) {
  const tk = (token || '').toString();
  const e = tk.length >= 16 ? await datosFormatoEntrega_('token', tk) : null;
  if (!e) return { success: false, error: 'Este enlace no es válido o la entrega ya no existe.' };
  return {
    success: true, folio: e.folio, huerta: e.huerta, litros: Number(e.litros), nombre: e.nombre || '', fecha: isoOrNull(e.fecha), comentario: e.comentario || '',
    gasolinera: e.gasolinera || '', empresa: (e.empresa || '').split(',')[0],
    confirmadaEn: isoOrNull(e.confirmada_en), confirmadaPor: e.confirmada_por || '', ticketUrl: e.ticket_url || '',
    autorizados: parseHuertasJson_(e.autorizados_cargar),
  };
}
async function confirmarEntregaPublica(token, data) {
  data = data || {};
  const tk = (token || '').toString();
  const e = tk.length >= 16 ? await datosFormatoEntrega_('token', tk) : null;
  if (!e) return { success: false, error: 'Este enlace no es válido o la entrega ya no existe.' };
  if (e.confirmada_en) return { success: false, error: 'Esta entrega ya se confirmó el ' + fechaMx_(new Date(e.confirmada_en)) + ' por ' + (e.confirmada_por || '—') + '.' };
  const nombre = (data.nombre || '').toString().trim().slice(0, 150);
  if (!nombre) return { success: false, error: 'Escriba su nombre.' };
  const ticket = (data.ticket || '').toString();
  if (!/^data:(image\/[\w+.-]+|application\/pdf);base64,/.test(ticket)) return { success: false, error: 'Adjunte la foto o el PDF del ticket.' };
  if (ticket.length > 22 * 1024 * 1024) return { success: false, error: 'El archivo es demasiado grande (máximo 15 MB).' };
  const url = await guardarArchivo_(ticket);
  const coment = (data.comentario || '').toString().trim().slice(0, 255) || null;
  const [u] = await pool.query('UPDATE diesel_entregas SET confirmada_en = NOW(), confirmada_por = ?, ticket_url = ?, confirmacion_comentario = ? WHERE id = ? AND confirmada_en IS NULL', [nombre, url, coment, e.id]);
  if (!u.affectedRows) return { success: false, error: 'Esta entrega ya se confirmó.' };
  await registrarAuditoria_('diesel_entregas', e.folio, 'entrega confirmada', nombre, (e.gasolinera || '') + (coment ? ' · ' + coment : ''));
  return { success: true, confirmadaEn: new Date().toISOString(), confirmadaPor: nombre, ticketUrl: url };
}
// Pública (con el token del enlace): el PDF que se le manda a la gasolinera.
async function pdfEntregaDiesel_(token) {
  const tk = (token || '').toString();
  if (tk.length < 16) return null;
  const e = await datosFormatoEntrega_('token', tk);
  if (!e) return null;
  const { generarPdfEntrega } = require('./formatoEntregaDiesel');
  let firmaSolicitud = null;
  if (e.solicitud_firma) { try { firmaSolicitud = await leerArchivoComoBuffer_(e.solicitud_firma); } catch (er) { firmaSolicitud = null; } }
  return { buffer: await generarPdfEntrega({ ...e, empresa: (e.empresa || '').split(',')[0], solicitudFolio: e.solicitud_folio || '', solicitudFirmo: e.solicitud_firmo || '', firmaSolicitud, autorizados: parseHuertasJson_(e.autorizados_cargar) }), nombre: 'Entrega_' + e.folio + '.pdf' };
}

async function getDieselEntregas(code, nombreUsuario, incluirEliminados) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  const condicionesEnt = [];
  const paramsEnt = [];
  if (!incluirEliminados) condicionesEnt.push('eliminado = 0');
  if (huertasRestringidas) {
    condicionesEnt.push('UPPER(TRIM(huerta)) IN (?)');
    paramsEnt.push(huertasRestringidas);
  }
  const whereEnt = condicionesEnt.length > 0 ? 'WHERE ' + condicionesEnt.join(' AND ') : '';
  const [rows] = await pool.query(`
    SELECT id AS Id, folio AS Folio, huerta AS Huerta, litros AS Litros, nombre AS Nombre,
           fecha AS Fecha, comentario AS Comentario, precio_litro AS PrecioLitro, total AS Total,
           modificado_por AS ModificadoPor, modificado_en AS ModificadoEn,
           eliminado AS Eliminado, eliminado_por AS EliminadoPor, eliminado_en AS EliminadoEn,
           confirmada_en AS ConfirmadaEn, confirmada_por AS ConfirmadaPor, ticket_url AS TicketUrl,
           (SELECT sd.folio FROM solicitudes_diesel sd WHERE sd.id = diesel_entregas.solicitud_id) AS SolicitudFolio,
           (SELECT COALESCE(sd.solicito_nombre, sd.solicito) FROM solicitudes_diesel sd WHERE sd.id = diesel_entregas.solicitud_id) AS SolicitudPor,
           (SELECT sd.firma_url FROM solicitudes_diesel sd WHERE sd.id = diesel_entregas.solicitud_id) AS SolicitudFirma
    FROM diesel_entregas
    ${whereEnt}
    ORDER BY id DESC
  `, paramsEnt);
  return normalizaFilas(rows);
}

// Staff: corrige una entrega de diesel a huerta ya registrada, desde el
// Panel. Deja constancia de quién y cuándo la modificó, igual que
// editarCargaDiesel.
async function editarDieselEntrega(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  data = data || {};
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la entrega.' };
    const [rows] = await pool.query('SELECT id, huerta FROM diesel_entregas WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa entrega de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta entrega (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }

    const huerta = (data.huerta || '').toString().trim();
    const litros = Number(data.litros);
    const fecha = normalizarFechaLocal_(data.fecha);
    const comentario = (data.comentario || '').toString().trim() || null;

    if (!huerta) return { success: false, error: 'Selecciona la huerta.' };
    if (!litros || litros <= 0) return { success: false, error: 'Escribe una cantidad de litros válida.' };
    if (!fecha) return { success: false, error: 'Selecciona la fecha.' };
    if (!huertaPermitida_(huertasRestringidas, huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a mover esta entrega a la huerta ' + huerta + '.' };
    }

    const modificadoPor = (nombreUsuario || '').toString().trim() || null;
    const { precioLitro, total } = derivarCostoEntrega_(data, litros);

    await pool.query(
      `UPDATE diesel_entregas SET huerta = ?, litros = ?, fecha = ?, comentario = ?, precio_litro = ?, total = ?,
        modificado_por = ?, modificado_en = NOW()
       WHERE id = ?`,
      [huerta, litros, fecha, comentario, precioLitro, total, modificadoPor, idNum]
    );
    await registrarAuditoria_('diesel_entregas', idNum, 'editar', nombreUsuario, huerta + ' — ' + litros + ' L');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: elimina (borrado suave) una entrega de diesel a huerta desde el
// Panel — igual que eliminarCargaDiesel, no borra la fila, la marca
// eliminado=1 (ver getDieselEntregas/restaurarDieselEntrega).
async function eliminarDieselEntrega(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la entrega.' };
    const [rows] = await pool.query('SELECT id, huerta, litros, eliminado FROM diesel_entregas WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa entrega de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta entrega (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    if (rows[0].eliminado) return { success: false, error: 'Esa entrega ya estaba eliminada.' };
    const eliminadoPor = (nombreUsuario || '').toString().trim() || null;
    await pool.query(
      'UPDATE diesel_entregas SET eliminado = 1, eliminado_por = ?, eliminado_en = NOW() WHERE id = ?',
      [eliminadoPor, idNum]
    );
    await registrarAuditoria_('diesel_entregas', idNum, 'eliminar', nombreUsuario, (rows[0].huerta || '') + ' — ' + rows[0].litros + ' L');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: revierte una eliminación de entrega de diesel a huerta.
async function restaurarDieselEntrega(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la entrega.' };
    const [rows] = await pool.query('SELECT id, huerta, litros, eliminado FROM diesel_entregas WHERE id = ?', [idNum]);
    if (rows.length === 0) return { success: false, error: 'No se encontró esa entrega de diesel.' };
    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (!huertaPermitida_(huertasRestringidas, rows[0].huerta)) {
      return { success: false, error: 'Tu usuario no tiene acceso a esta entrega (huerta ' + (rows[0].huerta || 'sin huerta') + ').' };
    }
    if (!rows[0].eliminado) return { success: false, error: 'Esa entrega no estaba eliminada.' };
    await pool.query('UPDATE diesel_entregas SET eliminado = 0, eliminado_por = NULL, eliminado_en = NULL WHERE id = ?', [idNum]);
    await registrarAuditoria_('diesel_entregas', idNum, 'restaurar', nombreUsuario, (rows[0].huerta || '') + ' — ' + rows[0].litros + ' L');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Cuánto diesel le queda disponible a cada huerta (entregado - cargado),
// para la tabla "Diesel restante por huerta" dentro de la pestaña Diesel.
// Deliberadamente aparte de getResumenHuertas (que exige permiso de
// "maquinaria" y trae además equipos/tractores/reportes) para que alguien
// con acceso solo a Diesel pueda verla sin necesitar la pestaña Maquinaria.
async function getDieselDisponiblePorHuerta(code, nombreUsuario, fechaInicio, fechaFin) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);

  // fechaInicio/fechaFin son opcionales ('YYYY-MM-DD'): si se dan, el
  // entregado/cargado/restante se calcula solo con lo que pasó en ese rango
  // de fechas, en vez del acumulado de todo el historial. "Hasta" se
  // extiende al final de ese día para incluir todo lo capturado ese día.
  // eliminado = 0 siempre, para no contar entregas/cargas que se hayan
  // eliminado (borrado suave) desde el Panel.
  const condiciones = ['eliminado = 0'];
  const params = [];
  if (fechaInicio) {
    condiciones.push('fecha >= ?');
    params.push(fechaInicio + ' 00:00:00');
  }
  if (fechaFin) {
    condiciones.push('fecha <= ?');
    params.push(fechaFin + ' 23:59:59');
  }
  const whereSql = ' WHERE ' + condiciones.join(' AND ');

  const [entregado] = await pool.query(
    'SELECT huerta AS Huerta, SUM(litros) AS total FROM diesel_entregas' + whereSql + ' GROUP BY huerta',
    params
  );
  const [cargado] = await pool.query(
    'SELECT huerta AS Huerta, SUM(litros) AS total FROM diesel' + whereSql + ' GROUP BY huerta',
    params
  );

  const porHuerta = {};
  function bucket(huerta) {
    const key = (huerta || '').trim().toUpperCase();
    if (!key) return null;
    if (!porHuerta[key]) porHuerta[key] = { huerta: huerta.trim(), entregado: 0, cargado: 0 };
    return porHuerta[key];
  }
  entregado.forEach((r) => {
    const b = bucket(r.Huerta);
    if (b) b.entregado = Number(r.total) || 0;
  });
  cargado.forEach((r) => {
    const b = bucket(r.Huerta);
    if (b) b.cargado = Number(r.total) || 0;
  });

  return Object.keys(porHuerta)
    .filter((key) => huertaPermitida_(huertasRestringidas, key))
    .map((key) => {
      const b = porHuerta[key];
      return {
        Huerta: b.huerta,
        DieselEntregado: b.entregado,
        DieselCargado: b.cargado,
        DieselDisponible: b.entregado - b.cargado,
      };
    })
    .sort((a, b) => a.Huerta.localeCompare(b.Huerta, 'es'));
}

// Reporte combinado de diesel: junta lo agrícola (bitácora por tractor/
// implemento) y lo automotriz (autos/camionetas marcados como diesel en
// Catálogo — ver combustible_automotriz_tipo) en un solo reporte por rango
// de fechas, ordenado como lo pidió Carlos: primero las huertas (a dónde
// entró el diesel, tabla diesel_entregas — el costo ahí es opcional, ver
// derivarCostoEntrega_), después los activos fijos a los que se les cargó
// (agrícola: tabla diesel, sin costo capturado por unidad; automotriz
// diesel: tabla combustible_automotriz, si tiene precio/total). Requiere
// ver 'diesel' O 'combustible_automotriz' (con cualquiera de los dos basta,
// igual que getMaquinaria con 'maquinaria'/'catalogo').
//
// Muestra cada registro por separado (folio + fecha de esa captura, no un
// acumulado) — se ordena por huerta/unidad primero y por fecha después,
// para que se puedan seguir viendo agrupadas las de una misma huerta o
// unidad, pero cada una con su propia fecha visible. El Panel (Panel.html)
// suma los totales del lado del cliente para la fila "TOTAL" de cada tabla.
async function getReporteDieselCombinado(code, nombreUsuario, fechaInicio, fechaFin) {
  await requierePermisoPanel_(code, nombreUsuario, ['diesel', 'combustible_automotriz'], 'visualizar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);

  const condiciones = ['eliminado = 0'];
  const params = [];
  if (fechaInicio) {
    condiciones.push('fecha >= ?');
    params.push(fechaInicio + ' 00:00:00');
  }
  if (fechaFin) {
    condiciones.push('fecha <= ?');
    params.push(fechaFin + ' 23:59:59');
  }
  const whereSql = ' WHERE ' + condiciones.join(' AND ');

  // Registros "vacíos" (sin litros capturados — típicamente una bitácora
  // ingestada por IA que quedó a medias, folio reservado pero sin datos) no
  // aportan nada a un reporte de volumen de diesel, así que se excluyen
  // AQUÍ (solo del reporte combinado) — se siguen viendo en la pestaña
  // normal de Diesel/Combustible para que se puedan corregir.
  const litrosValido_ = (v) => {
    const n = Number(v);
    return !Number.isNaN(n) && n > 0;
  };

  // Empresa/Proveedor de una entrega a huerta: mismo criterio que en
  // DIESEL_SELECT — se derivan de la Huerta (texto) contra el catálogo de
  // Huertas, con LEFT JOIN para no perder la entrega si la huerta ya no
  // tiene Empresa/Proveedor asignado o fue borrada del catálogo.
  const [huertasRows] = await pool.query(
    `SELECT de.folio AS Folio, de.huerta AS Huerta, de.litros AS Litros, de.total AS Costo, de.fecha AS Fecha,
            eh.nombre AS Empresa, ph.nombre AS Proveedor
     FROM diesel_entregas de
     LEFT JOIN huertas h ON h.nombre = de.huerta
     LEFT JOIN empresas eh ON eh.id = h.empresa_id
     LEFT JOIN proveedores_combustible ph ON ph.id = h.proveedor_id`
      + whereSql.replace(/\bfecha\b/g, 'de.fecha').replace(/\beliminado\b/g, 'de.eliminado'),
    params
  );
  const huertas = huertasRows
    .filter((r) => litrosValido_(r.Litros) && huertaPermitida_(huertasRestringidas, r.Huerta))
    .map((r) => ({
      Folio: r.Folio,
      Huerta: (r.Huerta || '').trim(),
      Litros: Number(r.Litros) || 0,
      Costo: r.Costo === null ? null : Number(r.Costo),
      Fecha: r.Fecha,
      Empresa: r.Empresa || null,
      Proveedor: r.Proveedor || null,
    }))
    .sort((a, b) => a.Huerta.localeCompare(b.Huerta, 'es') || new Date(a.Fecha) - new Date(b.Fecha));

  // Para la bitácora agrícola necesitamos TODAS sus cargas (no solo las del
  // rango del reporte), porque "horas de labor"/"rendimiento" se calculan
  // contra la lectura ANTERIOR de esa unidad, que puede haber quedado fuera
  // del rango — mismo criterio que usa getCargasDiesel. Ya filtramos al
  // rango después de calcular, con agricolaEnRango_.
  const [dieselCrudas] = await pool.query(DIESEL_SELECT + ' WHERE d.eliminado = 0');
  const horasLaborPorId = calcularHorasLaborYRendimientoPorId_(dieselCrudas);
  const agricolaEnRango_ = (fecha) => {
    const t = fecha ? new Date(fecha).getTime() : NaN;
    if (Number.isNaN(t)) return false;
    if (fechaInicio && t < new Date(fechaInicio + ' 00:00:00').getTime()) return false;
    if (fechaFin && t > new Date(fechaFin + ' 23:59:59').getTime()) return false;
    return true;
  };
  const agricolaRows = dieselCrudas.filter((r) => agricolaEnRango_(r.Fecha) && litrosValido_(r.Litros) && huertaPermitida_(huertasRestringidas, r.Huerta));

  const [automotrizRowsCrudas] = await pool.query(
    `SELECT folio AS Folio, codigo_unidad AS CodigoUnidad, unidad AS Unidad, litros AS Litros, total AS Costo, fecha AS Fecha,
            empresa AS Empresa, proveedor AS Proveedor
     FROM combustible_automotriz` + whereSql + ` AND tipo_combustible = 'diesel'`,
    params
  );
  const automotrizRows = automotrizRowsCrudas.filter((r) => litrosValido_(r.Litros));

  const activos = agricolaRows
    .map((r) => {
      const extra = horasLaborPorId[r.Id] || { horasLabor: null, rendimiento: null };
      return {
        Folio: r.Folio,
        CodigoUnidad: r.CodigoUnidad,
        Unidad: r.Unidad,
        Origen: 'agricola',
        Litros: Number(r.Litros) || 0,
        Costo: null, // la bitácora agrícola no captura precio por carga
        Fecha: r.Fecha,
        // Solo con sentido para agrícola — automotriz no captura huerta,
        // implemento ni horómetro por carga (ver combustible_automotriz).
        Departamento: (r.Departamento || '').trim(),
        Huerta: (r.Huerta || '').trim(),
        HorasLabor: extra.horasLabor,
        Rendimiento: extra.rendimiento,
        Implemento: (r.Implemento || '').trim(),
        Empresa: r.Empresa || null,
        Proveedor: r.Proveedor || null,
      };
    })
    .concat(
      automotrizRows.map((r) => ({
        Folio: r.Folio,
        CodigoUnidad: r.CodigoUnidad,
        Unidad: r.Unidad,
        Origen: 'automotriz',
        Litros: Number(r.Litros) || 0,
        Costo: r.Costo === null ? null : Number(r.Costo),
        Fecha: r.Fecha,
        Departamento: null,
        Huerta: null,
        HorasLabor: null,
        Rendimiento: null,
        Implemento: null,
        // Automotriz sí captura Empresa/Proveedor directo por carga (texto
        // copiado al momento del ticket — ver combustible_automotriz.empresa/
        // .proveedor), a diferencia de agrícola que se deriva de la Huerta.
        Empresa: r.Empresa || null,
        Proveedor: r.Proveedor || null,
      }))
    )
    .sort((a, b) => (a.Unidad || '').localeCompare(b.Unidad || '', 'es') || new Date(a.Fecha) - new Date(b.Fecha));

  return { huertas, activos };
}

// ---- Facturas semanales de combustible (nov-2026, Carlos) ----
// Se sube el CFDI (XML + PDF) de un proveedor por semana; su subtotal, IVA e
// IEPS se reparten por litros entre lo de ese proveedor en esas fechas
// (entregas de diesel a huertas + cargas de Combustible Automotriz) y salen en
// el Reporte Combustible General. El reparto se calcula al consultar: si se
// corrige una carga, el reparto se ajusta solo.
const PESTANAS_COMBUSTIBLE_ = ['diesel', 'combustible_automotriz'];
const nombreProvComb_ = (t) => (t || '').toString().normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

// Mismo nombre de empresa aunque uno traiga la razón social completa ("CHULA BRAND MEXICO" = "CHULA BRAND MEXICO, S. DE P.R. ...").
function mismaEmpresaComb_(a, b) {
  const x = nombreProvComb_(a), y = nombreProvComb_(b);
  return !!x && !!y && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' '));
}
// Lo que se le compró al proveedor en [desde, hasta] (y para esa empresa, si se da):
// [{ clave, tipo, litros, folio, origen, fecha }]
async function registrosProveedorCombustible_(proveedorId, desde, hasta, empresaId) {
  const [[prov]] = await pool.query('SELECT nombre FROM proveedores_combustible WHERE id = ?', [proveedorId]);
  if (!prov) return [];
  let empresa = null;
  if (empresaId) { const [[e]] = await pool.query('SELECT id, nombre FROM empresas WHERE id = ?', [empresaId]); empresa = e || null; }
  const ini = desde + ' 00:00:00', fin = hasta + ' 23:59:59';
  const [ent] = await pool.query(
    `SELECT de.folio, de.litros, de.fecha, de.huerta, h.huerta_contable, h.segmento FROM diesel_entregas de JOIN huertas h ON h.nombre = de.huerta
      WHERE de.eliminado = 0 AND h.proveedor_id = ? AND de.fecha BETWEEN ? AND ?` + (empresa ? ' AND h.empresa_id = ' + Number(empresa.id) : ''), [proveedorId, ini, fin]);
  const [aut] = await pool.query(
    `SELECT ca.folio, ca.litros, ca.fecha, ca.tipo_combustible, ca.proveedor, ca.empresa, ca.codigo_unidad, m.huerta_contable, m.segmento
       FROM combustible_automotriz ca LEFT JOIN maquinaria m ON m.codigo_unidad = ca.codigo_unidad
      WHERE ca.eliminado = 0 AND ca.fecha BETWEEN ? AND ?`, [ini, fin]);
  const nombre = nombreProvComb_(prov.nombre);
  // huertaContable/segmento: de la huerta (entregas) o de la unidad (cargas automotrices); para el sello.
  return ent.map((r) => ({ clave: 'H|' + r.folio, tipo: 'diesel', litros: Number(r.litros) || 0, folio: r.folio, origen: 'huerta', fecha: r.fecha,
    huertaContable: (r.huerta_contable || '').trim(), segmento: (r.segmento || '').trim() }))
    .concat(aut.filter((r) => nombreProvComb_(r.proveedor) === nombre && (!empresa || mismaEmpresaComb_(r.empresa, empresa.nombre)))
      .map((r) => ({ clave: 'A|' + r.folio, tipo: r.tipo_combustible === 'gasolina' ? 'gasolina' : 'diesel', litros: Number(r.litros) || 0, folio: r.folio, origen: 'automotriz', fecha: r.fecha,
        huertaContable: (r.huerta_contable || '').trim(), segmento: (r.segmento || '').trim() })));
}

function filaFacturaCombustible_(f) {
  let tipos = {}; try { tipos = JSON.parse(f.detalle || '{}'); } catch (e) { tipos = {}; }
  return { id: f.id, proveedorId: f.proveedor_id, proveedor: f.proveedor || '', empresaId: f.empresa_id || null, empresa: f.empresa || '', desde: fechaSoloOrNull(f.fecha_desde), hasta: fechaSoloOrNull(f.fecha_hasta),
    uuid: f.uuid || '', serie: f.serie || '', folio: f.folio || '', fechaFactura: fechaSoloOrNull(f.fecha_factura), emisor: f.nombre_emisor || '',
    subtotal: Number(f.subtotal), iva: Number(f.iva), ieps: Number(f.ieps), total: f.total === null ? null : Number(f.total),
    tipos, xmlUrl: f.xml_url || '', pdfUrl: f.pdf_url || '', selladaUrl: f.sellada_url || '', subidoPor: f.subido_por || '', subidoEn: isoOrNull(f.subido_en),
    archivoEstado: f.archivo_estado || '', archivoRuta: f.archivo_ruta || '', archivoMensaje: f.archivo_mensaje || '' };
}

// Revisión de una factura contra lo registrado: litros por tipo y lo que no se pudo repartir.
async function revisarFacturaCombustible_(fac) {
  const regs = await registrosProveedorCombustible_(fac.proveedorId, fac.desde, fac.hasta, fac.empresaId);
  const rep = facComb.repartirFacturaCombustible({ tipos: fac.tipos }, regs);
  const avisos = [];
  ['diesel', 'gasolina'].forEach((t) => {
    const lf = fac.tipos[t] ? Number(fac.tipos[t].litros) : 0;
    const lr = Math.round((rep.litrosPorTipo[t] || 0) * 1000) / 1000;
    if (lf || lr) {
      if (Math.abs(lf - lr) > 0.5) avisos.push(t[0].toUpperCase() + t.slice(1) + ': la factura trae ' + lf.toLocaleString('es-MX') + ' L y en el sistema hay ' + lr.toLocaleString('es-MX') + ' L de ese proveedor' + (fac.empresa ? ' para ' + fac.empresa.split(',')[0] : '') + ' en esas fechas.');
    }
  });
  rep.sinAsignar.forEach((x) => avisos.push('No hay cargas de ' + (x.tipo === 'otro' ? 'combustible' : x.tipo) + ' para repartir $' + (x.subtotal + x.iva + x.ieps).toFixed(2) + ' de la factura.'));
  return { registros: regs.length, litrosRegistrados: rep.litrosPorTipo, avisos };
}

// Nota contable de la factura de combustible (nov-2026, formato del ejemplo CRE 10819):
// un recuadro por cuenta y huerta/segmento. La cuenta es la marcada en Cuentas
// contables como "Combustible" (diesel / gasolina / ieps); la huerta y el segmento
// salen de la huerta (diesel entregado) o de la unidad (carga automotriz) y, si no
// tienen, de la cuenta para esa empresa (ej. PRORRATEABLES / 29).
// Iniciales de la empresa para "Empresa a contabilizar" cuando no tiene siglas en el
// catálogo (como las de refacciones): CHULA BRAND MEXICO → CBM, CHULA BRAND DEL GOLFO → CBG.
function inicialesEmpresa_(nombre) {
  const base = String(nombre || '').split(',')[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  return base.split(/[^A-Z0-9]+/).filter((w) => w && ['DE', 'DEL', 'LA', 'LAS', 'LOS', 'EL', 'Y', 'EN', 'SA', 'CV', 'S', 'C', 'V', 'R', 'L', 'P'].indexOf(w) < 0)
    .map((w) => w[0]).join('');
}
async function notaFacturaCombustible_(f) {
  const [[emp]] = f.empresaId ? await pool.query('SELECT nombre, siglas FROM empresas WHERE id = ?', [f.empresaId]) : [[]];
  const cuentas = {};
  for (const uso of ['diesel', 'gasolina', 'ieps']) {
    // La de esa empresa; si no hay, la que no tiene empresa; si no, cualquiera.
    const [[c]] = await pool.query(
      'SELECT id, nombre, numero, segmento, huerta, empresa_id FROM cuentas_contables WHERE uso_combustible = ? ORDER BY (empresa_id <=> ?) DESC, (empresa_id IS NULL) DESC, id LIMIT 1', [uso, f.empresaId || null]);
    // Huerta/segmento de la cuenta solo si es de esa empresa (o no tiene empresa): los de otra empresa no aplican.
    const propia = c && (!c.empresa_id || !f.empresaId || Number(c.empresa_id) === Number(f.empresaId));
    cuentas[uso] = c ? { cuenta: c.nombre, numero: c.numero || '', huerta: propia ? (c.huerta || '') : '', segmento: propia ? (c.segmento || '') : '' }
      : { cuenta: '', numero: '', huerta: '', segmento: '', falta: true };
  }
  const regs = await registrosProveedorCombustible_(f.proveedorId, f.desde, f.hasta, f.empresaId);
  const rep = facComb.repartirFacturaCombustible({ tipos: f.tipos || {} }, regs);
  const grupos = new Map();   // "huerta|segmento" → { huerta, segmento, diesel, gasolina, ieps }
  const sumar = (huerta, segmento, uso, monto) => {
    if (!monto) return;
    const k = huerta + '|' + segmento;
    if (!grupos.has(k)) grupos.set(k, { huerta, segmento, diesel: 0, gasolina: 0, ieps: 0 });
    grupos.get(k)[uso] = Math.round((grupos.get(k)[uso] + monto) * 100) / 100;
  };
  regs.forEach((r) => {
    const x = rep.porRegistro[r.clave];
    if (!x) return;
    const def = cuentas[r.tipo];
    const huerta = r.huertaContable || def.huerta, segmento = r.segmento || def.segmento;
    sumar(huerta, segmento, r.tipo, x.subtotal);
    sumar(r.huertaContable || cuentas.ieps.huerta, r.segmento || cuentas.ieps.segmento, 'ieps', x.ieps);
  });
  // Lo que no se pudo repartir (no hay cargas de ese tipo) va a la huerta/segmento de la cuenta.
  rep.sinAsignar.forEach((x) => {
    const uso = x.tipo === 'gasolina' ? 'gasolina' : 'diesel';
    sumar(cuentas[uso].huerta, cuentas[uso].segmento, uso, x.subtotal);
    sumar(cuentas.ieps.huerta, cuentas.ieps.segmento, 'ieps', x.ieps);
  });
  const orden = Array.from(grupos.values()).sort((a, b) => (a.huerta === 'PRORRATEABLES') - (b.huerta === 'PRORRATEABLES') || a.huerta.localeCompare(b.huerta, 'es'));
  const cajas = [];
  orden.forEach((g) => ['diesel', 'gasolina', 'ieps'].forEach((uso) => {
    if (g[uso]) cajas.push({ cuenta: cuentas[uso].cuenta, numero: cuentas[uso].numero, huerta: g.huerta, segmento: g.segmento, importe: g[uso], uso });
  }));
  const fmtF = (iso) => (iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '');
  const faltan = [];
  ['diesel', 'gasolina', 'ieps'].forEach((uso) => {
    if (!cajas.some((c) => c.uso === uso)) return;
    if (cuentas[uso].falta) faltan.push('no hay cuenta marcada como combustible ' + uso.toUpperCase() + ' (Catálogo → Cuentas contables)');
    else if (!cuentas[uso].numero) faltan.push('la cuenta ' + cuentas[uso].cuenta + ' no tiene número');
  });
  const sinSeg = cajas.filter((c) => !c.segmento || !c.huerta);
  if (sinSeg.length) faltan.push('hay ' + sinSeg.length + ' recuadro(s) sin huerta o segmento: captúralos en la huerta o la unidad (o en la cuenta para esta empresa)');
  return {
    cajas, empresaSiglas: (emp && (emp.siglas || inicialesEmpresa_(emp.nombre))) || '', firma: f.subidoPor || '',
    pieTexto: 'Factura ' + [f.serie, f.folio].filter(Boolean).join(' ') + ' · semana ' + fmtF(f.desde) + ' al ' + fmtF(f.hasta) + (f.uuid ? ' · UUID ' + f.uuid.slice(0, 8) : ''),
    faltan,
  };
}
// Genera (o vuelve a generar) la factura sellada y la manda al almacén digital.
async function sellarFacturaCombustible_(id, pdfBuffer) {
  const [[r]] = await pool.query('SELECT f.*, p.nombre AS proveedor, e.nombre AS empresa FROM combustible_facturas f LEFT JOIN proveedores_combustible p ON p.id = f.proveedor_id LEFT JOIN empresas e ON e.id = f.empresa_id WHERE f.id = ?', [id]);
  if (!r) return { ok: false, error: 'No existe la factura.' };
  const f = filaFacturaCombustible_(r);
  const nota = await notaFacturaCombustible_(f);
  try {
    const pdf = pdfBuffer || await leerArchivoComoBuffer_(r.pdf_url);
    const sellada = await ocProv.estamparNotaCombustible(pdf, nota);
    const url = await guardarArchivo_('data:application/pdf;base64,' + sellada.buffer.toString('base64'));
    await pool.query("UPDATE combustible_facturas SET sellada_url = ?, archivo_estado = 'pendiente', archivo_mensaje = NULL WHERE id = ?", [url, id]);
    return { ok: true, url, faltan: nota.faltan };
  } catch (err) {
    await pool.query("UPDATE combustible_facturas SET archivo_estado = 'pendiente', archivo_mensaje = ? WHERE id = ?", ['No se pudo agregar la nota contable al PDF: ' + (err.message || err), id]);
    return { ok: false, error: 'No se pudo agregar la nota contable al PDF (' + (err.message || err) + '); se guarda sin sello.', faltan: nota.faltan };
  }
}
// Panel: volver a sellar (p. ej. después de capturar las cuentas) y mandar otra vez al almacén.
async function sellarFacturaCombustible(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_COMBUSTIBLE_, 'capturar');
  const [[x]] = await pool.query('SELECT id FROM combustible_facturas WHERE id = ? AND eliminado = 0', [Number(id) || 0]);
  if (!x) return { success: false, error: 'Esa factura ya no existe.' };
  const s1 = await sellarFacturaCombustible_(x.id);
  return s1.ok ? { success: true, faltan: s1.faltan } : { success: false, error: s1.error };
}

async function subirFacturaCombustible(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_COMBUSTIBLE_, 'capturar');
  data = data || {};
  const desde = (data.desde || '').toString().slice(0, 10), hasta = (data.hasta || '').toString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || desde > hasta) return { success: false, error: 'Elige la semana (desde / hasta).' };
  const [[prov]] = await pool.query('SELECT id, nombre FROM proveedores_combustible WHERE id = ? OR nombre = ? LIMIT 1', [Number(data.proveedorId) || 0, (data.proveedor || '').toString().trim()]);
  if (!prov) return { success: false, error: 'Elige el proveedor de combustible.' };
  const xml = bufferDeDataUrl_(data.xml), pdf = bufferDeDataUrl_(data.pdf);
  if (!xml || !xml.length) return { success: false, error: 'Adjunta el XML de la factura.' };
  if (!pdf || !pdf.length) return { success: false, error: 'Adjunta el PDF de la factura.' };
  if (pdf.length > MAX_FACTURA_BYTES_ || xml.length > MAX_FACTURA_BYTES_) return { success: false, error: 'El archivo es demasiado grande (máximo 15 MB).' };
  if (pdf.slice(0, 1024).toString('latin1').indexOf('%PDF') < 0) return { success: false, error: 'El archivo de la factura no es un PDF.' };
  const cfdi = facComb.leerFacturaCombustible(xml.toString('utf8'));
  if (!cfdi) return { success: false, error: 'El XML no es un CFDI (factura electrónica).' };
  if (!cfdi.conceptos.length) return { success: false, error: 'El XML no trae conceptos.' };
  // Empresa: la del RFC receptor de la factura; si no se encuentra, la que se eligió.
  let [[emp]] = cfdi.rfcReceptor ? await pool.query('SELECT id, nombre FROM empresas WHERE UPPER(TRIM(rfc)) = ? LIMIT 1', [cfdi.rfcReceptor]) : [[]];
  if (!emp && data.empresa) [[emp]] = await pool.query('SELECT id, nombre FROM empresas WHERE id = ? OR nombre = ? LIMIT 1', [Number(data.empresa) || 0, String(data.empresa)]);
  if (!emp) return { success: false, error: 'No encontré la empresa del RFC ' + (cfdi.rfcReceptor || '(sin RFC)') + ' de la factura: elige la empresa (o ponle su RFC en el catálogo de Empresas).' };
  if (cfdi.uuid) {
    const [dup] = await pool.query('SELECT id, fecha_desde, fecha_hasta FROM combustible_facturas WHERE uuid = ? AND eliminado = 0', [cfdi.uuid]);
    if (dup.length) return { success: false, error: 'Esa factura ya se subió (semana del ' + fechaSoloOrNull(dup[0].fecha_desde) + ' al ' + fechaSoloOrNull(dup[0].fecha_hasta) + ').' };
  }
  const [encima] = await pool.query(
    'SELECT serie, folio, fecha_desde, fecha_hasta FROM combustible_facturas WHERE proveedor_id = ? AND (empresa_id = ? OR empresa_id IS NULL) AND eliminado = 0 AND fecha_desde <= ? AND fecha_hasta >= ?', [prov.id, emp.id, hasta, desde]);
  if (encima.length) {
    const e = encima[0];
    return { success: false, error: 'Ya hay una factura de ' + prov.nombre + ' para ' + emp.nombre.split(',')[0] + ' (' + [e.serie, e.folio].filter(Boolean).join(' ') + ') del ' + fechaSoloOrNull(e.fecha_desde) + ' al ' + fechaSoloOrNull(e.fecha_hasta) + ': las fechas se enciman y las cargas se repartirían dos veces.' };
  }
  const xmlUrl = await guardarArchivo_('data:application/xml;base64,' + xml.toString('base64'));
  const pdfUrl = await guardarArchivo_('data:application/pdf;base64,' + pdf.toString('base64'));
  const [ins] = await pool.query(
    `INSERT INTO combustible_facturas (proveedor_id, empresa_id, fecha_desde, fecha_hasta, uuid, serie, folio, fecha_factura, rfc_emisor, nombre_emisor, rfc_receptor,
       subtotal, iva, ieps, total, detalle, xml_url, pdf_url, subido_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [prov.id, emp.id, desde, hasta, cfdi.uuid || null, cfdi.serie.slice(0, 40) || null, cfdi.folio.slice(0, 40) || null, /^\d{4}-\d{2}-\d{2}$/.test(cfdi.fecha) ? cfdi.fecha : null,
      cfdi.rfcEmisor.slice(0, 20) || null, cfdi.nombreEmisor.slice(0, 255) || null, cfdi.rfcReceptor.slice(0, 20) || null,
      cfdi.subtotal, cfdi.iva, cfdi.ieps, cfdi.total, JSON.stringify(cfdi.tipos), xmlUrl, pdfUrl, nombreUsuario || null]);
  const fac = { id: ins.insertId, proveedorId: prov.id, empresaId: emp.id, empresa: emp.nombre, desde, hasta, tipos: cfdi.tipos };
  const sello = await sellarFacturaCombustible_(ins.insertId, pdf);
  const rev = await revisarFacturaCombustible_(fac);
  if (!sello.ok) rev.avisos.push(sello.error);
  if (sello.faltan && sello.faltan.length) rev.avisos.push('Nota contable: ' + sello.faltan.join('; ') + '. Captúralo y dale "Sellar otra vez".');
  if (!rev.registros) rev.avisos.unshift('No hay entregas a huertas ni cargas automotrices de ' + prov.nombre + ' para ' + emp.nombre.split(',')[0] + ' en esas fechas.');
  if (cfdi.total !== null && Math.abs(cfdi.subtotal + cfdi.iva + cfdi.ieps - cfdi.total) > 1) rev.avisos.push('Subtotal + IVA + IEPS ($' + (cfdi.subtotal + cfdi.iva + cfdi.ieps).toFixed(2) + ') no da el total de la factura ($' + cfdi.total.toFixed(2) + ').');
  await registrarAuditoria_('combustible_facturas', String(ins.insertId), 'subir', nombreUsuario,
    prov.nombre + ' / ' + emp.nombre.split(',')[0] + ' ' + desde + '..' + hasta + ' ' + [cfdi.serie, cfdi.folio].filter(Boolean).join(' ') + ' $' + (cfdi.total || 0).toFixed(2));
  return { success: true, id: ins.insertId, empresa: emp.nombre, factura: { serie: cfdi.serie, folio: cfdi.folio, subtotal: cfdi.subtotal, iva: cfdi.iva, ieps: cfdi.ieps, total: cfdi.total, tipos: cfdi.tipos }, registros: rev.registros, avisos: rev.avisos };
}

async function getFacturasCombustible(code, nombreUsuario, fechaInicio, fechaFin) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_COMBUSTIBLE_, 'visualizar');
  const cond = ['f.eliminado = 0'], params = [];
  if (fechaInicio) { cond.push('f.fecha_hasta >= ?'); params.push(String(fechaInicio).slice(0, 10)); }
  if (fechaFin) { cond.push('f.fecha_desde <= ?'); params.push(String(fechaFin).slice(0, 10)); }
  const [rows] = await pool.query(
    'SELECT f.*, p.nombre AS proveedor, e.nombre AS empresa FROM combustible_facturas f LEFT JOIN proveedores_combustible p ON p.id = f.proveedor_id LEFT JOIN empresas e ON e.id = f.empresa_id WHERE ' + cond.join(' AND ') + ' ORDER BY f.fecha_desde DESC, f.id DESC LIMIT 200', params);
  const out = [];
  for (const r of rows) {
    const f = filaFacturaCombustible_(r);
    const rev = await revisarFacturaCombustible_(f);
    out.push(Object.assign(f, { registros: rev.registros, litrosRegistrados: rev.litrosRegistrados, avisos: rev.avisos, faltanCuentas: (await notaFacturaCombustible_(f)).faltan }));
  }
  const [provs] = await pool.query('SELECT nombre FROM proveedores_combustible ORDER BY nombre');
  const [emps] = await pool.query('SELECT id, nombre, rfc FROM empresas ORDER BY nombre');
  return { facturas: out, proveedores: provs.map((p) => p.nombre), empresas: emps.map((e) => ({ id: e.id, nombre: e.nombre, rfc: e.rfc || '' })) };
}

async function eliminarFacturaCombustible(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_COMBUSTIBLE_, 'capturar');
  const [u] = await pool.query('UPDATE combustible_facturas SET eliminado = 1, eliminado_por = ?, eliminado_en = NOW() WHERE id = ? AND eliminado = 0', [nombreUsuario || null, Number(id) || 0]);
  if (!u.affectedRows) return { success: false, error: 'Esa factura ya no existe.' };
  await registrarAuditoria_('combustible_facturas', String(id), 'eliminar', nombreUsuario, '');
  return { success: true };
}

// { 'H|folio' | 'A|folio': { subtotal, iva, ieps, total, factura } } de las facturas que tocan el rango.
async function repartoFacturasCombustible_(fechaInicio, fechaFin) {
  const cond = ['f.eliminado = 0'], params = [];
  if (fechaInicio) { cond.push('f.fecha_hasta >= ?'); params.push(String(fechaInicio).slice(0, 10)); }
  if (fechaFin) { cond.push('f.fecha_desde <= ?'); params.push(String(fechaFin).slice(0, 10)); }
  const [rows] = await pool.query('SELECT f.* FROM combustible_facturas f WHERE ' + cond.join(' AND '), params);
  const out = {};
  for (const r of rows) {
    const f = filaFacturaCombustible_(r);
    const regs = await registrosProveedorCombustible_(f.proveedorId, f.desde, f.hasta, f.empresaId);
    const rep = facComb.repartirFacturaCombustible({ tipos: f.tipos }, regs);
    const etiqueta = [f.serie, f.folio].filter(Boolean).join(' ') || ('#' + f.id);
    Object.keys(rep.porRegistro).forEach((k) => { out[k] = Object.assign({ factura: etiqueta }, rep.porRegistro[k]); });
  }
  return out;
}

// Reporte general de combustible: lo mismo que getReporteDieselCombinado
// (huertas + activos fijos), pero además de diesel también junta la
// gasolina de Combustible Automotriz — pedido por Carlos para no tener que
// revisar el reporte de diesel y el de Combustible Automotriz por separado.
// Cada carga/entrega trae un campo Tipo ('diesel' o 'gasolina') para poder
// distinguirlas en el reporte; en huertas y en la bitácora agrícola siempre
// es 'diesel' (ahí no se maneja gasolina). Mismos permisos que el reporte
// de diesel: basta con 'diesel' O 'combustible_automotriz'.
async function getReporteCombustibleGeneral(code, nombreUsuario, fechaInicio, fechaFin) {
  await requierePermisoPanel_(code, nombreUsuario, ['diesel', 'combustible_automotriz'], 'visualizar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);

  const condiciones = ['eliminado = 0'];
  const params = [];
  if (fechaInicio) {
    condiciones.push('fecha >= ?');
    params.push(fechaInicio + ' 00:00:00');
  }
  if (fechaFin) {
    condiciones.push('fecha <= ?');
    params.push(fechaFin + ' 23:59:59');
  }
  const whereSql = ' WHERE ' + condiciones.join(' AND ');
  // Nov-2026: subtotal / IVA / IEPS repartidos de las facturas semanales.
  const reparto = await repartoFacturasCombustible_(fechaInicio, fechaFin);
  const deFactura = (clave) => { const x = reparto[clave]; return x ? { Subtotal: x.subtotal, Iva: x.iva, Ieps: x.ieps, TotalFactura: x.total, Factura: x.factura } : { Subtotal: null, Iva: null, Ieps: null, TotalFactura: null, Factura: null }; };

  const litrosValido_ = (v) => {
    const n = Number(v);
    return !Number.isNaN(n) && n > 0;
  };

  const [huertasRows] = await pool.query(
    `SELECT de.folio AS Folio, de.huerta AS Huerta, de.litros AS Litros, de.total AS Costo, de.fecha AS Fecha,
            eh.nombre AS Empresa, ph.nombre AS Proveedor
     FROM diesel_entregas de
     LEFT JOIN huertas h ON h.nombre = de.huerta
     LEFT JOIN empresas eh ON eh.id = h.empresa_id
     LEFT JOIN proveedores_combustible ph ON ph.id = h.proveedor_id`
      + whereSql.replace(/\bfecha\b/g, 'de.fecha').replace(/\beliminado\b/g, 'de.eliminado'),
    params
  );
  const huertas = huertasRows
    .filter((r) => litrosValido_(r.Litros) && huertaPermitida_(huertasRestringidas, r.Huerta))
    .map((r) => Object.assign({
      Folio: r.Folio,
      Huerta: (r.Huerta || '').trim(),
      Tipo: 'diesel',
      Litros: Number(r.Litros) || 0,
      Costo: r.Costo === null ? null : Number(r.Costo),
      Fecha: r.Fecha,
      Empresa: r.Empresa || null,
      Proveedor: r.Proveedor || null,
    }, deFactura('H|' + r.Folio)))
    .sort((a, b) => a.Huerta.localeCompare(b.Huerta, 'es') || new Date(a.Fecha) - new Date(b.Fecha));

  const [dieselCrudas] = await pool.query(DIESEL_SELECT + ' WHERE d.eliminado = 0');
  const horasLaborPorId = calcularHorasLaborYRendimientoPorId_(dieselCrudas);
  const agricolaEnRango_ = (fecha) => {
    const t = fecha ? new Date(fecha).getTime() : NaN;
    if (Number.isNaN(t)) return false;
    if (fechaInicio && t < new Date(fechaInicio + ' 00:00:00').getTime()) return false;
    if (fechaFin && t > new Date(fechaFin + ' 23:59:59').getTime()) return false;
    return true;
  };
  const agricolaRows = dieselCrudas.filter((r) => agricolaEnRango_(r.Fecha) && litrosValido_(r.Litros) && huertaPermitida_(huertasRestringidas, r.Huerta));

  // A diferencia de getReporteDieselCombinado, aquí NO se filtra por
  // tipo_combustible — se traen tanto diesel como gasolina.
  const [automotrizRowsCrudas] = await pool.query(
    `SELECT folio AS Folio, codigo_unidad AS CodigoUnidad, unidad AS Unidad, litros AS Litros, total AS Costo, fecha AS Fecha,
            tipo_combustible AS TipoCombustible, empresa AS Empresa, proveedor AS Proveedor
     FROM combustible_automotriz` + whereSql,
    params
  );
  const automotrizRows = automotrizRowsCrudas.filter((r) => litrosValido_(r.Litros));

  const activos = agricolaRows
    .map((r) => {
      const extra = horasLaborPorId[r.Id] || { horasLabor: null, rendimiento: null };
      return {
        Folio: r.Folio,
        CodigoUnidad: r.CodigoUnidad,
        Unidad: r.Unidad,
        Origen: 'agricola',
        Tipo: 'diesel',
        Litros: Number(r.Litros) || 0,
        Costo: null,
        Fecha: r.Fecha,
        Departamento: (r.Departamento || '').trim(),
        Huerta: (r.Huerta || '').trim(),
        HorasLabor: extra.horasLabor,
        Rendimiento: extra.rendimiento,
        Implemento: (r.Implemento || '').trim(),
        Empresa: r.Empresa || null,
        Proveedor: r.Proveedor || null,
      };
    })
    .concat(
      automotrizRows.map((r) => Object.assign({
        Folio: r.Folio,
        CodigoUnidad: r.CodigoUnidad,
        Unidad: r.Unidad,
        Origen: 'automotriz',
        Tipo: r.TipoCombustible === 'gasolina' ? 'gasolina' : 'diesel',
        Litros: Number(r.Litros) || 0,
        Costo: r.Costo === null ? null : Number(r.Costo),
        Fecha: r.Fecha,
        Departamento: null,
        Huerta: null,
        HorasLabor: null,
        Rendimiento: null,
        Implemento: null,
        Empresa: r.Empresa || null,
        Proveedor: r.Proveedor || null,
      }, deFactura('A|' + r.Folio)))
    )
    .sort((a, b) => (a.Unidad || '').localeCompare(b.Unidad || '', 'es') || new Date(a.Fecha) - new Date(b.Fecha));

  return { huertas, activos };
}

// Mismo cálculo de "horas de labor" y "rendimiento" que usa getCargasDiesel
// (diferencia contra la lectura/horómetro anterior de la MISMA unidad,
// ordenando cronológicamente) pero factorizado aparte para poder
// reutilizarlo en getReporteDieselCombinado sin tocar getCargasDiesel.
// Recibe filas crudas de DIESEL_SELECT (con Id, CodigoUnidad, Fecha,
// Lectura, Litros) y regresa un mapa { [Id]: { horasLabor, rendimiento } }.
function calcularHorasLaborYRendimientoPorId_(rowsCrudas) {
  const porUnidad = {};
  rowsCrudas.forEach((r) => {
    const clave = r.CodigoUnidad || '';
    if (!porUnidad[clave]) porUnidad[clave] = [];
    porUnidad[clave].push(r);
  });

  const resultado = {};
  Object.keys(porUnidad).forEach((clave) => {
    const grupo = porUnidad[clave].slice().sort((a, b) => {
      const fa = a.Fecha ? new Date(a.Fecha).getTime() : 0;
      const fb = b.Fecha ? new Date(b.Fecha).getTime() : 0;
      if (fa !== fb) return fa - fb;
      return (a.Id || 0) - (b.Id || 0);
    });
    let lecturaPrevia = null;
    grupo.forEach((r) => {
      const lecturaActual = r.Lectura === null || r.Lectura === undefined || r.Lectura === '' ? null : Number(r.Lectura);
      const lecturaActualValida = lecturaActual !== null && !Number.isNaN(lecturaActual);

      let horasLabor = null;
      if (lecturaPrevia !== null && lecturaActualValida) {
        horasLabor = lecturaActual - lecturaPrevia;
      }
      const litros = r.Litros === null || r.Litros === undefined || r.Litros === '' ? null : Number(r.Litros);
      let rendimiento = null;
      if (litros !== null && !Number.isNaN(litros) && horasLabor !== null && horasLabor > 0) {
        rendimiento = Math.round((litros / horasLabor) * 100) / 100;
      }
      resultado[r.Id] = { horasLabor, rendimiento };

      if (lecturaActualValida) lecturaPrevia = lecturaActual;
    });
  });
  return resultado;
}

// Rendimiento aceptable (litros por hora de labor) configurado por equipo.
// Vive dentro de la pestaña Diesel (mismos permisos 'diesel') para no tener
// que dar de alta una pestaña nueva ni tocar el sistema de permisos.
async function getRendimientoMaquinaria(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'visualizar');
  // Solo equipos marcados "funciona con diesel" en el Catálogo: a los demás
  // ni siquiera se les puede capturar diesel, así que no tiene sentido
  // pedirles un rendimiento aceptable.
  const [rows] = await pool.query(
    `SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad, rendimiento_max AS RendimientoMax,
            horas_max AS HorasMax, actualizado_en AS ActualizadoEn
     FROM maquinaria
     WHERE usa_diesel = 1 AND baja_fecha IS NULL
     ORDER BY unidad`
  );
  return normalizaFilas(rows);
}

// Público (sin código de acceso ni usuario): lo usa la captura de campo
// (Index.html) para saber a qué unidades se les puede cargar diesel — solo
// tractores y retros marcados "funciona con diesel" en el Catálogo. Mismo
// criterio que usa el Panel en poblarSelectsDiesel().
async function getUnidadesDieselPermitidas() {
  const [rows] = await pool.query(
    `SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad
     FROM maquinaria
     WHERE usa_diesel = 1 AND baja_fecha IS NULL`
  );
  return normalizaFilas(rows);
}

async function guardarRendimientoMaquinaria(code, nombreUsuario, codigoUnidad, rendimientoMax, horasMax) {
  await requierePermisoPanel_(code, nombreUsuario, 'diesel', 'capturar');
  const codigo = (codigoUnidad || '').toString().trim();
  if (!codigo) return { success: false, error: 'Falta el equipo.' };

  let valor = null;
  if (rendimientoMax !== null && rendimientoMax !== undefined && rendimientoMax !== '') {
    valor = Number(rendimientoMax);
    if (Number.isNaN(valor) || valor < 0) return { success: false, error: 'El rendimiento aceptable debe ser un número mayor o igual a 0.' };
  }

  let valorHoras = null;
  if (horasMax !== null && horasMax !== undefined && horasMax !== '') {
    valorHoras = Number(horasMax);
    if (Number.isNaN(valorHoras) || valorHoras < 0) return { success: false, error: 'Las horas máximas entre cargas deben ser un número mayor o igual a 0.' };
  }

  try {
    const [existe] = await pool.query('SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
    if (!existe.length) return { success: false, error: 'No se encontró ese equipo.' };

    await pool.query('UPDATE maquinaria SET rendimiento_max = ?, horas_max = ? WHERE codigo_unidad = ?', [valor, valorHoras, codigo]);
    await registrarAuditoria_(
      'maquinaria',
      codigo,
      'editar',
      nombreUsuario,
      'rendimiento aceptable: ' + (valor === null ? 'sin límite' : valor + ' L/h') +
        ' · horas máximas entre cargas: ' + (valorHoras === null ? 'sin límite' : valorHoras + ' h') +
        ' (' + existe[0].Unidad + ')'
    );
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---------------------------------------------------------------
// Mantenimiento preventivo (pestaña "Mantenimiento")
// ---------------------------------------------------------------

// Calcula, a partir de una lectura base (ultimaLectura/ultimaFecha) y un
// intervalo, si el servicio está vencido y cuánto falta — la misma fórmula
// para "reglas" (antes) y ahora para "servicios" (por equipo). `lecturaActual`
// es la lectura vigente del equipo (diesel/manual); solo se usa para tipo
// 'horas'/'kilometros'.
function calcularProximoServicio_(tipo, intervalo, ultimaLectura, ultimaFecha, lecturaActual, ahora) {
  const MS_DIA = 24 * 60 * 60 * 1000;
  let sinLineaBase = false;
  let proximaLectura = null;
  let proximaFecha = null;
  let restante = null;
  let vencido = false;

  if (tipo === 'horas' || tipo === 'kilometros') {
    if (ultimaLectura === null) {
      sinLineaBase = true;
    } else {
      proximaLectura = ultimaLectura + intervalo;
      if (lecturaActual !== null) {
        restante = proximaLectura - lecturaActual;
        vencido = restante <= 0;
      }
    }
  } else {
    // tipo === 'tiempo': intervalo está en MESES; se aproxima a días (x30).
    if (!ultimaFecha) {
      sinLineaBase = true;
    } else {
      proximaFecha = new Date(ultimaFecha.getTime() + Math.round(intervalo * 30) * MS_DIA);
      restante = Math.round((proximaFecha.getTime() - ahora) / MS_DIA);
      vencido = proximaFecha.getTime() <= ahora;
    }
  }

  return { sinLineaBase, proximaLectura, proximaFecha, restante, vencido };
}

// Lectura vigente (horómetro/odómetro) de cada equipo: la última carga de
// diesel (horómetro, agrícola) o de Combustible Automotriz (odómetro, autos/
// camionetas/camiones/motos) con lectura capturada, o la lectura manual si
// es más reciente (ver también getMaquinaria/getReglasMantenimiento
// originalmente). Un equipo normalmente solo aparece en diesel O en
// combustible_automotriz (nunca en los dos: uno es agrícola por huerta, el
// otro es autos por ticket de gasolinera) — pero por si acaso se toma
// siempre la más reciente de las dos, igual que ya se hacía entre la
// automática y la manual.
async function getLecturasActualesPorEquipo_() {
  // Antes esto comparaba por MAX(fecha) y hacía JOIN contra esa fecha: si
  // una unidad tenía dos cargas con la MISMA fecha (algo normal — "fecha"
  // es un DATETIME, pero varias capturas quedan a medianoche cuando se
  // editan a mano o vienen de un campo de solo fecha), el JOIN podía
  // regresar ambas filas empatadas y cuál "ganaba" en el mapa final
  // dependía del orden en que MySQL las devolviera — no necesariamente la
  // más reciente. Eso hacía que, por ejemplo, al corregir una lectura mal
  // capturada, la pantalla de Servicios/Preventivos pudiera seguir
  // mostrando el valor viejo. Ahora se usa ROW_NUMBER() para quedarnos,
  // de forma determinística, con UNA sola fila por unidad: la de fecha
  // más reciente y, si hay empate de fecha, la de mayor id (la última
  // guardada).
  const [dieselUlt] = await pool.query(`
    SELECT CodigoUnidad, Lectura, Fecha FROM (
      SELECT d.codigo_unidad AS CodigoUnidad, d.lectura AS Lectura, d.fecha AS Fecha,
             ROW_NUMBER() OVER (PARTITION BY d.codigo_unidad ORDER BY d.fecha DESC, d.id DESC) AS rn
      FROM diesel d
      WHERE d.lectura IS NOT NULL AND d.eliminado = 0
    ) ranked
    WHERE rn = 1
  `);
  const dieselMap = {};
  dieselUlt.forEach((r) => {
    dieselMap[r.CodigoUnidad] = { lectura: Number(r.Lectura), fecha: r.Fecha };
  });

  const [automotrizUlt] = await pool.query(`
    SELECT CodigoUnidad, Lectura, Fecha FROM (
      SELECT c.codigo_unidad AS CodigoUnidad, c.lectura AS Lectura, c.fecha AS Fecha,
             ROW_NUMBER() OVER (PARTITION BY c.codigo_unidad ORDER BY c.fecha DESC, c.id DESC) AS rn
      FROM combustible_automotriz c
      WHERE c.lectura IS NOT NULL AND c.eliminado = 0
    ) ranked
    WHERE rn = 1
  `);
  const automotrizMap = {};
  automotrizUlt.forEach((r) => {
    automotrizMap[r.CodigoUnidad] = { lectura: Number(r.Lectura), fecha: r.Fecha };
  });

  const [maquinas] = await pool.query(
    'SELECT codigo_unidad AS CodigoUnidad, lectura_manual AS LecturaManual, lectura_manual_fecha AS LecturaManualFecha FROM maquinaria'
  );

  const map = {};
  maquinas.forEach((m) => {
    const codigo = m.CodigoUnidad;
    const deDiesel = dieselMap[codigo] || null;
    const deAutomotriz = automotrizMap[codigo] || null;
    // Entre diesel y combustible_automotriz, se queda con la más reciente
    // (normalmente solo una de las dos existe para un equipo dado).
    let auto = null;
    let autoOrigen = null;
    if (deDiesel && deAutomotriz) {
      if (new Date(deAutomotriz.fecha).getTime() >= new Date(deDiesel.fecha).getTime()) {
        auto = deAutomotriz; autoOrigen = 'automotriz';
      } else {
        auto = deDiesel; autoOrigen = 'diesel';
      }
    } else if (deAutomotriz) {
      auto = deAutomotriz; autoOrigen = 'automotriz';
    } else if (deDiesel) {
      auto = deDiesel; autoOrigen = 'diesel';
    }

    const manualLectura = m.LecturaManual !== null && m.LecturaManual !== undefined ? Number(m.LecturaManual) : null;
    const manualFecha = m.LecturaManualFecha ? new Date(m.LecturaManualFecha) : null;

    let lecturaActual = null;
    let lecturaActualFecha = null;
    let lecturaActualOrigen = null;
    if (auto && manualLectura !== null && manualFecha) {
      if (manualFecha.getTime() >= new Date(auto.fecha).getTime()) {
        lecturaActual = manualLectura; lecturaActualFecha = manualFecha; lecturaActualOrigen = 'manual';
      } else {
        lecturaActual = auto.lectura; lecturaActualFecha = new Date(auto.fecha); lecturaActualOrigen = autoOrigen;
      }
    } else if (auto) {
      lecturaActual = auto.lectura; lecturaActualFecha = new Date(auto.fecha); lecturaActualOrigen = autoOrigen;
    } else if (manualLectura !== null) {
      lecturaActual = manualLectura; lecturaActualFecha = manualFecha; lecturaActualOrigen = 'manual';
    }
    map[codigo] = { lecturaActual, lecturaActualFecha, lecturaActualOrigen };
  });
  return map;
}

// Refacciones asignadas a cada regla (catálogo estructurado, ver tabla
// mantenimiento_regla_refacciones / pestaña "Refacciones"), agrupadas por
// regla_id.
async function getRefaccionesAsignadasPorRegla_() {
  const [asignaciones] = await pool.query(`
    SELECT mrr.regla_id AS ReglaId, mrr.cantidad AS Cantidad,
           ref.id AS Id, ref.no_parte AS NoParte, ref.descripcion AS Descripcion,
           ref.precio AS Precio, ref.proveedor AS Proveedor
    FROM mantenimiento_regla_refacciones mrr
    INNER JOIN refacciones ref ON ref.id = mrr.refaccion_id
    ORDER BY ref.descripcion
  `);
  const asignadasPorRegla = {};
  asignaciones.forEach((a) => {
    if (!asignadasPorRegla[a.ReglaId]) asignadasPorRegla[a.ReglaId] = [];
    asignadasPorRegla[a.ReglaId].push({
      Id: a.Id,
      NoParte: a.NoParte || '',
      Descripcion: a.Descripcion,
      Precio: a.Precio !== null && a.Precio !== undefined ? Number(a.Precio) : null,
      Proveedor: a.Proveedor || '',
      Cantidad: Number(a.Cantidad),
    });
  });
  return asignadasPorRegla;
}

// ---------------------------------------------------------------
// Tipos de preventivo (catálogo chico: PREVENTIVO MOTOR / PREVENTIVO
// HIDRAULICO por ahora, administrable para agregar más después — mismo
// patrón que categorias_refacciones/marcas_refacciones).
// ---------------------------------------------------------------
// También administrable desde la pestaña Catálogo (además de Preventivos
// Agrícolas, donde ya se podía dar de alta con "+ Tipo de preventivo").
const PESTANAS_CATALOGO_TIPO_PREVENTIVO_ = ['mantenimiento', 'servicios_automotrices', 'catalogo'];

async function getTiposPreventivo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_TIPO_PREVENTIVO_, 'visualizar');
  const [rows] = await pool.query('SELECT id AS Id, nombre AS Nombre FROM tipos_preventivo ORDER BY nombre');
  return rows.map((r) => ({ Id: r.Id, Nombre: r.Nombre }));
}

async function guardarTipoPreventivo(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_TIPO_PREVENTIVO_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre del tipo de preventivo.' };
    if (id) {
      await pool.query('UPDATE tipos_preventivo SET nombre=? WHERE id=?', [nombre, id]);
      return { success: true, id: Number(id) };
    }
    const [result] = await pool.query('INSERT INTO tipos_preventivo (nombre) VALUES (?)', [nombre]);
    return { success: true, id: result.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe un tipo de preventivo con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarTipoPreventivo(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_TIPO_PREVENTIVO_, 'capturar');
  const [reglas] = await pool.query('SELECT id FROM mantenimiento_reglas WHERE tipo_preventivo_id = ?', [id]);
  if (reglas.length > 0) {
    return { success: false, error: 'No se puede eliminar: hay reglas de mantenimiento que usan este tipo. Elimínalas o cámbiales el tipo primero.' };
  }
  await pool.query('DELETE FROM tipos_preventivo WHERE id = ?', [id]);
  return { success: true };
}

// ---------------------------------------------------------------
// Reglas de mantenimiento preventivo (pestaña "PREVENTIVOS AGRICOLAS"):
// catálogo por MODELO — una regla = un (modelo, tipo de preventivo), con
// sus filtros/refacciones y litros de aceite. Aplica automáticamente a
// todo equipo de ese modelo (ver getServiciosMantenimiento). Las reglas
// viejas por equipo (previas a este cambio) se quedan en la tabla
// desactivadas, sin modelo_id, y no aparecen en este listado.
// ---------------------------------------------------------------
// Núcleo compartido entre Preventivos Agrícolas y Servicios Automotrices
// (mismo motor, ver el comentario grande junto a SERVICIOS AUTOMOTRICES en
// schema.sql). "scope": 'agricola' deja solo las reglas de modelos SIN
// ningún equipo usa_gasolina=1, 'automotriz' deja solo las que SÍ tienen —
// así cada pestaña, y cada permiso, ve únicamente lo suyo.
async function obtenerReglasMantenimiento_(scope) {
  const [reglas] = await pool.query(`
    SELECT
      r.id                AS Id,
      r.modelo_id         AS ModeloId,
      mo.nombre           AS ModeloNombre,
      mo.marca_id         AS MarcaId,
      mc.nombre           AS MarcaNombre,
      r.tipo_preventivo_id AS TipoPreventivoId,
      tp.nombre           AS TipoPreventivoNombre,
      r.nombre_servicio   AS NombreServicio,
      r.tipo_periodicidad AS TipoPeriodicidad,
      r.intervalo         AS Intervalo,
      r.refacciones       AS Refacciones,
      r.aceite_litros     AS AceiteLitros,
      r.activo            AS Activo,
      EXISTS(SELECT 1 FROM maquinaria mm WHERE mm.modelo_id = r.modelo_id AND mm.usa_gasolina = 1) AS EsAutomotriz
    FROM mantenimiento_reglas r
    LEFT JOIN modelos_refacciones mo ON mo.id = r.modelo_id
    LEFT JOIN marcas_refacciones mc ON mc.id = mo.marca_id
    LEFT JOIN tipos_preventivo tp ON tp.id = r.tipo_preventivo_id
    WHERE r.modelo_id IS NOT NULL
    ORDER BY mc.nombre, mo.nombre, tp.nombre
  `);

  const asignadasPorRegla = await getRefaccionesAsignadasPorRegla_();

  const mapeadas = reglas.map((r) => ({
    Id: r.Id,
    ModeloId: r.ModeloId,
    ModeloNombre: r.ModeloNombre || '',
    MarcaId: r.MarcaId,
    MarcaNombre: r.MarcaNombre || '',
    TipoPreventivoId: r.TipoPreventivoId,
    TipoPreventivoNombre: r.TipoPreventivoNombre || '',
    NombreServicio: r.NombreServicio,
    TipoPeriodicidad: r.TipoPeriodicidad,
    Intervalo: Number(r.Intervalo) || 0,
    Notas: r.Refacciones || '',
    RefaccionesAsignadas: asignadasPorRegla[r.Id] || [],
    AceiteLitros: r.AceiteLitros !== null && r.AceiteLitros !== undefined ? Number(r.AceiteLitros) : null,
    Activo: !!r.Activo,
    EsAutomotriz: !!r.EsAutomotriz,
  }));

  if (scope === 'agricola') return mapeadas.filter((r) => !r.EsAutomotriz);
  if (scope === 'automotriz') return mapeadas.filter((r) => r.EsAutomotriz);
  return mapeadas;
}

async function getReglasMantenimiento(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'visualizar');
  return obtenerReglasMantenimiento_('agricola');
}

async function getReglasServiciosAutomotrices(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'visualizar');
  return obtenerReglasMantenimiento_('automotriz');
}

// Valida que el modelo elegido sea del ámbito correcto para el permiso que
// se está usando ('agricola' | 'automotriz') — así alguien con SOLO el
// permiso de Servicios Automotrices no puede crear/editar una regla de un
// modelo agrícola (y alguien con solo Preventivos Agrícolas no puede tocar
// una de un modelo automotriz). Mismo criterio que obtenerReglasMantenimiento_
// (usa_gasolina de los equipos de ese modelo). Un modelo sin NINGÚN equipo
// capturado todavía (recién dado de alta en Catálogo) se deja pasar en
// cualquiera de los dos ámbitos, porque todavía no se puede saber cuál es.
async function verificarModeloDelAmbito_(modeloId, scope) {
  if (!scope || !modeloId) return true;
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS total, COALESCE(SUM(usa_gasolina), 0) AS automotrices FROM maquinaria WHERE modelo_id = ?',
    [modeloId]
  );
  const total = Number(rows[0].total) || 0;
  if (total === 0) return true;
  const esAutomotriz = Number(rows[0].automotrices) > 0;
  return scope === 'automotriz' ? esAutomotriz : !esAutomotriz;
}

async function guardarReglaMantenimiento(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'capturar');
  return guardarReglaMantenimiento_(id, data, 'agricola');
}

async function guardarReglaServicioAutomotriz(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'capturar');
  return guardarReglaMantenimiento_(id, data, 'automotriz');
}

async function guardarReglaMantenimiento_(id, data, scope) {
  data = data || {};
  try {
    const modeloId = (data.modeloId === '' || data.modeloId === undefined || data.modeloId === null)
      ? null : Number(data.modeloId);
    const tipoPreventivoId = (data.tipoPreventivoId === '' || data.tipoPreventivoId === undefined || data.tipoPreventivoId === null)
      ? null : Number(data.tipoPreventivoId);
    const tipo = (data.tipoPeriodicidad || 'horas').toString().trim();
    const intervalo = Number(data.intervalo);

    if (!modeloId) return { success: false, error: 'Selecciona el modelo.' };
    if (!(await verificarModeloDelAmbito_(modeloId, scope))) {
      return {
        success: false,
        error: scope === 'automotriz'
          ? 'Ese modelo no es de un vehículo automotriz.'
          : 'Ese modelo es de un vehículo automotriz — captura sus reglas desde Servicios Automotrices.',
      };
    }
    if (!tipoPreventivoId) return { success: false, error: 'Selecciona el tipo de preventivo.' };
    if (['horas', 'kilometros', 'tiempo'].indexOf(tipo) === -1) {
      return { success: false, error: 'Selecciona un tipo de periodicidad válido.' };
    }
    if (!intervalo || intervalo <= 0) return { success: false, error: 'Captura un intervalo mayor a cero.' };

    const [tipos] = await pool.query('SELECT nombre FROM tipos_preventivo WHERE id = ?', [tipoPreventivoId]);
    if (tipos.length === 0) return { success: false, error: 'El tipo de preventivo seleccionado ya no existe.' };
    const nombreServicio = tipos[0].nombre;

    const refacciones = (data.refacciones || '').toString().trim() || null; // notas adicionales (texto libre)
    const aceiteLitros = (data.aceiteLitros === '' || data.aceiteLitros === undefined || data.aceiteLitros === null)
      ? null : Number(data.aceiteLitros);
    const activo = data.activo === undefined ? true : !!data.activo;

    // Lista de refacciones estructuradas asignadas a esta regla:
    // [{ refaccionId, cantidad }, ...]
    const asignadas = Array.isArray(data.refaccionesAsignadas) ? data.refaccionesAsignadas : [];

    let reglaId = id ? Number(id) : null;

    if (reglaId) {
      await pool.query(
        `UPDATE mantenimiento_reglas
         SET modelo_id=?, tipo_preventivo_id=?, nombre_servicio=?, tipo_periodicidad=?, intervalo=?,
             refacciones=?, aceite_litros=?, activo=?
         WHERE id=?`,
        [modeloId, tipoPreventivoId, nombreServicio, tipo, intervalo, refacciones, aceiteLitros, activo ? 1 : 0, reglaId]
      );
    } else {
      const [result] = await pool.query(
        `INSERT INTO mantenimiento_reglas
          (modelo_id, tipo_preventivo_id, nombre_servicio, tipo_periodicidad, intervalo, refacciones, aceite_litros, activo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [modeloId, tipoPreventivoId, nombreServicio, tipo, intervalo, refacciones, aceiteLitros, activo ? 1 : 0]
      );
      reglaId = result.insertId;
    }

    // Reemplaza por completo las refacciones asignadas (borra y vuelve a
    // insertar), así se evita duplicar o dejar asignaciones huérfanas.
    await pool.query('DELETE FROM mantenimiento_regla_refacciones WHERE regla_id = ?', [reglaId]);
    for (const a of asignadas) {
      const refaccionId = Number(a.refaccionId);
      const cantidad = Number(a.cantidad);
      if (!refaccionId || !cantidad || cantidad <= 0) continue;
      await pool.query(
        'INSERT INTO mantenimiento_regla_refacciones (regla_id, refaccion_id, cantidad) VALUES (?, ?, ?)',
        [reglaId, refaccionId, cantidad]
      );
    }

    return { success: true, id: reglaId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe una regla para ese modelo y ese tipo de preventivo.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarReglaMantenimiento(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'capturar');
  return eliminarReglaMantenimiento_(id, 'agricola');
}

async function eliminarReglaServicioAutomotriz(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'capturar');
  return eliminarReglaMantenimiento_(id, 'automotriz');
}

async function eliminarReglaMantenimiento_(id, scope) {
  const [reglas] = await pool.query('SELECT modelo_id FROM mantenimiento_reglas WHERE id = ?', [id]);
  if (reglas.length === 0) return { success: true }; // ya no existe, nada que hacer
  if (!(await verificarModeloDelAmbito_(reglas[0].modelo_id, scope))) {
    return {
      success: false,
      error: scope === 'automotriz'
        ? 'Esa regla no es de un vehículo automotriz.'
        : 'Esa regla es de un vehículo automotriz — elimínala desde Servicios Automotrices.',
    };
  }
  await pool.query('DELETE FROM mantenimiento_ordenes WHERE regla_id = ?', [id]);
  await pool.query('DELETE FROM mantenimiento_servicios WHERE regla_id = ?', [id]);
  await pool.query('DELETE FROM mantenimiento_regla_refacciones WHERE regla_id = ?', [id]);
  await pool.query('DELETE FROM mantenimiento_reglas WHERE id = ?', [id]);
  return { success: true };
}

// ---------------------------------------------------------------
// Servicios de mantenimiento (pestaña "PREVENTIVOS AGRICOLAS", apartado
// "Servicios"): el estado real, por EQUIPO, de cada regla de su modelo —
// último servicio (fecha/horómetro) y próximo servicio calculado. La
// lista se arma completa cruzando cada regla activa con cada equipo de su
// modelo, aunque ese equipo todavía no tenga ningún historial capturado
// (SinLineaBase=true en ese caso).
// ---------------------------------------------------------------
async function getServiciosMantenimiento(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'visualizar');
  return getServiciosConHuertasRestringidas_(nombreUsuario, 'agricola');
}

async function getServiciosAutomotrices(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'visualizar');
  return getServiciosConHuertasRestringidas_(nombreUsuario, 'automotriz');
}

async function getServiciosConHuertasRestringidas_(nombreUsuario, scope) {
  const servicios = await obtenerServiciosMantenimiento_(scope);
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  if (!huertasRestringidas) return servicios;
  // Las reglas (pestaña "Reglas") no tienen huerta propia — aplican por
  // modelo de equipo, no por huerta, así que no se restringen aquí. Lo que
  // sí se filtra es esta lista de "Servicios" (el estado real por EQUIPO),
  // usando la huerta ACTUAL de cada equipo (Huerta, calculada arriba con
  // getUbicacionesActuales_) — un usuario restringido solo ve el estado de
  // mantenimiento de los equipos que hoy están en sus huertas permitidas.
  return servicios.filter((s) => huertaPermitida_(huertasRestringidas, s.Huerta));
}

// Misma consulta que getServiciosMantenimiento/getServiciosAutomotrices, sin
// el chequeo de permiso ni de huertas restringidas, para uso interno (p.ej.
// el job automático que revisa si hay que generar una orden — que debe
// cubrir TODOS los equipos, agrícolas y automotrices, así que llama esta
// función sin "scope"). No exportar directamente: siempre pasar por una
// función que sí valide permiso cuando la llame el frontend. "scope":
// 'agricola' deja solo equipos SIN usa_gasolina, 'automotriz' solo los que
// SÍ lo tienen, sin valor deja los dos.
async function obtenerServiciosMantenimiento_(scope) {
  const [filas] = await pool.query(`
    SELECT
      r.id                 AS ReglaId,
      r.nombre_servicio    AS NombreServicio,
      r.tipo_periodicidad  AS TipoPeriodicidad,
      r.intervalo          AS Intervalo,
      r.refacciones        AS Notas,
      r.aceite_litros      AS AceiteLitros,
      mo.nombre            AS ModeloNombre,
      mc.nombre            AS MarcaNombre,
      tp.nombre            AS TipoPreventivoNombre,
      m.codigo_unidad      AS CodigoUnidad,
      m.unidad             AS Unidad,
      m.departamento       AS Departamento,
      m.usa_gasolina       AS EsAutomotriz,
      s.id                 AS ServicioId,
      s.intervalo_override AS IntervaloOverride,
      s.ultima_lectura     AS UltimaLectura,
      s.ultima_fecha       AS UltimaFecha,
      par.agregado         AS Agregado
    FROM mantenimiento_reglas r
    -- Equipo ↔ regla: los de su modelo, más los agregados a mano a ese
    -- equipo, menos los quitados a ese equipo (mantenimiento_unidad_reglas).
    INNER JOIN (
      SELECT r2.id AS regla_id, m2.codigo_unidad, 0 AS agregado
        FROM mantenimiento_reglas r2 INNER JOIN maquinaria m2 ON m2.modelo_id = r2.modelo_id
      UNION ALL
      SELECT ur.regla_id, ur.codigo_unidad, 1 AS agregado
        FROM mantenimiento_unidad_reglas ur WHERE ur.accion = 'agregar'
    ) par ON par.regla_id = r.id
    INNER JOIN maquinaria m ON m.codigo_unidad = par.codigo_unidad
    INNER JOIN modelos_refacciones mo ON mo.id = m.modelo_id
    LEFT JOIN marcas_refacciones mc ON mc.id = mo.marca_id
    LEFT JOIN tipos_preventivo tp ON tp.id = r.tipo_preventivo_id
    LEFT JOIN mantenimiento_servicios s ON s.regla_id = r.id AND s.codigo_unidad = m.codigo_unidad
    LEFT JOIN mantenimiento_unidad_reglas q ON q.regla_id = r.id AND q.codigo_unidad = m.codigo_unidad AND q.accion = 'quitar'
    WHERE r.activo = 1 AND r.modelo_id IS NOT NULL AND q.regla_id IS NULL
    ORDER BY m.unidad, tp.nombre
  `);

  const ubicMap = await getUbicacionesActuales_();
  const lecturaMap = await getLecturasActualesPorEquipo_();
  const asignadasPorRegla = await getRefaccionesAsignadasPorRegla_();

  const ahora = Date.now();

  let resultado = filas.map((r) => {
    const codigo = r.CodigoUnidad;
    const lect = lecturaMap[codigo] || { lecturaActual: null, lecturaActualFecha: null, lecturaActualOrigen: null };
    const tipo = r.TipoPeriodicidad;
    const intervaloOverride = r.IntervaloOverride !== null && r.IntervaloOverride !== undefined ? Number(r.IntervaloOverride) : null;
    const intervalo = intervaloOverride !== null ? intervaloOverride : (Number(r.Intervalo) || 0);
    const ultimaLectura = r.UltimaLectura !== null && r.UltimaLectura !== undefined ? Number(r.UltimaLectura) : null;
    const ultimaFecha = r.UltimaFecha ? new Date(r.UltimaFecha) : null;

    const calc = calcularProximoServicio_(tipo, intervalo, ultimaLectura, ultimaFecha, lect.lecturaActual, ahora);

    return {
      ReglaId: r.ReglaId,
      CodigoUnidad: codigo,
      ServicioId: r.ServicioId || null,
      Agregado: !!Number(r.Agregado),
      Unidad: r.Unidad || codigo,
      Huerta: ubicMap[codigo] || '',
      Departamento: r.Departamento || '',
      ModeloNombre: r.ModeloNombre || '',
      MarcaNombre: r.MarcaNombre || '',
      EsAutomotriz: !!r.EsAutomotriz,
      TipoPreventivoNombre: r.TipoPreventivoNombre || '',
      NombreServicio: r.NombreServicio,
      TipoPeriodicidad: tipo,
      IntervaloBase: Number(r.Intervalo) || 0,
      IntervaloOverride: intervaloOverride,
      Intervalo: intervalo,
      Notas: r.Notas || '',
      RefaccionesAsignadas: asignadasPorRegla[r.ReglaId] || [],
      AceiteLitros: r.AceiteLitros !== null && r.AceiteLitros !== undefined ? Number(r.AceiteLitros) : null,
      UltimaLectura: ultimaLectura,
      UltimaFecha: isoOrNull(r.UltimaFecha),
      LecturaActual: lect.lecturaActual,
      LecturaActualFecha: lect.lecturaActualFecha ? lect.lecturaActualFecha.toISOString() : null,
      LecturaActualOrigen: lect.lecturaActualOrigen,
      SinLineaBase: calc.sinLineaBase,
      ProximaLectura: calc.proximaLectura,
      ProximaFecha: calc.proximaFecha ? calc.proximaFecha.toISOString() : null,
      Restante: calc.restante,
      Vencido: calc.vencido,
    };
  });

  // Umbrales editables (oct-2026): cuándo se genera la OT sola y cuándo se
  // marca "Por vencer", aparte para agrícola (horas) y automotriz (km).
  const umbrales = await leerUmbralesPreventivo_();
  resultado.forEach((r) => {
    const u = r.EsAutomotriz ? umbrales.automotriz : umbrales.agricola;
    r.UmbralGenerar = u.generar;
    r.UmbralAvisar = u.avisar;
  });

  if (scope === 'agricola') resultado = resultado.filter((r) => !r.EsAutomotriz);
  if (scope === 'automotriz') resultado = resultado.filter((r) => r.EsAutomotriz);
  return resultado;
}

// ---------------------------------------------------------------
// Umbrales de preventivos (oct-2026, pedido de Carlos): "modificarle tanto
// en agrícola como en automotriz el kilometraje y la hora de cuándo
// queremos que se genere la OT y nos avise que está por vencer".
//  - generar: con cuántas horas (agrícola) / km (automotriz) restantes o
//    menos se genera la orden de trabajo sola (job de cada 30 min).
//  - avisar: con cuántas o menos se marca "Por vencer" en Servicios.
// Se guardan en configuracion_general; sin valor, los de siempre (20 y 50).
// ---------------------------------------------------------------
const UMBRALES_PREVENTIVO_DEFECTO_ = { generar: 20, avisar: 50 };
const UMBRAL_PREVENTIVO_MAX_ = 100000;

async function leerUmbralesPreventivo_() {
  const [rows] = await pool.query("SELECT clave, valor FROM configuracion_general WHERE clave LIKE 'prev\\_%'");
  const v = {};
  rows.forEach((r) => { v[r.clave] = r.valor; });
  const num = (x, def) => { const n = Number(x); return x !== null && x !== undefined && x !== '' && Number.isFinite(n) && n >= 0 ? n : def; };
  const de = (scope) => ({
    generar: num(v['prev_' + scope + '_generar'], UMBRALES_PREVENTIVO_DEFECTO_.generar),
    avisar: num(v['prev_' + scope + '_avisar'], UMBRALES_PREVENTIVO_DEFECTO_.avisar),
  });
  return { agricola: de('agricola'), automotriz: de('automotriz') };
}

async function getUmbralesPreventivo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, ['mantenimiento', 'servicios_automotrices'], 'visualizar');
  return { success: true, ...(await leerUmbralesPreventivo_()) };
}

// scope: 'agricola' (horas; permiso de Preventivos agrícolas) o
// 'automotriz' (km; permiso de Servicios automotrices).
async function guardarUmbralesPreventivo(code, nombreUsuario, scope, generar, avisar) {
  if (scope !== 'agricola' && scope !== 'automotriz') return { success: false, error: 'Tipo de preventivo no válido.' };
  await requierePermisoPanel_(code, nombreUsuario, scope === 'agricola' ? 'mantenimiento' : 'servicios_automotrices', 'capturar');
  const unidad = scope === 'agricola' ? 'horas' : 'km';
  const g = Number(generar);
  const a = Number(avisar);
  if (generar === '' || generar === null || generar === undefined || !Number.isFinite(g) || g < 0 || g > UMBRAL_PREVENTIVO_MAX_) {
    return { success: false, error: 'Escribe con cuántas ' + unidad + ' antes se genera la orden (0 = hasta que venza).' };
  }
  if (avisar === '' || avisar === null || avisar === undefined || !Number.isFinite(a) || a < 0 || a > UMBRAL_PREVENTIVO_MAX_) {
    return { success: false, error: 'Escribe con cuántas ' + unidad + ' antes se avisa "Por vencer".' };
  }
  if (a < g) return { success: false, error: 'El aviso de "Por vencer" debe ser igual o antes (más ' + unidad + ') que la generación de la orden.' };
  await pool.query(
    `INSERT INTO configuracion_general (clave, valor, modificado_por) VALUES (?, ?, ?), (?, ?, ?)
     ON DUPLICATE KEY UPDATE valor = VALUES(valor), modificado_por = VALUES(modificado_por)`,
    ['prev_' + scope + '_generar', String(g), nombreUsuario, 'prev_' + scope + '_avisar', String(a), nombreUsuario]
  );
  await registrarAuditoria_('configuracion_general', 'prev_' + scope, 'editar', nombreUsuario, 'Generar OT a ' + g + ' ' + unidad + ', avisar a ' + a + ' ' + unidad);
  // Que se note de inmediato (no esperar la revisión de cada 30 min).
  revisarYGenerarOrdenesPreventivasAutomaticas_().catch(() => {});
  return { success: true, generar: g, avisar: a };
}

// Captura/edita a mano el "último servicio" (fecha + horómetro) de un
// equipo para una regla en particular, y opcionalmente un intervalo propio
// para ese equipo (intervaloOverride) distinto al estándar del modelo.
// ---------------------------------------------------------------
// Servicios por UNIDAD (oct-2026, Carlos): quitarle a un equipo un servicio
// de su modelo, o agregarle uno de otro modelo. Tabla
// mantenimiento_unidad_reglas. El permiso depende del equipo: automotriz →
// servicios_automotrices; si no → mantenimiento (Preventivos Agrícolas).
// ---------------------------------------------------------------
async function reglaAplicaAEquipo_(reglaId, reglaModeloId, codigoUnidad, equipoModeloId) {
  const [aj] = await pool.query('SELECT accion FROM mantenimiento_unidad_reglas WHERE regla_id = ? AND codigo_unidad = ?', [Number(reglaId), codigoUnidad]);
  const accion = aj.length ? aj[0].accion : null;
  if (accion === 'agregar') return true;
  if (accion === 'quitar') return false;
  return !!reglaModeloId && reglaModeloId === equipoModeloId;
}

async function equipoYPermisoServicio_(code, nombreUsuario, codigoUnidad, nivel) {
  codigoUnidad = (codigoUnidad || '').toString().trim();
  const [m] = await pool.query('SELECT codigo_unidad, unidad, modelo_id, usa_gasolina FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
  if (!m.length) throw new Error('No se encontró el equipo.');
  await requierePermisoPanel_(code, nombreUsuario, m[0].usa_gasolina ? 'servicios_automotrices' : 'mantenimiento', nivel);
  return m[0];
}

async function quitarServicioUnidad(code, nombreUsuario, reglaId, codigoUnidad) {
  const eq = await equipoYPermisoServicio_(code, nombreUsuario, codigoUnidad, 'capturar');
  const [r] = await pool.query('SELECT id, modelo_id, nombre_servicio FROM mantenimiento_reglas WHERE id = ?', [Number(reglaId) || 0]);
  if (!r.length) return { success: false, error: 'No se encontró el servicio.' };
  const [aj] = await pool.query('SELECT accion FROM mantenimiento_unidad_reglas WHERE regla_id = ? AND codigo_unidad = ?', [r[0].id, eq.codigo_unidad]);
  if (aj.length && aj[0].accion === 'agregar') {
    // Era uno agregado a mano: quitarlo es simplemente deshacer el agregado.
    await pool.query('DELETE FROM mantenimiento_unidad_reglas WHERE regla_id = ? AND codigo_unidad = ?', [r[0].id, eq.codigo_unidad]);
  } else {
    if (r[0].modelo_id !== eq.modelo_id) return { success: false, error: 'Ese servicio no es del modelo de este equipo.' };
    await pool.query(
      "INSERT INTO mantenimiento_unidad_reglas (regla_id, codigo_unidad, accion, hecho_por) VALUES (?, ?, 'quitar', ?) ON DUPLICATE KEY UPDATE accion = 'quitar', hecho_por = VALUES(hecho_por), hecho_en = NOW()",
      [r[0].id, eq.codigo_unidad, (nombreUsuario || '').toString().trim()]);
  }
  await registrarAuditoria_('mantenimiento_unidad_reglas', r[0].id + '|' + eq.codigo_unidad, 'quitar', nombreUsuario, r[0].nombre_servicio + ' — ' + eq.unidad);
  return { success: true };
}

async function agregarServicioUnidad(code, nombreUsuario, reglaId, codigoUnidad) {
  const eq = await equipoYPermisoServicio_(code, nombreUsuario, codigoUnidad, 'capturar');
  const [r] = await pool.query('SELECT id, modelo_id, nombre_servicio, activo FROM mantenimiento_reglas WHERE id = ? AND modelo_id IS NOT NULL', [Number(reglaId) || 0]);
  if (!r.length) return { success: false, error: 'No se encontró el servicio.' };
  if (!r[0].activo) return { success: false, error: 'Ese servicio está desactivado en Reglas.' };
  if (r[0].modelo_id === eq.modelo_id) {
    // Es de su propio modelo: solo se quita la marca de "quitado" (si la tenía).
    const [d] = await pool.query("DELETE FROM mantenimiento_unidad_reglas WHERE regla_id = ? AND codigo_unidad = ? AND accion = 'quitar'", [r[0].id, eq.codigo_unidad]);
    if (!d.affectedRows) return { success: false, error: 'Este equipo ya tiene ese servicio (es de su modelo).' };
  } else {
    // Que no quede repetido el mismo tipo de servicio (p.ej. dos "Cambio de aceite").
    const [rep] = await pool.query(
      `SELECT r.id FROM mantenimiento_reglas r
        WHERE r.activo = 1 AND r.id <> ? AND r.nombre_servicio = ?
          AND ((r.modelo_id = ? AND NOT EXISTS (SELECT 1 FROM mantenimiento_unidad_reglas q WHERE q.regla_id = r.id AND q.codigo_unidad = ? AND q.accion = 'quitar'))
            OR EXISTS (SELECT 1 FROM mantenimiento_unidad_reglas a WHERE a.regla_id = r.id AND a.codigo_unidad = ? AND a.accion = 'agregar'))`,
      [r[0].id, r[0].nombre_servicio, eq.modelo_id, eq.codigo_unidad, eq.codigo_unidad]);
    if (rep.length) return { success: false, error: 'Este equipo ya tiene un servicio "' + r[0].nombre_servicio + '". Quítale primero el que tiene.' };
    await pool.query(
      "INSERT INTO mantenimiento_unidad_reglas (regla_id, codigo_unidad, accion, hecho_por) VALUES (?, ?, 'agregar', ?) ON DUPLICATE KEY UPDATE accion = 'agregar', hecho_por = VALUES(hecho_por), hecho_en = NOW()",
      [r[0].id, eq.codigo_unidad, (nombreUsuario || '').toString().trim()]);
  }
  await registrarAuditoria_('mantenimiento_unidad_reglas', r[0].id + '|' + eq.codigo_unidad, 'agregar', nombreUsuario, r[0].nombre_servicio + ' — ' + eq.unidad);
  return { success: true };
}

async function deshacerAjusteServicioUnidad(code, nombreUsuario, reglaId, codigoUnidad) {
  const eq = await equipoYPermisoServicio_(code, nombreUsuario, codigoUnidad, 'capturar');
  const [d] = await pool.query('DELETE FROM mantenimiento_unidad_reglas WHERE regla_id = ? AND codigo_unidad = ?', [Number(reglaId) || 0, eq.codigo_unidad]);
  if (d.affectedRows) await registrarAuditoria_('mantenimiento_unidad_reglas', reglaId + '|' + eq.codigo_unidad, 'deshacer', nombreUsuario, eq.unidad);
  return { success: true };
}

// Lista de servicios QUITADOS y AGREGADOS por equipo, para el Panel.
// scope: 'automotriz' | 'agricola'.
async function getAjustesServiciosUnidad(code, nombreUsuario, scope) {
  scope = scope === 'agricola' ? 'agricola' : 'automotriz';
  await requierePermisoPanel_(code, nombreUsuario, scope === 'automotriz' ? 'servicios_automotrices' : 'mantenimiento', 'visualizar');
  const [rows] = await pool.query(
    `SELECT ur.regla_id, ur.codigo_unidad, ur.accion, ur.hecho_por, ur.hecho_en, m.unidad, m.usa_gasolina,
            r.nombre_servicio, r.tipo_periodicidad, r.intervalo, mo.nombre AS modelo_regla, mq.nombre AS modelo_equipo
       FROM mantenimiento_unidad_reglas ur
       JOIN maquinaria m ON m.codigo_unidad = ur.codigo_unidad
       JOIN mantenimiento_reglas r ON r.id = ur.regla_id
       LEFT JOIN modelos_refacciones mo ON mo.id = r.modelo_id
       LEFT JOIN modelos_refacciones mq ON mq.id = m.modelo_id
      ORDER BY m.unidad, r.nombre_servicio`);
  const ajustes = rows.filter((x) => (scope === 'automotriz') === !!x.usa_gasolina).map((x) => ({
    ReglaId: x.regla_id, CodigoUnidad: x.codigo_unidad, Unidad: x.unidad, Accion: x.accion, NombreServicio: x.nombre_servicio,
    TipoPeriodicidad: x.tipo_periodicidad, Intervalo: Number(x.intervalo) || 0, ModeloRegla: x.modelo_regla || '', ModeloEquipo: x.modelo_equipo || '',
    HechoPor: x.hecho_por || '', HechoEn: isoOrNull(x.hecho_en),
  }));
  const [eq] = await pool.query(
    `SELECT m.codigo_unidad, m.unidad, mo.nombre AS modelo FROM maquinaria m LEFT JOIN modelos_refacciones mo ON mo.id = m.modelo_id
      WHERE m.usa_gasolina = ? ORDER BY m.unidad`, [scope === 'automotriz' ? 1 : 0]);
  const reglas = (await obtenerReglasMantenimiento_(scope)).filter((r) => r.Activo).map((r) => ({
    Id: r.Id, NombreServicio: r.TipoPreventivoNombre || r.NombreServicio, ModeloNombre: r.ModeloNombre, MarcaNombre: r.MarcaNombre,
    TipoPeriodicidad: r.TipoPeriodicidad, Intervalo: r.Intervalo,
  }));
  return { success: true, ajustes, equipos: eq.map((e) => ({ CodigoUnidad: e.codigo_unidad, Unidad: e.unidad, Modelo: e.modelo || '' })), reglas };
}

async function guardarServicioMantenimiento(code, nombreUsuario, reglaId, codigoUnidad, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'capturar');
  return guardarServicioMantenimiento_(nombreUsuario, reglaId, codigoUnidad, data, 'agricola');
}

async function guardarServicioAutomotriz(code, nombreUsuario, reglaId, codigoUnidad, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'capturar');
  return guardarServicioMantenimiento_(nombreUsuario, reglaId, codigoUnidad, data, 'automotriz');
}

async function guardarServicioMantenimiento_(nombreUsuario, reglaId, codigoUnidad, data, scope) {
  data = data || {};
  try {
    if (!reglaId) return { success: false, error: 'Falta la regla.' };
    codigoUnidad = (codigoUnidad || '').toString().trim();
    if (!codigoUnidad) return { success: false, error: 'Falta el equipo.' };

    const [reglas] = await pool.query('SELECT modelo_id FROM mantenimiento_reglas WHERE id = ?', [reglaId]);
    if (reglas.length === 0) return { success: false, error: 'No se encontró la regla de mantenimiento.' };
    const [maquinas] = await pool.query('SELECT modelo_id, usa_gasolina FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
    if (maquinas.length === 0) return { success: false, error: 'No se encontró el equipo.' };
    if (!(await reglaAplicaAEquipo_(reglaId, reglas[0].modelo_id, codigoUnidad, maquinas[0].modelo_id))) {
      return { success: false, error: 'Ese servicio no aplica a este equipo (no es de su modelo o se le quitó).' };
    }
    if (scope === 'automotriz' && !maquinas[0].usa_gasolina) {
      return { success: false, error: 'Ese equipo no es un vehículo automotriz.' };
    }
    if (scope === 'agricola' && maquinas[0].usa_gasolina) {
      return { success: false, error: 'Ese equipo es un vehículo automotriz — captúralo desde Servicios Automotrices.' };
    }

    const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
    if (huertasRestringidas) {
      const ubicMap = await getUbicacionesActuales_();
      const huertaEquipo = ubicMap[codigoUnidad] || '';
      if (!huertaPermitida_(huertasRestringidas, huertaEquipo)) {
        return { success: false, error: 'Tu usuario no tiene acceso a este equipo (huerta ' + (huertaEquipo || 'sin huerta') + ').' };
      }
    }

    const ultimaLectura = (data.ultimaLectura === '' || data.ultimaLectura === undefined || data.ultimaLectura === null)
      ? null : Number(data.ultimaLectura);
    const ultimaFecha = data.ultimaFecha || null;
    const intervaloOverride = (data.intervaloOverride === '' || data.intervaloOverride === undefined || data.intervaloOverride === null)
      ? null : Number(data.intervaloOverride);

    await pool.query(
      `INSERT INTO mantenimiento_servicios (regla_id, codigo_unidad, ultima_lectura, ultima_fecha, intervalo_override)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        ultima_lectura = VALUES(ultima_lectura), ultima_fecha = VALUES(ultima_fecha),
        intervalo_override = VALUES(intervalo_override)`,
      [Number(reglaId), codigoUnidad, ultimaLectura, ultimaFecha, intervaloOverride]
    );
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Lista mínima de equipos automotrices (código + nombre + modelo), para el
// botón "Importar lista" de Servicios Automotrices: con esto el navegador
// hace el emparejamiento entre cada fila del Excel/CSV y el equipo real
// ANTES de pedir confirmación (ver importarServiciosAutomotrices abajo, que
// ya recibe el emparejamiento ya resuelto, no vuelve a adivinarlo).
async function getEquiposAutomotrices(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'visualizar');
  const [rows] = await pool.query(
    'SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad, modelo_id AS ModeloId FROM maquinaria WHERE usa_gasolina = 1 AND baja_fecha IS NULL ORDER BY unidad'
  );
  return rows.map((r) => ({ CodigoUnidad: r.CodigoUnidad, Unidad: r.Unidad, ModeloId: r.ModeloId }));
}

// Importación en lote del listado de Servicios Automotrices (botón
// "Importar lista"): el navegador ya resolvió cada fila a un codigo_unidad
// real (ver getEquiposAutomotrices arriba) y las mandó aquí ya revisadas
// por quien las subió. Por cada fila: encuentra o crea el tipo de
// preventivo (por nombre), encuentra o crea/actualiza la regla de ese
// modelo+tipo (tipo_periodicidad SIEMPRE 'kilometros' — Servicios
// Automotrices es, por ahora, solo por kilometraje) y guarda el "último
// servicio" (fecha + km) de ese equipo — mismo UPSERT que
// guardarServicioMantenimiento_. Nunca borra nada que ya exista: si la
// regla ya existía con otro intervalo, lo actualiza al de la importación
// (se asume que el listado nuevo es la fuente de verdad más reciente).
async function importarServiciosAutomotrices(code, nombreUsuario, filas) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'capturar');
  filas = Array.isArray(filas) ? filas : [];
  const resultado = { success: true, guardados: 0, reglasCreadas: 0, reglasActualizadas: 0, errores: [] };
  const reglaCache = {}; // "modeloId::TIPO" -> reglaId, para no repetir trabajo dentro de la misma importación

  for (const fila of filas) {
    const descripcionFila = (fila && (fila.unidad || fila.codigoUnidad)) || JSON.stringify(fila);
    try {
      const codigoUnidad = ((fila && fila.codigoUnidad) || '').toString().trim();
      const tipoServicio = ((fila && fila.tipoServicio) || '').toString().trim().toUpperCase();
      const ultimoKm = (!fila || fila.ultimoKm === '' || fila.ultimoKm === undefined || fila.ultimoKm === null)
        ? null : Number(fila.ultimoKm);
      const fechaUltimo = (fila && fila.fechaUltimo) || null;
      const periodicidad = Number(fila && fila.periodicidad);

      if (!codigoUnidad) { resultado.errores.push({ fila: descripcionFila, error: 'Falta el equipo.' }); continue; }
      if (!tipoServicio) { resultado.errores.push({ fila: descripcionFila, error: 'Falta el tipo de servicio.' }); continue; }
      if (!periodicidad || periodicidad <= 0) { resultado.errores.push({ fila: descripcionFila, error: 'La periodicidad (en km) no es válida.' }); continue; }

      const [maquinas] = await pool.query('SELECT modelo_id, usa_gasolina FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
      if (maquinas.length === 0) { resultado.errores.push({ fila: descripcionFila, error: 'No se encontró el equipo ' + codigoUnidad + '.' }); continue; }
      if (!maquinas[0].usa_gasolina) { resultado.errores.push({ fila: descripcionFila, error: codigoUnidad + ' no está marcado como automotriz en Catálogo.' }); continue; }
      const modeloId = maquinas[0].modelo_id;
      if (!modeloId) { resultado.errores.push({ fila: descripcionFila, error: codigoUnidad + ' no tiene marca/modelo asignado en Catálogo — asígnaselo primero.' }); continue; }

      const cacheKey = modeloId + '::' + tipoServicio;
      let reglaId = reglaCache[cacheKey];
      if (!reglaId) {
        const [tipos] = await pool.query('SELECT id FROM tipos_preventivo WHERE nombre = ?', [tipoServicio]);
        let tipoPreventivoId;
        if (tipos.length === 0) {
          const [insTipo] = await pool.query('INSERT INTO tipos_preventivo (nombre) VALUES (?)', [tipoServicio]);
          tipoPreventivoId = insTipo.insertId;
        } else {
          tipoPreventivoId = tipos[0].id;
        }

        const [reglas] = await pool.query(
          'SELECT id, intervalo, tipo_periodicidad, activo FROM mantenimiento_reglas WHERE modelo_id = ? AND tipo_preventivo_id = ?',
          [modeloId, tipoPreventivoId]
        );
        if (reglas.length === 0) {
          const [insRegla] = await pool.query(
            `INSERT INTO mantenimiento_reglas (modelo_id, tipo_preventivo_id, nombre_servicio, tipo_periodicidad, intervalo, activo)
             VALUES (?, ?, ?, 'kilometros', ?, 1)`,
            [modeloId, tipoPreventivoId, tipoServicio, periodicidad]
          );
          reglaId = insRegla.insertId;
          resultado.reglasCreadas++;
        } else {
          reglaId = reglas[0].id;
          const cambia = Number(reglas[0].intervalo) !== periodicidad || reglas[0].tipo_periodicidad !== 'kilometros' || !reglas[0].activo;
          if (cambia) {
            await pool.query(
              'UPDATE mantenimiento_reglas SET intervalo = ?, tipo_periodicidad = ?, activo = 1 WHERE id = ?',
              [periodicidad, 'kilometros', reglaId]
            );
            resultado.reglasActualizadas++;
          }
        }
        reglaCache[cacheKey] = reglaId;
      }

      await pool.query(
        `INSERT INTO mantenimiento_servicios (regla_id, codigo_unidad, ultima_lectura, ultima_fecha)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE ultima_lectura = VALUES(ultima_lectura), ultima_fecha = VALUES(ultima_fecha)`,
        [reglaId, codigoUnidad, ultimoKm, fechaUltimo]
      );
      resultado.guardados++;
    } catch (err) {
      resultado.errores.push({ fila: descripcionFila, error: err.toString() });
    }
  }

  return resultado;
}

// ---------------------------------------------------------------
// Refacciones: catálogo maestro (pestaña "Refacciones")
// ---------------------------------------------------------------

async function getRefacciones(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const [rows] = await pool.query(`
    SELECT r.id AS Id, r.codigo AS Codigo, r.folio_comercial AS FolioComercial, r.no_parte AS NoParte, r.descripcion AS Descripcion, r.lleva_lote AS LlevaLote,
           r.precio AS Precio, r.proveedor AS ProveedorTexto, r.proveedor_id AS ProveedorId,
           p.nombre AS ProveedorNombre, r.categoria_id AS CategoriaId, c.nombre AS CategoriaNombre,
           r.marca_id AS MarcaId, mr.nombre AS MarcaNombre
    FROM refacciones r
    LEFT JOIN proveedores p ON p.id = r.proveedor_id
    LEFT JOIN categorias_refacciones c ON c.id = r.categoria_id
    LEFT JOIN marcas_refacciones mr ON mr.id = r.marca_id
    ORDER BY r.descripcion
  `);
  const [modelosRows] = await pool.query(`
    SELECT rm.refaccion_id AS RefaccionId, m.id AS ModeloId, m.nombre AS ModeloNombre
    FROM refacciones_modelos rm
    JOIN modelos_refacciones m ON m.id = rm.modelo_id
    ORDER BY m.nombre
  `);
  const modelosPorRefaccion = {};
  modelosRows.forEach((mr) => {
    if (!modelosPorRefaccion[mr.RefaccionId]) modelosPorRefaccion[mr.RefaccionId] = [];
    modelosPorRefaccion[mr.RefaccionId].push({ Id: mr.ModeloId, Nombre: mr.ModeloNombre });
  });
  // Varios proveedores por refacción (oct-2026): para poder cotizarla con
  // más de uno. refacciones.proveedor_id sigue siendo el "principal" (el
  // primero de la lista).
  const [provRows] = await pool.query(`
    SELECT rp.refaccion_id AS RefaccionId, p.id AS ProveedorId, p.nombre AS Nombre
    FROM refacciones_proveedores rp
    JOIN proveedores p ON p.id = rp.proveedor_id
    ORDER BY p.nombre
  `);
  const proveedoresPorRefaccion = {};
  provRows.forEach((pr) => {
    if (!proveedoresPorRefaccion[pr.RefaccionId]) proveedoresPorRefaccion[pr.RefaccionId] = [];
    proveedoresPorRefaccion[pr.RefaccionId].push({ Id: pr.ProveedorId, Nombre: pr.Nombre });
  });
  return rows.map((r) => {
    const modelos = modelosPorRefaccion[r.Id] || [];
    // El principal primero, luego los demás.
    const provs = (proveedoresPorRefaccion[r.Id] || []).slice().sort((a, b) => (b.Id === r.ProveedorId) - (a.Id === r.ProveedorId));
    return {
      Id: r.Id,
      Codigo: r.Codigo || '',
      FolioComercial: r.FolioComercial || '',
      LlevaLote: !!r.LlevaLote,
      NoParte: r.NoParte || '',
      Descripcion: r.Descripcion,
      Precio: r.Precio !== null && r.Precio !== undefined ? Number(r.Precio) : null,
      ProveedorId: r.ProveedorId || null,
      ProveedorIds: provs.map((p) => p.Id),
      // Nombre(s) a mostrar: los del catálogo de proveedores si está ligada,
      // si no, el texto libre que se haya capturado antes de ese catálogo.
      Proveedor: provs.length ? provs.map((p) => p.Nombre).join(', ') : (r.ProveedorNombre || r.ProveedorTexto || ''),
      CategoriaId: r.CategoriaId || null,
      Categoria: r.CategoriaNombre || '',
      MarcaId: r.MarcaId || null,
      Marca: r.MarcaNombre || '',
      ModeloIds: modelos.map((m) => m.Id),
      Modelos: modelos.map((m) => m.Nombre).join(', '),
    };
  });
}

async function guardarRefaccion(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  try {
    const descripcion = (data.descripcion || '').toString().trim();
    if (!descripcion) return { success: false, error: 'Escribe la descripción de la refacción.' };
    const noParte = (data.noParte || '').toString().trim() || null;
    // Folio comercial (oct-2026): "Código Producto" de CONTPAQi. Opcional, pero no se repite.
    const folioComercial = (data.folioComercial || '').toString().trim().toUpperCase() || null;
    if (folioComercial) {
      if (folioComercial.length > 30) return { success: false, error: 'El folio comercial es muy largo (máximo 30 caracteres).' };
      const [dupFolio] = await pool.query('SELECT descripcion FROM refacciones WHERE folio_comercial = ? AND id <> ?', [folioComercial, Number(id) || 0]);
      if (dupFolio.length) return { success: false, error: 'El folio comercial ' + folioComercial + ' ya lo tiene "' + dupFolio[0].descripcion + '".' };
    }
    const precio = (data.precio === '' || data.precio === undefined || data.precio === null)
      ? null : Number(data.precio);
    // Varios proveedores (oct-2026): data.proveedorIds; se sigue aceptando
    // data.proveedorId (uno solo) por compatibilidad.
    let proveedorIds = Array.isArray(data.proveedorIds)
      ? data.proveedorIds
      : (data.proveedorId === '' || data.proveedorId === undefined || data.proveedorId === null ? [] : [data.proveedorId]);
    proveedorIds = Array.from(new Set(proveedorIds.map(Number).filter((n) => n > 0)));
    if (proveedorIds.length) {
      const [existen] = await pool.query('SELECT id FROM proveedores WHERE id IN (?)', [proveedorIds]);
      const ok = new Set(existen.map((x) => x.id));
      proveedorIds = proveedorIds.filter((pid) => ok.has(pid));
    }
    const proveedorId = proveedorIds.length ? proveedorIds[0] : null;
    const categoriaId = (data.categoriaId === '' || data.categoriaId === undefined || data.categoriaId === null)
      ? null : Number(data.categoriaId);
    const marcaId = (data.marcaId === '' || data.marcaId === undefined || data.marcaId === null)
      ? null : Number(data.marcaId);
    // Solo se guardan modelos que de verdad pertenecen a la marca elegida
    // (por si el frontend manda algo desfasado, p.ej. se cambió de marca
    // sin refrescar la selección de modelos).
    let modeloIds = Array.isArray(data.modeloIds) ? data.modeloIds.map(Number).filter((n) => !isNaN(n)) : [];
    if (marcaId && modeloIds.length > 0) {
      const [modelosValidos] = await pool.query(
        'SELECT id FROM modelos_refacciones WHERE marca_id = ? AND id IN (?)',
        [marcaId, modeloIds]
      );
      const validos = new Set(modelosValidos.map((m) => m.id));
      modeloIds = modeloIds.filter((mid) => validos.has(mid));
    } else if (!marcaId) {
      modeloIds = [];
    }

    let refaccionId;
    if (id) {
      // El código (REF-00001...) nunca se reasigna: se ignora aquí aunque
      // venga en data, se conserva el que ya tenía.
      await pool.query(
        'UPDATE refacciones SET no_parte=?, descripcion=?, precio=?, proveedor_id=?, categoria_id=?, marca_id=?, folio_comercial=? WHERE id=?',
        [noParte, descripcion, precio, proveedorId, categoriaId, marcaId, folioComercial, id]
      );
      refaccionId = Number(id);
    } else {
      // Refacción nueva: se le asigna un código consecutivo (REF-00001...)
      // que ya nunca cambia, para poder identificarla sin depender del
      // "No. de parte" (que es texto libre de la marca y puede repetirse).
      const codigo = await siguienteFolio_(pool, 'refaccion', 'REF', 5);
      const [result] = await pool.query(
        'INSERT INTO refacciones (codigo, no_parte, descripcion, precio, proveedor_id, categoria_id, marca_id, folio_comercial) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [codigo, noParte, descripcion, precio, proveedorId, categoriaId, marcaId, folioComercial]
      );
      refaccionId = result.insertId;
    }
    // Nov-2026: "Lleva lote en Comercial" (si no viene, se conserva).
    if (Object.prototype.hasOwnProperty.call(data, 'llevaLote')) await pool.query('UPDATE refacciones SET lleva_lote = ? WHERE id = ?', [data.llevaLote ? 1 : 0, refaccionId]);

    // Sincroniza los modelos compatibles: se borran los que ya no aplican
    // y se insertan los nuevos (más simple y sin duda alguna que calcular
    // la diferencia exacta, y esta tabla nunca es grande por refacción).
    await pool.query('DELETE FROM refacciones_modelos WHERE refaccion_id = ?', [refaccionId]);
    if (modeloIds.length > 0) {
      const values = modeloIds.map((mid) => [refaccionId, mid]);
      await pool.query('INSERT INTO refacciones_modelos (refaccion_id, modelo_id) VALUES ?', [values]);
    }
    await pool.query('DELETE FROM refacciones_proveedores WHERE refaccion_id = ?', [refaccionId]);
    if (proveedorIds.length > 0) {
      await pool.query('INSERT INTO refacciones_proveedores (refaccion_id, proveedor_id) VALUES ?', [proveedorIds.map((pid) => [refaccionId, pid])]);
    }

    return { success: true, id: refaccionId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarRefaccion(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  await pool.query('DELETE FROM mantenimiento_regla_refacciones WHERE refaccion_id = ?', [id]);
  await pool.query('DELETE FROM solicitud_cotizacion_items WHERE refaccion_id = ?', [id]);
  await pool.query('DELETE FROM refacciones_modelos WHERE refaccion_id = ?', [id]);
  await pool.query('DELETE FROM refacciones_proveedores WHERE refaccion_id = ?', [id]);
  // Las órdenes que ya tenían esta refacción marcada como necesaria no
  // pierden el dato: se conserva como texto libre (con la descripción que
  // tenía) en vez de quedar huérfanas apuntando a un id que ya no existe.
  await pool.query(
    `UPDATE reportes_refacciones_necesarias n
     JOIN refacciones r ON r.id = n.refaccion_id
     SET n.texto_libre = r.descripcion, n.refaccion_id = NULL
     WHERE n.refaccion_id = ?`,
    [id]
  );
  await pool.query('DELETE FROM refacciones WHERE id = ?', [id]);
  return { success: true };
}

// ---------------------------------------------------------------
// Insumos: bitácora de lo que van pidiendo los encargados de campo
// (herramienta, material, fertilizante, etc.), capturada por la capturista
// del Panel — pestaña "Insumos". El insumo se elige del mismo catálogo de
// Refacciones (para no duplicar catálogos), pero la descripción/código se
// GUARDAN COMO COPIA (insumo_descripcion/insumo_codigo) en el momento de
// capturar/editar, en vez de solo el id — así, si esa refacción se edita o
// se elimina después del catálogo (ver eliminarRefaccion arriba), el
// historial de Insumos ya capturado no cambia ni queda huérfano.
// Cada solicitud queda "pendiente" hasta que alguien la marca como
// "entregada" (marcarInsumoEntregado/marcarInsumoPendiente), y se elimina
// con borrado suave (eliminado/eliminado_por/eliminado_en), igual que las
// cargas de diesel (ver eliminarCargaDiesel/restaurarCargaDiesel arriba),
// para poder restaurarla si se eliminó por error.
// Catálogo (solo id/descripción/código) para llenar el selector de "Insumo"
// del modal de captura. Es una copia liviana de getRefacciones que exige
// el permiso de "insumos" en vez del de "refacciones" — para que una
// capturista con acceso a Insumos pero SIN acceso a la pestaña Refacciones
// igual pueda elegir el insumo del catálogo al capturar una solicitud.
async function getCatalogoInsumos(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'visualizar');
  const [rows] = await pool.query(
    `SELECT id AS Id, descripcion AS Descripcion, COALESCE(codigo, no_parte) AS Codigo
     FROM refacciones
     ORDER BY descripcion`
  );
  return normalizaFilas(rows);
}

async function getInsumos(code, nombreUsuario, incluirEliminados) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'visualizar');
  const [rows] = await pool.query(
    `SELECT id AS Id, folio AS Folio, refaccion_id AS RefaccionId,
            insumo_descripcion AS Insumo, insumo_codigo AS InsumoCodigo,
            cantidad AS Cantidad, huerta AS Huerta, encargado AS Encargado, comentario AS Comentario,
            precio_unitario AS PrecioUnitario,
            estatus AS Estatus, capturado_por AS CapturadoPor,
            autorizado_por AS AutorizadoPor, autorizado_en AS AutorizadoEn,
            entregado_por AS EntregadoPor, entregado_en AS EntregadoEn,
            modificado_por AS ModificadoPor, modificado_en AS ModificadoEn,
            eliminado AS Eliminado, eliminado_por AS EliminadoPor, eliminado_en AS EliminadoEn,
            creado_en AS CreadoEn
     FROM insumos_solicitados
     ` + (incluirEliminados ? '' : 'WHERE eliminado = 0 ') + `
     ORDER BY id DESC`
  );
  return normalizaFilas(rows);
}

async function guardarInsumo(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  data = data || {};
  try {
    const refaccionId = data.refaccionId ? Number(data.refaccionId) : null;
    if (!refaccionId) return { success: false, error: 'Elige qué insumo se pidió.' };
    const cantidad = Number(data.cantidad);
    if (!cantidad || Number.isNaN(cantidad) || cantidad <= 0) return { success: false, error: 'La cantidad debe ser un número mayor a 0.' };
    const huerta = (data.huerta || '').toString().trim();
    if (!huerta) return { success: false, error: 'Elige la huerta.' };
    const encargado = (data.encargado || '').toString().trim();
    if (!encargado) return { success: false, error: 'Escribe quién lo pidió.' };
    const comentario = (data.comentario || '').toString().trim() || null;
    // Precio unitario de la pieza: opcional aquí (se puede capturar desde ya
    // si ya se conoce, o dejar vacío y llenarlo después al Autorizar — ver
    // marcarInsumoAutorizado más abajo, que SÍ lo exige). Editar este campo
    // desde este modal no cambia el estatus/autorización de la solicitud.
    let precioUnitario = null;
    if (data.precioUnitario !== undefined && data.precioUnitario !== null && data.precioUnitario !== '') {
      precioUnitario = Number(data.precioUnitario);
      if (Number.isNaN(precioUnitario) || precioUnitario < 0) {
        return { success: false, error: 'El precio unitario debe ser un número válido.' };
      }
    }

    const [refRows] = await pool.query(
      'SELECT descripcion, COALESCE(codigo, no_parte) AS codigo FROM refacciones WHERE id = ?',
      [refaccionId]
    );
    if (!refRows.length) return { success: false, error: 'No se encontró ese insumo en el catálogo de Refacciones.' };
    const insumoDescripcion = refRows[0].descripcion;
    const insumoCodigo = refRows[0].codigo || null;

    let insumoId;
    if (id) {
      await pool.query(
        `UPDATE insumos_solicitados
         SET refaccion_id = ?, insumo_descripcion = ?, insumo_codigo = ?, cantidad = ?, huerta = ?, encargado = ?, comentario = ?, precio_unitario = ?,
             modificado_por = ?, modificado_en = NOW()
         WHERE id = ?`,
        [refaccionId, insumoDescripcion, insumoCodigo, cantidad, huerta, encargado, comentario, precioUnitario, nombreUsuario, id]
      );
      insumoId = Number(id);
      await registrarAuditoria_('insumos_solicitados', insumoId, 'editar', nombreUsuario, insumoDescripcion + ' x' + cantidad + ' — ' + huerta);
    } else {
      const folio = await siguienteFolio_(pool, 'insumo', 'INS', 5);
      const [result] = await pool.query(
        `INSERT INTO insumos_solicitados
           (folio, refaccion_id, insumo_descripcion, insumo_codigo, cantidad, huerta, encargado, comentario, precio_unitario, estatus, capturado_por)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?)`,
        [folio, refaccionId, insumoDescripcion, insumoCodigo, cantidad, huerta, encargado, comentario, precioUnitario, nombreUsuario]
      );
      insumoId = result.insertId;
      await registrarAuditoria_('insumos_solicitados', insumoId, 'crear', nombreUsuario, insumoDescripcion + ' x' + cantidad + ' — ' + huerta);
    }
    return { success: true, id: insumoId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Autorizar una solicitud (nuevo paso opcional entre "pendiente" y
// "entregado"): alguien con acceso de captura a Insumos revisa la solicitud,
// le pone precio unitario a la pieza y la autoriza — queda registrado quién
// y cuándo (autorizado_por/autorizado_en), igual que entregado_por/en. Solo
// se puede autorizar desde "pendiente" (no tiene caso "re-autorizar" una que
// ya se autorizó o ya se entregó; si el precio estaba mal, se corrige desde
// el modal de Editar, que no toca el estatus). El precio es obligatorio
// aquí a propósito — autorizar sin precio no tendría sentido; si se quiere
// capturar el precio sin autorizar todavía, se hace desde Editar.
async function marcarInsumoAutorizado(code, nombreUsuario, id, precioUnitario) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la solicitud.' };
    const precio = Number(precioUnitario);
    if (precioUnitario === undefined || precioUnitario === null || precioUnitario === '' || Number.isNaN(precio) || precio < 0) {
      return { success: false, error: 'Captura el precio unitario de la pieza para autorizar.' };
    }
    const [rows] = await pool.query('SELECT id, folio, estatus FROM insumos_solicitados WHERE id = ? AND eliminado = 0', [idNum]);
    if (!rows.length) return { success: false, error: 'No se encontró esa solicitud.' };
    if (rows[0].estatus !== 'pendiente') return { success: false, error: 'Solo se puede autorizar una solicitud que esté pendiente.' };
    await pool.query(
      "UPDATE insumos_solicitados SET estatus = 'autorizado', precio_unitario = ?, autorizado_por = ?, autorizado_en = NOW() WHERE id = ?",
      [precio, nombreUsuario, idNum]
    );
    await registrarAuditoria_('insumos_solicitados', idNum, 'editar', nombreUsuario, rows[0].folio + ' — autorizado a $' + precio.toFixed(2) + ' por pieza');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function marcarInsumoEntregado(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la solicitud.' };
    const [rows] = await pool.query('SELECT id, folio, estatus FROM insumos_solicitados WHERE id = ? AND eliminado = 0', [idNum]);
    if (!rows.length) return { success: false, error: 'No se encontró esa solicitud.' };
    if (rows[0].estatus === 'entregado') return { success: false, error: 'Esa solicitud ya estaba marcada como entregada.' };
    await pool.query(
      "UPDATE insumos_solicitados SET estatus = 'entregado', entregado_por = ?, entregado_en = NOW() WHERE id = ?",
      [nombreUsuario, idNum]
    );
    await registrarAuditoria_('insumos_solicitados', idNum, 'editar', nombreUsuario, rows[0].folio + ' — marcado como entregado');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Revierte a "pendiente" desde cualquier otro estatus (autorizado o
// entregado) — limpia entregado_por/en si venía de entregado, pero
// DEJA intactos autorizado_por/autorizado_en/precio_unitario aunque venga
// de "autorizado": sirve como bitácora de que en algún momento sí se
// autorizó (y con qué precio), aunque ahora la solicitud vuelva a quedar
// pendiente (por ejemplo, si hay que revisarla de nuevo).
async function marcarInsumoPendiente(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la solicitud.' };
    const [rows] = await pool.query('SELECT id, folio, estatus FROM insumos_solicitados WHERE id = ? AND eliminado = 0', [idNum]);
    if (!rows.length) return { success: false, error: 'No se encontró esa solicitud.' };
    if (rows[0].estatus === 'pendiente') return { success: false, error: 'Esa solicitud ya estaba pendiente.' };
    await pool.query(
      "UPDATE insumos_solicitados SET estatus = 'pendiente', entregado_por = NULL, entregado_en = NULL WHERE id = ?",
      [idNum]
    );
    await registrarAuditoria_('insumos_solicitados', idNum, 'editar', nombreUsuario, rows[0].folio + ' — marcado como pendiente');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarInsumo(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la solicitud.' };
    const [rows] = await pool.query('SELECT id, folio, eliminado FROM insumos_solicitados WHERE id = ?', [idNum]);
    if (!rows.length) return { success: false, error: 'No se encontró esa solicitud.' };
    if (rows[0].eliminado) return { success: false, error: 'Esa solicitud ya estaba eliminada.' };
    const eliminadoPor = (nombreUsuario || '').toString().trim() || null;
    await pool.query(
      'UPDATE insumos_solicitados SET eliminado = 1, eliminado_por = ?, eliminado_en = NOW() WHERE id = ?',
      [eliminadoPor, idNum]
    );
    await registrarAuditoria_('insumos_solicitados', idNum, 'eliminar', nombreUsuario, rows[0].folio);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function restaurarInsumo(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'insumos', 'capturar');
  try {
    const idNum = Number(id);
    if (!idNum) return { success: false, error: 'Falta el identificador de la solicitud.' };
    const [rows] = await pool.query('SELECT id, folio, eliminado FROM insumos_solicitados WHERE id = ?', [idNum]);
    if (!rows.length) return { success: false, error: 'No se encontró esa solicitud.' };
    if (!rows[0].eliminado) return { success: false, error: 'Esa solicitud no estaba eliminada.' };
    await pool.query('UPDATE insumos_solicitados SET eliminado = 0, eliminado_por = NULL, eliminado_en = NULL WHERE id = ?', [idNum]);
    await registrarAuditoria_('insumos_solicitados', idNum, 'restaurar', nombreUsuario, rows[0].folio);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// ---------------------------------------------------------------
// Refacciones NECESARIAS por orden (columna "Refaccionamiento" del Panel y
// de Taller): qué piezas hacen falta para atender una orden en particular.
// Se captura desde el Panel O desde Taller (mecánicos) — mismo criterio de
// permisos que actualizarOrden/editarOrden (requiereAccesoOrdenes_) — por
// texto escrito, por dictado (ya convertido a texto en el navegador, con el
// reconocimiento de voz de Chrome) o por foto. En los tres casos el texto
// (o la foto) se manda a interpretarRefaccionesTexto/Foto, que le pide a la
// IA que separe lo mencionado en piezas y las compare contra el catálogo ya
// dado de alta (ver getRefacciones). Lo que la IA regresa NO se guarda
// solo: el capturista lo revisa/corrige y confirma con
// guardarRefaccionesNecesarias. Si una pieza detectada no corresponde a
// ninguna ya dada de alta, se guarda como texto libre pendiente de
// catalogar; desde el Panel se puede dar de alta ahí mismo (ver
// guardarRefaccion) y volver a guardar la lista ya con el id ligado.
// ---------------------------------------------------------------

function promptInterpretarRefacciones_(listaCatalogoTexto) {
  return (
    'Te voy a dar un texto (escrito o dictado por un mecánico) que describe qué refacciones/piezas se ' +
    'necesitan para reparar una máquina agrícola. Sepáralo en una lista de piezas distintas y regresa ' +
    'ÚNICAMENTE un arreglo JSON (sin texto antes ni después, sin marcar código) con un objeto por cada ' +
    'pieza mencionada. Cada objeto debe tener EXACTAMENTE estas llaves:\n\n' +
    '- "texto": la pieza tal cual se entiende del texto original (ej. "filtro de aceite", "banda de ventilador"), ' +
    'corta y clara, sin relleno.\n' +
    '- "cantidad": el número de piezas si se menciona (ej. "dos filtros" -> 2), o null si no se menciona.\n' +
    '- "refaccionId": el número que aparece justo después de "ID " en el catálogo de abajo, para la refacción ya ' +
    'dada de alta que mejor corresponda a esa pieza, o null si ninguna corresponde con razonable seguridad ' +
    '(mejor null que una coincidencia dudosa). OJO: la descripción de una refacción puede empezar con un número ' +
    'de parte (por ejemplo "106225 FILTRO DE AIRE...") — ese número NO es el "refaccionId", el "refaccionId" es ' +
    'ÚNICAMENTE el número que sigue a "ID " al inicio de esa línea del catálogo.\n\n' +
    'Catálogo de refacciones ya dadas de alta (una por línea, formato "ID <numero>: <descripción> — No. de parte: <no. de parte>"):\n' +
    listaCatalogoTexto +
    '\n\nResponde SOLO con el arreglo JSON, nada más.'
  );
}

async function catalogoRefaccionesParaPrompt_() {
  const [rows] = await pool.query('SELECT id, descripcion, no_parte FROM refacciones ORDER BY descripcion');
  const texto =
    rows.length === 0
      ? '(todavía no hay ninguna refacción dada de alta en el catálogo)'
      : rows.map((r) => 'ID ' + r.id + ': ' + r.descripcion + (r.no_parte ? ' — No. de parte: ' + r.no_parte : '')).join('\n');
  return { rows, texto };
}

// Normaliza texto para comparaciones tolerantes a mayúsculas/acentos/espacios
// (mismo criterio simple en ambos lados: minúsculas, sin acentos, un solo
// espacio entre palabras).
function normalizarTextoComparable_(s) {
  return (s || '')
    .toString()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Si la IA no encontró (o se equivocó de) refaccionId, intenta un respaldo
// local: buscar en el catálogo una refacción cuya descripción o no. de parte
// coincida, exacta o casi exacta, con el texto detectado. Es intencionalmente
// conservador (solo actúa si hay una única coincidencia clara) para no
// vincular piezas por error — ante la duda, se deja pendiente de catalogar
// como antes.
function buscarCoincidenciaLocal_(texto, rows) {
  const norm = normalizarTextoComparable_(texto);
  if (!norm) return null;

  const exactas = rows.filter((r) => {
    const desc = normalizarTextoComparable_(r.descripcion);
    const parte = normalizarTextoComparable_(r.no_parte);
    return desc === norm || (parte && parte === norm);
  });
  if (exactas.length === 1) return exactas[0].id;
  if (exactas.length > 1) return null; // ambiguo, mejor no adivinar

  // Coincidencia parcial: el texto detectado aparece completo dentro de la
  // descripción del catálogo (o viceversa), y es suficientemente específico
  // (evita que palabras cortas/genéricas como "filtro" liguen de más).
  if (norm.length >= 6) {
    const parciales = rows.filter((r) => {
      const desc = normalizarTextoComparable_(r.descripcion);
      return desc && (desc.indexOf(norm) !== -1 || norm.indexOf(desc) !== -1);
    });
    if (parciales.length === 1) return parciales[0].id;
  }
  return null;
}

function normalizarItemsInterpretados_(itemsCrudos, rows) {
  if (!Array.isArray(itemsCrudos)) return [];
  const idsValidos = new Set(rows.map((r) => r.id));
  return itemsCrudos
    .map((it) => {
      it = it || {};
      const texto = (it.texto || '').toString().trim();
      if (!texto) return null;
      const cantidad = it.cantidad === null || it.cantidad === undefined || it.cantidad === '' ? null : Number(it.cantidad);
      let refaccionId = it.refaccionId === null || it.refaccionId === undefined || it.refaccionId === '' ? null : Number(it.refaccionId);
      if (refaccionId !== null && (isNaN(refaccionId) || !idsValidos.has(refaccionId))) refaccionId = null;
      if (refaccionId === null) refaccionId = buscarCoincidenciaLocal_(texto, rows);
      return {
        texto,
        // Si no se menciona cuántas piezas se necesitan, se asume 1 (mismo
        // criterio que la captura manual y el guardado final).
        cantidad: cantidad !== null && !isNaN(cantidad) && cantidad > 0 ? cantidad : 1,
        refaccionId,
      };
    })
    .filter(Boolean);
}

async function interpretarRefaccionesTexto(code, nombreUsuario, orden, texto) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'capturar');
  const textoLimpio = (texto || '').toString().trim();
  if (!textoLimpio) return { success: false, error: 'No se recibió ningún texto.' };

  const { rows, texto: listaCatalogoTexto } = await catalogoRefaccionesParaPrompt_();
  const prompt = promptInterpretarRefacciones_(listaCatalogoTexto) + '\n\nTexto a interpretar:\n' + textoLimpio;

  const textoRespuesta = await preguntarleAClaudeTexto_(prompt);
  const items = normalizarItemsInterpretados_(extraerJson_(textoRespuesta), rows);
  if (items.length === 0) {
    return { success: false, error: 'No se detectó ninguna refacción en el texto. Intenta ser más específico.' };
  }
  return { success: true, items };
}

async function interpretarRefaccionesFoto(code, nombreUsuario, orden, fotoDataUrl) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'capturar');
  if (!fotoDataUrl) return { success: false, error: 'No se recibió ninguna foto.' };

  const { rows, texto: listaCatalogoTexto } = await catalogoRefaccionesParaPrompt_();
  const prompt =
    'Esta es una foto (una nota escrita a mano, la etiqueta de una pieza, o la pieza misma) que muestra qué ' +
    'refacciones/piezas se necesitan para reparar una máquina agrícola. ' +
    promptInterpretarRefacciones_(listaCatalogoTexto);

  const textoRespuesta = await preguntarleAClaudeSobreImagen_(fotoDataUrl, prompt);
  const items = normalizarItemsInterpretados_(extraerJson_(textoRespuesta), rows);
  if (items.length === 0) {
    return { success: false, error: 'No se detectó ninguna refacción en la foto. Verifica que se vea clara, e inténtalo de nuevo.' };
  }
  return { success: true, items };
}

// Lo que ya se guardó para la orden, más — solo si todavía no hay nada
// guardado Y la orden viene de una regla de Mantenimiento preventivo — las
// refacciones que esa regla trae asociadas (mantenimiento_regla_refacciones),
// como sugerencia ya precargada para ese equipo y ese preventivo: el
// capturista las ve listas en el modal y decide si las deja, las quita o
// agrega más; no se guardan solas hasta que él confirme con
// guardarRefaccionesNecesarias.
async function getRefaccionesNecesarias(code, nombreUsuario, orden) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'visualizar');

  const [guardadas] = await pool.query(
    `SELECT n.id AS Id, n.refaccion_id AS RefaccionId, n.texto_libre AS TextoLibre, n.cantidad AS Cantidad,
            n.origen AS Origen, n.capturado_por AS CapturadoPor,
            n.entregado AS Entregado, n.entregado_por AS EntregadoPor, n.entregado_en AS EntregadoEn,
            r.no_parte AS RefaccionNoParte, r.descripcion AS RefaccionDescripcion
     FROM reportes_refacciones_necesarias n
     LEFT JOIN refacciones r ON r.id = n.refaccion_id
     WHERE n.orden = ?
     ORDER BY n.id`,
    [orden]
  );

  // Mismo formato "No. de parte - Descripción" que se usa en todo el resto
  // del Panel (catálogo de Refacciones, selects de refacción, etc.) cuando
  // la pieza sí está ligada al catálogo — así también se ve el no. de
  // parte en la lista de "piezas", no solo la descripción.
  const ocPorRef = await ocsDeOrden_(orden);
  const llegadaPorRef = await llegadasAutorizadasDeOrden_(orden);
  const items = guardadas.map((n) => ({
    oc: n.RefaccionId ? ocPorRef[n.RefaccionId] || null : null,
    llegada: n.RefaccionId ? llegadaPorRef[n.RefaccionId] || null : null,
    id: n.Id,
    refaccionId: n.RefaccionId || null,
    texto: n.RefaccionId ? ((n.RefaccionNoParte ? n.RefaccionNoParte + ' - ' : '') + n.RefaccionDescripcion) : (n.TextoLibre || ''),
    cantidad: n.Cantidad !== null && n.Cantidad !== undefined ? Number(n.Cantidad) : null,
    origen: n.Origen || '',
    capturadoPor: n.CapturadoPor || '',
    entregado: !!n.Entregado,
    entregadoPor: n.EntregadoPor || '',
    entregadoEn: n.EntregadoEn || null,
  }));

  let sugeridas = [];
  if (items.length === 0) {
    const [reglaRows] = await pool.query('SELECT regla_id FROM mantenimiento_ordenes WHERE orden = ?', [orden]);
    if (reglaRows.length > 0) {
      const [refRows] = await pool.query(
        `SELECT r.id AS RefaccionId, r.no_parte AS NoParte, r.descripcion AS Descripcion, mrr.cantidad AS Cantidad
         FROM mantenimiento_regla_refacciones mrr
         JOIN refacciones r ON r.id = mrr.refaccion_id
         WHERE mrr.regla_id = ?
         ORDER BY r.descripcion`,
        [reglaRows[0].regla_id]
      );
      sugeridas = refRows.map((r) => ({
        refaccionId: r.RefaccionId,
        texto: (r.NoParte ? r.NoParte + ' - ' : '') + r.Descripcion,
        cantidad: r.Cantidad !== null && r.Cantidad !== undefined ? Number(r.Cantidad) : 1,
        origen: 'preventivo',
      }));

      const [reglaAceite] = await pool.query('SELECT aceite_litros FROM mantenimiento_reglas WHERE id = ?', [reglaRows[0].regla_id]);
      if (reglaAceite.length > 0 && reglaAceite[0].aceite_litros) {
        sugeridas.push({
          refaccionId: null,
          texto: 'Aceite',
          cantidad: Number(reglaAceite[0].aceite_litros),
          origen: 'preventivo',
        });
      }
    }
  }

  return { items, sugeridas };
}

// Reemplaza la lista completa de refacciones necesarias de una orden (más
// simple y sin ambigüedad que calcular la diferencia exacta contra lo que
// ya había — mismo criterio que refacciones_modelos en guardarRefaccion).
async function guardarRefaccionesNecesarias(code, nombreUsuario, orden, items) {
  const [ordenRows] = await pool.query('SELECT orden, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (ordenRows.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requiereAccesoOrdenes_(code, nombreUsuario, 'capturar', permisoDeSeccionOrden_(seccionDeFila_(ordenRows[0])));
  items = Array.isArray(items) ? items : [];

  const capturadoPor = (nombreUsuario || '').toString().trim() || null;
  // Piezas escogidas del catálogo de partes del equipo que todavía no están
  // en Refacciones: se dan de alta solas (con su número de parte, marca y
  // modelo) para que la lista quede ligada al inventario.
  for (const it of items) {
    if (it && it.piezaManualId && !it.refaccionId) {
      const nuevoId = await altaRefaccionDesdeManual_(Number(it.piezaManualId));
      if (nuevoId) it.refaccionId = nuevoId;
    }
  }
  const limpios = items
    .map((it) => {
      it = it || {};
      const refaccionId =
        it.refaccionId === null || it.refaccionId === undefined || it.refaccionId === '' ? null : Number(it.refaccionId);
      const textoLibre = refaccionId ? null : (it.texto || '').toString().trim() || null;
      if (!refaccionId && !textoLibre) return null;
      const cantidad = it.cantidad === null || it.cantidad === undefined || it.cantidad === '' ? null : Number(it.cantidad);
      const origen = (it.origen || 'manual').toString().trim().slice(0, 20);
      // Si no se capturó cantidad (o llegó inválida) se guarda como 1 — nunca
      // en blanco, para no perder piezas al sumar cantidades después (ver
      // el acumulado de refaccionamiento por orden).
      const cantidadFinal = cantidad !== null && !isNaN(cantidad) && cantidad > 0 ? cantidad : 1;
      // El cliente manda de vuelta lo que ya traía cargado de getRefaccionesNecesarias
      // (incluyendo si ya estaba marcada "Entregado" — ver marcarRefaccionNecesariaEntregada/
      // Pendiente más abajo) para que no se pierda al reemplazar toda la lista.
      const entregado = it.entregado ? 1 : 0;
      const entregadoPor = entregado ? ((it.entregadoPor || '').toString().trim() || null) : null;
      const entregadoEn = entregado && it.entregadoEn ? new Date(it.entregadoEn) : null;
      return [orden, refaccionId, textoLibre, cantidadFinal, origen, capturadoPor, entregado, entregadoPor, entregadoEn];
    })
    .filter(Boolean);

  await pool.query('DELETE FROM reportes_refacciones_necesarias WHERE orden = ?', [orden]);
  if (limpios.length > 0) {
    await pool.query(
      'INSERT INTO reportes_refacciones_necesarias (orden, refaccion_id, texto_libre, cantidad, origen, capturado_por, entregado, entregado_por, entregado_en) VALUES ?',
      [limpios]
    );
  }

  await agregarObservacionOrden_(
    orden,
    (capturadoPor || 'Alguien') +
      ' actualizó la lista de refacciones necesarias (' +
      limpios.length +
      (limpios.length === 1 ? ' pieza).' : ' piezas).')
  );
  await sincronizarConsumosOrden_(orden, capturadoPor || nombreUsuario);

  return { success: true, cantidad: limpios.length };
}

// Costo total de la reparación (columna reportes.costo_reparacion) —
// capturado desde el mismo modal de Refaccionamiento, junto al listado de
// piezas necesarias de arriba (no lo reemplaza, son cosas independientes).
// Pensado sobre todo para Llantas y Ponches / Reparaciones con terceros,
// pero no se restringe por sección: cualquier orden puede tener un costo.
async function guardarCostoReparacion(code, nombreUsuario, orden, costo) {
  const [ordenRows] = await pool.query('SELECT orden, es_soldadura, es_automotriz, es_llantas, es_terceros, es_agencia FROM reportes WHERE orden = ?', [orden]);
  if (ordenRows.length === 0) return { success: false, error: 'No se encontró la orden ' + orden + '.' };
  await requiereAccesoOrdenes_(code, nombreUsuario, 'capturar', permisoDeSeccionOrden_(seccionDeFila_(ordenRows[0])));

  let costoFinal = null;
  if (costo !== null && costo !== undefined && costo !== '') {
    const costoNum = Number(costo);
    if (isNaN(costoNum) || costoNum < 0) return { success: false, error: 'El costo debe ser un número de 0 o más.' };
    costoFinal = costoNum;
  }

  await pool.query('UPDATE reportes SET costo_reparacion = ? WHERE orden = ?', [costoFinal, orden]);
  await agregarObservacionOrden_(
    orden,
    (nombreUsuario || 'Alguien') + ' ' + (costoFinal === null ? 'quitó el costo de la reparación.' : 'capturó el costo de la reparación: $' + costoFinal.toFixed(2) + '.')
  );
  return { success: true };
}

// Marca/quita la marca de "Entregado" de UNA pieza ya guardada en la lista
// de refacciones necesarias de una orden (columna Refaccionamiento). Es
// independiente de guardarRefaccionesNecesarias (que reemplaza la lista
// completa) — actúa de una vez sobre ese renglón, mismo criterio que
// marcarInsumoEntregado/marcarInsumoPendiente en Insumos, para no obligar a
// abrir "Guardar lista" solo para marcar una pieza como entregada.
async function marcarRefaccionNecesariaEntregada(code, nombreUsuario, id) {
  const idNum = Number(id);
  if (!idNum) return { success: false, error: 'Falta el identificador de la pieza.' };
  const [rows] = await pool.query('SELECT id, orden FROM reportes_refacciones_necesarias WHERE id = ?', [idNum]);
  if (!rows.length) return { success: false, error: 'No se encontró esa pieza.' };
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, rows[0].orden, 'capturar');
  await pool.query(
    'UPDATE reportes_refacciones_necesarias SET entregado = 1, entregado_por = ?, entregado_en = NOW() WHERE id = ?',
    [nombreUsuario, idNum]
  );
  await agregarObservacionOrden_(rows[0].orden, (nombreUsuario || 'Alguien') + ' marcó una pieza de refaccionamiento como entregada.');
  const sc = await sincronizarConsumosOrden_(rows[0].orden, nombreUsuario);
  return { success: true, almacen: sc.cambios };
}

async function marcarRefaccionNecesariaPendiente(code, nombreUsuario, id) {
  const idNum = Number(id);
  if (!idNum) return { success: false, error: 'Falta el identificador de la pieza.' };
  const [rows] = await pool.query('SELECT id, orden FROM reportes_refacciones_necesarias WHERE id = ?', [idNum]);
  if (!rows.length) return { success: false, error: 'No se encontró esa pieza.' };
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, rows[0].orden, 'capturar');
  await pool.query(
    'UPDATE reportes_refacciones_necesarias SET entregado = 0, entregado_por = NULL, entregado_en = NULL WHERE id = ?',
    [idNum]
  );
  await agregarObservacionOrden_(rows[0].orden, (nombreUsuario || 'Alguien') + ' quitó la marca de entregado de una pieza de refaccionamiento.');
  const sc = await sincronizarConsumosOrden_(rows[0].orden, nombreUsuario);
  return { success: true, almacen: sc.cambios };
}

// ---------------------------------------------------------------
// Catálogos de partes por modelo (oct-2026, petición de Carlos: "cuando
// vaya a ver una orden de un equipo, por ejemplo L3800, que me muestre el
// catálogo y proponga la pieza, o la muestre para que el técnico la pueda
// escoger").
//
// - El PDF del fabricante se sube desde el Panel (Refacciones -> "Catálogos
//   de partes"). El NAVEGADOR lo lee (pdf.js + public/manualPartesParser.js)
//   y manda sección por sección: crearManualPartes -> guardarSeccionManualPartes
//   (con el dibujo recortado) x N -> terminarManualPartes. Mientras se sube
//   queda completo = 0 y no se muestra; al terminar reemplaza al catálogo
//   anterior de ese modelo.
// - Desde una orden (Panel y Taller), getManualPartesOrden busca el modelo
//   del equipo (maquinaria.modelo_id) y regresa su catálogo, con cada pieza
//   ya ligada a la refacción del inventario si su número coincide.
// - proponerPiezasManual le pide a la IA (2 pasos: primero secciones, luego
//   piezas) qué piezas probablemente se necesitan según la falla.
// - Al guardar las refacciones necesarias, una pieza del catálogo que no
//   existe en Refacciones se da de alta sola (ver altaRefaccionDesdeManual_).
// ---------------------------------------------------------------

function normalizarCodigoParte_(s) {
  return (s || '').toString().toUpperCase().replace(/[^0-9A-Z]/g, '');
}

function textoPiezaManual_(p) {
  return ((p.codigo ? p.codigo + ' - ' : '') + (p.descripcion || '')).trim();
}

async function getManualesPartes(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const [rows] = await pool.query(`
    SELECT mp.id AS Id, mp.modelo_id AS ModeloId, mo.nombre AS Modelo, ma.nombre AS Marca,
           mp.nombre_archivo AS Archivo, mp.paginas AS Paginas, mp.secciones AS Secciones, mp.piezas AS Piezas,
           mp.subido_por AS SubidoPor, mp.creado_en AS CreadoEn, mp.series AS SeriesJson, mo.catalogo_por AS CatalogoPor,
           (SELECT COUNT(*) FROM manuales_partes_piezas pz WHERE pz.manual_id = mp.id AND pz.descripcion_original IS NOT NULL) AS PiezasTraducidas
    FROM manuales_partes mp
    LEFT JOIN modelos_refacciones mo ON mo.id = mp.modelo_id
    LEFT JOIN marcas_refacciones ma ON ma.id = mo.marca_id
    WHERE mp.completo = 1
    ORDER BY ma.nombre, mo.nombre, mp.id
  `);
  const [eqs] = await pool.query('SELECT modelo_id, serie FROM maquinaria WHERE modelo_id IS NOT NULL');
  const lista = rows.map((r) => ({ ...r, Series: seriesManual_(r.SeriesJson) }));
  return lista.map((r) => {
    // Equipos que van a usar este catálogo: los de su serie; el del modelo, los que no tienen uno de su serie.
    const delModelo = eqs.filter((e) => e.modelo_id === r.ModeloId);
    const conSerie = new Set();
    lista.filter((x) => x.ModeloId === r.ModeloId).forEach((x) => x.Series.forEach((s) => conSerie.add(normalizarSerie_(s))));
    const generales = lista.filter((x) => x.ModeloId === r.ModeloId && !x.Series.length);
    const ultimoGeneral = generales.length ? generales[generales.length - 1].Id : null;
    const set = new Set(r.Series.map(normalizarSerie_));
    const equipos = r.Series.length
      ? delModelo.filter((e) => set.has(normalizarSerie_(e.serie))).length
      : (r.Id === ultimoGeneral ? delModelo.filter((e) => !conSerie.has(normalizarSerie_(e.serie))).length : 0);
    const { SeriesJson, ...resto } = r;
    return { ...resto, CatalogoPor: r.CatalogoPor === 'serie' ? 'serie' : 'modelo', Equipos: equipos, PiezasTraducidas: Number(r.PiezasTraducidas) || 0 };
  });
}

// Número de serie para comparar: mayúsculas, sin espacios ni guiones.
function normalizarSerie_(s) {
  return (s === null || s === undefined ? '' : s).toString().toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function seriesManual_(json) {
  if (!json) return [];
  try { const a = JSON.parse(json); return Array.isArray(a) ? a.map((x) => (x || '').toString().trim()).filter(Boolean) : []; } catch (e) { return []; }
}
function limpiarSeries_(lista) {
  const arr = Array.isArray(lista) ? lista : (lista || '').toString().split(/[,;\n]+/);
  const vistos = new Set();
  const out = [];
  arr.forEach((x) => {
    const t = (x || '').toString().trim().toUpperCase().slice(0, 60);
    const n = normalizarSerie_(t);
    if (n && !vistos.has(n)) { vistos.add(n); out.push(t); }
  });
  return out.slice(0, 500);
}

// Nov-2026: equipos (con su serie) de un modelo, para elegir a qué series aplica un catálogo.
async function getSeriesModeloCatalogo(code, nombreUsuario, modeloId) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const [rows] = await pool.query(
    "SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad, serie AS Serie FROM maquinaria WHERE modelo_id = ? AND serie IS NOT NULL AND TRIM(serie) <> '' ORDER BY unidad",
    [Number(modeloId) || 0]
  );
  return rows;
}

async function crearManualPartes(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  const modeloId = Number(data.modeloId);
  if (!modeloId) return { success: false, error: 'Elige el modelo al que pertenece el catálogo.' };
  const [mod] = await pool.query('SELECT id, catalogo_por FROM modelos_refacciones WHERE id = ?', [modeloId]);
  if (!mod.length) return { success: false, error: 'Ese modelo ya no existe.' };
  // Nov-2026: si el modelo lleva catálogo por número de serie, el PDF dice a qué series aplica.
  const series = mod[0].catalogo_por === 'serie' ? limpiarSeries_(data.series) : [];
  if (mod[0].catalogo_por === 'serie' && !series.length) {
    return { success: false, error: 'Este modelo lleva catálogo por número de serie: elige o escribe a qué series aplica.' };
  }
  // Restos de una subida anterior que no terminó (se cerró el Panel a medias).
  const [viejos] = await pool.query('SELECT id FROM manuales_partes WHERE modelo_id = ? AND completo = 0 AND creado_en < NOW() - INTERVAL 6 HOUR', [modeloId]);
  for (const v of viejos) await borrarManualPartes_(v.id);
  const [r] = await pool.query(
    'INSERT INTO manuales_partes (modelo_id, nombre_archivo, paginas, subido_por, series) VALUES (?, ?, ?, ?, ?)',
    [modeloId, (data.nombreArchivo || '').toString().slice(0, 2000) || null, Number(data.paginas) || null, (nombreUsuario || '').toString().trim() || null,
      series.length ? JSON.stringify(series) : null]
  );
  return { success: true, id: r.insertId };
}

// Nov-2026: agregar más PDF a un catálogo que ya está subido (diagramas que
// vienen divididos o actualizaciones). Las secciones nuevas quedan "pendientes"
// (no se ven) hasta terminarManualPartes(..., true).
async function agregarArchivosManualPartes(code, nombreUsuario, manualId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  const [m] = await pool.query('SELECT id, completo FROM manuales_partes WHERE id = ?', [id]);
  if (!m.length || !m[0].completo) return { success: false, error: 'No se encontró ese catálogo de partes.' };
  // Restos de una tanda anterior que no terminó.
  await borrarSeccionesManual_('manual_id = ? AND pendiente = 1', [id]);
  const [[mx]] = await pool.query('SELECT COALESCE(MAX(parte), -1) AS p FROM manuales_partes_secciones WHERE manual_id = ?', [id]);
  return { success: true, id, parteBase: Number(mx.p) + 1 };
}

async function borrarSeccionesManual_(where, params) {
  const [secs] = await pool.query('SELECT id FROM manuales_partes_secciones WHERE ' + where, params);
  if (!secs.length) return 0;
  const ids = secs.map((x) => x.id);
  await pool.query('DELETE FROM manuales_partes_piezas WHERE seccion_id IN (?)', [ids]);
  await pool.query('DELETE FROM manuales_partes_secciones WHERE id IN (?)', [ids]);
  return ids.length;
}

async function guardarSeccionManualPartes(code, nombreUsuario, manualId, seccion, imagenDataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  const [m] = await pool.query('SELECT id, completo FROM manuales_partes WHERE id = ?', [id]);
  if (!m.length) return { success: false, error: 'No se encontró el catálogo que se está subiendo.' };
  seccion = seccion || {};
  if (m[0].completo && !seccion.agregando) return { success: false, error: 'Ese catálogo ya se terminó de subir.' };
  const titulo = (seccion.titulo || '').toString().trim();
  if (!titulo) return { success: false, error: 'Falta el nombre de la sección.' };
  let imagenUrl = null;
  if (imagenDataUrl) imagenUrl = await guardarArchivo_(imagenDataUrl);
  return insertarSeccionManual_(id, !!m[0].completo, seccion, titulo, imagenUrl);
}

async function insertarSeccionManual_(id, completo, seccion, titulo, imagenUrl) {
  const corta = (v, n) => ((v === null || v === undefined ? '' : v).toString().trim().slice(0, n) || null);
  const [r] = await pool.query(
    'INSERT INTO manuales_partes_secciones (manual_id, orden, codigo, titulo, aplica, serie, grupo, imagen_url, parte, pendiente) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, Number(seccion.orden) || 0, corta(seccion.codigo, 20), titulo.slice(0, 255), corta(seccion.aplica, 100), corta(seccion.serie, 100), corta(seccion.grupo, 255), imagenUrl,
      Number(seccion.parte) || 0, completo ? 1 : 0]
  );
  // Nov-2026: los códigos que se actualizaron a mano (el proveedor los cambió) se respetan al volver a subir el PDF.
  const cambios = await codigosActualizados_();
  const piezas = (Array.isArray(seccion.piezas) ? seccion.piezas : []).slice(0, 1000)
    .map((p) => {
      p = p || {};
      let codigo = corta(p.codigo, 40);
      const descripcion = corta(p.descripcion, 255);
      if (!codigo && !descripcion) return null;
      const cant = Number(p.cantidad);
      let anterior = null;
      const cam = codigo ? cambios.get(normalizarCodigoParte_(codigo)) : null;
      if (cam) { anterior = codigo; codigo = cam; }
      return [id, r.insertId, corta(p.ref, 10), codigo, normalizarCodigoParte_(codigo) || null, descripcion,
        p.cantidad !== null && p.cantidad !== '' && !isNaN(cant) ? cant : null, corta(p.serie, 100), corta(p.observaciones, 255), anterior];
    })
    .filter(Boolean);
  if (piezas.length) {
    await pool.query(
      'INSERT INTO manuales_partes_piezas (manual_id, seccion_id, ref, codigo, codigo_norm, descripcion, cantidad, serie, observaciones, codigo_anterior) VALUES ?',
      [piezas]
    );
  }
  return { success: true, seccionId: r.insertId, piezas: piezas.length };
}

// Dic-2026 (Carlos, aspersoras armadas por la empresa): catálogos "propios" (PDF de
// Word con fotos de tablas) que no son de Kubota ni de John Deere. Cada página se
// manda como imagen (completa + 4 partes ampliadas para la letra chica) y la IA
// saca las listas de piezas. Cada lista queda como una sección con la página de dibujo.
async function leerPaginaCatalogoIa(code, nombreUsuario, manualId, datos, imagenDataUrl, partes) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  const [m] = await pool.query('SELECT id, completo FROM manuales_partes WHERE id = ?', [id]);
  if (!m.length) return { success: false, error: 'No se encontró el catálogo que se está subiendo.' };
  datos = datos || {};
  if (m[0].completo && !datos.agregando) return { success: false, error: 'Ese catálogo ya se terminó de subir.' };
  if (!imagenDataUrl) return { success: false, error: 'Falta la imagen de la página.' };
  const fotos = [imagenDataUrl].concat((Array.isArray(partes) ? partes : []).slice(0, 4));
  const prompt =
    'Las fotos son UNA página de un catálogo de partes de un equipo armado por la empresa (por ejemplo una aspersora para tractor). ' +
    'Foto #1 = la página completa. ' + (fotos.length > 1 ? 'Fotos #2 a #' + fotos.length + ' = la misma página en partes ampliadas (arriba-izquierda, arriba-derecha, abajo-izquierda, abajo-derecha), que se traslapan un poco: úsalas para leer la letra chica y NO repitas renglones que salen en dos partes. ' : '') +
    'Las listas de piezas pueden venir como texto o como fotos de tablas (columnas tipo "No. Parte", "Código", "Descripción", "Cantidad", "Marca", "Parte").\n' +
    'Para CADA lista o tabla de piezas de la página da una sección: "titulo" = el conjunto (ej. "Bomba Kappa 43 (234016)", "Aguilón", "Remolque"), y sus "piezas", cada una con:\n' +
    '- "ref": el número de la pieza en el dibujo (columna "No." / "No. Parte" chica, ej. "10"), o "" si no hay;\n' +
    '- "codigo": el número de parte o código del fabricante (ej. "R2010234018"), o "" si no hay;\n' +
    '- "descripcion": la descripción tal como viene, en español;\n' +
    '- "cantidad": número o null;\n' +
    '- "observaciones": lo demás útil (marca, tipo, medida), ej. "Marca SWISSMEX".\n' +
    'Si una tabla viene partida en dos (ej. "A Piezas de desgaste" y "B Piezas de uso medio") del mismo conjunto, es UNA sola sección. ' +
    'Si la página tiene un diagrama general con letreros (nombres de partes) y sin tabla, da una sección con esos letreros como piezas (sin código). ' +
    'Si la página no tiene piezas (portada, solo fotos), regresa {"secciones":[]}. Copia los códigos exactamente, sin inventar.\n' +
    'Responde ÚNICAMENTE un objeto JSON, sin texto antes ni después: {"secciones":[{"titulo":"...","piezas":[{"ref":"1","codigo":"R2010234018","descripcion":"TORNILLO","cantidad":3,"observaciones":""}]}]}';
  const r = extraerJson_(await preguntarleAClaudeSobreImagenes_(fotos, prompt)) || {};
  const secciones = (Array.isArray(r.secciones) ? r.secciones : [])
    .map((x) => ({ titulo: (x && x.titulo ? String(x.titulo) : '').trim(), piezas: (x && Array.isArray(x.piezas) ? x.piezas : []).filter((p) => p && (p.codigo || p.descripcion)) }))
    .filter((x) => x.piezas.length);
  if (!secciones.length) return { success: true, secciones: 0, piezas: 0 };
  const imagenUrl = await guardarArchivo_(imagenDataUrl);
  let piezas = 0;
  for (let k = 0; k < secciones.length; k++) {
    const sx = secciones[k];
    const titulo = (sx.titulo || ('Página ' + (Number(datos.pagina) || 1))).slice(0, 255);
    const res = await insertarSeccionManual_(id, !!m[0].completo, {
      orden: (Number(datos.pagina) || 0) * 10 + k, titulo, grupo: datos.grupo || null, parte: datos.parte, agregando: datos.agregando,
      piezas: sx.piezas.map((p) => ({ ref: p.ref, codigo: p.codigo, descripcion: p.descripcion, cantidad: p.cantidad, observaciones: p.observaciones })),
    }, titulo, imagenUrl);
    piezas += res.piezas || 0;
  }
  return { success: true, secciones: secciones.length, piezas, titulos: secciones.map((x) => x.titulo) };
}

async function terminarManualPartes(code, nombreUsuario, manualId, extra) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  extra = extra || {};
  const [m] = await pool.query('SELECT id, modelo_id, completo, nombre_archivo, paginas FROM manuales_partes WHERE id = ?', [id]);
  if (!m.length) return { success: false, error: 'No se encontró el catálogo que se está subiendo.' };
  let nuevas = 0;
  if (m[0].completo) {
    const [[np]] = await pool.query('SELECT COUNT(*) AS n FROM manuales_partes_secciones WHERE manual_id = ? AND pendiente = 1', [id]);
    nuevas = Number(np.n);
    if (!nuevas) return { success: false, error: 'No se guardó ninguna sección de los archivos nuevos.' };
  }
  // Varios PDF: una sección con el mismo código que viene en un archivo más
  // nuevo reemplaza a la vieja (y toma su lugar). Dentro del mismo archivo no se toca.
  // Las que ya se ven conservan su orden; las nuevas van por archivo y orden.
  const [todas] = await pool.query(
    'SELECT id, codigo, parte FROM manuales_partes_secciones WHERE manual_id = ? ORDER BY pendiente, IF(pendiente = 0 AND ? = 1, orden, 0), parte, orden, id',
    [id, m[0].completo ? 1 : 0]
  );
  const final = [];
  const quitar = [];
  const posCodigo = new Map();
  todas.forEach((sec) => {
    const k = (sec.codigo || '').toString().trim().toUpperCase();
    const prev = k ? posCodigo.get(k) : null;
    if (prev && prev.parte < sec.parte) {
      // Reemplaza todas las de ese código de la parte anterior
      final.forEach((x, i) => { if (x && (x.codigo || '').toString().trim().toUpperCase() === k && x.parte < sec.parte) { quitar.push(x.id); final[i] = null; } });
      final[prev.pos] = sec;
      posCodigo.set(k, { parte: sec.parte, pos: prev.pos });
      return;
    }
    if (k && !prev) posCodigo.set(k, { parte: sec.parte, pos: final.length });
    final.push(sec);
  });
  if (quitar.length) await borrarSeccionesManual_('id IN (?)', [quitar]);
  const quedan = final.filter(Boolean);
  for (let i = 0; i < quedan.length; i++) {
    await pool.query('UPDATE manuales_partes_secciones SET orden = ?, pendiente = 0 WHERE id = ?', [i, quedan[i].id]);
  }
  if (m[0].completo) {
    const nombres = [m[0].nombre_archivo, (extra.nombreArchivo || '').toString()].filter(Boolean).join(', ').slice(0, 2000);
    await pool.query('UPDATE manuales_partes SET nombre_archivo = ?, paginas = ? WHERE id = ?',
      [nombres || null, (Number(m[0].paginas) || 0) + (Number(extra.paginas) || 0) || null, id]);
  }
  const [[c]] = await pool.query(
    'SELECT (SELECT COUNT(*) FROM manuales_partes_secciones WHERE manual_id = ?) AS s, (SELECT COUNT(*) FROM manuales_partes_piezas WHERE manual_id = ?) AS p',
    [id, id]
  );
  if (!Number(c.s)) return { success: false, error: 'No se guardó ninguna sección del catálogo.' };
  // Nov-2026: ya no se reemplaza el anterior del mismo modelo (se borra a mano si sobra).
  await pool.query('UPDATE manuales_partes SET completo = 1, secciones = ?, piezas = ? WHERE id = ?', [Number(c.s), Number(c.p), id]);
  await registrarAuditoria_('manuales_partes', id, m[0].completo ? 'agregar pdf' : 'subir', nombreUsuario,
    'Catálogo de partes: ' + c.s + ' secciones, ' + c.p + ' piezas' + (quitar.length ? ' (' + quitar.length + ' secciones reemplazadas)' : ''));
  return { success: true, secciones: Number(c.s), piezas: Number(c.p), reemplazadas: quitar.length, nuevas };
}

async function borrarManualPartes_(id) {
  await pool.query('DELETE FROM manuales_partes_piezas WHERE manual_id = ?', [id]);
  await pool.query('DELETE FROM manuales_partes_secciones WHERE manual_id = ?', [id]);
  await pool.query('DELETE FROM manuales_partes WHERE id = ?', [id]);
}

// Nov-2026: cambiar a qué números de serie aplica un catálogo ya subido.
// Sin series = catálogo general del modelo.
async function guardarSeriesManualPartes(code, nombreUsuario, manualId, series) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  const [m] = await pool.query('SELECT id FROM manuales_partes WHERE id = ? AND completo = 1', [id]);
  if (!m.length) return { success: false, error: 'No se encontró ese catálogo de partes.' };
  const lista = limpiarSeries_(series);
  await pool.query('UPDATE manuales_partes SET series = ? WHERE id = ?', [lista.length ? JSON.stringify(lista) : null, id]);
  await registrarAuditoria_('manuales_partes', id, 'series', nombreUsuario, lista.length ? 'Series: ' + lista.join(', ').slice(0, 200) : 'General del modelo');
  return { success: true, series: lista };
}

// ---- Nov-2026 (Carlos): traducir al español un catálogo en inglés (John Deere) ----
// Traduce nombres de secciones y grupos, descripciones y notas de las piezas.
// El texto en inglés se guarda en *_original (se ve en chiquito y el buscador
// lo encuentra). Lo ya traducido se guarda en traducciones_partes y se reusa.
// Cada llamada traduce un bloque (para no tardar demasiado): el Panel la
// repite mientras regrese pendientes > 0.
const TRADUCIR_POR_LLAMADA_ = 120;
async function traducirManualPartes(code, nombreUsuario, manualId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(manualId);
  const [m] = await pool.query('SELECT id FROM manuales_partes WHERE id = ? AND completo = 1', [id]);
  if (!m.length) return { success: false, error: 'No se encontró ese catálogo de partes.' };
  const campos = [
    { tabla: 'manuales_partes_secciones', col: 'titulo' },
    { tabla: 'manuales_partes_secciones', col: 'grupo' },
    { tabla: 'manuales_partes_piezas', col: 'descripcion' },
    { tabla: 'manuales_partes_piezas', col: 'observaciones' },
  ];
  const textos = new Set();
  for (const c of campos) {
    const [rows] = await pool.query(
      `SELECT DISTINCT ${c.col} AS t FROM ${c.tabla} WHERE manual_id = ? AND ${c.col}_original IS NULL AND ${c.col} IS NOT NULL AND TRIM(${c.col}) <> ''`, [id]);
    rows.forEach((r) => textos.add(r.t));
  }
  const lista = Array.from(textos);
  const cache = new Map();
  for (let i = 0; i < lista.length; i += 500) {
    const [rows] = await pool.query('SELECT original, traduccion FROM traducciones_partes WHERE original IN (?)', [lista.slice(i, i + 500)]);
    rows.forEach((r) => cache.set(r.original, r.traduccion));
  }
  const faltan = lista.filter((t) => !cache.has(t));
  const bloque = faltan.slice(0, TRADUCIR_POR_LLAMADA_);
  if (bloque.length) {
    const prompt =
      'Traduce al español de México estos textos de un catálogo de partes de tractores John Deere (nombres de secciones, grupos, ' +
      'descripciones de piezas y notas). Usa los nombres que usa un mecánico de maquinaria agrícola en México ' +
      '(ej. "Valve Cover" = "Tapa de válvulas", "Gasket" = "Junta", "Hexagonal Flange Nut" = "Tuerca hexagonal con brida", "Engine" = "Motor").\n' +
      'Reglas: NO cambies números de parte ni códigos (DZ122513, RE503027, ST969832, 6068TP063...), ni el número/código que va al inicio ' +
      'de una sección o grupo ("11AD Valve Cover" = "11AD Tapa de válvulas", "20 Engine" = "20 Motor"), ni medidas ("M10 X 20", "125 A"). ' +
      '"SUB FOR X" = "SUSTITUYE A X"; "MARKED X" = "MARCADO X"; "This part has been substituted." = "Esta pieza fue sustituida.". ' +
      'Respeta mayúsculas: si viene todo en mayúsculas, contesta en mayúsculas. Si un texto ya está en español o no se traduce, regrésalo igual.\n\n' +
      'Textos (JSON):\n' + JSON.stringify(bloque) + '\n\n' +
      'Responde ÚNICAMENTE un objeto JSON, sin texto antes ni después, con la traducción de cada texto en el MISMO orden: {"t":["...", "..."]}';
    let r = null;
    try { r = extraerJson_(await preguntarleAClaudeTexto_(prompt)); } catch (e) {
      return { success: false, error: 'No se pudo traducir con la IA: ' + ((e && e.message) || e) };
    }
    const t = r && Array.isArray(r.t) ? r.t : null;
    if (!t || t.length !== bloque.length) return { success: false, error: 'La IA no regresó la traducción completa. Intenta de nuevo.' };
    const filas = [];
    bloque.forEach((orig, k) => {
      const tr = (t[k] === null || t[k] === undefined ? '' : t[k]).toString().replace(/\s+/g, ' ').trim().slice(0, 255);
      const valor = tr || orig;
      cache.set(orig, valor);
      filas.push([orig, valor]);
    });
    await pool.query('INSERT INTO traducciones_partes (original, traduccion) VALUES ? ON DUPLICATE KEY UPDATE traduccion = VALUES(traduccion)', [filas]);
  }
  // Aplicar todo lo que ya tiene traducción
  let aplicados = 0;
  for (const c of campos) {
    const [rows] = await pool.query(
      `SELECT DISTINCT ${c.col} AS t FROM ${c.tabla} WHERE manual_id = ? AND ${c.col}_original IS NULL AND ${c.col} IS NOT NULL AND TRIM(${c.col}) <> ''`, [id]);
    for (const row of rows) {
      if (!cache.has(row.t)) continue;
      const [u] = await pool.query(
        `UPDATE ${c.tabla} SET ${c.col}_original = ${c.col}, ${c.col} = ? WHERE manual_id = ? AND ${c.col} = ? AND ${c.col}_original IS NULL`,
        [cache.get(row.t), id, row.t]);
      aplicados += u.affectedRows || 0;
    }
  }
  const pendientes = faltan.length - bloque.length;
  if (!pendientes) await registrarAuditoria_('manuales_partes', id, 'traducir', nombreUsuario, 'Catálogo de partes traducido al español');
  return { success: true, traducidos: bloque.length, reusados: lista.length - faltan.length, aplicados, pendientes, total: lista.length };
}

async function eliminarManualPartes(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const idNum = Number(id);
  if (!idNum) return { success: false, error: 'Falta el catálogo a eliminar.' };
  await borrarManualPartes_(idNum);
  await registrarAuditoria_('manuales_partes', idNum, 'eliminar', nombreUsuario, 'Catálogo de partes');
  return { success: true };
}

// Mapa "número de parte normalizado" -> refacciones del inventario que lo
// tienen (en su No. de parte, o escrito dentro de la descripción, como
// viene en los nombres de CONTPAQi). Solo se liga si es UNA sola.
async function mapaRefaccionesPorParte_() {
  const { partesEnNombre_ } = require('./importarRefaccionesContpaq');
  const [rows] = await pool.query('SELECT id, codigo, no_parte, descripcion, folio_comercial FROM refacciones');
  const mapa = new Map();
  const agregar = (clave, r) => {
    if (!clave || clave.length < 5) return;
    if (!mapa.has(clave)) mapa.set(clave, new Map());
    mapa.get(clave).set(r.id, r);
  };
  rows.forEach((r) => {
    agregar(normalizarCodigoParte_(r.no_parte), r);
    partesEnNombre_(r.descripcion).forEach((p) => agregar(p, r));
  });
  return (codigoNorm) => {
    const m = codigoNorm ? mapa.get(codigoNorm) : null;
    if (!m || m.size !== 1) return null;
    return m.values().next().value;
  };
}

async function datosManualPartes_(manualId) {
  const [man] = await pool.query(`
    SELECT mp.id, mp.modelo_id, mo.nombre AS modelo, ma.nombre AS marca, mp.secciones, mp.piezas, mp.series
    FROM manuales_partes mp
    LEFT JOIN modelos_refacciones mo ON mo.id = mp.modelo_id
    LEFT JOIN marcas_refacciones ma ON ma.id = mo.marca_id
    WHERE mp.id = ? AND mp.completo = 1`, [manualId]);
  if (!man.length) return null;
  const [secs] = await pool.query(
    'SELECT id, codigo, titulo, titulo_original, aplica, serie, grupo, grupo_original, imagen_url FROM manuales_partes_secciones WHERE manual_id = ? AND pendiente = 0 ORDER BY orden, id',
    [manualId]
  );
  const [pzs] = await pool.query(
    'SELECT id, seccion_id, ref, codigo, codigo_norm, codigo_anterior, descripcion, descripcion_original, cantidad, serie, observaciones, observaciones_original FROM manuales_partes_piezas WHERE manual_id = ? ORDER BY id',
    [manualId]
  );
  const buscar = await mapaRefaccionesPorParte_();
  const porSeccion = new Map(secs.map((s) => [s.id, []]));
  pzs.forEach((p) => {
    const ref = buscar(p.codigo_norm);
    const lista = porSeccion.get(p.seccion_id);
    if (!lista) return;
    lista.push({
      id: p.id,
      ref: p.ref || '',
      codigo: p.codigo || '',
      codigoAnterior: p.codigo_anterior || '',
      descripcion: p.descripcion || '',
      descripcionOriginal: p.descripcion_original && p.descripcion_original !== p.descripcion ? p.descripcion_original : '',
      cantidad: p.cantidad !== null ? Number(p.cantidad) : null,
      serie: p.serie || '',
      observaciones: p.observaciones || '',
      observacionesOriginal: p.observaciones_original && p.observaciones_original !== p.observaciones ? p.observaciones_original : '',
      refaccionId: ref ? ref.id : null,
      refaccionCodigo: ref ? ref.codigo || '' : '',
      refaccionTexto: ref ? ((ref.no_parte ? ref.no_parte + ' - ' : '') + ref.descripcion) : '',
      folioComercial: ref ? ref.folio_comercial || '' : '',
    });
  });
  return {
    id: man[0].id,
    modeloId: man[0].modelo_id,
    modelo: (man[0].modelo || '') + textoSeries_(seriesManual_(man[0].series)),
    series: seriesManual_(man[0].series),
    marca: man[0].marca || '',
    secciones: secs.map((s) => ({
      id: s.id, codigo: s.codigo || '', titulo: s.titulo, aplica: s.aplica || '', serie: s.serie || '',
      grupo: s.grupo || '', imagenUrl: s.imagen_url || '', piezas: porSeccion.get(s.id) || [],
      tituloOriginal: s.titulo_original && s.titulo_original !== s.titulo ? s.titulo_original : '',
      grupoOriginal: s.grupo_original && s.grupo_original !== s.grupo ? s.grupo_original : '',
    })),
  };
}

// ---- Nov-2026 (Carlos): actualizar el código de una pieza del manual ----
// El proveedor va cambiando los códigos de algunas piezas. Se cambia en TODOS los
// manuales donde salga ese código, se guarda el anterior ("antes: …", y se encuentra
// buscando por él), se actualiza el No. de parte de la refacción ligada y se recuerda
// para cuando se vuelva a subir el PDF.
async function codigosActualizados_() {
  const [rows] = await pool.query('SELECT codigo_anterior_norm, codigo_nuevo FROM partes_codigos_actualizados');
  return new Map(rows.map((x) => [x.codigo_anterior_norm, x.codigo_nuevo]));
}
async function actualizarCodigoPiezaManual(code, nombreUsuario, piezaId, codigoNuevo) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const nuevo = (codigoNuevo || '').toString().trim().toUpperCase().replace(/\s+/g, ' ').slice(0, 40);
  const nuevoNorm = normalizarCodigoParte_(nuevo);
  if (nuevoNorm.length < 3) return { success: false, error: 'Escribe el código nuevo de la pieza.' };
  const [[p]] = await pool.query('SELECT id, codigo, codigo_norm, codigo_anterior FROM manuales_partes_piezas WHERE id = ?', [Number(piezaId) || 0]);
  if (!p) return { success: false, error: 'No se encontró esa pieza. Actualiza la página.' };
  if (!p.codigo_norm) return { success: false, error: 'Esa pieza no tiene código (no se vende sola).' };
  if (p.codigo_norm === nuevoNorm) return { success: false, error: 'Es el mismo código que ya tiene.' };
  const viejo = p.codigo, viejoNorm = p.codigo_norm;
  // Refacción ligada por el código viejo (antes de cambiarlo).
  const buscar = await mapaRefaccionesPorParte_();
  const ref = buscar(viejoNorm);
  // Todas las apariciones en todos los manuales; el "antes" se queda con el código ORIGINAL.
  const [u] = await pool.query(
    'UPDATE manuales_partes_piezas SET codigo_anterior = COALESCE(codigo_anterior, codigo), codigo = ?, codigo_norm = ? WHERE codigo_norm = ?',
    [nuevo, nuevoNorm, viejoNorm]);
  // Se recuerda: el original y los intermedios apuntan al nuevo.
  await pool.query('UPDATE partes_codigos_actualizados SET codigo_nuevo = ?, codigo_nuevo_norm = ?, usuario = ?, actualizado_en = NOW() WHERE codigo_nuevo_norm = ?', [nuevo, nuevoNorm, (nombreUsuario || '').toString().slice(0, 100), viejoNorm]);
  await pool.query(
    'INSERT INTO partes_codigos_actualizados (codigo_anterior, codigo_anterior_norm, codigo_nuevo, codigo_nuevo_norm, usuario) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE codigo_nuevo = VALUES(codigo_nuevo), codigo_nuevo_norm = VALUES(codigo_nuevo_norm), usuario = VALUES(usuario), actualizado_en = NOW()',
    [viejo, viejoNorm, nuevo, nuevoNorm, (nombreUsuario || '').toString().slice(0, 100)]);
  await pool.query('DELETE FROM partes_codigos_actualizados WHERE codigo_anterior_norm = codigo_nuevo_norm');
  let refaccion = null;
  if (ref) {
    await pool.query('UPDATE refacciones SET no_parte = ? WHERE id = ?', [nuevo, ref.id]);
    refaccion = { id: ref.id, codigo: ref.codigo || '', descripcion: ref.descripcion || '', noParteAntes: ref.no_parte || '' };
  }
  await registrarAuditoria_('manuales_partes_piezas', viejo, 'codigo actualizado', nombreUsuario, viejo + ' → ' + nuevo + (ref ? ' (refacción ' + (ref.codigo || ref.id) + ')' : ''));
  return { success: true, codigo: nuevo, anterior: viejo, piezas: u.affectedRows, refaccion };
}

async function manualesDisponibles_() {
  const [rows] = await pool.query(`
    SELECT mp.id, mo.nombre AS modelo, ma.nombre AS marca, mp.series
    FROM manuales_partes mp
    LEFT JOIN modelos_refacciones mo ON mo.id = mp.modelo_id
    LEFT JOIN marcas_refacciones ma ON ma.id = mo.marca_id
    WHERE mp.completo = 1 ORDER BY ma.nombre, mo.nombre, mp.id`);
  return rows.map((r) => ({ id: r.id, modelo: (r.modelo || '') + textoSeries_(seriesManual_(r.series)), marca: r.marca || '' }));
}
function textoSeries_(series) {
  if (!series.length) return '';
  return ' (serie ' + series.slice(0, 3).join(', ') + (series.length > 3 ? ' y ' + (series.length - 3) + ' más' : '') + ')';
}

// Catálogo para ver desde el Panel (Refacciones), sin orden.
async function getManualPartes(code, nombreUsuario, manualId) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const manual = await datosManualPartes_(Number(manualId));
  if (!manual) return { success: false, error: 'No se encontró ese catálogo de partes.' };
  return { success: true, manual, equipo: null, disponibles: await manualesDisponibles_() };
}

// Catálogo del modelo del equipo de una orden (o el que se elija a mano con
// manualIdElegido, p.ej. si el equipo no tiene modelo asignado).
async function getManualPartesOrden(code, nombreUsuario, orden, manualIdElegido) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'visualizar');
  const [rep] = await pool.query(
    `SELECT r.codigo_unidad, r.unidad, r.descripcion, r.foto_url, m.modelo_id, m.serie, mo.nombre AS modelo, ma.nombre AS marca
     FROM reportes r
     LEFT JOIN maquinaria m ON m.codigo_unidad = r.codigo_unidad
     LEFT JOIN modelos_refacciones mo ON mo.id = m.modelo_id
     LEFT JOIN marcas_refacciones ma ON ma.id = mo.marca_id
     WHERE r.orden = ?`,
    [orden]
  );
  const e = rep[0] || {};
  const equipo = { codigo: e.codigo_unidad || '', unidad: e.unidad || '', serie: e.serie || '', modelo: e.modelo || '', marca: e.marca || '' };
  let manualId = Number(manualIdElegido) || null;
  if (!manualId && e.modelo_id) {
    // Nov-2026: primero el catálogo de su número de serie; si no hay, el del modelo (el más nuevo).
    const [mps] = await pool.query('SELECT id, series FROM manuales_partes WHERE modelo_id = ? AND completo = 1 ORDER BY id DESC', [e.modelo_id]);
    const serieEq = normalizarSerie_(e.serie);
    const deSerie = serieEq ? mps.find((x) => seriesManual_(x.series).some((s) => normalizarSerie_(s) === serieEq)) : null;
    const general = mps.find((x) => !seriesManual_(x.series).length);
    if (deSerie) manualId = deSerie.id;
    else if (general) manualId = general.id;
  }
  const manual = manualId ? await datosManualPartes_(manualId) : null;
  let aviso = '';
  if (!manual) {
    aviso = !e.modelo_id
      ? 'El equipo ' + (equipo.codigo || '') + ' no tiene modelo asignado en Maquinaria. Puedes elegir un catálogo de la lista.'
      : 'Todavía no hay catálogo de partes para el modelo ' + equipo.modelo + (equipo.serie ? ' serie ' + equipo.serie : '') + '. Súbelo en el Panel (Refacciones → Catálogos de partes) o elige otro de la lista.';
  }
  // Falla y fotos de la orden, para que el técnico las vea junto al catálogo.
  const fotos = [];
  if (e.foto_url && !/^(VID|AUD):/.test(e.foto_url)) fotos.push({ id: null, url: e.foto_url });
  (await fotosDeOrden_(orden)).forEach((f) => fotos.push(f));
  const video = e.foto_url && /^VID:/.test(e.foto_url) ? e.foto_url.slice(4) : '';
  return { success: true, equipo, manual, aviso, disponibles: await manualesDisponibles_(), falla: e.descripcion || '', fotos, video };
}

// Propuesta de la IA: 1) qué secciones del catálogo tienen que ver con la
// falla; 2) dentro de esas, qué piezas. Solo propone: el técnico decide.
// Dic-2026 (Carlos): en el dibujo de la sección, tocar el número (llamada) lleva a
// esa pieza de la lista (Kubota y John Deere). El dibujo es imagen (los números no
// vienen como texto en el PDF), así que la IA ubica cada número UNA vez y se guarda
// en manuales_partes_secciones.puntos. Si la IA falla, se reintenta al día siguiente.
const PUNTOS_EN_CURSO_ = new Map();
function claveRef_(r) { return (r || '').toString().trim().toUpperCase().replace(/^0+(?=[0-9])/, ''); }
async function getPuntosDibujoManual(code, nombreUsuario, seccionId, orden, reintentar) {
  if (orden) await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'visualizar');
  else await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const id = Number(seccionId) || 0;
  const [rows] = await pool.query('SELECT id, imagen_url, puntos FROM manuales_partes_secciones WHERE id = ?', [id]);
  if (!rows.length || !rows[0].imagen_url) return { success: true, puntos: [] };
  const sec = rows[0];
  if (sec.puntos) {
    let g = null; try { g = JSON.parse(sec.puntos); } catch (e) { g = null; }
    if (g && Array.isArray(g.puntos) && !(reintentar && !g.puntos.length)) return { success: true, puntos: g.puntos };
    if (g && g.error && !reintentar && g.en && Date.now() - new Date(g.en).getTime() < 24 * 3600 * 1000) return { success: true, puntos: [], error: g.error };
  }
  if (PUNTOS_EN_CURSO_.has(id)) return PUNTOS_EN_CURSO_.get(id);
  const trabajo = (async () => {
    const [pz] = await pool.query("SELECT DISTINCT ref FROM manuales_partes_piezas WHERE seccion_id = ? AND ref IS NOT NULL AND ref <> ''", [id]);
    const refs = pz.map((x) => String(x.ref).trim()).filter(Boolean);
    const guardar = (obj) => pool.query('UPDATE manuales_partes_secciones SET puntos = ? WHERE id = ?', [JSON.stringify(obj), id]);
    if (!refs.length) { await guardar({ puntos: [] }); return { success: true, puntos: [] }; }
    try {
      const buf = await leerArchivoComoBuffer_(sec.imagen_url);
      if (!buf || !buf.length) throw new Error('No pude leer el archivo del dibujo.');
      if (buf.length > 4.5 * 1024 * 1024) throw new Error('El dibujo es demasiado grande para ubicar los números.');
      const ext = (sec.imagen_url.split('?')[0].split('.').pop() || '').toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      const prompt =
        'Esta imagen es el dibujo de una sección de un catálogo de partes de maquinaria agrícola. ' +
        'En el dibujo hay números de referencia ("llamadas") que señalan cada pieza: pueden venir dentro de un recuadro o sueltos, con una línea hacia la pieza. ' +
        'Los números de referencia de esta sección son: ' + refs.join(', ') + '.\n' +
        'Para CADA uno de esos números que veas impreso en el dibujo, da la posición del CENTRO DEL NÚMERO (no de la pieza) como fracción de la imagen completa: ' +
        'x de 0 (borde izquierdo) a 1 (borde derecho), y de 0 (arriba) a 1 (abajo), con 3 decimales. Si un número aparece varias veces, ponlo cada vez que aparezca. ' +
        'No pongas textos que no sean esas llamadas (por ejemplo el código del dibujo o letreros). Si no ves un número, no lo inventes.\n' +
        'Responde ÚNICAMENTE un objeto JSON, sin texto antes ni después: {"puntos":[{"ref":"6","x":0.123,"y":0.456}]}';
      const r = extraerJson_(await preguntarleAClaudeSobreImagen_('data:' + mime + ';base64,' + buf.toString('base64'), prompt)) || {};
      const porClave = new Map(refs.map((x) => [claveRef_(x), x]));
      const puntos = (Array.isArray(r.puntos) ? r.puntos : [])
        .map((p) => ({ ref: porClave.get(claveRef_(p && p.ref)), x: Number(p && p.x), y: Number(p && p.y) }))
        .filter((p) => p.ref && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)
        .map((p) => ({ ref: p.ref, x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 }))
        .slice(0, 200);
      await guardar({ puntos, en: new Date().toISOString() });
      return { success: true, puntos };
    } catch (err) {
      const msg = (err && err.message) || String(err);
      await guardar({ error: msg.slice(0, 300), en: new Date().toISOString() });
      return { success: true, puntos: [], error: msg };
    }
  })();
  PUNTOS_EN_CURSO_.set(id, trabajo);
  try { return await trabajo; } finally { PUNTOS_EN_CURSO_.delete(id); }
}

async function proponerPiezasManual(code, nombreUsuario, orden, manualId, textoExtra) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'visualizar');
  const manual = await datosManualPartes_(Number(manualId));
  if (!manual) return { success: false, error: 'No se encontró el catálogo de partes.' };
  const [rep] = await pool.query('SELECT descripcion, trabajo_realizado FROM reportes WHERE orden = ?', [orden]);
  const falla = [
    rep[0] && rep[0].descripcion ? 'Falla reportada: ' + rep[0].descripcion : '',
    rep[0] && rep[0].trabajo_realizado ? 'Lo que lleva hecho el mecánico: ' + rep[0].trabajo_realizado : '',
    textoExtra ? 'Nota del técnico: ' + textoExtra.toString().slice(0, 1000) : '',
  ].filter(Boolean).join('\n');
  if (!falla) return { success: false, error: 'La orden no tiene descripción de la falla. Escribe qué le pasa al equipo.' };

  const equipoTexto = (manual.marca + ' ' + manual.modelo).trim();
  const listaSecciones = manual.secciones
    .map((s) => s.id + ': ' + s.titulo + (s.grupo ? ' (' + s.grupo + ')' : '') + (s.serie ? ' [' + s.serie + ']' : ''))
    .join('\n');
  const prompt1 =
    'Eres jefe de taller de maquinaria agrícola. Un ' + equipoTexto + ' tiene esta falla:\n' + falla + '\n\n' +
    'Estas son las secciones de su catálogo de partes (formato "id: sección (grupo)"):\n' + listaSecciones + '\n\n' +
    'Elige de 1 a 4 secciones donde lo más probable es que estén las piezas que hay que cambiar, de la más a la menos probable. ' +
    'Responde ÚNICAMENTE un objeto JSON, sin texto antes ni después: {"secciones":[ids], "resumen":"una frase corta en español explicando qué revisar"}';
  // Las fotos que adjuntaron en la orden (si hay) ayudan a ubicar la falla.
  const fotos = await fotosOrdenComoDataUrl_(orden, 4);
  const r1 = extraerJson_(fotos.length
    ? await preguntarleAClaudeSobreImagenes_(fotos, 'Estas son fotos de la falla que adjuntaron en la orden.\n\n' + prompt1)
    : await preguntarleAClaudeTexto_(prompt1)) || {};
  const idsValidos = new Set(manual.secciones.map((s) => s.id));
  const secIds = (Array.isArray(r1.secciones) ? r1.secciones : []).map(Number).filter((n) => idsValidos.has(n)).slice(0, 4);
  if (!secIds.length) return { success: false, error: 'La IA no encontró una sección del catálogo para esta falla. Búscala a mano.' };

  const piezasCandidatas = [];
  secIds.forEach((sid) => {
    const s = manual.secciones.find((x) => x.id === sid);
    s.piezas.forEach((p) => piezasCandidatas.push({ p, s }));
  });
  const listaPiezas = piezasCandidatas
    .map(({ p, s }) => p.id + ': ' + s.titulo + ' / No.' + p.ref + ' ' + p.descripcion + (p.codigo ? ' (' + p.codigo + ')' : ' (no se vende sola)') +
      (p.observaciones ? ' — ' + p.observaciones : '') + (p.serie ? ' — serie ' + p.serie : ''))
    .join('\n');
  const prompt2 =
    'Eres jefe de taller de maquinaria agrícola. Un ' + equipoTexto + ' tiene esta falla:\n' + falla + '\n\n' +
    'Piezas candidatas del catálogo (formato "id: sección / No. descripción (número de parte)"):\n' + listaPiezas + '\n\n' +
    'Elige las piezas (máximo 8) que lo más probable es que haya que pedir para reparar esa falla — las de desgaste o que fallan normalmente ' +
    '(sellos, juntas, retenes, baleros, etc.), no la carcasa completa salvo que la falla lo indique. ' +
    'Responde ÚNICAMENTE un objeto JSON: {"piezas":[{"id":numero,"motivo":"por qué, en pocas palabras"}]}';
  const r2 = extraerJson_(await preguntarleAClaudeTexto_(prompt2)) || {};
  const idsPieza = new Set(piezasCandidatas.map(({ p }) => p.id));
  const piezas = (Array.isArray(r2.piezas) ? r2.piezas : [])
    .map((x) => ({ id: Number(x && x.id), motivo: ((x && x.motivo) || '').toString().slice(0, 200) }))
    .filter((x) => idsPieza.has(x.id))
    .slice(0, 8);
  return { success: true, secciones: secIds, piezas, resumen: (r1.resumen || '').toString().slice(0, 300) };
}

// Da de alta en Refacciones una pieza escogida del catálogo (si no existe
// ya una con ese número de parte), con la marca y el modelo del catálogo.
async function altaRefaccionDesdeManual_(piezaManualId) {
  const [rows] = await pool.query(
    `SELECT p.codigo, p.codigo_norm, p.descripcion, mp.modelo_id, mo.marca_id
     FROM manuales_partes_piezas p
     JOIN manuales_partes mp ON mp.id = p.manual_id
     LEFT JOIN modelos_refacciones mo ON mo.id = mp.modelo_id
     WHERE p.id = ?`,
    [piezaManualId]
  );
  if (!rows.length || !rows[0].codigo) return null;
  const p = rows[0];
  const buscar = await mapaRefaccionesPorParte_();
  const existente = buscar(p.codigo_norm);
  let refaccionId = existente ? existente.id : null;
  if (!refaccionId) {
    const { categoriaPorNombre_ } = require('./importarRefaccionesContpaq');
    const categoria = categoriaPorNombre_((p.descripcion || '').replace(/,/g, ' '));
    let categoriaId = null;
    if (categoria) {
      const [cat] = await pool.query('SELECT id FROM categorias_refacciones WHERE nombre = ?', [categoria]);
      categoriaId = cat.length ? cat[0].id : null;
    }
    const codigo = await siguienteFolio_(pool, 'refaccion', 'REF', 5);
    const [ins] = await pool.query(
      'INSERT INTO refacciones (codigo, no_parte, descripcion, categoria_id, marca_id) VALUES (?, ?, ?, ?, ?)',
      [codigo, p.codigo, (p.descripcion || p.codigo).slice(0, 255), categoriaId, p.marca_id || null]
    );
    refaccionId = ins.insertId;
    // Proveedores de la marca (p.ej. SAMEI para Kubota).
    if (p.marca_id) {
      await pool.query(
        'INSERT IGNORE INTO refacciones_proveedores (refaccion_id, proveedor_id) SELECT ?, proveedor_id FROM marcas_proveedores WHERE marca_id = ?',
        [refaccionId, p.marca_id]
      );
      await pool.query(
        'UPDATE refacciones SET proveedor_id = (SELECT MIN(proveedor_id) FROM marcas_proveedores WHERE marca_id = ?) WHERE id = ? AND proveedor_id IS NULL',
        [p.marca_id, refaccionId]
      );
    }
  }
  if (p.modelo_id) {
    await pool.query('INSERT IGNORE INTO refacciones_modelos (refaccion_id, modelo_id) VALUES (?, ?)', [refaccionId, p.modelo_id]);
  }
  return refaccionId;
}

// ---------------------------------------------------------------
// Categorías de refacciones (apartado dentro de la pestaña "Refacciones").
// El selector de aceite en Mantenimiento se guía por la categoría llamada
// exactamente "Aceite" (ver getRefaccionesPorCategoria_ más abajo si se
// llegara a necesitar en otro lado; por ahora el filtro vive en el
// frontend, igual que ya pasaba con el heurístico anterior).
// ---------------------------------------------------------------

async function getCategorias(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const [rows] = await pool.query(`
    SELECT id AS Id, nombre AS Nombre
    FROM categorias_refacciones
    ORDER BY nombre
  `);
  return rows.map((r) => ({ Id: r.Id, Nombre: r.Nombre }));
}

async function guardarCategoria(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre de la categoría.' };

    if (id) {
      await pool.query('UPDATE categorias_refacciones SET nombre=? WHERE id=?', [nombre, id]);
      return { success: true, id: Number(id) };
    }

    const [result] = await pool.query('INSERT INTO categorias_refacciones (nombre) VALUES (?)', [nombre]);
    return { success: true, id: result.insertId };
  } catch (err) {
    // Nombre duplicado (UNIQUE KEY uq_categoria_nombre) u otro error de datos.
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe una categoría con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarCategoria(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  await pool.query('UPDATE refacciones SET categoria_id = NULL WHERE categoria_id = ?', [id]);
  await pool.query('DELETE FROM categorias_refacciones WHERE id = ?', [id]);
  return { success: true };
}

// ---------------------------------------------------------------
// Marcas y modelos compatibles de refacciones (apartado dentro de la
// pestaña "Refacciones"). Cada refacción tiene una marca y puede ser
// compatible con varios modelos de esa marca (ver getRefacciones/
// guardarRefaccion, que leen y escriben refacciones.marca_id y la tabla
// refacciones_modelos).
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// Catálogos simples de Huertas, Departamentos y Tipos de unidad (pestaña
// Catálogo → "Catálogos"). Antes eran listas fijas en el código del Panel
// (el arreglo HUERTAS, los botones CAMPO/COSECHA/..., el texto libre de
// "Tipo de unidad") — ahora viven en su propia tabla para que se puedan
// dar de alta/editar/borrar sin tener que pedirle a un programador que
// toque el código cada vez (como pasó con TALLER/CARIGEN/LIMONES).
//
// Huerta/Departamento/TipoUnidad se SIGUEN guardando como texto libre en
// maquinaria/movimientos_maquinaria/diesel/diesel_entregas — estas tablas
// solo alimentan los desplegables. No hay llave foránea hacia ellas, así
// que "eliminar" un valor del catálogo nunca borra ni desliga datos ya
// capturados con ese valor; solo deja de aparecer como opción para
// capturas nuevas.
// ---------------------------------------------------------------
const PESTANAS_CATALOGO_OPERATIVO_ = ['maquinaria', 'catalogo'];

function fabricaCatalogoSimple_(tabla, etiqueta) {
  return {
    async get(code, nombreUsuario) {
      await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
      const [rows] = await pool.query('SELECT id AS Id, nombre AS Nombre FROM ' + tabla + ' ORDER BY nombre');
      return rows.map((r) => ({ Id: r.Id, Nombre: r.Nombre }));
    },
    async guardar(code, nombreUsuario, id, data) {
      await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
      data = data || {};
      try {
        const nombre = (data.nombre || '').toString().trim();
        if (!nombre) return { success: false, error: 'Escribe el nombre de ' + etiqueta + '.' };
        if (id) {
          await pool.query('UPDATE ' + tabla + ' SET nombre=? WHERE id=?', [nombre, id]);
          return { success: true, id: Number(id) };
        }
        const [result] = await pool.query('INSERT INTO ' + tabla + ' (nombre) VALUES (?)', [nombre]);
        return { success: true, id: result.insertId };
      } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') {
          return { success: false, error: 'Ya existe ' + etiqueta + ' con ese nombre.' };
        }
        return { success: false, error: err.toString() };
      }
    },
    async eliminar(code, nombreUsuario, id) {
      await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
      await pool.query('DELETE FROM ' + tabla + ' WHERE id = ?', [id]);
      return { success: true };
    },
  };
}

const catalogoHuertas_ = fabricaCatalogoSimple_('huertas', 'la huerta');
const catalogoDepartamentos_ = fabricaCatalogoSimple_('departamentos', 'el departamento');
const catalogoTiposUnidad_ = fabricaCatalogoSimple_('tipos_unidad', 'el tipo de unidad');
const catalogoEmpresas_ = fabricaCatalogoSimple_('empresas', 'la empresa');
const catalogoProveedoresCombustible_ = fabricaCatalogoSimple_('proveedores_combustible', 'el proveedor');
// Operadores: igual patrón que Departamentos/Tipos de unidad — alimenta el
// desplegable de "Operador" al capturar diesel (diesel.operador) y el de
// "Operador asignado" en el catálogo de Maquinaria (maquinaria.operador_asignado).
const catalogoOperadores_ = fabricaCatalogoSimple_('operadores', 'el operador');

// Huertas ya NO es un catálogo simple puro — además de nombre, se le puede
// asignar una Empresa y un Proveedor (de los catálogos de abajo), guardados
// como empresa_id/proveedor_id (relación entre catálogos, igual que
// modelos_refacciones.marca_id) — así que get/guardar tienen su propia
// implementación en vez de usar fabricaCatalogoSimple_ (eliminar sí la
// sigue usando, no cambia).
async function getHuertasCatalogo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [rows] = await pool.query(`
    SELECT h.id AS Id, h.nombre AS Nombre, h.empresa_id AS EmpresaId, e.nombre AS EmpresaNombre,
           h.proveedor_id AS ProveedorId, p.nombre AS ProveedorNombre, h.mapa_url AS MapaUrl,
           h.huerta_contable AS HuertaContable, h.segmento AS Segmento, h.autorizados_cargar AS Autorizados
    FROM huertas h
    LEFT JOIN empresas e ON e.id = h.empresa_id
    LEFT JOIN proveedores_combustible p ON p.id = h.proveedor_id
    ORDER BY h.nombre
  `);
  return rows.map((r) => ({
    Id: r.Id,
    Nombre: r.Nombre,
    EmpresaId: r.EmpresaId,
    EmpresaNombre: r.EmpresaNombre,
    ProveedorId: r.ProveedorId,
    ProveedorNombre: r.ProveedorNombre,
    MapaUrl: r.MapaUrl,
    HuertaContable: r.HuertaContable || '',
    Segmento: r.Segmento || '',
    Autorizados: parseHuertasJson_(r.Autorizados),
  }));
}
// Nov-2026: personas autorizadas para cargar/recibir el diesel de la huerta (salen en el formato de entrega).
function limpiarAutorizados_(lista) {
  return (Array.isArray(lista) ? lista : []).map((n) => (n || '').toString().trim().replace(/\s+/g, ' ').slice(0, 150)).filter(Boolean)
    .filter((n, i, a) => a.findIndex((x) => x.toUpperCase() === n.toUpperCase()) === i).slice(0, 30);
}

async function guardarHuerta(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre de la huerta.' };
    // Empresa/Proveedor son opcionales — no todas las huertas necesitan
    // tener una asignada.
    const empresaId = (data.empresaId === '' || data.empresaId === undefined || data.empresaId === null)
      ? null : Number(data.empresaId);
    const proveedorId = (data.proveedorId === '' || data.proveedorId === undefined || data.proveedorId === null)
      ? null : Number(data.proveedorId);
    // Nov-2026: huerta y segmento para la nota contable de las facturas de combustible.
    const conContable = 'huertaContable' in data || 'segmento' in data;
    const hc = (data.huertaContable || '').toString().trim().toUpperCase().slice(0, 150) || null;
    const seg = (data.segmento || '').toString().trim().slice(0, 20) || null;
    const autStr = Array.isArray(data.autorizados) ? (limpiarAutorizados_(data.autorizados).length ? JSON.stringify(limpiarAutorizados_(data.autorizados)) : null) : undefined;
    if (id) {
      await pool.query('UPDATE huertas SET nombre=?, empresa_id=?, proveedor_id=? WHERE id=?', [nombre, empresaId, proveedorId, id]);
      if (conContable) await pool.query('UPDATE huertas SET huerta_contable=?, segmento=? WHERE id=?', [hc, seg, id]);
      if (autStr !== undefined) await pool.query('UPDATE huertas SET autorizados_cargar=? WHERE id=?', [autStr, id]);
      return { success: true, id: Number(id) };
    }
    const [result] = await pool.query(
      'INSERT INTO huertas (nombre, empresa_id, proveedor_id, huerta_contable, segmento, autorizados_cargar) VALUES (?, ?, ?, ?, ?, ?)',
      [nombre, empresaId, proveedorId, hc, seg, autStr || null]
    );
    return { success: true, id: result.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe la huerta con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarHuerta(code, nombreUsuario, id) { return catalogoHuertas_.eliminar(code, nombreUsuario, id); }

// ---------------------------------------------------------------
// Avance de huerta: pestaña nueva en el celular (Index.html) donde el
// operador marca, en vivo sobre un mapa, su recorrido por la huerta. Ver
// el comentario largo en db/schema.sql (junto a "ALTER TABLE huertas ADD
// COLUMN mapa_url") para el flujo completo (subir mapa -> calibrar ->
// iniciar/terminar avance).
// ---------------------------------------------------------------

// Sube/reemplaza la imagen del mapa de una huerta (acción del Panel,
// Catálogo → Huertas). Upsert por nombre: si la huerta todavía no existe
// como fila en el catálogo (puede pasar -- las 14 huertas del celular son
// una lista fija en el HTML, no siempre dadas de alta aquí), se crea. Subir
// una imagen nueva SIEMPRE borra la calibración anterior (mapa_cal1_*/
// mapa_cal2_*) -- una calibración vieja ya no tiene sentido sobre una
// imagen distinta, y dejarla puesta pintaría los puntos en el lugar
// equivocado sin que nadie se diera cuenta.
async function guardarImagenMapaHuerta(code, nombreUsuario, huerta, imagenDataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!imagenDataUrl) return { success: false, error: 'Falta la imagen del mapa.' };
  try {
    const mapaUrl = await guardarArchivo_(imagenDataUrl);
    await pool.query(
      `INSERT INTO huertas (nombre, mapa_url)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE
         mapa_url = VALUES(mapa_url),
         mapa_cal1_x = NULL, mapa_cal1_y = NULL, mapa_cal1_lat = NULL, mapa_cal1_lng = NULL,
         mapa_cal2_x = NULL, mapa_cal2_y = NULL, mapa_cal2_lat = NULL, mapa_cal2_lng = NULL`,
      [nombreHuerta, mapaUrl]
    );
    return { success: true, mapaUrl };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Abierta (sin permiso especial): la usan tanto Index.html (para saber qué
// mostrar en la pestaña Avance de huerta) como el Panel (para el visor).
async function getMapaHuerta(huerta) {
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return { mapaUrl: null, calibrado: false };
  const [rows] = await pool.query(
    'SELECT mapa_url, mapa_cal1_x, mapa_cal1_y, mapa_cal1_lat, mapa_cal1_lng, mapa_cal2_x, mapa_cal2_y, mapa_cal2_lat, mapa_cal2_lng FROM huertas WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
    [nombreHuerta]
  );
  if (rows.length === 0 || !rows[0].mapa_url) return { mapaUrl: null, calibrado: false };
  const r = rows[0];
  const calibrado = [r.mapa_cal1_x, r.mapa_cal1_y, r.mapa_cal1_lat, r.mapa_cal1_lng, r.mapa_cal2_x, r.mapa_cal2_y, r.mapa_cal2_lat, r.mapa_cal2_lng]
    .every((v) => v !== null && v !== undefined);
  return {
    mapaUrl: r.mapa_url,
    calibrado,
    cal1: calibrado ? { x: Number(r.mapa_cal1_x), y: Number(r.mapa_cal1_y), lat: Number(r.mapa_cal1_lat), lng: Number(r.mapa_cal1_lng) } : null,
    cal2: calibrado ? { x: Number(r.mapa_cal2_x), y: Number(r.mapa_cal2_y), lat: Number(r.mapa_cal2_lat), lng: Number(r.mapa_cal2_lng) } : null,
  };
}

// Calibración (desde el celular, caminando a los 2 puntos -- ver
// requierePermisoAvanceHuerta_ más arriba). cal1/cal2: {x, y, lat, lng},
// con x/y como fracción (0-1) del ANCHO de la imagen para los dos ejes
// (ver comentario en schema.sql). Se valida que los 2 puntos no queden
// prácticamente en el mismo lugar (ni en la imagen ni en GPS real) -- con
// 2 puntos iguales no se puede calcular ninguna transformación.
async function guardarCalibracionMapaHuerta(nombreUsuario, huerta, cal1, cal2) {
  await requierePermisoAvanceHuerta_(nombreUsuario, 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  const numeros = [cal1 && cal1.x, cal1 && cal1.y, cal1 && cal1.lat, cal1 && cal1.lng, cal2 && cal2.x, cal2 && cal2.y, cal2 && cal2.lat, cal2 && cal2.lng];
  if (numeros.some((v) => typeof v !== 'number' || Number.isNaN(v))) {
    return { success: false, error: 'Faltan datos de los 2 puntos de calibración.' };
  }
  const distanciaPixeles = Math.hypot(cal2.x - cal1.x, cal2.y - cal1.y);
  const distanciaGpsGrados = Math.hypot(cal2.lat - cal1.lat, cal2.lng - cal1.lng);
  if (distanciaPixeles < 0.02) {
    return { success: false, error: 'Los 2 puntos que marcaste en la imagen están casi en el mismo lugar. Elige 2 puntos bien separados.' };
  }
  if (distanciaGpsGrados < 0.00005) {
    return { success: false, error: 'Los 2 puntos de GPS capturados están casi en el mismo lugar. Camina a un punto bien separado del otro antes de capturar.' };
  }
  const [rows] = await pool.query('SELECT mapa_url FROM huertas WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))', [nombreHuerta]);
  if (rows.length === 0 || !rows[0].mapa_url) {
    return { success: false, error: 'Esta huerta todavía no tiene un mapa subido. Pide que lo suban primero desde el Panel (Catálogo → Huertas).' };
  }
  await pool.query(
    `UPDATE huertas SET
       mapa_cal1_x = ?, mapa_cal1_y = ?, mapa_cal1_lat = ?, mapa_cal1_lng = ?,
       mapa_cal2_x = ?, mapa_cal2_y = ?, mapa_cal2_lat = ?, mapa_cal2_lng = ?
     WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))`,
    [cal1.x, cal1.y, cal1.lat, cal1.lng, cal2.x, cal2.y, cal2.lat, cal2.lng, nombreHuerta]
  );
  return { success: true };
}

// A partir de aquí, las 4 funciones del recorrido en sí (iniciar/agregar
// punto/terminar/consultar) son abiertas -- mismo nivel de confianza que
// submitReporte: basta con haber iniciado sesión en el celular, sin pedir
// ningún permiso de Panel. Cualquier operador con acceso a esa huerta para
// Reportar puede marcar su propio avance ahí.
// La versión vieja de la pantalla de Avance del celular hacía elegir
// "CUADRO 30 — CANALERA" (cuadro + actividad) en vez de solo la actividad
// ("CANALERA"). Un celular que abre la app SIN señal en la huerta carga la
// copia guardada (ver public/sw.js) y puede seguir mandando ese formato
// viejo -- y los recorridos ya guardados así salían como opciones aparte
// en el filtro "Actividad" del mapa del Panel (petición de Carlos,
// oct-2026). Esto deja siempre solo la actividad, al guardar y al leer.
function normalizarTrabajoAvance_(trabajo) {
  const t = (trabajo === null || trabajo === undefined) ? '' : trabajo.toString().trim();
  if (!t) return null;
  const m = t.match(/^CUADRO\s+.+?\s+[—–]\s+(.+)$/i); // solo guion largo, el que usaba la app vieja
  return (m ? m[1].trim() : t) || null;
}

// ¿El recorrido es de ESTA actividad? (oct-2026, Carlos: "me marca completa
// la canalera en el cuadro 05 cuando viendo en el avance de canalera no
// aparece completado ese cuadro"). Antes cualquier recorrido -- una PRIMERA
// RASTRA, un DESVARE -- sumaba pasadas a TODAS las actividades pendientes
// del cuadro por el que pasaba. Ahora un recorrido solo cuenta para la
// actividad que el operador eligió al iniciarlo (sin importar mayúsculas ni
// el "CUADRO X —" de la app vieja). Un recorrido sin actividad no cuenta
// para ninguna.
function mismoTrabajoAvance_(trabajoRecorrido, trabajoActividad) {
  const a = normalizarTrabajoAvance_(trabajoRecorrido);
  const b = normalizarTrabajoAvance_(trabajoActividad);
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

async function iniciarAvance(huerta, nombre, trabajo, porcentaje, codigoUnidad) {
  const nombreHuerta = (huerta || '').toString().trim();
  const nombrePersona = (nombre || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!nombrePersona) return { success: false, error: 'Falta indicar quién reporta.' };
  const porcentajeNum = (porcentaje === '' || porcentaje === undefined || porcentaje === null) ? null : Number(porcentaje);
  if (porcentajeNum !== null && (Number.isNaN(porcentajeNum) || porcentajeNum < 0 || porcentajeNum > 100)) {
    return { success: false, error: 'El porcentaje debe ser un número entre 0 y 100.' };
  }
  // codigoUnidad: con qué equipo (tractor) se hace este recorrido -- se usa
  // para saber si debe acreditarle avance a una actividad planificada con
  // un equipo específico (ver marcarCuadrosCompletadosPorPunto_). Queda
  // opcional a nivel servidor (el celular ya lo pide como obligatorio en
  // esta pantalla, pero una versión vieja de la app que no lo mande no debe
  // tronar).
  try {
    const trabajoNorm = normalizarTrabajoAvance_(trabajo);
    const unidad = (codigoUnidad || '').toString().trim() || null;
    // El celular reintenta solo si no le llegó la respuesta (señal débil).
    // Si el primer intento SÍ llegó y se guardó, no se crea un segundo
    // registro: se regresa el mismo avance abierto hace menos de 3 minutos
    // por la misma persona, con la misma actividad y equipo, y sin puntos.
    const [abiertos] = await pool.query(
      `SELECT a.id FROM avance_huerta a
        WHERE a.huerta = ? AND a.nombre = ? AND a.fecha_fin IS NULL
          AND a.trabajo <=> ? AND a.codigo_unidad <=> ?
          AND a.fecha_inicio >= NOW() - INTERVAL ${AVANCE_REINTENTO_MINUTOS} MINUTE
          AND NOT EXISTS (SELECT 1 FROM avance_huerta_puntos p WHERE p.avance_id = a.id)
        ORDER BY a.id DESC LIMIT 1`,
      [nombreHuerta, nombrePersona, trabajoNorm, unidad]
    );
    if (abiertos.length > 0) return { success: true, avanceId: abiertos[0].id, reutilizado: true };
    const [result] = await pool.query(
      'INSERT INTO avance_huerta (huerta, nombre, trabajo, porcentaje, fecha_inicio, codigo_unidad) VALUES (?, ?, ?, ?, NOW(), ?)',
      [nombreHuerta, nombrePersona, trabajoNorm, porcentajeNum, unidad]
    );
    avisos.avisarRecorrido_('inicio', result.insertId); // por fuera: no frena la respuesta
    return { success: true, avanceId: result.insertId };
  } catch (err) {
    console.error('[iniciarAvance] huerta=' + nombreHuerta + ' nombre=' + nombrePersona + ':', err.message);
    return { success: false, error: err.toString() };
  }
}
const AVANCE_REINTENTO_MINUTOS = 3;

// Se llama repetidamente (cada vez que el celular capta una posición
// nueva) mientras el registro esté abierto. Si el registro ya no existe o
// ya se cerró (alguien le dio "Terminar" desde otra pestaña, poco común
// pero posible), regresa success:false EN VEZ de lanzar error -- esto se
// llama en silencio desde un watchPosition en segundo plano, y no tiene
// sentido tronar ni mostrarle nada a media faena por esto.
async function agregarPuntoAvance(avanceId, lat, lng) {
  const id = Number(avanceId);
  if (!id || typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    return { success: false, error: 'Datos de ubicación inválidos.' };
  }
  const [rows] = await pool.query('SELECT huerta, fecha_fin, nombre, codigo_unidad, trabajo FROM avance_huerta WHERE id = ?', [id]);
  if (rows.length === 0 || rows[0].fecha_fin !== null) {
    return { success: false, error: 'Este registro de avance ya no está abierto.' };
  }
  await pool.query('INSERT INTO avance_huerta_puntos (avance_id, lat, lng, capturado_en) VALUES (?, ?, ?, NOW())', [id, lat, lng]);
  // Detección automática de cuadros completados (ver comentario junto a
  // marcarCuadrosCompletadosPorPunto_ más abajo) -- envuelta en try/catch
  // a propósito: si esto fallara por cualquier motivo, NUNCA debe tirar el
  // guardado del punto GPS en sí, que es lo importante de esta llamada.
  let actividadesCompletadas = [];
  try {
    actividadesCompletadas = await marcarCuadrosCompletadosPorPunto_(rows[0].huerta, id, lat, lng, rows[0].nombre, rows[0].codigo_unidad, Date.now(), rows[0].trabajo);
  } catch (err) {
    // Se deja constancia en el log del servidor (Render > Logs): si esto
    // falla, el avance de los cuadros deja de subir aunque el punto sí se
    // guarde -- p.ej. si faltó correr actualizar_estructura_nube.bat.
    console.error('[avance cuadros] No se pudo acreditar avance del punto (avance_id=' + id + '):', err.message);
    actividadesCompletadas = [];
  }
  return { success: true, actividadesCompletadas };
}

// ------------------------------------------------------------------
// Modo SIN SEÑAL (oct-2026, petición de Carlos: "que funcione completamente
// sin señal y cuando agarre datos se actualice"). El celular arma cada
// recorrido por su cuenta (idLocal) y guarda cada punto GPS con su hora y
// un número consecutivo (s). Cuando hay señal manda lo pendiente aquí, en
// tandas; lo puede mandar la página o el servicio nativo de Android (los
// dos a la vez sin problema): un candado por recorrido (GET_LOCK) y
// ultimo_seq evitan duplicados. Los puntos se guardan con la hora en que
// se tomaron (no la hora en que llegaron) y se les acredita el avance de
// cuadros igual que en vivo (marcarCuadrosCompletadosPorPunto_).
//   sesion = { idLocal, huerta, nombre, trabajo, porcentaje, codigoUnidad, fechaInicio (ms), fechaFin (ms|null) }
//   puntos = [{ s, lat, lng, t (ms) }]
// Abierta (sin clave), igual que iniciarAvance/agregarPuntoAvance.
const AVANCE_SYNC_MAX_PUNTOS = 2000;
function segundosDeMs_(ms) {
  const n = Number(ms);
  // Hora del celular razonable: de 2020 a mañana. Si no, se usa la del servidor.
  if (!Number.isFinite(n) || n < 1577836800000 || n > Date.now() + 86400000) return null;
  return n / 1000;
}
async function sincronizarAvance(sesion, puntos) {
  const s = sesion || {};
  const idLocal = (s.idLocal || '').toString().trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(idLocal)) return { success: false, error: 'Falta el identificador del recorrido.' };
  const huerta = (s.huerta || '').toString().trim();
  const nombre = (s.nombre || '').toString().trim();
  if (!huerta || !nombre) return { success: false, error: 'Falta la huerta o quién hizo el recorrido.' };
  const lista = Array.isArray(puntos) ? puntos : [];
  if (lista.length > AVANCE_SYNC_MAX_PUNTOS) return { success: false, error: 'Demasiados puntos en un solo envío.' };
  const porcentajeNum = (s.porcentaje === '' || s.porcentaje === undefined || s.porcentaje === null) ? null : Number(s.porcentaje);
  const porcentaje = (porcentajeNum !== null && Number.isFinite(porcentajeNum) && porcentajeNum >= 0 && porcentajeNum <= 100) ? porcentajeNum : null;
  const con = await pool.getConnection();
  const candado = 'avance_sync_' + idLocal;
  let conCandado = false;
  try {
    const [[lk]] = await con.query('SELECT GET_LOCK(?, 20) AS ok', [candado]);
    if (!lk || Number(lk.ok) !== 1) return { success: false, error: 'El recorrido se está guardando desde otro envío; se reintenta solo.' };
    conCandado = true;
    const leer = () => pool.query('SELECT id, huerta, nombre, codigo_unidad, trabajo, fecha_fin, ultimo_seq FROM avance_huerta WHERE id_local = ?', [idLocal]);
    let avisoInicio = false;
    let avisoFin = false;
    let [filas] = await leer();
    if (filas.length === 0) {
      await pool.query(
        'INSERT INTO avance_huerta (huerta, nombre, trabajo, porcentaje, fecha_inicio, codigo_unidad, id_local, ultimo_seq) VALUES (?, ?, ?, ?, COALESCE(FROM_UNIXTIME(?), NOW()), ?, ?, 0)',
        [huerta, nombre, normalizarTrabajoAvance_(s.trabajo), porcentaje, segundosDeMs_(s.fechaInicio), (s.codigoUnidad || '').toString().trim() || null, idLocal]
      );
      [filas] = await leer();
      avisoInicio = true;
    }
    const av = filas[0];
    let ultimo = Number(av.ultimo_seq) || 0;
    const completadas = [];
    const ordenados = lista.slice().sort((a, b) => Number(a && a.s) - Number(b && b.s));
    for (const p of ordenados) {
      const seq = Number(p && p.s);
      if (!Number.isInteger(seq) || seq <= ultimo) continue; // ya se había guardado
      const lat = Number(p.lat);
      const lng = Number(p.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        await pool.query(
          'INSERT INTO avance_huerta_puntos (avance_id, lat, lng, capturado_en) VALUES (?, ?, ?, COALESCE(FROM_UNIXTIME(?), NOW()))',
          [av.id, lat, lng, segundosDeMs_(p.t)]
        );
        try {
          const tSeg = segundosDeMs_(p.t);
          const nuevas = await marcarCuadrosCompletadosPorPunto_(av.huerta, av.id, lat, lng, av.nombre, av.codigo_unidad, tSeg === null ? Date.now() : tSeg * 1000, av.trabajo);
          completadas.push(...nuevas);
        } catch (err) {
          console.error('[sincronizarAvance] No se pudo acreditar avance (avance_id=' + av.id + '):', err.message);
        }
      }
      ultimo = seq;
      await pool.query('UPDATE avance_huerta SET ultimo_seq = ? WHERE id = ?', [ultimo, av.id]);
    }
    if (porcentaje !== null) await pool.query('UPDATE avance_huerta SET porcentaje = ? WHERE id = ?', [porcentaje, av.id]);
    let terminado = av.fecha_fin !== null;
    if (s.fechaFin && !terminado) {
      const [upd] = await pool.query('UPDATE avance_huerta SET fecha_fin = COALESCE(FROM_UNIXTIME(?), NOW()) WHERE id = ? AND fecha_fin IS NULL', [segundosDeMs_(s.fechaFin), av.id]);
      terminado = true;
      avisoFin = !!(upd && upd.affectedRows);
    }
    // Avisos (Telegram / notificación del Panel): por fuera, en orden, sin frenar el envío.
    if (avisoInicio || avisoFin) {
      avisos.avisarRecorrido_([avisoInicio && 'inicio', avisoFin && 'fin'].filter(Boolean), av.id);
    }
    return { success: true, avanceId: av.id, ultimoSeq: ultimo, terminado, actividadesCompletadas: completadas };
  } catch (err) {
    console.error('[sincronizarAvance] idLocal=' + idLocal + ':', err.message);
    return { success: false, error: err.toString() };
  } finally {
    if (conCandado) { try { await con.query('SELECT RELEASE_LOCK(?)', [candado]); } catch (e) { /* se libera solo al cerrar */ } }
    con.release();
  }
}

async function terminarAvance(avanceId) {
  const id = Number(avanceId);
  if (!id) return { success: false, error: 'Falta indicar qué registro terminar.' };
  const [upd] = await pool.query('UPDATE avance_huerta SET fecha_fin = NOW() WHERE id = ? AND fecha_fin IS NULL', [id]);
  if (upd && upd.affectedRows) avisos.avisarRecorrido_('fin', id); // solo la primera vez que se cierra
  return { success: true };
}

// El celular la llama al entrar a "Avance Huerta" (ver avanceReanudarSiHayAbierto_
// en Index.html) para saber si ESE operador ya tiene un registro abierto
// para esa huerta -- por ejemplo porque el celular bloqueó la pantalla por
// inactividad, o Android/iOS mató la página a medio registrar -- y así
// retomarlo en el mismo avanceId en vez de dejarlo huérfano (sin
// fecha_fin, acumulando para siempre sin que nadie lo note) o arriesgarse
// a que el operador inicie uno nuevo encimado sin darse cuenta. Abierta
// (mismo criterio que el resto del recorrido en sí).
async function getAvanceAbierto(huerta, nombre) {
  const nombreHuerta = (huerta || '').toString().trim();
  const nombrePersona = (nombre || '').toString().trim();
  if (!nombreHuerta || !nombrePersona) return { existe: false };
  const [sesiones] = await pool.query(
    `SELECT id, trabajo, porcentaje, fecha_inicio FROM avance_huerta
     WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) AND LOWER(TRIM(nombre)) = LOWER(TRIM(?)) AND fecha_fin IS NULL
     ORDER BY fecha_inicio DESC LIMIT 1`,
    [nombreHuerta, nombrePersona]
  );
  if (sesiones.length === 0) return { existe: false };
  const sesion = sesiones[0];
  const [puntos] = await pool.query(
    'SELECT lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id = ? ORDER BY capturado_en, id',
    [sesion.id]
  );
  return {
    existe: true,
    avanceId: sesion.id,
    trabajo: normalizarTrabajoAvance_(sesion.trabajo),
    porcentaje: sesion.porcentaje !== null ? Number(sesion.porcentaje) : null,
    fechaInicio: sesion.fecha_inicio,
    puntos: filtrarSaltosGps_(puntos.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng), t: new Date(p.capturado_en).getTime() })))
      .map((p) => ({ lat: p.lat, lng: p.lng })),
  };
}

// Todo el histórico de una huerta, agrupado por registro (cada registro es
// un trazo independiente -- nunca se conecta con una línea el final de un
// registro con el inicio de otro, aunque hayan sido el mismo día). Sin
// límite/paginación a propósito: es la cantidad de puntos de GPS de una
// sola huerta, que para el uso real de este sistema se mantiene chica.
async function getAvanceHuerta(huerta) {
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return [];
  const [sesiones] = await pool.query(
    'SELECT id, nombre, trabajo, porcentaje, fecha_inicio, fecha_fin, codigo_unidad FROM avance_huerta WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) ORDER BY fecha_inicio',
    [nombreHuerta]
  );
  if (sesiones.length === 0) return [];
  const ids = sesiones.map((s) => s.id);
  const [puntos] = await pool.query(
    'SELECT avance_id, lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id IN (?) ORDER BY capturado_en',
    [ids]
  );
  const puntosPorSesion = {};
  puntos.forEach((p) => {
    if (!puntosPorSesion[p.avance_id]) puntosPorSesion[p.avance_id] = [];
    puntosPorSesion[p.avance_id].push({ lat: Number(p.lat), lng: Number(p.lng), t: new Date(p.capturado_en).getTime() });
  });
  // ultimoPuntoEn: hora del último punto bueno de cada recorrido -- el Panel
  // lo usa para el ícono del tractor ("en curso" vs. "sin datos desde...").
  const ultimoPuntoPorSesion = {};
  Object.keys(puntosPorSesion).forEach((k) => {
    const limpios = filtrarSaltosGps_(puntosPorSesion[k]);
    if (limpios.length) ultimoPuntoPorSesion[k] = new Date(limpios[limpios.length - 1].t);
    puntosPorSesion[k] = limpios.map((p) => ({ lat: p.lat, lng: p.lng }));
  });
  // codigoUnidad/equipoUnidad: petición de Carlos -- quiere saber con QUÉ
  // equipo (tractor) se hizo cada recorrido cuando hay varios en la misma
  // huerta, para distinguirlos en el mapa de "Avance Huerta". Mismo join
  // con maquinaria que ya usa getRecorridosPorFecha.
  const codigos = Array.from(new Set(sesiones.map((s) => s.codigo_unidad).filter(Boolean)));
  let equiposPorCodigo = {};
  if (codigos.length > 0) {
    const [maquinas] = await pool.query('SELECT codigo_unidad, unidad FROM maquinaria WHERE codigo_unidad IN (?)', [codigos]);
    maquinas.forEach((m) => { equiposPorCodigo[m.codigo_unidad] = m.unidad; });
  }
  return sesiones.map((s) => ({
    avanceId: s.id,
    nombre: s.nombre,
    trabajo: normalizarTrabajoAvance_(s.trabajo),
    porcentaje: s.porcentaje !== null ? Number(s.porcentaje) : null,
    fechaInicio: s.fecha_inicio,
    fechaFin: s.fecha_fin,
    codigoUnidad: s.codigo_unidad || null,
    equipoUnidad: s.codigo_unidad ? (equiposPorCodigo[s.codigo_unidad] || null) : null,
    puntos: puntosPorSesion[s.id] || [],
    ultimoPuntoEn: ultimoPuntoPorSesion[s.id] || null,
  }));
}

// Recorridos de UN día específico, con el detalle de tiempo de cada punto
// -- a diferencia de getAvanceHuerta (todo el histórico, sin horas, para
// el mapa-foto de "avance acumulado"), esto es para la nueva pantalla de
// "Ver recorrido": Carlos elige una fecha, ve la lista de quién trabajó
// ese día (para escoger a cuáles ver, puede elegir varios a la vez) y
// arrastra una barra de tiempo que va revelando el trazo de cada uno
// hasta esa hora -- por eso cada punto va con su capturado_en real, y no
// solo lat/lng como en getAvanceHuerta. Pide permiso de Panel porque,
// a diferencia de getAvanceHuerta (de la vista de solo-lectura que ya
// existía), esto es una pantalla nueva.
async function getRecorridosPorFecha(code, nombreUsuario, huerta, fecha) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const nombreHuerta = (huerta || '').toString().trim();
  const fechaTexto = (fecha || '').toString().trim(); // 'YYYY-MM-DD'
  if (!nombreHuerta || !fechaTexto) return [];
  const [sesiones] = await pool.query(
    `SELECT id, nombre, trabajo, codigo_unidad, fecha_inicio, fecha_fin FROM avance_huerta
     WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) AND DATE(fecha_inicio) = ?
     ORDER BY fecha_inicio`,
    [nombreHuerta, fechaTexto]
  );
  if (sesiones.length === 0) return [];
  const ids = sesiones.map((s) => s.id);
  const [puntos] = await pool.query(
    'SELECT avance_id, lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id IN (?) ORDER BY avance_id, capturado_en, id',
    [ids]
  );
  const codigos = Array.from(new Set(sesiones.map((s) => s.codigo_unidad).filter(Boolean)));
  let equiposPorCodigo = {};
  if (codigos.length > 0) {
    const [maquinas] = await pool.query('SELECT codigo_unidad, unidad FROM maquinaria WHERE codigo_unidad IN (?)', [codigos]);
    maquinas.forEach((m) => { equiposPorCodigo[m.codigo_unidad] = m.unidad; });
  }
  const puntosPorSesion = {};
  puntos.forEach((p) => {
    if (!puntosPorSesion[p.avance_id]) puntosPorSesion[p.avance_id] = [];
    puntosPorSesion[p.avance_id].push({ lat: Number(p.lat), lng: Number(p.lng), capturadoEn: p.capturado_en });
  });
  Object.keys(puntosPorSesion).forEach((k) => { puntosPorSesion[k] = filtrarSaltosGps_(puntosPorSesion[k]); });
  return sesiones.map((s) => ({
    avanceId: s.id,
    nombre: s.nombre,
    trabajo: normalizarTrabajoAvance_(s.trabajo),
    codigoUnidad: s.codigo_unidad,
    equipoUnidad: s.codigo_unidad ? (equiposPorCodigo[s.codigo_unidad] || s.codigo_unidad) : null,
    fechaInicio: s.fecha_inicio,
    fechaFin: s.fecha_fin,
    puntos: puntosPorSesion[s.id] || [],
  }));
}

// ------------------------------------------------------------
// Avance por RANGO de fechas y horas + RALENTÍ (petición de Carlos,
// oct-2026): "si estoy viendo hoy a las 5 pm, quiero ver cuánto avanzó de
// las 7 am a las 12 pm", también para varios días seguidos, y saber
// cuánto tiempo estuvo el tractor detenido (ralentí = prendido pero sin
// avanzar; para nosotros: el tractor no avanza).
//
// El celular solo guarda un punto cuando el tractor se movió >= 3 m, así
// que estando parado no llegan puntos (o llegan unos pocos por el
// "bailoteo" del GPS). Una PARADA es cuando el tractor se queda dentro de
// RALENTI_RADIO_METROS de un punto durante al menos los minutos que elija
// Carlos (editable en el Panel); dura desde ese punto hasta el primer
// punto que ya salió del radio (o hasta que se terminó el recorrido). No
// se sabe si el motor estaba prendido: es "no avanzó con el recorrido
// abierto". Un hueco largo SIN quedarse en el mismo lugar (se movió pero no
// llegaron puntos, p.ej. sin señal) no es ralentí: se cuenta aparte como
// "sin señal".
//
// ventanas: [[inicioMs, finMs], ...] en milisegundos absolutos -- el Panel
// las arma con la hora LOCAL de Carlos (p.ej. 7:00-12:00 de cada día del
// rango), así no importa en qué zona horaria corra el servidor.
const RALENTI_RADIO_METROS = 25;
const RALENTI_VELOCIDAD_MAX = 0.3; // m/s -- por debajo de esto, entre 2 puntos, "no avanzó"
const RALENTI_MINUTOS_DEFAULT = 2;
const HUECO_SIN_SENAL_MS = 10 * 60 * 1000; // un hueco > 10 min moviéndose = sin señal, no "en movimiento"
// Oct-2026 (Carlos vio 3 h 22 min de ralentí con un celular que dejó de
// mandar puntos a las 7:55): la app nueva manda un "latido" cada 5 min
// aunque el tractor esté parado, así que un hueco de más de 20 min SIN
// NINGÚN punto ya no se toma como ralentí sino como "sin datos" (columna
// Sin señal), aunque el tractor aparezca en el mismo lugar. Aplica también
// al final de un recorrido abierto (o cerrado) sin puntos recientes.
const HUECO_SIN_DATOS_MS = 20 * 60 * 1000;

function validarVentanasRango_(ventanas) {
  if (!Array.isArray(ventanas) || ventanas.length === 0) return null;
  if (ventanas.length > 62) return null;
  const limpias = [];
  for (const v of ventanas) {
    if (!Array.isArray(v) || v.length !== 2) return null;
    const a = Number(v[0]);
    const b = Number(v[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > 25 * 3600 * 1000) return null;
    limpias.push([a, b]);
  }
  limpias.sort((x, y) => x[0] - y[0]);
  if (limpias[limpias.length - 1][1] - limpias[0][0] > 63 * 24 * 3600 * 1000) return null;
  return limpias;
}

function minutosRalentiValidos_(m) {
  const n = Number(m);
  if (!Number.isFinite(n) || n <= 0) return RALENTI_MINUTOS_DEFAULT;
  return Math.min(240, Math.max(0.5, n));
}

// Cálculo puro (sin base de datos), para poder probarlo aparte.
// sesiones: [{avanceId, nombre, trabajo, codigoUnidad, equipoUnidad,
//             fechaInicio, fechaFin, puntos:[{lat, lng, t (ms)}]}]
// cuadros: [{id, nombre, poligono, surcos}]
// ahoraMs: para un recorrido todavía abierto, hasta cuándo puede durar
// una parada al final.
function calcularResumenRango_(sesiones, cuadros, ventanas, minutosRalenti, ahoraMs) {
  const umbralMs = minutosRalentiValidos_(minutosRalenti) * 60 * 1000;
  const grupos = {};
  const orden = [];
  const sesionesSalida = [];
  const cuadrosValidos = (cuadros || []).map((c) => ({ ...c, poligono: parsearPoligono_(c.poligono) }))
    .filter((c) => c.poligono.length >= 3);

  for (const ses of sesiones || []) {
    // Por equipo; si el recorrido no tiene equipo asignado, por operador
    // (así se acumula entre varios recorridos/días de la misma persona).
    const clave = ses.codigoUnidad ? ('equipo:' + ses.codigoUnidad)
      : (ses.nombre ? ('operador:' + ses.nombre) : ('sesion:' + ses.avanceId));
    if (!grupos[clave]) {
      grupos[clave] = {
        clave, codigoUnidad: ses.codigoUnidad || null, equipoUnidad: ses.equipoUnidad || null,
        nombres: [], trabajos: [], avanceIds: [], metros: 0, movimientoMs: 0, ralentiMs: 0, sinSenalMs: 0,
        paradas: [], pasadasPorCuadro: {},
      };
      orden.push(clave);
    }
    const g = grupos[clave];
    if (ses.nombre && !g.nombres.includes(ses.nombre)) g.nombres.push(ses.nombre);
    if (ses.trabajo && !g.trabajos.includes(ses.trabajo)) g.trabajos.push(ses.trabajo);
    g.avanceIds.push(ses.avanceId);
    const todos = filtrarSaltosGps_((ses.puntos || []).filter((p) => Number.isFinite(p.t)).sort((a, b) => a.t - b.t));
    const finSesionMs = ses.fechaFin ? new Date(ses.fechaFin).getTime() : ahoraMs;
    const puntosSalida = [];

    for (const [va, vb] of ventanas) {
      const pts = todos.filter((p) => p.t >= va && p.t <= vb);
      if (pts.length === 0) continue;
      pts.forEach((p) => puntosSalida.push(p));
      // Distancia y pasadas: en tramos de >= 15 m (igual que el avance de
      // los cuadros), para que el bailoteo del GPS no infle los km.
      for (const [pa, pb] of tramosDeRecorrido_(pts)) {
        g.metros += distanciaMetros_(pa, pb);
        for (const c of cuadrosValidos) {
          const tr = avanceDeTramo_(pa, pb, c.poligono, c.direccion_surcos);
          if (tr.pasadas > 0) g.pasadasPorCuadro[c.id] = (g.pasadasPorCuadro[c.id] || 0) + tr.pasadas;
        }
      }
      // Paradas (ralentí). Cada par de puntos seguidos se clasifica:
      // - "parado": se desplazó <= RALENTI_RADIO_METROS a menos de
      //   RALENTI_VELOCIDAD_MAX (el GPS "bailando" con el tractor quieto
      //   manda puntos a pocos metros, minutos de diferencia);
      // - "sin señal": hueco > 10 min y SÍ apareció en otro lado;
      // - "en movimiento": todo lo demás.
      // Una racha de pares "parado" seguidos (sin alejarse más de
      // RALENTI_RADIO_METROS de donde empezó) que dura al menos el mínimo de
      // minutos elegido es UNA parada; las más cortas (vueltas, maniobras)
      // cuentan como movimiento. Si el recorrido se cerró (o sigue abierto)
      // con el tractor quieto en su último punto, ese tiempo final también
      // cuenta.
      const finVentanaSesion = Math.min(vb, Number.isFinite(finSesionMs) ? finSesionMs : vb);
      const serie = pts.slice();
      const ultimo = serie[serie.length - 1];
      if (finVentanaSesion > ultimo.t) serie.push({ lat: ultimo.lat, lng: ultimo.lng, t: finVentanaSesion, virtual: true });
      let racha = null; // {inicioIdx, finIdx}
      const cerrarRacha = () => {
        if (!racha) return;
        const a = serie[racha.inicioIdx];
        const b = serie[racha.finIdx];
        const dur = b.t - a.t;
        if (dur >= umbralMs) {
          g.paradas.push({ lat: a.lat, lng: a.lng, inicio: a.t, fin: b.t, minutos: Math.round((dur / 60000) * 10) / 10 });
          g.ralentiMs += dur;
        } else {
          g.movimientoMs += dur;
        }
        racha = null;
      };
      for (let k = 1; k < serie.length; k++) {
        const a = serie[k - 1];
        const b = serie[k];
        const dt = b.t - a.t;
        if (dt <= 0) continue;
        if (dt > HUECO_SIN_DATOS_MS) {
          cerrarRacha();
          g.sinSenalMs += dt;
          continue;
        }
        const d = distanciaMetros_(a, b);
        const parado = d <= RALENTI_RADIO_METROS && d / (dt / 1000) < RALENTI_VELOCIDAD_MAX
          && (!racha || distanciaMetros_(serie[racha.inicioIdx], b) <= RALENTI_RADIO_METROS);
        if (parado) {
          if (!racha) racha = { inicioIdx: k - 1, finIdx: k };
          else racha.finIdx = k;
          continue;
        }
        cerrarRacha();
        if (b.virtual) continue;
        if (dt > HUECO_SIN_SENAL_MS) g.sinSenalMs += dt;
        else g.movimientoMs += dt;
      }
      cerrarRacha();
    }
    sesionesSalida.push({ ...ses, puntos: puntosSalida.map((p) => ({ lat: p.lat, lng: p.lng, capturadoEn: new Date(p.t) })) });
  }

  const nombreCuadro = {};
  const surcosCuadro = {};
  cuadrosValidos.forEach((c) => { nombreCuadro[c.id] = c.nombre; surcosCuadro[c.id] = c.surcos; });
  const resultadoGrupos = orden.map((clave) => {
    const g = grupos[clave];
    const cuadrosLista = Object.keys(g.pasadasPorCuadro).map((id) => {
      const pasadas = g.pasadasPorCuadro[id];
      const surcos = surcosCuadro[id] === null || surcosCuadro[id] === undefined ? null : Number(surcosCuadro[id]);
      return {
        cuadroId: Number(id), cuadro: nombreCuadro[id], surcos,
        pasadas: Math.round(pasadas * 100) / 100,
        porcentaje: surcos ? Math.round(Math.min(100, (pasadas / surcos) * 100) * 100) / 100 : null,
      };
    }).filter((c) => c.pasadas >= 0.01)
      .sort((a, b) => String(a.cuadro).localeCompare(String(b.cuadro), 'es', { numeric: true }));
    return {
      clave: g.clave, codigoUnidad: g.codigoUnidad, equipoUnidad: g.equipoUnidad,
      nombres: g.nombres, trabajos: g.trabajos, avanceIds: g.avanceIds,
      km: Math.round((g.metros / 1000) * 100) / 100,
      minutosMovimiento: Math.round(g.movimientoMs / 60000),
      minutosRalenti: Math.round(g.ralentiMs / 60000),
      minutosSinSenal: Math.round(g.sinSenalMs / 60000),
      paradas: g.paradas.sort((a, b) => a.inicio - b.inicio),
      cuadros: cuadrosLista,
    };
  });
  return { grupos: resultadoGrupos, sesiones: sesionesSalida, minutosRalenti: minutosRalentiValidos_(minutosRalenti) };
}

// Acción del Panel. filtros (opcional): {operador, trabajo} -- los mismos
// filtros "Operador"/"Actividad" del mapa de Avance de huerta.
async function getAvancePorRango(code, nombreUsuario, huerta, ventanas, minutosRalenti, filtros) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  const vs = validarVentanasRango_(ventanas);
  if (!vs) return { success: false, error: 'El rango de fechas/horas no es válido (máximo 62 días, y la hora "hasta" debe ser después de la hora "desde").' };
  const desde = new Date(vs[0][0]);
  const hasta = new Date(vs[vs.length - 1][1]);
  const [sesiones] = await pool.query(
    `SELECT id, nombre, trabajo, codigo_unidad, fecha_inicio, fecha_fin FROM avance_huerta
     WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) AND fecha_inicio <= ? AND (fecha_fin IS NULL OR fecha_fin >= ?)
     ORDER BY fecha_inicio, id`,
    [nombreHuerta, hasta, desde]
  );
  const f = filtros || {};
  const operador = (f.operador || '').toString().trim();
  const trabajo = normalizarTrabajoAvance_(f.trabajo);
  const equipo = (f.equipo || '').toString().trim(); // codigo_unidad (filtro "Tractor" del Panel)
  const elegidas = sesiones.filter((x) => (!operador || x.nombre === operador)
    && (!trabajo || normalizarTrabajoAvance_(x.trabajo) === trabajo)
    && (!equipo || x.codigo_unidad === equipo));
  const [cuadros] = await pool.query(
    'SELECT id, nombre, poligono, surcos, direccion_surcos FROM huerta_cuadros WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?))',
    [nombreHuerta]
  );
  if (elegidas.length === 0) return { success: true, grupos: [], sesiones: [], minutosRalenti: minutosRalentiValidos_(minutosRalenti) };
  const ids = elegidas.map((x) => x.id);
  const [puntos] = await pool.query(
    'SELECT avance_id, lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id IN (?) AND capturado_en BETWEEN ? AND ? ORDER BY avance_id, capturado_en, id',
    [ids, desde, hasta]
  );
  const codigos = Array.from(new Set(elegidas.map((x) => x.codigo_unidad).filter(Boolean)));
  const equipos = {};
  if (codigos.length) {
    const [maq] = await pool.query('SELECT codigo_unidad, unidad FROM maquinaria WHERE codigo_unidad IN (?)', [codigos]);
    maq.forEach((m) => { equipos[m.codigo_unidad] = m.unidad; });
  }
  const porSesion = {};
  puntos.forEach((p) => {
    if (!porSesion[p.avance_id]) porSesion[p.avance_id] = [];
    porSesion[p.avance_id].push({ lat: Number(p.lat), lng: Number(p.lng), t: new Date(p.capturado_en).getTime() });
  });
  const datos = elegidas.map((x) => ({
    avanceId: x.id, nombre: x.nombre, trabajo: normalizarTrabajoAvance_(x.trabajo),
    codigoUnidad: x.codigo_unidad, equipoUnidad: x.codigo_unidad ? (equipos[x.codigo_unidad] || x.codigo_unidad) : null,
    fechaInicio: x.fecha_inicio, fechaFin: x.fecha_fin, puntos: porSesion[x.id] || [],
  })).filter((x) => x.puntos.length > 0);
  const r = calcularResumenRango_(datos, cuadros, vs, minutosRalenti, Date.now());
  return { success: true, ...r };
}

// Borra TODO el historial de avance (avance_huerta + sus puntos de GPS) de
// UNA huerta -- petición de Carlos: algunos recorridos viejos quedaron con
// puntos de GPS muy alejados del mapa real (un brinco del GPS, una prueba,
// o un recorrido hecho antes de calibrar bien), y al dibujarse se ven como
// líneas larguísimas cruzando toda la foto. En vez de poder borrar
// recorrido por recorrido (no hay esa pantalla todavía), esto limpia de un
// jalón para empezar de cero. NO toca cuadros ni actividades (huerta_cuadros/
// huerta_actividades) -- solo el historial de recorridos en sí.
async function eliminarHistoricoAvanceHuerta(code, nombreUsuario, huerta) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  await pool.query(
    'DELETE FROM avance_huerta_puntos WHERE avance_id IN (SELECT id FROM avance_huerta WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)))',
    [nombreHuerta]
  );
  const [result] = await pool.query('DELETE FROM avance_huerta WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?))', [nombreHuerta]);
  return { success: true, borrados: result.affectedRows };
}

// ------------------------------------------------------------
// Cuadros (lotes numerados) y actividades planeadas por cuadro — ver
// comentario en db/schema.sql (huerta_cuadros/huerta_actividades) para el
// diseño completo. Resumen: desde el Panel, Carlos dibuja el contorno de
// cada cuadro sobre un mapa de Google real (satelital), no sobre la foto
// subida -- queda guardado como un polígono en coordenadas GPS reales. Le
// asigna actividades ("trabajo") a cada cuadro. Cada actividad se marca
// sola como completada en cuanto el recorrido GPS del operador (el mismo
// de avance_huerta_puntos, sin cambiar nada de cómo se captura) ENTRA al
// polígono de ese cuadro -- sin que el operador toque nada. También se
// revisa el histórico ya guardado al crear la actividad, por si el
// operador ya había pasado por ahí antes.
//
// Como el polígono ya viene en GPS real (directo de Google Maps), la
// detección NO necesita la calibración de la foto para nada -- compara la
// posición del operador contra el polígono directamente. La calibración
// de la foto (mapa_cal1_*/mapa_cal2_*) solo se sigue usando para DIBUJAR
// el contorno del cuadro ENCIMA de la foto (proyectando cada vértice del
// polígono a un pixel con gpsAPosicionEnMapa_) -- eso lo hace el cliente
// (Panel.html/Index.html), no el servidor.
const CUADRO_TOLERANCIA_BORDE_METROS = 15; // margen por la imprecisión típica del GPS de un celular
// Margen al comparar avance_metros contra lo esperado para dar por
// completada una actividad por surcos -- sin esto, 2 cantidades calculadas
// por separado (una ya redondeada a centímetros en la base de datos, la
// otra recalculada al vuelo con trigonometría) que en teoría deberían
// coincidir exactamente al llegar al 100% pueden quedar una fracción de
// milímetro por debajo solo por redondeo, y la actividad nunca se
// terminaría de completar sola.
const SURCOS_TOLERANCIA_METROS = 0.1;

function aMetrosLocal_(origen, p) {
  const metrosPorGradoLat = 111320;
  const metrosPorGradoLng = 111320 * Math.cos((origen.lat * Math.PI) / 180);
  return { x: (p.lng - origen.lng) * metrosPorGradoLng, y: (p.lat - origen.lat) * metrosPorGradoLat };
}

// Ray casting clásico (par/impar de cruces) -- funciona para cualquier
// polígono simple, incluyendo formas no convexas (como una "L").
function puntoDentroDePoligono_(punto, poligono) {
  if (!poligono || poligono.length < 3) return false;
  const origen = poligono[0];
  const p = aMetrosLocal_(origen, punto);
  const verts = poligono.map((v) => aMetrosLocal_(origen, v));
  let dentro = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const vi = verts[i];
    const vj = verts[j];
    const cruza = (vi.y > p.y) !== (vj.y > p.y)
      && p.x < ((vj.x - vi.x) * (p.y - vi.y)) / (vj.y - vi.y) + vi.x;
    if (cruza) dentro = !dentro;
  }
  return dentro;
}

function distanciaPuntoASegmentoMetros_(punto, a, b) {
  const origen = a;
  const p = aMetrosLocal_(origen, punto);
  const A = { x: 0, y: 0 };
  const B = aMetrosLocal_(origen, b);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const largo2 = dx * dx + dy * dy;
  let t = largo2 < 1e-9 ? 0 : ((p.x - A.x) * dx + (p.y - A.y) * dy) / largo2;
  t = Math.max(0, Math.min(1, t));
  const cx = A.x + t * dx;
  const cy = A.y + t * dy;
  return Math.sqrt((p.x - cx) * (p.x - cx) + (p.y - cy) * (p.y - cy));
}

function distanciaPuntoAPoligonoMetros_(punto, poligono) {
  let min = Infinity;
  for (let i = 0, j = poligono.length - 1; i < poligono.length; j = i++) {
    const d = distanciaPuntoASegmentoMetros_(punto, poligono[j], poligono[i]);
    if (d < min) min = d;
  }
  return min;
}

// "Cubre" el cuadro si el punto cae dentro del polígono, o está a menos de
// CUADRO_TOLERANCIA_BORDE_METROS de su borde.
function cubreCuadro_(punto, poligono) {
  if (puntoDentroDePoligono_(punto, poligono)) return true;
  return distanciaPuntoAPoligonoMetros_(punto, poligono) <= CUADRO_TOLERANCIA_BORDE_METROS;
}

// Margen CHICO, solo para ACREDITAR metros de avance (ver
// dentroParaAvance_). Petición de Carlos (oct-2026): con el margen grande
// de CUADRO_TOLERANCIA_BORDE_METROS (15 m), ir circulando por el CAMINO
// que corre junto a un cuadro (o entre 2 cuadros) contaba como si se
// hubiera trabajado dentro -- y a veces para los 2 cuadros a la vez -- y
// cuadros que solo se habían cruzado por una orilla aparecían
// "Completado". Ahora solo cuenta lo que queda DENTRO del contorno
// dibujado (ver avanceDeTramo_), con un margen de 1.5 m solo para un
// recorrido que va pegado por fuera de la orilla. Se probó con 3 m, pero
// con el error normal del GPS (±2.5 m) ir por un camino a 4 m de la orilla
// todavía sumaba ~1/3 de pasada; con 1.5 m ya no suma nada.
const CUADRO_TOLERANCIA_AVANCE_METROS = 1.5;

function dentroParaAvance_(punto, poligono) {
  if (puntoDentroDePoligono_(punto, poligono)) return true;
  return distanciaPuntoAPoligonoMetros_(punto, poligono) <= CUADRO_TOLERANCIA_AVANCE_METROS;
}

// Distancia GPS real (en metros) entre 2 puntos cualesquiera -- a
// diferencia de distanciaPuntoASegmentoMetros_ (que mide contra un
// SEGMENTO, para la tolerancia de borde), esta es la línea recta entre 2
// puntos sueltos, usada para medir cuánto avanzó el operador de un punto
// de su recorrido al siguiente.
function distanciaMetros_(a, b) {
  const p = aMetrosLocal_(a, b);
  return Math.sqrt(p.x * p.x + p.y * p.y);
}

// ------------------------------------------------------------
// Avance por PASADAS (oct-2026) -- petición de Carlos: en el CUADRO 22
// (33 surcos) llevaba 4 atravesadas y el Panel decía 100%; lo correcto es
// 4 / 33 = 12.12%. Antes el largo de "un surco" se ESTIMABA con el lado
// más largo del polígono, pero en muchos cuadros los surcos corren a lo
// ANCHO (por el lado corto), y además metros sueltos no dicen cuántas
// atravesadas son. Ahora cada tramo del recorrido se convierte
// directamente en "fracción de pasada":
//
//    pasada del tramo = metros del tramo DENTRO del cuadro
//                       / largo del cuadro, de orilla a orilla, en la
//                         MISMA dirección en que va el tractor
//
// Así una atravesada completa vale 1 sin importar hacia dónde corran los
// surcos ni si el cuadro es un trapecio (se mide la cuerda justo por donde
// pasa), media atravesada vale 0.5, y un tramo de lado (vueltas en la
// cabecera, el GPS "bailando" con el tractor parado) casi no suma, porque
// a lo ancho el cuadro es mucho más largo. El tramo se RECORTA contra el
// contorno: entrar o salir del cuadro cuenta solo la parte de adentro (no
// se pierde el pedazo entre el último punto de afuera y el primero de
// adentro), y lo que va por el camino de afuera no cuenta. Si los 2
// puntos están dentro del margen de error del GPS
// (CUADRO_TOLERANCIA_AVANCE_METROS), el tramo cuenta completo.
function puntoDentroLocal_(p, verts) {
  let dentro = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const vi = verts[i];
    const vj = verts[j];
    const cruza = (vi.y > p.y) !== (vj.y > p.y)
      && p.x < ((vj.x - vi.x) * (p.y - vi.y)) / (vj.y - vi.y) + vi.x;
    if (cruza) dentro = !dentro;
  }
  return dentro;
}

// ------------------------------------------------------------
// DIRECCIÓN de los surcos (petición de Carlos, oct-2026): "hay que
// habilitar la dirección para la que van los surcos y hacia esa dirección
// tiene que ir el avance del tractor". Carlos traza en el Panel una línea
// sobre una hilera del cuadro; se guarda como RUMBO (grados desde el
// norte, en el sentido del reloj, 0 a 180 -- un surco no tiene "ida" ni
// "vuelta": 10° y 190° son la misma dirección). Si el cuadro tiene
// dirección, un tramo del recorrido SOLO cuenta como avance si va a lo
// largo de los surcos, con hasta SURCOS_TOLERANCIA_GRADOS de desviación
// (en cualquiera de los 2 sentidos); cruces de lado, diagonales y vueltas
// en la cabecera ya no suman. Con tramos de 15 m (ver
// AVANCE_TRAMO_MINIMO_METROS), 20° no pierde avance real ni con ±3 m de
// error del GPS (probado en tests/unitarias/test_direccion_surcos.js). Sin
// dirección capturada, el cuadro sigue como antes.
const SURCOS_TOLERANCIA_GRADOS = 20;

// Rumbo de a hacia b, normalizado a [0, 180).
function rumboTramo_(a, b) {
  const p = aMetrosLocal_(a, b); // x = este, y = norte
  if (Math.abs(p.x) < 1e-9 && Math.abs(p.y) < 1e-9) return null;
  const grados = (Math.atan2(p.x, p.y) * 180) / Math.PI; // 0 = norte, 90 = este
  return ((grados % 180) + 180) % 180;
}

// Diferencia entre 2 rumbos de surco, de 0 a 90 grados.
function diferenciaRumbos_(r1, r2) {
  const d = Math.abs(Number(r1) - Number(r2)) % 180;
  return Math.min(d, 180 - d);
}

function direccionValida_(d) {
  if (d === null || d === undefined || d === '') return null;
  const n = Number(d);
  return Number.isFinite(n) ? ((n % 180) + 180) % 180 : null;
}

// Regresa { metros, pasadas } de UN tramo (de a a b) respecto a un cuadro.
// direccionSurcos (opcional): rumbo de los surcos de ese cuadro; si el
// tramo no va a lo largo de ellos, no cuenta como avance.
function avanceDeTramo_(a, b, poligono, direccionSurcos) {
  const cero = { metros: 0, pasadas: 0 };
  if (!a || !b || !poligono || poligono.length < 3) return cero;
  const dirSurcos = direccionValida_(direccionSurcos);
  if (dirSurcos !== null) {
    const rumbo = rumboTramo_(a, b);
    if (rumbo === null || diferenciaRumbos_(rumbo, dirSurcos) > SURCOS_TOLERANCIA_GRADOS) return cero;
  }
  const origen = poligono[0];
  const verts = poligono.map((v) => aMetrosLocal_(origen, v));
  const A = aMetrosLocal_(origen, a);
  const B = aMetrosLocal_(origen, b);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const largo = Math.sqrt(dx * dx + dy * dy);
  if (largo < 0.01) return cero;

  // Pedazos de una recta paralela a A->B (corrida `desplazamiento` metros
  // de lado) que quedan DENTRO del cuadro, como intervalos [t0, t1] (t = 0
  // en A, 1 en B). Cada pedazo es una cuerda de orilla a orilla.
  const nx = -dy / largo;
  const ny = dx / largo;
  function pedazosDeRecta(desplazamiento) {
    const ax = A.x + nx * desplazamiento;
    const ay = A.y + ny * desplazamiento;
    const ts = [];
    for (let i = 0; i < verts.length; i++) {
      const P = verts[i];
      const Q = verts[(i + 1) % verts.length];
      const ex = Q.x - P.x;
      const ey = Q.y - P.y;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-12) continue; // lado paralelo al tramo
      const t = ((P.x - ax) * ey - (P.y - ay) * ex) / den;
      const u = ((P.x - ax) * dy - (P.y - ay) * dx) / den;
      if (u >= -1e-9 && u <= 1 + 1e-9) ts.push(t);
    }
    ts.sort((x, y) => x - y);
    const res = [];
    for (let i = 0; i + 1 < ts.length; i++) {
      if (ts[i + 1] - ts[i] < 1e-9) continue;
      const tm = (ts[i] + ts[i + 1]) / 2;
      if (puntoDentroLocal_({ x: ax + tm * dx, y: ay + tm * dy }, verts)) res.push([ts[i], ts[i + 1]]);
    }
    return res;
  }
  const pedazos = pedazosDeRecta(0);
  let fraccionDentro = 0;
  for (const pz of pedazos) fraccionDentro += Math.max(0, Math.min(1, pz[1]) - Math.max(0, pz[0]));
  // Largo del cuadro de orilla a orilla en la dirección del tramo. NO se
  // toma solo la recta exacta del tramo: en el último surco, pegado a la
  // orilla, el GPS hace que el tramo cruce la orilla en un ángulo muy
  // cerrado y esa recta "ve" el cuadro cortísimo (cada tramo contaba como
  // casi una pasada entera). Se mide también en rectas paralelas hasta
  // CUERDA_DESPLAZAMIENTO_METROS hacia cada lado y se toma la más larga
  // que pase a la altura del tramo -- en un trapecio, 10 m de lado cambian
  // la cuerda apenas unos centímetros.
  let cuerda = null;
  for (let d = -CUERDA_DESPLAZAMIENTO_METROS; d <= CUERDA_DESPLAZAMIENTO_METROS + 1e-9; d += 2.5) {
    for (const pz of pedazosDeRecta(d)) {
      if (pz[1] > 0 && pz[0] < 1) { // atraviesa el cuadro a la altura del tramo
        const c = (pz[1] - pz[0]) * largo;
        if (cuerda === null || c > cuerda) cuerda = c;
      }
    }
  }
  let metros = fraccionDentro * largo;
  // ¿Va directo hacia el cuadro (entra a él muy poco después o salió de
  // él muy poco antes)? Entonces es la entrada/salida desde el camino y lo
  // de afuera NO cuenta; la parte de adentro ya la cuenta el tramo de al lado.
  const entrandoOSaliendo = pedazos.some((pz) => pz[1] >= -0.5 && pz[0] <= 1.5);
  if (metros <= 0 && !entrandoOSaliendo) {
    // El tramo NO entra al contorno dibujado. Solo cuenta si va pegado a
    // la orilla, dentro del margen de error del GPS (p.ej. el último surco
    // con el GPS marcando 2 m afuera): se mide qué parte del tramo queda a
    // <= CUADRO_TOLERANCIA_AVANCE_METROS del borde, en pedacitos de ~1 m.
    // Primero un descarte rápido por "caja" para no hacer esto con cuadros
    // lejanos.
    const m = CUADRO_TOLERANCIA_AVANCE_METROS;
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    verts.forEach((v) => { minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y); });
    if (Math.max(A.x, B.x) < minX - m || Math.min(A.x, B.x) > maxX + m
      || Math.max(A.y, B.y) < minY - m || Math.min(A.y, B.y) > maxY + m) return cero;
    const n = Math.min(200, Math.max(1, Math.ceil(largo)));
    let cerca = 0;
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const pt = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
      if (distanciaPuntoAPoligonoMetros_(pt, poligono) <= m) cerca++;
    }
    metros = (cerca / n) * largo;
  }
  if (metros <= 0) return cero;
  if (cuerda === null) {
    // Ninguna recta cercana atraviesa el cuadro a la altura del tramo: se
    // usa el largo total del cuadro en esa dirección.
    const ux = dx / largo;
    const uy = dy / largo;
    let min = Infinity;
    let max = -Infinity;
    verts.forEach((v) => { const pr = v.x * ux + v.y * uy; if (pr < min) min = pr; if (pr > max) max = pr; });
    cuerda = max - min;
  }
  if (!(cuerda > 0)) return cero;
  return { metros, pasadas: Math.min(1, metros / cuerda) };
}

// Pasadas que hacen falta para completar una actividad: ceil(surcos /
// cada cuántos surcos cuenta una pasada). null = el cuadro no tiene
// surcos capturados (no se puede medir; no se completa sola).
// "Cada cuántos surcos" de una actividad: 1 = cada surco, 2 = cada 2
// surcos (implemento que cubre 2 de una pasada)... y desde oct-2026 también
// 0.5 = hay que pasar 2 VECES por cada surco (petición de Carlos). Se
// acepta en pasos de 0.5 (0.5, 1, 1.5, 2...), de 0.5 a 50; cualquier otra
// cosa se redondea al 0.5 más cercano, y lo inválido/vacío vale 1. La
// columna es DECIMAL en la base, y mysql2 la regresa como texto -- por eso
// siempre se pasa por aquí antes de usarla.
function intervaloSurcosValido_(valor) {
  const n = Number(valor);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(50, Math.max(0.5, Math.round(n * 2) / 2));
}

function pasadasNecesarias_(surcos, intervaloSurcos) {
  const n = Number(surcos);
  if (!n || n <= 0) return null;
  const intervalo = intervaloSurcosValido_(intervaloSurcos);
  return Math.ceil(n / intervalo);
}
// Cuándo se da por COMPLETADA una actividad: cuando le falta menos del 2%
// de las pasadas necesarias, con un máximo de media pasada (p.ej. 33
// surcos -> a partir de 32.5). Sin este margen, una actividad trabajada
// completa podía quedarse para siempre en 98-99%: en el surco pegado a la
// orilla parte del recorrido cae fuera del contorno por el error del GPS
// y ese surco cuenta ~0.9 en vez de 1.
function margenCompletado_(necesarias) {
  return Math.min(0.5, Math.max(0.01, necesarias * 0.02));
}
// Ver avanceDeTramo_ (cómo se mide el largo del cuadro junto a la orilla).
const CUERDA_DESPLAZAMIENTO_METROS = 10;
// El avance se mide en tramos de al menos 15 m (desde el "ancla" del
// recorrido), no entre cada par de puntos seguidos: el celular manda un
// punto cada 3 m y, con el error normal del GPS (±3-5 m), sumar esos
// tramitos en zigzag inflaba el avance (4 atravesadas llegaban a contar
// como 5-8). Con tramos de 15 m el error se promedia y 4 atravesadas dan
// 4 pasadas (probado con ±5 m de error, ver tests/unitarias/test_avance_pasadas.js).
const AVANCE_TRAMO_MINIMO_METROS = 15;

// Parte una lista ORDENADA de puntos de un recorrido en los tramos que
// realmente se miden (ancla -> primer punto a >= AVANCE_TRAMO_MINIMO_METROS,
// y así sucesivamente) -- la misma regla que se aplica en vivo punto por
// punto en marcarCuadrosCompletadosPorPunto_. Regresa [[a, b], ...].
// ------------------------------------------------------------
// Saltos del GPS (oct-2026, Carlos: "731.86 km" en 2 h 34 min de
// movimiento -- imposible para un tractor). El celular, además del GPS,
// usaba la ubicación "de red" (antenas/WiFi), que puede caer a cientos de
// metros (p.ej. en las bodegas): el recorrido brincaba ida y vuelta cada
// pocos segundos e inflaba km, pasadas, ralentí y "sin señal". Esto quita
// esos puntos ANTES de cualquier cálculo o dibujo:
//  - "pico": un punto que se aleja > SALTO_GPS_MIN_METROS del anterior y
//    del siguiente, cuando el anterior y el siguiente están cerca entre sí
//    (ida y vuelta);
//  - "demasiado rápido": implica más de VELOCIDAD_MAX_TRACTOR_MS desde el
//    último punto bueno. Si de verdad se movió (p.ej. después de un hueco
//    sin señal), en cuanto llegan PUNTOS_PARA_REUBICAR puntos seguidos
//    coherentes entre sí, se aceptan.
// Sirve con o sin hora (t en ms, Date o capturadoEn); sin hora solo aplica
// la regla de "pico".
const SALTO_GPS_MIN_METROS = 40;
const VELOCIDAD_MAX_TRACTOR_MS = 15; // 54 km/h
const PUNTOS_PARA_REUBICAR = 3;
function tiempoPuntoMs_(p) {
  const v = p.t !== undefined ? p.t : p.capturadoEn;
  if (v === undefined || v === null) return null;
  const n = v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : new Date(v).getTime());
  return Number.isFinite(n) ? n : null;
}
function demasiadoRapido_(a, b) {
  const ta = tiempoPuntoMs_(a);
  const tb = tiempoPuntoMs_(b);
  if (ta === null || tb === null) return false;
  const d = distanciaMetros_(a, b);
  if (d <= SALTO_GPS_MIN_METROS) return false;
  const dt = (tb - ta) / 1000;
  return dt <= 0 ? true : d / dt > VELOCIDAD_MAX_TRACTOR_MS;
}
function filtrarSaltosGps_(puntos) {
  const pts = (puntos || []).filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
  const buenos = [];
  let dudosos = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!buenos.length) { buenos.push(p); continue; }
    const prev = buenos[buenos.length - 1];
    const sig = pts[i + 1];
    const dPrev = distanciaMetros_(prev, p);
    if (sig) {
      const dSig = distanciaMetros_(p, sig);
      if (dPrev > SALTO_GPS_MIN_METROS && dSig > SALTO_GPS_MIN_METROS && distanciaMetros_(prev, sig) < 0.5 * Math.min(dPrev, dSig)) continue; // pico
    }
    if (demasiadoRapido_(prev, p)) {
      if (dudosos.length && demasiadoRapido_(dudosos[dudosos.length - 1], p)) dudosos = [];
      dudosos.push(p);
      if (dudosos.length >= PUNTOS_PARA_REUBICAR) { dudosos.forEach((x) => buenos.push(x)); dudosos = []; }
      continue;
    }
    dudosos = [];
    buenos.push(p);
  }
  return buenos;
}

function tramosDeRecorrido_(puntos) {
  const tramos = [];
  let ancla = null;
  for (const p of puntos || []) {
    if (!ancla) { ancla = p; continue; }
    if (distanciaMetros_(ancla, p) >= AVANCE_TRAMO_MINIMO_METROS) {
      tramos.push([ancla, p]);
      ancla = p;
    }
  }
  return tramos;
}

// ------------------------------------------------------------
// Avance por surcos -- petición explícita de Carlos: "si en el cuadro 02
// fueran 10 surcos y avanzo la mitad de uno llevaría un avance del 5%" en
// vez del criterio binario de antes (pendiente/completado solo con pasar
// por cualquier parte del cuadro). huerta_cuadros.surcos es el número de
// surcos REALES de ese lote (una sola vez, es una propiedad física del
// cuadro, no de la actividad). huerta_actividades.intervalo_surcos es
// cada cuántos surcos cuenta esa actividad EN PARTICULAR como una pasada
// (1 = surco por surco, 2 = cada dos surcos -- p.ej. un implemento ancho
// que cubre 2 surcos de una pasada).
//
// La longitud de "un surco" se ESTIMA sola, sin que Carlos tenga que
// medir nada: se toma el LADO más largo del polígono que ya dibujó en
// Google Maps (entre 2 vértices consecutivos, no cualquier par) -- para un
// cuadro razonablemente rectangular, ese lado largo es justo la distancia
// de punta a punta de un surco que corre a lo largo del lote. Se usa el
// lado más largo y no la diagonal entre 2 vértices cualesquiera (que sería
// más larga y sobreestimaría el surco) precisamente porque la diagonal no
// es un recorrido real que el operador vaya a hacer.
//
// Si un cuadro NO tiene surcos capturados (NULL), se mantiene el
// comportamiento binario de siempre: cualquier punto dentro del polígono
// completa de inmediato sus actividades pendientes.
function calcularLargoPoligonoMetros_(poligono) {
  if (!poligono || poligono.length < 2) return 0;
  const origen = poligono[0];
  const verts = poligono.map((v) => aMetrosLocal_(origen, v));
  let max = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d > max) max = d;
  }
  return max;
}

// null = "este cuadro no tiene surcos capturados todavía -- usar el
// criterio binario de antes en vez de un %".
function calcularDistanciaTotalEsperadaMetros_(poligono, surcos, intervaloSurcos) {
  const n = Number(surcos);
  if (!n || n <= 0) return null;
  const intervalo = intervaloSurcosValido_(intervaloSurcos);
  const pasadas = Math.ceil(n / intervalo);
  const largo = calcularLargoPoligonoMetros_(poligono);
  return pasadas * largo;
}

// Valida que sea un arreglo de al menos 3 puntos {lat,lng} numéricos.
function poligonoValido_(poligono) {
  if (!Array.isArray(poligono) || poligono.length < 3) return false;
  return poligono.every((p) => p && typeof p.lat === 'number' && typeof p.lng === 'number'
    && !Number.isNaN(p.lat) && !Number.isNaN(p.lng)
    && p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180);
}

// Acción del Panel (guardar el polígono de un cuadro, dibujado en el mapa
// de Google). Nombre único por huerta (ver UNIQUE KEY en schema.sql) -- si
// Carlos vuelve a guardar el mismo nombre, se actualiza su forma en vez de
// duplicarlo (permite redibujar/corregir un cuadro ya marcado).
async function guardarCuadroHuerta(code, nombreUsuario, huerta, nombre, poligono) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  const nombreCuadro = (nombre || '').toString().trim();
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!nombreCuadro) return { success: false, error: 'Falta el nombre del cuadro.' };
  if (!poligonoValido_(poligono)) return { success: false, error: 'El contorno dibujado no es válido -- dibuja el cuadro con al menos 3 puntos.' };
  try {
    const poligonoJson = JSON.stringify(poligono.map((p) => ({ lat: p.lat, lng: p.lng })));
    const [result] = await pool.query(
      `INSERT INTO huerta_cuadros (huerta, nombre, poligono)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE poligono = VALUES(poligono)`,
      [nombreHuerta, nombreCuadro, poligonoJson]
    );
    return { success: true, id: result.insertId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Borra el cuadro y, con él, cualquier actividad que ya se le hubiera
// asignado (sin llave foránea que lo haga solo -- se borra explícito aquí
// para no dejar actividades huérfanas apuntando a un cuadro que ya no
// existe).
async function eliminarCuadroHuerta(code, nombreUsuario, cuadroId) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const id = Number(cuadroId);
  if (!id) return { success: false, error: 'Falta indicar qué cuadro borrar.' };
  await pool.query('DELETE x FROM huerta_actividades_aportes x JOIN huerta_actividades a ON a.id = x.actividad_id WHERE a.cuadro_id = ?', [id]);
  await pool.query('DELETE x FROM huerta_actividades_aportes_dia x JOIN huerta_actividades a ON a.id = x.actividad_id WHERE a.cuadro_id = ?', [id]);
  await pool.query('DELETE FROM huerta_actividades WHERE cuadro_id = ?', [id]);
  await pool.query('DELETE FROM huerta_cuadros WHERE id = ?', [id]);
  return { success: true };
}

// Acción del Panel: define (o quita) cuántos surcos REALES tiene un
// cuadro -- separada de guardarCuadroHuerta a propósito, para no
// arriesgar el contorno ya dibujado solo por ajustar este número. null/''
// = "quitar el dato" (ese cuadro vuelve al criterio binario de antes). El
// % de cualquier actividad pendiente de este cuadro depende de este
// número, así que se reevalúan de inmediato por si el cambio ya las deja
// en 100% (p.ej. si Carlos corrige el número de surcos hacia abajo).
async function actualizarSurcosCuadro(code, nombreUsuario, cuadroId, surcos) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const id = Number(cuadroId);
  if (!id) return { success: false, error: 'Falta indicar qué cuadro.' };
  let surcosNum = null;
  if (surcos !== null && surcos !== undefined && surcos !== '') {
    surcosNum = Math.round(Number(surcos));
    if (!Number.isFinite(surcosNum) || surcosNum <= 0) {
      return { success: false, error: 'El número de surcos debe ser un entero mayor a 0 (o déjalo vacío para quitarlo).' };
    }
  }
  const [cuadros] = await pool.query('SELECT poligono FROM huerta_cuadros WHERE id = ?', [id]);
  if (cuadros.length === 0) return { success: false, error: 'Ese cuadro ya no existe.' };
  await pool.query('UPDATE huerta_cuadros SET surcos = ? WHERE id = ?', [surcosNum, id]);
  const [actividades] = await pool.query(
    `SELECT id, intervalo_surcos, avance_pasadas FROM huerta_actividades WHERE cuadro_id = ? AND estado = 'pendiente'`,
    [id]
  );
  for (const act of actividades) {
    const necesarias = pasadasNecesarias_(surcosNum, act.intervalo_surcos);
    const pasadas = Number(act.avance_pasadas) || 0;
    if (necesarias !== null && pasadas >= necesarias - margenCompletado_(necesarias)) {
      await pool.query(
        `UPDATE huerta_actividades SET estado = 'completado', completado_en = NOW() WHERE id = ?`,
        [act.id]
      );
    }
  }
  return { success: true, surcos: surcosNum };
}

// Acción del Panel: guarda (o quita) la DIRECCIÓN de los surcos de un
// cuadro a partir de la línea que Carlos trazó sobre una hilera (2 puntos
// {lat,lng}). puntoA/puntoB = null -> quita la dirección (el cuadro vuelve
// a contar avance en cualquier dirección). Como cambia qué recorridos
// cuentan, recalcula de inmediato el avance de las actividades de ESE
// cuadro con el historial de GPS (puede regresar a pendiente una
// actividad que se había completado con cruces de lado).
async function guardarDireccionSurcosCuadro(code, nombreUsuario, cuadroId, puntoA, puntoB) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const id = Number(cuadroId);
  if (!id) return { success: false, error: 'Falta indicar qué cuadro.' };
  const [cuadros] = await pool.query('SELECT id FROM huerta_cuadros WHERE id = ?', [id]);
  if (cuadros.length === 0) return { success: false, error: 'Ese cuadro ya no existe.' };
  let direccion = null;
  if (puntoA || puntoB) {
    if (!poligonoValido_([puntoA, puntoB, puntoA])) return { success: false, error: 'La línea trazada no es válida.' };
    if (distanciaMetros_(puntoA, puntoB) < 5) return { success: false, error: 'La línea es muy corta: trázala de un extremo a otro de una hilera (al menos 5 m).' };
    direccion = Math.round(rumboTramo_(puntoA, puntoB) * 100) / 100;
  }
  await pool.query('UPDATE huerta_cuadros SET direccion_surcos = ? WHERE id = ?', [direccion, id]);
  const cambios = await recalcularAvanceActividadesHuerta_(true, { cuadroId: id });
  return { success: true, direccionSurcos: direccion, actividadesRecalculadas: cambios.length };
}

// mysql2 regresa una columna JSON ya parseada a JS en la mayoría de los
// casos, pero según la versión/driver puede llegar como texto -- esta
// función cubre los dos casos sin tronar.
function parsearPoligono_(valor) {
  if (Array.isArray(valor)) return valor;
  if (typeof valor === 'string') {
    try { return JSON.parse(valor); } catch (e) { return []; }
  }
  return [];
}

// Abierta (sin permiso especial) -- la usan tanto el Panel (para dibujar/
// listar cuadros y asignar actividades) como el celular (para mostrar, de
// solo lectura, el contorno de los cuadros sobre su propio mapa).
async function getCuadrosHuerta(huerta) {
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return [];
  const [rows] = await pool.query(
    'SELECT id, nombre, poligono, surcos, direccion_surcos FROM huerta_cuadros WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) ORDER BY nombre',
    [nombreHuerta]
  );
  return rows.map((r) => ({
    id: r.id, nombre: r.nombre, poligono: parsearPoligono_(r.poligono), surcos: r.surcos,
    direccionSurcos: direccionValida_(r.direccion_surcos),
  }));
}

// ------------------------------------------------------------
// Catálogo de actividades de Avance Huerta (ver actividades_catalogo en
// db/schema.sql) -- Carlos da de alta la actividad UNA VEZ (trabajo + cada
// cuántos surcos) y después la asigna a los cuadros que quiera, de un
// jalón (ver asignarActividadCatalogoACuadros más abajo), sin tener que
// volver a escribir el trabajo ni el intervalo por cada cuadro.
// ------------------------------------------------------------

// Desde oct-2026 (Carlos: "que las actividades que doy de alta en avance
// huerta se reflejen en todas las huertas") el catálogo es UNO para todas
// las huertas. La columna huerta se conserva (dónde se dio de alta). Si de
// antes había la misma actividad dada de alta en varias huertas, se muestra
// una sola vez: la de esta huerta si existe (para que sus cuadros sigan
// ligados a la misma), si no la más antigua. Editar o borrar una actividad
// aplica a todas sus copias (mismo nombre).
function claveActividad_(t) { return (t || '').toString().trim().toLowerCase(); }

async function getActividadesCatalogo(code, nombreUsuario, huerta) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const nombreHuerta = (huerta || '').toString().trim().toLowerCase();
  const [rows] = await pool.query('SELECT id, huerta, trabajo, intervalo_surcos, creado_por, creado_en FROM actividades_catalogo ORDER BY id');
  const porClave = new Map();
  rows.forEach((r) => {
    const k = claveActividad_(r.trabajo);
    const prev = porClave.get(k);
    const esLocal = (r.huerta || '').toString().trim().toLowerCase() === nombreHuerta;
    if (!prev || (esLocal && !prev.esLocal)) porClave.set(k, { r, esLocal });
  });
  return Array.from(porClave.values()).map(({ r }) => ({
    id: r.id,
    trabajo: r.trabajo,
    intervaloSurcos: intervaloSurcosValido_(r.intervalo_surcos),
    creadoPor: r.creado_por,
    creadoEn: r.creado_en,
    huertaAlta: r.huerta,
  })).sort((x, y) => x.trabajo.localeCompare(y.trabajo, 'es'));
}

// id vacío/ausente = crear una actividad nueva en el catálogo (sirve para
// todas las huertas); con id, edita esa actividad y sus copias de otras
// huertas (cambia trabajo/intervalo para asignaciones FUTURAS -- no toca
// las filas de huerta_actividades que ya se habían creado).
async function guardarActividadCatalogo(code, nombreUsuario, id, huerta, trabajo, intervaloSurcos) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  const trabajoTexto = (trabajo || '').toString().trim();
  const intervalo = intervaloSurcosValido_(intervaloSurcos);
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!trabajoTexto) return { success: false, error: 'Falta describir la actividad.' };
  try {
    const idNum = Number(id) || null;
    const [todas] = await pool.query('SELECT id, trabajo FROM actividades_catalogo');
    if (idNum) {
      const actual = todas.find((r) => r.id === idNum);
      if (!actual) return { success: false, error: 'Esa actividad ya no existe en el catálogo.' };
      const kVieja = claveActividad_(actual.trabajo);
      if (claveActividad_(trabajoTexto) !== kVieja && todas.some((r) => claveActividad_(r.trabajo) === claveActividad_(trabajoTexto))) {
        return { success: false, error: 'Ya existe otra actividad "' + trabajoTexto + '" en el catálogo.' };
      }
      const ids = todas.filter((r) => claveActividad_(r.trabajo) === kVieja).map((r) => r.id);
      await pool.query('UPDATE actividades_catalogo SET trabajo = ?, intervalo_surcos = ? WHERE id IN (?)', [trabajoTexto, intervalo, ids]);
      return { success: true, id: idNum };
    }
    if (todas.some((r) => claveActividad_(r.trabajo) === claveActividad_(trabajoTexto))) {
      return { success: false, error: 'La actividad "' + trabajoTexto + '" ya está en el catálogo (sirve para todas las huertas).' };
    }
    const [result] = await pool.query(
      'INSERT INTO actividades_catalogo (huerta, trabajo, intervalo_surcos, creado_por) VALUES (?, ?, ?, ?)',
      [nombreHuerta, trabajoTexto, intervalo, (nombreUsuario || '').toString().trim() || null]
    );
    return { success: true, id: result.insertId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarActividadCatalogo(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const idNum = Number(id);
  if (!idNum) return { success: false, error: 'Falta indicar qué actividad del catálogo borrar.' };
  // No borra las asignaciones (huerta_actividades) que ya se hubieran
  // hecho con esta actividad -- solo deja de estar disponible para
  // asignar de nuevo en ninguna huerta; cada cuadro sigue viendo lo que ya tenía.
  const [r] = await pool.query('SELECT trabajo FROM actividades_catalogo WHERE id = ?', [idNum]);
  if (!r.length) return { success: true };
  await pool.query('DELETE FROM actividades_catalogo WHERE LOWER(TRIM(trabajo)) = ?', [claveActividad_(r[0].trabajo)]);
  return { success: true };
}

// Catálogo de equipos/implementos/operadores para el paso "Detalle de
// trabajo" al planificar una actividad (ver asignarActividadCatalogoACuadros
// más abajo) -- a propósito pide solo permiso de 'avance_huerta' (no
// 'maquinaria'/'catalogo', como getMaquinaria/getUsuariosOperadoresApp),
// para que alguien con acceso nada más a Avance Huerta pueda planificar
// trabajo sin que le haga falta también permiso sobre el Catálogo completo.
// ------------------------------------------------------------
// Equipos para Avance de huerta -- petición de Carlos (oct-2026): "para
// seleccionar los equipos para el avance huerta sea únicamente tractores y
// retroexcavadora". Se decide con el TIPO DE UNIDAD capturado en
// Maquinaria (maquinaria.tipo_unidad: "Tractor", "Retro",
// "Retroexcavadora"... sin importar mayúsculas). Protección: si NINGÚN
// equipo tiene todavía tipo Tractor/Retro capturado, se regresa la lista
// de antes (todo lo que no es implemento) para no dejar a nadie sin poder
// iniciar su recorrido -- `filtradoPorTipo` dice cuál de los 2 casos fue.
function esEquipoAvanceHuerta_(tipoUnidad) {
  return /tractor|retro/i.test((tipoUnidad || '').toString());
}

async function equiposAvanceHuerta_() {
  const [rows] = await pool.query(
    'SELECT codigo_unidad AS CodigoUnidad, unidad AS Unidad, tipo_unidad AS TipoUnidad, color_mapa AS ColorMapa FROM maquinaria WHERE baja_fecha IS NULL ORDER BY unidad'
  );
  const porTipo = rows.filter((r) => esEquipoAvanceHuerta_(r.TipoUnidad));
  const filtradoPorTipo = porTipo.length > 0;
  const lista = filtradoPorTipo ? porTipo : rows.filter((r) => !esImplemento_(r.Unidad));
  const colores = {};
  rows.forEach((r) => { if (colorMapaValido_(r.ColorMapa)) colores[r.CodigoUnidad] = r.ColorMapa.toLowerCase(); });
  return {
    filtradoPorTipo,
    equipos: lista.map((r) => ({ codigo: r.CodigoUnidad, unidad: r.Unidad, tipo: r.TipoUnidad || null })),
    colores,
    implementos: rows.filter((r) => esImplemento_(r.Unidad)).map((r) => ({ codigo: r.CodigoUnidad, unidad: r.Unidad })),
  };
}

// Abierta (sin permiso especial, solo lectura): la usan el celular (para
// ofrecer solo tractores/retros al iniciar un recorrido) y el Panel (para
// los colores de cada equipo en el mapa).
async function getEquiposAvanceHuerta() {
  const r = await equiposAvanceHuerta_();
  return { filtradoPorTipo: r.filtradoPorTipo, equipos: r.equipos, colores: r.colores };
}

// Colores de cada equipo en el mapa de Avance de huerta -- petición de
// Carlos (oct-2026): "poder cambiarles los colores al traslado, esos que se
// asignen conforme el tractor". Se guarda en maquinaria.color_mapa
// ('#rrggbb'), así todos los que ven el Panel ven el mismo color. null =
// quitar el color propio (vuelve al automático).
function colorMapaValido_(c) {
  return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c.trim());
}

async function guardarColorEquipoMapa(code, nombreUsuario, codigoUnidad, color) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const codigo = (codigoUnidad || '').toString().trim();
  if (!codigo) return { success: false, error: 'Falta indicar el equipo.' };
  let valor = null;
  if (color !== null && color !== undefined && color !== '') {
    if (!colorMapaValido_(color)) return { success: false, error: 'El color no es válido (debe ser como #1f6fd6).' };
    valor = color.trim().toLowerCase();
  }
  const [res] = await pool.query('UPDATE maquinaria SET color_mapa = ? WHERE codigo_unidad = ?', [valor, codigo]);
  if (!res.affectedRows) return { success: false, error: 'Ese equipo ya no existe en Maquinaria.' };
  return { success: true, color: valor };
}

async function getRecursosParaAvanceHuerta(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const r = await equiposAvanceHuerta_();
  const equipos = r.equipos.map((e) => ({ codigo: e.codigo, unidad: e.unidad }));
  const implementos = r.implementos;
  const [usuarios] = await pool.query('SELECT nombre, modulos FROM usuarios ORDER BY nombre');
  const operadores = usuarios.filter((u) => u.nombre && tieneAccesoModulo_(u.modulos, 'Reportar')).map((u) => u.nombre);
  return { equipos, implementos, operadores, equiposFiltradosPorTipo: r.filtradoPorTipo };
}

// Crea, para CADA cuadro en cuadroIds, una fila de huerta_actividades a
// partir de una actividad ya dada de alta en el catálogo -- mismo criterio
// de avance histórico ya cubierto que guardarActividadHuerta (si el
// operador ya había recorrido ese cuadro antes de asignarla, la actividad
// nace con ese avance ya contado, o de una vez "completada" si ya
// alcanza). Un cuadro que ya tuviera ESA MISMA actividad del catálogo
// asignada se ignora (se cuenta en "omitidas"), para poder reintentar o
// agregar más cuadros después sin duplicar por error.
async function asignarActividadCatalogoACuadros(code, nombreUsuario, huerta, actividadCatalogoId, cuadroIds, equipoCodigo, implementoCodigo, operadorNombre) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  const catalogoId = Number(actividadCatalogoId);
  const lista = Array.isArray(cuadroIds) ? Array.from(new Set(cuadroIds.map((c) => Number(c)).filter(Boolean))) : [];
  // "Detalle de trabajo" (petición de Carlos, al estilo del planificador de
  // John Deere): equipo/implemento/operador quedan OPCIONALES -- si se
  // dejan vacíos, el avance de la actividad se sigue acreditando con
  // cualquier recorrido, igual que antes (ver marcarCuadrosCompletadosPorPunto_).
  const equipo = (equipoCodigo || '').toString().trim() || null;
  const implemento = (implementoCodigo || '').toString().trim() || null;
  const operador = (operadorNombre || '').toString().trim() || null;
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!catalogoId) return { success: false, error: 'Falta indicar qué actividad del catálogo asignar.' };
  if (!lista.length) return { success: false, error: 'Selecciona al menos un cuadro.' };
  const [catalogo] = await pool.query(
    'SELECT trabajo, intervalo_surcos FROM actividades_catalogo WHERE id = ?', // el catálogo sirve para todas las huertas
    [catalogoId]
  );
  if (catalogo.length === 0) return { success: false, error: 'Esa actividad ya no existe en el catálogo.' };
  const trabajo = catalogo[0].trabajo;
  const intervalo = intervaloSurcosValido_(catalogo[0].intervalo_surcos);

  const [yaAsignados] = await pool.query(
    'SELECT cuadro_id FROM huerta_actividades WHERE actividad_catalogo_id = ? AND cuadro_id IN (?)',
    [catalogoId, lista]
  );
  const yaAsignadosSet = new Set(yaAsignados.map((r) => r.cuadro_id));

  let creadas = 0;
  let omitidas = 0;
  const errores = [];
  for (const idCuadro of lista) {
    if (yaAsignadosSet.has(idCuadro)) { omitidas++; continue; }
    const [cuadros] = await pool.query('SELECT poligono, surcos FROM huerta_cuadros WHERE id = ?', [idCuadro]);
    if (cuadros.length === 0) { errores.push('Un cuadro seleccionado ya no existe.'); continue; }
    try {
      const [result] = await pool.query(
        'INSERT INTO huerta_actividades (huerta, cuadro_id, trabajo, creado_por, intervalo_surcos, actividad_catalogo_id, equipo_codigo, implemento_codigo, operador_nombre) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [nombreHuerta, idCuadro, trabajo, (nombreUsuario || '').toString().trim() || null, intervalo, catalogoId, equipo, implemento, operador]
      );
      // A propósito YA NO se revisa el histórico de recorridos de la
      // huerta para "adelantar" el avance de esta actividad -- petición de
      // Carlos: antes, si CUALQUIER recorrido viejo (de otra actividad, o
      // de hace tiempo) había tocado el cuadro, nacía "completada" sola,
      // lo cual confundía (cuadros marcados completados que en realidad
      // nadie había trabajado para ESTA actividad). Ahora toda actividad
      // nueva nace "pendiente" en 0, y solo avanza con los recorridos que
      // se hagan DE AQUÍ EN ADELANTE (ver marcarCuadrosCompletadosPorPunto_).
      creadas++;
    } catch (err) {
      errores.push(err.toString());
    }
  }
  return { success: true, creadas, omitidas, errores };
}

// Acción del Panel (asignar una actividad/trabajo a un cuadro ya
// dibujado, con cada cuántos surcos cuenta como una pasada para ESA
// actividad -- ver comentario junto a calcularDistanciaTotalEsperadaMetros_
// más arriba). Se deja esta función de un solo cuadro por compatibilidad;
// el flujo nuevo desde el Panel es por el catálogo (asignarActividadCatalogoACuadros).
// Nace "pendiente" en 0 -- a propósito YA NO revisa el histórico de
// recorridos viejos de la huerta para adelantar el avance (ver el
// comentario junto a "creadas++" en asignarActividadCatalogoACuadros,
// mismo motivo: petición de Carlos, le confundía que una actividad recién
// creada apareciera "completada" sola por un recorrido de otra actividad
// o de hace tiempo).
async function guardarActividadHuerta(code, nombreUsuario, huerta, cuadroId, trabajo, intervaloSurcos) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nombreHuerta = (huerta || '').toString().trim();
  const idCuadro = Number(cuadroId);
  const trabajoTexto = (trabajo || '').toString().trim();
  const intervalo = intervaloSurcosValido_(intervaloSurcos);
  if (!nombreHuerta) return { success: false, error: 'Falta indicar la huerta.' };
  if (!idCuadro) return { success: false, error: 'Falta indicar a qué cuadro corresponde.' };
  if (!trabajoTexto) return { success: false, error: 'Falta describir la actividad.' };
  const [cuadros] = await pool.query('SELECT poligono, surcos FROM huerta_cuadros WHERE id = ?', [idCuadro]);
  if (cuadros.length === 0) return { success: false, error: 'Ese cuadro ya no existe.' };
  try {
    const [result] = await pool.query(
      'INSERT INTO huerta_actividades (huerta, cuadro_id, trabajo, creado_por, intervalo_surcos) VALUES (?, ?, ?, ?, ?)',
      [nombreHuerta, idCuadro, trabajoTexto, (nombreUsuario || '').toString().trim() || null, intervalo]
    );
    return { success: true, id: result.insertId, completadaDeInmediato: false };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarActividadHuerta(code, nombreUsuario, actividadId) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const id = Number(actividadId);
  if (!id) return { success: false, error: 'Falta indicar qué actividad borrar.' };
  await pool.query('DELETE FROM huerta_actividades_aportes WHERE actividad_id = ?', [id]);
  await pool.query('DELETE FROM huerta_actividades_aportes_dia WHERE actividad_id = ?', [id]);
  await pool.query('DELETE FROM huerta_actividades WHERE id = ?', [id]);
  return { success: true };
}

// Abierta (sin permiso especial) -- la usan tanto el Panel como el celular
// (de solo lectura, para que el operador vea qué se le pidió y cómo va).
// porcentaje/avanceMetros/distanciaTotalEsperada se calculan al vuelo
// (nunca quedan "viejos" si Carlos luego cambia el número de surcos del
// cuadro). distanciaTotalEsperada es null cuando ese cuadro no tiene
// surcos capturados -- ahí porcentaje se queda en 0 o 100 (el criterio
// binario de siempre, por estado).
async function getActividadesHuerta(huerta) {
  const nombreHuerta = (huerta || '').toString().trim();
  if (!nombreHuerta) return [];
  const [rows] = await pool.query(
    `SELECT a.id, a.cuadro_id, c.nombre AS cuadroNombre, c.poligono AS cuadroPoligono, c.surcos AS cuadroSurcos,
            a.trabajo, a.estado, a.intervalo_surcos, a.avance_metros, a.avance_pasadas, a.creado_en, a.completado_en, a.actividad_catalogo_id, a.avance_id,
            a.equipo_codigo, me.unidad AS equipoUnidad,
            a.implemento_codigo, mi.unidad AS implementoUnidad,
            a.operador_nombre
     FROM huerta_actividades a
     JOIN huerta_cuadros c ON c.id = a.cuadro_id
     LEFT JOIN maquinaria me ON me.codigo_unidad = a.equipo_codigo
     LEFT JOIN maquinaria mi ON mi.codigo_unidad = a.implemento_codigo
     WHERE LOWER(TRIM(a.huerta)) = LOWER(TRIM(?))
     ORDER BY c.nombre, a.creado_en`,
    [nombreHuerta]
  );
  // Quién trabajó cada actividad (por equipo/operador) y qué recorrido la completó.
  const aportesPorAct = {};
  const porDiaPorAct = {};
  const completoPorAct = {};
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const [aps] = await pool.query(
      `SELECT x.actividad_id, x.avance_id, x.pasadas, x.primera_en, ah.nombre, ah.codigo_unidad, ah.manual, m.unidad
       FROM huerta_actividades_aportes x JOIN avance_huerta ah ON ah.id = x.avance_id
       LEFT JOIN maquinaria m ON m.codigo_unidad = ah.codigo_unidad
       WHERE x.actividad_id IN (?) ORDER BY x.primera_en`,
      [ids]
    );
    aps.forEach((x) => {
      const lista = aportesPorAct[x.actividad_id] || (aportesPorAct[x.actividad_id] = []);
      const clave = (x.codigo_unidad || '') + '|' + (x.nombre || '');
      let e = lista.find((y) => y.clave === clave);
      if (!e) { e = { clave, equipo: x.unidad || x.codigo_unidad || '', operador: x.nombre || '', pasadas: 0 }; lista.push(e); }
      e.pasadas += Number(x.pasadas) || 0;
    });
    // Avance por día (nov-2026): de huerta_actividades_aportes_dia; si un
    // recorrido viejo todavía no tiene sus días (antes del recálculo), todo su
    // avance cuenta en el día en que empezó a aportar.
    const [dias] = await pool.query(
      `SELECT actividad_id, avance_id, DATE_FORMAT(dia, '%Y-%m-%d') AS dia, pasadas FROM huerta_actividades_aportes_dia WHERE actividad_id IN (?) ORDER BY dia`,
      [ids]
    );
    const conDias = new Set(dias.map((d) => d.actividad_id + '|' + d.avance_id));
    const infoAp = {};
    aps.forEach((x) => { infoAp[x.actividad_id + '|' + x.avance_id] = x; });
    const filasDia = dias.map((d) => ({ actividad_id: d.actividad_id, avance_id: d.avance_id, dia: d.dia, pasadas: Number(d.pasadas) || 0 }));
    aps.forEach((x) => {
      if (conDias.has(x.actividad_id + '|' + x.avance_id) || !x.primera_en) return;
      filasDia.push({ actividad_id: x.actividad_id, avance_id: x.avance_id, dia: x.manual ? diaLocal_(x.primera_en) : diaMexico_(x.primera_en), pasadas: Number(x.pasadas) || 0 });
    });
    filasDia.forEach((d) => {
      const x = infoAp[d.actividad_id + '|' + d.avance_id];
      if (!x) return; // recorrido ya borrado
      const lista = porDiaPorAct[d.actividad_id] || (porDiaPorAct[d.actividad_id] = []);
      const clave = d.dia + '|' + (x.codigo_unidad || '') + '|' + (x.nombre || '');
      let e = lista.find((y) => y.clave === clave);
      if (!e) { e = { clave, dia: d.dia, equipo: x.unidad || x.codigo_unidad || '', equipoCodigo: x.codigo_unidad || '', operador: x.nombre || '', pasadas: 0 }; lista.push(e); }
      e.pasadas += d.pasadas;
    });
    const avIds = Array.from(new Set(rows.map((r) => r.avance_id).filter(Boolean)));
    if (avIds.length) {
      const [avs] = await pool.query(
        'SELECT ah.id, ah.nombre, ah.codigo_unidad, m.unidad FROM avance_huerta ah LEFT JOIN maquinaria m ON m.codigo_unidad = ah.codigo_unidad WHERE ah.id IN (?)',
        [avIds]
      );
      avs.forEach((x) => { completoPorAct[x.id] = { equipo: x.unidad || x.codigo_unidad || '', operador: x.nombre || '' }; });
    }
  }
  return rows.map((r) => {
    const poligono = parsearPoligono_(r.cuadroPoligono);
    const esperado = calcularDistanciaTotalEsperadaMetros_(poligono, r.cuadroSurcos, r.intervalo_surcos);
    const avanceMetros = Number(r.avance_metros) || 0;
    const necesarias = pasadasNecesarias_(r.cuadroSurcos, r.intervalo_surcos);
    const pasadas = Number(r.avance_pasadas) || 0;
    // % = pasadas hechas / pasadas necesarias (p.ej. 4 de 33 = 12.12%),
    // con 2 decimales.
    const porcentaje = r.estado === 'completado'
      ? 100
      : (necesarias ? Math.max(0, Math.min(100, (pasadas / necesarias) * 100)) : 0);
    return {
      id: r.id,
      cuadroId: r.cuadro_id,
      cuadroNombre: r.cuadroNombre,
      trabajo: r.trabajo,
      estado: r.estado,
      // true = el cuadro no tiene surcos capturados: su avance no se puede
      // medir en % y la actividad no se completa sola (ver
      // marcarCuadrosCompletadosPorPunto_) hasta que se capturen.
      sinSurcos: necesarias === null,
      surcos: r.cuadroSurcos,
      intervaloSurcos: intervaloSurcosValido_(r.intervalo_surcos),
      avanceMetros,
      distanciaTotalEsperada: esperado,
      pasadas: Math.round(pasadas * 100) / 100,
      pasadasNecesarias: necesarias,
      porcentaje: Math.round(porcentaje * 100) / 100,
      creadoEn: r.creado_en,
      completadoEn: r.completado_en,
      actividadCatalogoId: r.actividad_catalogo_id,
      equipoCodigo: r.equipo_codigo,
      equipoUnidad: r.equipoUnidad,
      implementoCodigo: r.implemento_codigo,
      implementoUnidad: r.implementoUnidad,
      operadorNombre: r.operador_nombre,
      aportes: (aportesPorAct[r.id] || []).map((e) => ({ equipo: e.equipo, operador: e.operador, pasadas: Math.round(e.pasadas * 100) / 100 })),
      porDia: (porDiaPorAct[r.id] || []).sort((a, b) => (a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : 0))
        .map((e) => ({ dia: e.dia, equipo: e.equipo, equipoCodigo: e.equipoCodigo, operador: e.operador, pasadas: Math.round(e.pasadas * 10000) / 10000 })),
      completadoPor: r.avance_id ? (completoPorAct[r.avance_id] || null) : null,
    };
  });
}

// asignado = lo que quedó capturado en la actividad (equipo_codigo u
// operador_nombre); real = lo que trae ESTE recorrido (avance_huerta
// codigo_unidad/nombre). Si la actividad no pidió nada en especial
// (asignado vacío), siempre coincide -- así el comportamiento de siempre
// (cualquier recorrido cuenta) se mantiene para toda actividad sin
// equipo/operador asignado.
function coincideConAsignado_(asignado, real) {
  const a = (asignado || '').toString().trim().toLowerCase();
  if (!a) return true;
  const r = (real || '').toString().trim().toLowerCase();
  return a === r;
}

// Se llama desde agregarPuntoAvance después de guardar cada punto nuevo
// del recorrido (ver abajo) -- SIN que el operador haga nada. Solo revisa
// los cuadros de esa huerta que todavía tengan alguna actividad pendiente
// (evita trabajo de más sobre cuadros ya completados o sin actividades).
// Por cada cuadro que el punto nuevo cubre, mide el tramo recorrido DENTRO
// de él (contra el punto anterior de ESTA MISMA sesión, si también lo
// cubría -- así no se cuenta de golpe la entrada desde fuera como avance
// sobre los surcos) y lo suma al avance_metros de cada actividad pendiente
// de ese cuadro; si con eso ya alcanza lo esperado (o el cuadro no tiene
// surcos capturados, el criterio binario de siempre) la marca completada.
// Regresa la lista de actividades que se acaban de completar con este
// punto, para que el celular pueda, si quiere, avisarle algo al operador.
//
// avanceNombre/avanceEquipo: quién y con qué equipo se está haciendo ESTE
// recorrido (avance_huerta.nombre/.codigo_unidad). Petición de Carlos: si
// una actividad quedó planificada con un equipo y/o un operador específico
// (huerta_actividades.equipo_codigo/.operador_nombre, ver "Detalle de
// trabajo" en el Panel), su avance SOLO debe subir cuando coincide con lo
// asignado -- si la actividad no tiene equipo y/o operador asignado, ese
// lado no filtra (sigue contando cualquiera, como siempre). Ver
// coincideConAsignado_ más abajo.
async function marcarCuadrosCompletadosPorPunto_(huerta, avanceId, lat, lng, avanceNombre, avanceEquipo, tPuntoMs, avanceTrabajo) {
  const actual = { lat, lng };
  const [cuadros] = await pool.query(
    `SELECT c.id, c.nombre AS cuadroNombre, c.poligono, c.surcos, c.direccion_surcos FROM huerta_cuadros c
     WHERE LOWER(TRIM(c.huerta)) = LOWER(TRIM(?))
       AND EXISTS (SELECT 1 FROM huerta_actividades a WHERE a.cuadro_id = c.id AND a.estado = 'pendiente')`,
    [huerta]
  );
  // El tramo se mide desde el "ancla" del recorrido (avance_huerta.ancla_*),
  // no desde el punto inmediato anterior: ver AVANCE_TRAMO_MINIMO_METROS.
  const [anclas] = await pool.query('SELECT ancla_lat, ancla_lng, ancla_en FROM avance_huerta WHERE id = ?', [avanceId]);
  const anterior = (anclas.length && anclas[0].ancla_lat !== null)
    ? { lat: Number(anclas[0].ancla_lat), lng: Number(anclas[0].ancla_lng) }
    : null;
  const tPunto = Number.isFinite(Number(tPuntoMs)) ? new Date(Number(tPuntoMs)) : new Date();
  const completadas = [];
  const moverAncla = () => pool.query('UPDATE avance_huerta SET ancla_lat = ?, ancla_lng = ?, ancla_en = ? WHERE id = ?', [lat, lng, tPunto, avanceId]);
  if (!anterior) {
    // Primer punto de la sesión: queda como ancla, todavía no hay tramo.
    await moverAncla();
    return completadas;
  }
  const distancia = distanciaMetros_(anterior, actual);
  if (distancia < AVANCE_TRAMO_MINIMO_METROS) {
    // Sigue cerca del ancla: solo se actualiza CUÁNDO se vio ahí por última
    // vez (para medir bien la velocidad de un brinco; ver abajo).
    await pool.query('UPDATE avance_huerta SET ancla_en = ? WHERE id = ? AND (ancla_en IS NULL OR ancla_en < ?)', [tPunto, avanceId, tPunto]);
    return completadas;
  }
  // Brinco del GPS (oct-2026: el CUADRO 05, junto a las bodegas, se marcó
  // "Completado" con los brincos ida y vuelta de la ubicación "de red"): un
  // tramo que implicaría ir a más de VELOCIDAD_MAX_TRACTOR_MS NO suma avance.
  // Mismo criterio que filtrarSaltosGps_ (que no se puede usar aquí porque
  // se calcula punto por punto). Si el ancla es reciente (< 60 s) se ignora
  // el punto y el ancla se queda en el último punto bueno; si ya pasó más
  // tiempo (de verdad se movió, p.ej. tras un hueco sin señal), solo se
  // reubica el ancla, sin acreditar ese tramo.
  const anclaEn = anclas[0].ancla_en ? new Date(anclas[0].ancla_en) : null;
  if (anclaEn && distancia > SALTO_GPS_MIN_METROS) {
    const dt = (tPunto.getTime() - anclaEn.getTime()) / 1000;
    if (dt <= 0 || distancia / dt > VELOCIDAD_MAX_TRACTOR_MS) {
      if (dt < 60) return completadas;
      await moverAncla();
      return completadas;
    }
  }
  await moverAncla();
  if (cuadros.length === 0) return completadas;
  for (const c of cuadros) {
    const poligono = parsearPoligono_(c.poligono);
    // Ver avanceDeTramo_: solo la parte del tramo DENTRO del cuadro, en
    // fracción de pasada (atravesada completa = 1).
    const tramo = avanceDeTramo_(anterior, actual, poligono, c.direccion_surcos);
    if (tramo.pasadas <= 0) continue;
    const [actividades] = await pool.query(
      `SELECT id, trabajo, intervalo_surcos, avance_metros, avance_pasadas, equipo_codigo, operador_nombre FROM huerta_actividades WHERE cuadro_id = ? AND estado = 'pendiente'`,
      [c.id]
    );
    for (const act of actividades) {
      if (!mismoTrabajoAvance_(avanceTrabajo, act.trabajo)) continue; // solo la actividad de ESTE recorrido
      if (!coincideConAsignado_(act.equipo_codigo, avanceEquipo) || !coincideConAsignado_(act.operador_nombre, avanceNombre)) continue;
      const necesarias = pasadasNecesarias_(c.surcos, act.intervalo_surcos);
      await pool.query(
        `INSERT INTO huerta_actividades_aportes (actividad_id, avance_id, pasadas, metros, primera_en, ultima_en) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE pasadas = pasadas + VALUES(pasadas), metros = metros + VALUES(metros), ultima_en = VALUES(ultima_en)`,
        [act.id, avanceId, Math.round(tramo.pasadas * 10000) / 10000, Math.round(tramo.metros * 100) / 100, tPunto, tPunto]
      );
      await pool.query(
        `INSERT INTO huerta_actividades_aportes_dia (actividad_id, avance_id, dia, pasadas, metros) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE pasadas = pasadas + VALUES(pasadas), metros = metros + VALUES(metros)`,
        [act.id, avanceId, diaMexico_(tPunto), Math.round(tramo.pasadas * 10000) / 10000, Math.round(tramo.metros * 100) / 100]
      );
      const nuevasPasadas = (Number(act.avance_pasadas) || 0) + tramo.pasadas;
      const nuevosMetros = (Number(act.avance_metros) || 0) + tramo.metros;
      // Cuadro SIN surcos capturados (necesarias === null): ya NO se
      // completa solo con pasar por él (petición de Carlos, oct-2026). Se
      // queda pendiente, pero las pasadas SÍ se siguen sumando, para que en
      // cuanto Carlos capture sus surcos (actualizarSurcosCuadro) el %
      // refleje lo que ya se trabajó.
      const completado = necesarias !== null && nuevasPasadas >= necesarias - margenCompletado_(necesarias);
      if (completado) {
        await pool.query(
          `UPDATE huerta_actividades SET estado = 'completado', completado_en = NOW(), avance_id = ?, avance_metros = ?, avance_pasadas = ? WHERE id = ?`,
          [avanceId, nuevosMetros, Math.min(nuevasPasadas, necesarias), act.id]
        );
        completadas.push({ id: act.id, cuadroNombre: c.cuadroNombre, trabajo: act.trabajo });
      } else {
        await pool.query('UPDATE huerta_actividades SET avance_metros = ?, avance_pasadas = ? WHERE id = ?', [nuevosMetros, nuevasPasadas, act.id]);
      }
    }
  }
  return completadas;
}

// ------------------------------------------------------------
// Recalcula DESDE CERO el avance de las actividades de cuadros, a partir
// del histórico de GPS ya guardado (avance_huerta_puntos), con las reglas
// actuales de marcarCuadrosCompletadosPorPunto_ (margen chico de borde,
// cuadros sin surcos ya no se completan solos). Petición de Carlos
// (oct-2026): corregir las actividades que quedaron "Completado" con la
// regla vieja solo por haber pasado por la orilla del cuadro.
//
// Por cada actividad: toma solo los recorridos de ESA huerta que
// coincidan con el equipo/operador asignado (si tiene), y de cada uno solo
// los puntos capturados DESDE que se creó la actividad (igual que en vivo:
// nada de "adelantar" con recorridos de antes). Suma metros con
// avanceDeTramo_ (pasadas) en orden cronológico; si llega a las pasadas
// necesarias, la marca completada con la hora del punto en que lo alcanzó.
//
// aplicar = false -> NO cambia nada, solo regresa la lista de cambios que
// HARÍA (para revisarlos antes). aplicar = true -> además los guarda.
// Termina en "_" a propósito: no se expone por HTTP (ver server.js); solo
// la usa el script recalcular_avance_cuadros_nube.js.
// opciones.cuadroId (opcional): solo las actividades de ese cuadro (lo usa
// guardarDireccionSurcosCuadro para recalcular en cuanto cambia la
// dirección de sus surcos).
// Oct-2026 (Carlos: "en completado no viene cuántas pasadas hizo ni con qué
// equipos"): cuántas pasadas aportó cada recorrido (equipo + operador) a
// cada actividad. La llena el avance en vivo y el recálculo.
async function guardarAportesActividad_(actividadId, aportes) {
  await pool.query('DELETE FROM huerta_actividades_aportes WHERE actividad_id = ?', [actividadId]);
  await pool.query('DELETE FROM huerta_actividades_aportes_dia WHERE actividad_id = ?', [actividadId]);
  for (const [avanceId, ap] of Object.entries(aportes || {})) {
    await pool.query(
      'INSERT INTO huerta_actividades_aportes (actividad_id, avance_id, pasadas, metros, primera_en, ultima_en) VALUES (?, ?, ?, ?, ?, ?)',
      [actividadId, Number(avanceId), Math.round(ap.pasadas * 10000) / 10000, Math.round(ap.metros * 100) / 100, ap.primera, ap.ultima]
    );
    for (const [dia, d] of Object.entries(ap.dias || {})) {
      await pool.query(
        'INSERT INTO huerta_actividades_aportes_dia (actividad_id, avance_id, dia, pasadas, metros) VALUES (?, ?, ?, ?, ?)',
        [actividadId, Number(avanceId), dia, Math.round(d.pasadas * 10000) / 10000, Math.round(d.metros * 100) / 100]
      );
    }
  }
}

// Día (YYYY-MM-DD) en hora de México de un instante (puntos de GPS).
function diaMexico_(fecha) {
  const d = fecha instanceof Date ? fecha : new Date(fecha);
  if (isNaN(d.getTime())) return fechaMexico_();
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
// Día de un avance a mano: la fecha se guardó tal cual la capturaron (sin zona),
// así que se toma la fecha "de reloj" con que se lee de la base.
function diaLocal_(fecha) {
  const d = fecha instanceof Date ? fecha : new Date(fecha);
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}
function sumarDia_(ap, dia, pasadas, metros) {
  const dd = ap.dias || (ap.dias = {});
  const x = dd[dia] || (dd[dia] = { pasadas: 0, metros: 0 });
  x.pasadas += pasadas; x.metros += metros;
}

// ---- Avance a mano (nov-2026, Carlos) ----
// El operador no pudo usar la app: se registra en el Panel un recorrido sin GPS
// con los cuadros que trabajó (y su %) para una actividad; cuenta para el avance
// de esos cuadros igual que el GPS y el recálculo no lo borra.
// data: { huerta, trabajo, equipo, operador, fecha 'YYYY-MM-DD', horaInicio 'HH:MM', horaFin, cuadros: [{ cuadroId, porcentaje }] }
async function registrarAvanceManual(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  data = data || {};
  const t = (v) => (v === null || v === undefined ? '' : String(v)).trim();
  const huerta = t(data.huerta), trabajo = t(data.trabajo), equipo = t(data.equipo), operador = t(data.operador);
  const fecha = t(data.fecha).slice(0, 10), hi = t(data.horaInicio) || '00:00', hf = t(data.horaFin) || hi;
  if (!huerta) return { success: false, error: 'Elige la huerta.' };
  if (!trabajo) return { success: false, error: 'Elige la actividad.' };
  if (!equipo) return { success: false, error: 'Elige el tractor.' };
  if (!operador) return { success: false, error: 'Elige el operador.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !/^\d{2}:\d{2}$/.test(hi) || !/^\d{2}:\d{2}$/.test(hf)) return { success: false, error: 'Revisa la fecha y las horas.' };
  if (hf < hi) return { success: false, error: 'La hora de fin es antes de la de inicio.' };
  if (fecha + ' ' + hi > fechaMexico_() + ' 23:59') return { success: false, error: 'La fecha no puede ser futura.' };
  const lista = (Array.isArray(data.cuadros) ? data.cuadros : []).map((c) => ({ cuadroId: Number(c.cuadroId) || 0, porcentaje: Number(c.porcentaje) }))
    .filter((c) => c.cuadroId);
  if (!lista.length) return { success: false, error: 'Marca al menos un cuadro.' };
  if (lista.some((c) => !(c.porcentaje > 0 && c.porcentaje <= 100))) return { success: false, error: 'El % de cada cuadro va de 1 a 100.' };
  const [acts] = await pool.query(
    `SELECT a.id, a.cuadro_id, a.trabajo, c.nombre AS cuadro FROM huerta_actividades a JOIN huerta_cuadros c ON c.id = a.cuadro_id
      WHERE LOWER(TRIM(a.huerta)) = LOWER(TRIM(?)) AND a.cuadro_id IN (?)`, [huerta, lista.map((c) => c.cuadroId)]);
  const sinActividad = [];
  const filas = [];
  for (const c of lista) {
    const act = acts.find((a) => a.cuadro_id === c.cuadroId && mismoTrabajoAvance_(trabajo, a.trabajo));
    if (!act) { const [[cu]] = await pool.query('SELECT nombre FROM huerta_cuadros WHERE id = ?', [c.cuadroId]); sinActividad.push(cu ? cu.nombre : '#' + c.cuadroId); continue; }
    filas.push({ actividadId: act.id, porcentaje: Math.round(c.porcentaje * 100) / 100, cuadroId: c.cuadroId });
  }
  if (sinActividad.length) return { success: false, error: 'Estos cuadros no tienen la actividad "' + trabajo + '" planeada: ' + sinActividad.join(', ') + '. Asígnala primero en "Planificar trabajo".' };
  const [ins] = await pool.query(
    `INSERT INTO avance_huerta (huerta, nombre, trabajo, porcentaje, fecha_inicio, fecha_fin, codigo_unidad, manual, capturado_por)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 1, ?)`, [huerta, operador, trabajo, fecha + ' ' + hi + ':00', fecha + ' ' + hf + ':00', equipo, nombreUsuario || null]);
  for (const f of filas) await pool.query('INSERT INTO huerta_actividades_manual (avance_id, actividad_id, porcentaje) VALUES (?, ?, ?)', [ins.insertId, f.actividadId, f.porcentaje]);
  for (const cid of Array.from(new Set(filas.map((f) => f.cuadroId)))) await recalcularAvanceActividadesHuerta_(true, { cuadroId: cid });
  await registrarAuditoria_('avance_huerta', String(ins.insertId), 'avance_manual', nombreUsuario,
    huerta + ' · ' + trabajo + ' · ' + equipo + ' · ' + operador + ' · ' + fecha + ' ' + hi + '-' + hf + ' · ' + filas.length + ' cuadro(s)');
  return { success: true, id: ins.insertId, cuadros: filas.length };
}

// Avances a mano de una huerta (para verlos y poder borrarlos).
async function getAvancesManuales(code, nombreUsuario, huerta) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const [rows] = await pool.query(
    `SELECT ah.id, ah.nombre, ah.trabajo, ah.fecha_inicio, ah.fecha_fin, ah.codigo_unidad, ah.capturado_por, m.unidad,
            GROUP_CONCAT(CONCAT(c.nombre, ' ', ROUND(x.porcentaje), '%') ORDER BY c.nombre SEPARATOR ', ') AS cuadros
       FROM avance_huerta ah
       LEFT JOIN maquinaria m ON m.codigo_unidad = ah.codigo_unidad
       LEFT JOIN huerta_actividades_manual x ON x.avance_id = ah.id
       LEFT JOIN huerta_actividades a ON a.id = x.actividad_id
       LEFT JOIN huerta_cuadros c ON c.id = a.cuadro_id
      WHERE ah.manual = 1 AND LOWER(TRIM(ah.huerta)) = LOWER(TRIM(?))
      GROUP BY ah.id ORDER BY ah.fecha_inicio DESC LIMIT 100`, [(huerta || '').toString()]);
  return rows.map((r) => ({ id: r.id, operador: r.nombre, trabajo: r.trabajo || '', equipo: r.unidad || r.codigo_unidad || '', inicio: isoOrNull(r.fecha_inicio), fin: isoOrNull(r.fecha_fin),
    capturadoPor: r.capturado_por || '', cuadros: r.cuadros || '' }));
}

// ---- Predicción de avance (nov-2026, Carlos) ----
// Tractores asignados a cada actividad desde una fecha, rendimiento estimado
// por tractor y actividad (ha/día; sin él se usa su promedio real) y domingos
// trabajados. El cálculo de la predicción se hace en el Panel con el avance
// por día (getActividadesHuerta → porDia).
const fechaValida_ = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')) && !isNaN(new Date(String(f) + 'T12:00:00Z').getTime());

async function getPlanAvance(code, nombreUsuario, huerta) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const h = (huerta || '').toString().trim();
  const [asig] = await pool.query(
    `SELECT p.id, p.codigo_unidad, m.unidad, p.trabajo, DATE_FORMAT(p.desde, '%Y-%m-%d') AS desde, p.creado_por
       FROM avance_plan_tractores p LEFT JOIN maquinaria m ON m.codigo_unidad = p.codigo_unidad
      WHERE LOWER(TRIM(p.huerta)) = LOWER(TRIM(?)) ORDER BY p.desde, p.id`, [h]);
  const [rend] = await pool.query(
    'SELECT trabajo, codigo_unidad, ha_dia FROM avance_plan_rendimientos WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?))', [h]);
  const [dias] = await pool.query(
    "SELECT DATE_FORMAT(dia, '%Y-%m-%d') AS dia FROM avance_plan_dias_extra WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) ORDER BY dia", [h]);
  return {
    asignaciones: asig.map((r) => ({ id: r.id, equipoCodigo: r.codigo_unidad, equipo: r.unidad || r.codigo_unidad, trabajo: r.trabajo || '', desde: r.desde, creadoPor: r.creado_por || '' })),
    rendimientos: rend.map((r) => ({ trabajo: r.trabajo, equipoCodigo: r.codigo_unidad, haDia: Number(r.ha_dia) })),
    diasExtra: dias.map((r) => r.dia),
  };
}

// data: { huerta, equipo (código), trabajo ('' = sacarlo de toda actividad), desde 'YYYY-MM-DD' }
// Mover un tractor a otra actividad = asignarlo de nuevo con otra fecha.
async function asignarTractorPlan(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  data = data || {};
  const huerta = (data.huerta || '').toString().trim();
  const equipo = (data.equipo || '').toString().trim();
  const trabajo = (data.trabajo || '').toString().trim();
  const desde = (data.desde || '').toString().slice(0, 10);
  if (!huerta) return { success: false, error: 'Elige la huerta.' };
  if (!equipo) return { success: false, error: 'Elige el tractor.' };
  if (!fechaValida_(desde)) return { success: false, error: 'Revisa la fecha "desde".' };
  const [[m]] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad = ?', [equipo]);
  if (!m) return { success: false, error: 'Ese tractor ya no existe en Maquinaria.' };
  await pool.query(
    `INSERT INTO avance_plan_tractores (huerta, codigo_unidad, trabajo, desde, creado_por) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE trabajo = VALUES(trabajo), creado_por = VALUES(creado_por)`,
    [huerta, equipo, trabajo, desde, nombreUsuario || null]);
  return { success: true };
}

async function eliminarAsignacionPlan(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const [r] = await pool.query('DELETE FROM avance_plan_tractores WHERE id = ?', [Number(id) || 0]);
  return r.affectedRows ? { success: true } : { success: false, error: 'Esa asignación ya no existe.' };
}

// haDia vacío/null = quitar el estimado (vuelve a usar el promedio real).
async function guardarRendimientoTractor(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  data = data || {};
  const huerta = (data.huerta || '').toString().trim();
  const trabajo = (data.trabajo || '').toString().trim();
  const equipo = (data.equipo || '').toString().trim();
  if (!huerta || !trabajo || !equipo) return { success: false, error: 'Faltan huerta, actividad o tractor.' };
  if (data.haDia === null || data.haDia === undefined || data.haDia === '') {
    await pool.query('DELETE FROM avance_plan_rendimientos WHERE huerta = ? AND trabajo = ? AND codigo_unidad = ?', [huerta, trabajo, equipo]);
    return { success: true, haDia: null };
  }
  const ha = Number(data.haDia);
  if (!(ha > 0 && ha < 1000)) return { success: false, error: 'El rendimiento debe ser mayor a 0 ha/día.' };
  await pool.query(
    `INSERT INTO avance_plan_rendimientos (huerta, trabajo, codigo_unidad, ha_dia, actualizado_por) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE ha_dia = VALUES(ha_dia), actualizado_por = VALUES(actualizado_por)`,
    [huerta, trabajo, equipo, Math.round(ha * 1000) / 1000, nombreUsuario || null]);
  return { success: true, haDia: Math.round(ha * 1000) / 1000 };
}

// Domingo (u otro día) que sí se trabaja: { huerta, dia, quitar }
async function guardarDiaExtraPlan(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  data = data || {};
  const huerta = (data.huerta || '').toString().trim();
  const dia = (data.dia || '').toString().slice(0, 10);
  if (!huerta) return { success: false, error: 'Elige la huerta.' };
  if (!fechaValida_(dia)) return { success: false, error: 'Revisa la fecha.' };
  if (data.quitar) await pool.query('DELETE FROM avance_plan_dias_extra WHERE huerta = ? AND dia = ?', [huerta, dia]);
  else await pool.query('INSERT IGNORE INTO avance_plan_dias_extra (huerta, dia) VALUES (?, ?)', [huerta, dia]);
  return { success: true };
}

async function eliminarAvanceManual(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const [[av]] = await pool.query('SELECT id, huerta FROM avance_huerta WHERE id = ? AND manual = 1', [Number(id) || 0]);
  if (!av) return { success: false, error: 'Ese avance a mano ya no existe.' };
  const [cuadros] = await pool.query('SELECT DISTINCT a.cuadro_id FROM huerta_actividades_manual x JOIN huerta_actividades a ON a.id = x.actividad_id WHERE x.avance_id = ?', [av.id]);
  await pool.query('DELETE FROM huerta_actividades_manual WHERE avance_id = ?', [av.id]);
  await pool.query('DELETE FROM huerta_actividades_aportes WHERE avance_id = ?', [av.id]);
  await pool.query('DELETE FROM huerta_actividades_aportes_dia WHERE avance_id = ?', [av.id]);
  await pool.query('DELETE FROM avance_huerta WHERE id = ?', [av.id]);
  for (const c of cuadros) await recalcularAvanceActividadesHuerta_(true, { cuadroId: c.cuadro_id });
  await registrarAuditoria_('avance_huerta', String(av.id), 'borrar_av_manual', nombreUsuario, av.huerta);
  return { success: true };
}

async function recalcularAvanceActividadesHuerta_(aplicar, opciones) {
  const soloCuadro = opciones && Number(opciones.cuadroId) ? Number(opciones.cuadroId) : null;
  const soloHuerta = !soloCuadro && opciones && opciones.huerta ? String(opciones.huerta).trim().toLowerCase() : null;
  // Dic-2026: solo las actividades de estos trabajos (y solo se leen los recorridos que les sirven).
  const soloTrabajos = opciones && Array.isArray(opciones.trabajos) && opciones.trabajos.length ? opciones.trabajos : null;
  const [acts] = await pool.query(
    `SELECT a.id, a.huerta, a.trabajo, a.estado, a.creado_en, a.completado_en, a.intervalo_surcos, a.avance_metros, a.avance_pasadas,
            a.avance_id, a.equipo_codigo, a.operador_nombre, c.nombre AS cuadroNombre, c.poligono, c.surcos, c.direccion_surcos
     FROM huerta_actividades a JOIN huerta_cuadros c ON c.id = a.cuadro_id
     ${soloCuadro ? 'WHERE c.id = ?' : soloHuerta ? 'WHERE LOWER(TRIM(a.huerta)) = ?' : ''}
     ORDER BY a.huerta, c.nombre, a.id`,
    soloCuadro ? [soloCuadro] : soloHuerta ? [soloHuerta] : []
  );
  if (soloTrabajos) { const quedan = acts.filter((a) => soloTrabajos.some((t) => mismoTrabajoAvance_(t, a.trabajo))); acts.length = 0; quedan.forEach((a) => acts.push(a)); }
  const sesionesPorHuerta = {};
  async function sesionesDe_(huerta) {
    const clave = (huerta || '').toString().trim().toLowerCase();
    if (sesionesPorHuerta[clave]) return sesionesPorHuerta[clave];
    let [sesiones] = await pool.query(
      'SELECT id, nombre, codigo_unidad, trabajo, fecha_inicio, fecha_fin, manual FROM avance_huerta WHERE LOWER(TRIM(huerta)) = ? ORDER BY fecha_inicio, id',
      [clave]
    );
    if (soloTrabajos) sesiones = sesiones.filter((x) => x.manual || soloTrabajos.some((t) => mismoTrabajoAvance_(x.trabajo, t)));
    const ids = sesiones.map((x) => x.id);
    // Avance a mano (nov-2026): % por actividad de cada recorrido manual.
    const manuales = sesiones.filter((x) => x.manual).map((x) => x.id);
    const manualPorSesion = {};
    if (manuales.length) {
      const [mm] = await pool.query('SELECT avance_id, actividad_id, porcentaje FROM huerta_actividades_manual WHERE avance_id IN (?)', [manuales]);
      mm.forEach((m) => { (manualPorSesion[m.avance_id] = manualPorSesion[m.avance_id] || {})[m.actividad_id] = Number(m.porcentaje) || 0; });
    }
    const puntosPorSesion = {};
    if (ids.length) {
      const [puntos] = await pool.query(
        'SELECT avance_id, lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id IN (?) ORDER BY avance_id, capturado_en, id',
        [ids]
      );
      puntos.forEach((p) => {
        if (!puntosPorSesion[p.avance_id]) puntosPorSesion[p.avance_id] = [];
        puntosPorSesion[p.avance_id].push({ lat: Number(p.lat), lng: Number(p.lng), t: new Date(p.capturado_en) });
      });
    }
    sesionesPorHuerta[clave] = sesiones.map((x) => ({ ...x, manualPct: x.manual ? (manualPorSesion[x.id] || {}) : null, puntos: filtrarSaltosGps_(puntosPorSesion[x.id] || []) }));
    return sesionesPorHuerta[clave];
  }

  const cambios = [];
  for (const a of acts) {
    const poligono = parsearPoligono_(a.poligono);
    const necesarias = pasadasNecesarias_(a.surcos, a.intervalo_surcos);
    const desde = new Date(a.creado_en);
    const sesiones = await sesionesDe_(a.huerta);
    let pasadas = 0;
    let metros = 0;
    let completadoEn = null;
    let avanceIdCompleto = null;
    const aportes = {}; // avance_id -> {pasadas, metros, primera, ultima} (oct-2026: quién aportó)
    for (const ses of sesiones) {
      if (completadoEn) break;
      if (ses.manualPct) {
        // Avance capturado a mano en el Panel: cuenta para la actividad que se eligió
        // (sin revisar equipo/operador asignados: quien lo capturó eligió los cuadros).
        const pct = ses.manualPct[a.id];
        if (pct === undefined) continue;
        const t = new Date(ses.fecha_fin || ses.fecha_inicio);
        const extra = necesarias !== null ? necesarias * pct / 100 : 0;
        pasadas += extra;
        const ap = aportes[ses.id] || (aportes[ses.id] = { pasadas: 0, metros: 0, primera: t, ultima: t });
        ap.pasadas += extra;
        sumarDia_(ap, diaLocal_(t), extra, 0);
        if ((necesarias !== null && pasadas >= necesarias - margenCompletado_(necesarias)) || (necesarias === null && pct >= 100)) {
          completadoEn = t;
          avanceIdCompleto = ses.id;
        }
        continue;
      }
      if (!mismoTrabajoAvance_(ses.trabajo, a.trabajo)) continue; // solo recorridos de ESTA actividad
      if (!coincideConAsignado_(a.equipo_codigo, ses.codigo_unidad) || !coincideConAsignado_(a.operador_nombre, ses.nombre)) continue;
      for (const [pa, pb] of tramosDeRecorrido_(ses.puntos)) {
        if (pb.t < desde) continue;
        const tramo = avanceDeTramo_(pa, pb, poligono, a.direccion_surcos);
        if (tramo.pasadas <= 0) continue;
        pasadas += tramo.pasadas;
        metros += tramo.metros;
        const ap = aportes[ses.id] || (aportes[ses.id] = { pasadas: 0, metros: 0, primera: pb.t, ultima: pb.t });
        ap.pasadas += tramo.pasadas; ap.metros += tramo.metros; ap.ultima = pb.t;
        sumarDia_(ap, diaMexico_(pb.t), tramo.pasadas, tramo.metros);
        if (necesarias !== null && pasadas >= necesarias - margenCompletado_(necesarias)) {
          completadoEn = pb.t;
          avanceIdCompleto = ses.id;
          break;
        }
      }
    }
    const nuevoEstado = completadoEn ? 'completado' : 'pendiente';
    const nuevasPasadas = Math.round((completadoEn ? Math.min(pasadas, necesarias) : pasadas) * 10000) / 10000;
    const nuevosMetros = Math.round(metros * 100) / 100;
    const pasadasAntes = Number(a.avance_pasadas) || 0;
    // Quién aportó (equipo/operador de cada recorrido): se reescribe siempre
    // al aplicar, aunque el estado no cambie.
    if (aplicar) await guardarAportesActividad_(a.id, aportes);
    // Una actividad que YA estaba completada y lo sigue estando se deja
    // tal cual (no se le mueve la fecha de completado).
    if (a.estado === 'completado' && nuevoEstado === 'completado') continue;
    if (a.estado === nuevoEstado && Math.abs(pasadasAntes - nuevasPasadas) < 0.001) continue;
    const pct = necesarias ? Math.round(Math.max(0, Math.min(100, (nuevasPasadas / necesarias) * 100)) * 100) / 100 : null;
    cambios.push({
      id: a.id, huerta: a.huerta, cuadro: a.cuadroNombre, trabajo: a.trabajo,
      estadoAntes: a.estado, estadoDespues: nuevoEstado, avanceIdAntes: a.avance_id || null, completadoEnAntes: a.completado_en || null,
      pasadasDespues: Math.round(nuevasPasadas * 100) / 100, pasadasNecesarias: necesarias,
      porcentajeDespues: pct, sinSurcos: necesarias === null,
    });
    if (aplicar) {
      if (nuevoEstado === 'completado') {
        await pool.query(
          `UPDATE huerta_actividades SET estado = 'completado', completado_en = ?, avance_id = ?, avance_metros = ?, avance_pasadas = ? WHERE id = ?`,
          [completadoEn, avanceIdCompleto, nuevosMetros, nuevasPasadas, a.id]
        );
      } else {
        await pool.query(
          `UPDATE huerta_actividades SET estado = 'pendiente', completado_en = NULL, avance_id = NULL, avance_metros = ?, avance_pasadas = ? WHERE id = ?`,
          [nuevosMetros, nuevasPasadas, a.id]
        );
      }
    }
  }
  return cambios;
}

// ------------------------------------------------------------
// Dic-2026 (Carlos): secciones de cuadros (agrupan varios cuadros para
// seleccionarlos de un jalón al planear o al registrar avance a mano).
// ------------------------------------------------------------
async function getSeccionesHuerta(code, nombreUsuario, huerta) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const [rows] = await pool.query('SELECT id, nombre, cuadros FROM huerta_secciones WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) ORDER BY nombre', [String(huerta || '')]);
  return rows.map((r) => { let c = []; try { c = JSON.parse(r.cuadros || '[]'); } catch (e) { c = []; } return { id: r.id, nombre: r.nombre, cuadros: c.map(Number).filter(Boolean) }; });
}
async function guardarSeccionHuerta(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  data = data || {};
  const huerta = String(data.huerta || '').trim();
  const nombre = String(data.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  if (!huerta || !nombre) return { success: false, error: 'Escribe el nombre de la sección.' };
  const ids = Array.from(new Set((Array.isArray(data.cuadros) ? data.cuadros : []).map(Number).filter(Boolean)));
  if (!ids.length) return { success: false, error: 'Marca al menos un cuadro de la sección.' };
  const [val] = await pool.query('SELECT id FROM huerta_cuadros WHERE id IN (?) AND LOWER(TRIM(huerta)) = LOWER(TRIM(?))', [ids, huerta]);
  const buenos = val.map((v) => v.id);
  const id = Number(data.id) || 0;
  const [[dup]] = await pool.query('SELECT id FROM huerta_secciones WHERE LOWER(TRIM(huerta)) = LOWER(TRIM(?)) AND nombre = ? AND id <> ?', [huerta, nombre, id]);
  if (dup) return { success: false, error: 'Ya hay una sección con ese nombre en esta huerta.' };
  if (id) await pool.query('UPDATE huerta_secciones SET nombre = ?, cuadros = ? WHERE id = ?', [nombre, JSON.stringify(buenos), id]);
  else await pool.query('INSERT INTO huerta_secciones (huerta, nombre, cuadros, creado_por) VALUES (?, ?, ?, ?)', [huerta, nombre, JSON.stringify(buenos), (nombreUsuario || '').toString().slice(0, 255)]);
  return { success: true, secciones: await getSeccionesHuerta(code, nombreUsuario, huerta) };
}
async function eliminarSeccionHuerta(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const [[r]] = await pool.query('SELECT huerta FROM huerta_secciones WHERE id = ?', [Number(id) || 0]);
  if (!r) return { success: false, error: 'No existe esa sección.' };
  await pool.query('DELETE FROM huerta_secciones WHERE id = ?', [Number(id)]);
  return { success: true, secciones: await getSeccionesHuerta(code, nombreUsuario, r.huerta) };
}

// ------------------------------------------------------------
// Dic-2026 (Carlos): reporte de recorridos "de más": el cuadro ya tenía
// completas las pasadas de esa actividad y el tractor siguió pasando con la
// misma actividad (casi siempre el operador ya hacía otra y no la cambió en
// la app). Desde aquí se le cambia la actividad al recorrido (completo o
// desde una hora) y se recalcula el avance de la huerta.
// ------------------------------------------------------------
// Dic-2026 (e253): para no tumbar el servidor (502) con huertas de mucho historial:
// recorrido por recorrido (sus puntos se leen y se sueltan), tramo por tramo con un
// filtro rápido por la caja del cuadro, y en segundo plano: el Panel pregunta cada
// pocos segundos hasta que esté listo.
const RDM_TRABAJOS_ = new Map(); // clave -> { listo, resultado, error, en }
function cajaPoligono_(pol) {
  const lats = pol.map((p) => p.lat), lngs = pol.map((p) => p.lng);
  const m = 0.0003; // ~30 m de holgura
  return { a: Math.min(...lats) - m, b: Math.max(...lats) + m, c: Math.min(...lngs) - m, d: Math.max(...lngs) + m };
}
function tramoTocaCaja_(pa, pb, k) {
  return !(Math.max(pa.lat, pb.lat) < k.a || Math.min(pa.lat, pb.lat) > k.b || Math.max(pa.lng, pb.lng) < k.c || Math.min(pa.lng, pb.lng) > k.d);
}
async function calcularRecorridosDeMas_(clave, d1, d2) {
  const lim1 = new Date(d1 + 'T00:00:00-06:00'), lim2 = new Date(d2 + 'T23:59:59-06:00');
  const [cat] = await pool.query('SELECT DISTINCT trabajo FROM actividades_catalogo ORDER BY trabajo');
  const actividades = cat.map((c) => c.trabajo);
  const [acts] = await pool.query(
    `SELECT a.id, a.trabajo, a.completado_en, a.intervalo_surcos, a.equipo_codigo, a.operador_nombre, c.id AS cuadroId, c.nombre AS cuadro, c.poligono, c.surcos, c.direccion_surcos
       FROM huerta_actividades a JOIN huerta_cuadros c ON c.id = a.cuadro_id
      WHERE LOWER(TRIM(a.huerta)) = ? AND a.estado = 'completado' AND a.completado_en IS NOT NULL AND a.completado_en <= ?
      ORDER BY c.nombre, a.id`, [clave, lim2]);
  const listas = acts.map((a) => {
    const pol = parsearPoligono_(a.poligono);
    return { ...a, necesarias: pasadasNecesarias_(a.surcos, a.intervalo_surcos), pol, caja: pol && pol.length >= 3 ? cajaPoligono_(pol) : null, completo: new Date(a.completado_en) };
  }).filter((a) => a.necesarias !== null && a.caja);
  const filas = [];
  if (!listas.length) return { desde: d1, hasta: d2, filas, actividades };
  const [sesiones] = await pool.query(
    `SELECT id, nombre, codigo_unidad, trabajo, fecha_inicio, fecha_fin FROM avance_huerta
      WHERE LOWER(TRIM(huerta)) = ? AND COALESCE(manual, 0) = 0 AND fecha_inicio <= ? AND COALESCE(fecha_fin, fecha_inicio) >= ?
      ORDER BY fecha_inicio, id`, [clave, lim2, lim1]);
  for (const s of sesiones) {
    const fin = new Date(s.fecha_fin || s.fecha_inicio);
    const aplican = listas.filter((a) => mismoTrabajoAvance_(s.trabajo, a.trabajo) && fin > a.completo
      && coincideConAsignado_(a.equipo_codigo, s.codigo_unidad) && coincideConAsignado_(a.operador_nombre, s.nombre));
    if (!aplican.length) continue;
    const [pts] = await pool.query('SELECT lat, lng, capturado_en FROM avance_huerta_puntos WHERE avance_id = ? ORDER BY capturado_en, id', [s.id]);
    const tramos = tramosDeRecorrido_(filtrarSaltosGps_(pts.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng), t: new Date(p.capturado_en) }))));
    for (const a of aplican) {
      let extra = 0, desdeT = null;
      for (const [pa, pb] of tramos) {
        if (pb.t <= a.completo || pb.t < lim1 || pa.t > lim2) continue;
        if (!tramoTocaCaja_(pa, pb, a.caja)) continue;
        const tr = avanceDeTramo_(pa, pb, a.pol, a.direccion_surcos);
        if (tr.pasadas <= 0) continue;
        extra += tr.pasadas;
        if (!desdeT) desdeT = pa.t < a.completo ? a.completo : pa.t;
      }
      if (extra < 0.5) continue;
      filas.push({ avanceId: s.id, fecha: isoOrNull(s.fecha_inicio), fin: isoOrNull(s.fecha_fin), operador: s.nombre || '', equipo: s.codigo_unidad || '', trabajo: s.trabajo || '',
        cuadro: a.cuadro, cuadroId: a.cuadroId, necesarias: Math.round(a.necesarias * 100) / 100, pasadasTotales: Math.round((a.necesarias + extra) * 100) / 100,
        deMas: Math.round(extra * 100) / 100, desdeHora: isoOrNull(desdeT), completadoEn: isoOrNull(a.completado_en) });
    }
    await new Promise((r) => setImmediate(r)); // deja respirar al servidor entre recorridos
  }
  filas.sort((x, y) => String(y.fecha).localeCompare(String(x.fecha)) || x.cuadro.localeCompare(y.cuadro, 'es', { numeric: true }));
  return { desde: d1, hasta: d2, filas, actividades };
}
// En el Panel se llama buscarRecorridosDeMas (no "get..."): así no la contesta la copia sin internet.
async function buscarRecorridosDeMas(code, nombreUsuario, huerta, desde, hasta) { return getRecorridosDeMas(code, nombreUsuario, huerta, desde, hasta, false); }
async function getRecorridosDeMas(code, nombreUsuario, huerta, desde, hasta, esperar) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  const clave = String(huerta || '').trim().toLowerCase();
  if (!clave) return { success: false, error: 'Elige la huerta.' };
  const ymd = (t) => /^\d{4}-\d{2}-\d{2}$/.test(String(t || '')) ? t : null;
  const d1 = ymd(desde) || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const d2 = ymd(hasta) || new Date().toISOString().slice(0, 10);
  const k = clave + '|' + d1 + '|' + d2;
  for (const [kk, v] of RDM_TRABAJOS_) if (Date.now() - v.en > 10 * 60000) RDM_TRABAJOS_.delete(kk); // limpia viejos
  let job = RDM_TRABAJOS_.get(k);
  // Un resultado de hace más de 20 s (o un error) se vuelve a calcular.
  if (job && job.listo && Date.now() - job.en > 20000) { RDM_TRABAJOS_.delete(k); job = null; }
  if (!job) {
    job = { listo: false, en: Date.now() };
    job.promesa = calcularRecorridosDeMas_(clave, d1, d2)
      .then((r) => { job.resultado = r; job.listo = true; job.en = Date.now(); })
      .catch((e) => { job.error = (e && e.message) || String(e); job.listo = true; job.en = Date.now(); });
    RDM_TRABAJOS_.set(k, job);
  }
  if (esperar && !job.listo) await job.promesa;
  if (!job.listo) return { success: true, enProceso: true, desde: d1, hasta: d2 };
  RDM_TRABAJOS_.delete(k);
  if (job.error) return { success: false, error: 'No se pudo calcular: ' + job.error };
  return Object.assign({ success: true }, job.resultado);
}
let CAMBIO_ACTIVIDAD_ESPERAR_ = false; // las pruebas lo prenden para esperar el recálculo
function esperarRecalculoCambioActividad_(v) { CAMBIO_ACTIVIDAD_ESPERAR_ = !!v; }
// Cambia la actividad de un recorrido (todo, o desde una hora: lo de antes se queda como estaba).
async function cambiarActividadRecorrido(code, nombreUsuario, avanceId, trabajo, desdeIso) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const nuevo = String(trabajo || '').trim().slice(0, 255);
  if (!nuevo) return { success: false, error: 'Elige la actividad correcta.' };
  const [[s]] = await pool.query('SELECT * FROM avance_huerta WHERE id = ?', [Number(avanceId) || 0]);
  if (!s) return { success: false, error: 'No se encontró ese recorrido.' };
  if (Number(s.manual)) return { success: false, error: 'Ese es un avance a mano: bórralo y regístralo otra vez con la actividad correcta.' };
  const anterior = s.trabajo || '';
  let desde = desdeIso ? new Date(desdeIso) : null;
  if (desde && isNaN(desde.getTime())) desde = null;
  let idCambiado = s.id;
  if (desde && desde > new Date(s.fecha_inicio) && (!s.fecha_fin || desde < new Date(s.fecha_fin))) {
    // Se parte el recorrido: de "desde" en adelante es otro recorrido con la actividad nueva.
    const [ins] = await pool.query('INSERT INTO avance_huerta (huerta, nombre, trabajo, porcentaje, fecha_inicio, fecha_fin, codigo_unidad) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [s.huerta, s.nombre, nuevo, s.porcentaje, desde, s.fecha_fin, s.codigo_unidad]);
    idCambiado = ins.insertId;
    await pool.query('UPDATE avance_huerta_puntos SET avance_id = ? WHERE avance_id = ? AND capturado_en >= ?', [idCambiado, s.id, desde]);
    await pool.query('UPDATE avance_huerta SET fecha_fin = ? WHERE id = ?', [desde, s.id]);
  } else {
    await pool.query('UPDATE avance_huerta SET trabajo = ? WHERE id = ?', [nuevo, s.id]);
  }
  await registrarAuditoria_('avance_huerta', String(s.id), 'cambiar_actividad', nombreUsuario,
    s.huerta + ' · ' + (s.nombre || '') + ' · ' + anterior + ' → ' + nuevo + (idCambiado !== s.id ? ' desde ' + desde.toISOString() : ''));
  // Dic-2026: el recálculo (solo de las 2 actividades) corre aparte para contestar rápido.
  const recalculo = recalcularAvanceActividadesHuerta_(true, { huerta: s.huerta, trabajos: [anterior, nuevo] })
    .catch((e) => console.error('[cambiarActividadRecorrido] recálculo:', e && e.message));
  if (CAMBIO_ACTIVIDAD_ESPERAR_) await recalculo;
  return { success: true, avanceId: idCambiado, partido: idCambiado !== s.id };
}

async function getDepartamentosCatalogo(code, nombreUsuario) { return catalogoDepartamentos_.get(code, nombreUsuario); }
async function guardarDepartamento(code, nombreUsuario, id, data) { return catalogoDepartamentos_.guardar(code, nombreUsuario, id, data); }
async function eliminarDepartamento(code, nombreUsuario, id) { return catalogoDepartamentos_.eliminar(code, nombreUsuario, id); }

// Tipos de unidad ya NO es un catálogo simple puro — además de nombre,
// lleva una Categoría ('agricola' | 'automotriz' | sin asignar) que usa
// clasificarReporteAutomatico_ (ver arriba) para decidir solo, sin
// preguntarle nada a quien reporta desde el celular, si un reporte nuevo
// de un equipo con ese tipo de unidad es Agrícola o Automotriz — así que
// get/guardar tienen su propia implementación en vez de usar
// fabricaCatalogoSimple_ (eliminar sí la sigue usando, no cambia).
async function getTiposUnidad(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [rows] = await pool.query(
    `SELECT t.id AS Id, t.nombre AS Nombre, t.categoria AS Categoria, t.cuenta_contable_id AS CuentaContableId, t.lleva_seguro AS LlevaSeguro,
            c.nombre AS CuentaNombre, c.numero AS CuentaNumero
     FROM tipos_unidad t LEFT JOIN cuentas_contables c ON c.id = t.cuenta_contable_id ORDER BY t.nombre`
  );
  // Nov-2026: la cuenta de este tipo en cada empresa (la general es CuentaContableId).
  const [tuc] = await pool.query('SELECT tipo_id, empresa_id, cuenta_id FROM tipos_unidad_cuentas');
  return rows.map((r) => ({ Id: r.Id, Nombre: r.Nombre, Categoria: r.Categoria || '', CuentaContableId: r.CuentaContableId || null, LlevaSeguro: !!r.LlevaSeguro,
    CuentaNombre: r.CuentaNombre || '', CuentaNumero: r.CuentaNumero || '',
    CuentasPorEmpresa: tuc.filter((x) => x.tipo_id === r.Id).map((x) => ({ EmpresaId: x.empresa_id, CuentaId: x.cuenta_id })) }));
}

async function guardarTipoUnidad(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre de el tipo de unidad.' };
    const categoriaTxt = (data.categoria || '').toString().trim().toLowerCase();
    const categoria = (categoriaTxt === 'agricola' || categoriaTxt === 'automotriz') ? categoriaTxt : null;
    // Cuenta contable (oct-2026): la que se usa en la OC al proveedor y en
    // la nota de su factura para los equipos de este tipo.
    const cuentaId = Number(data.cuentaContableId) || null;
    if (cuentaId) {
      const [c] = await pool.query('SELECT id FROM cuentas_contables WHERE id = ?', [cuentaId]);
      if (!c.length) return { success: false, error: 'Esa cuenta contable ya no existe. Actualiza la página.' };
    }
    // Cuenta por empresa (nov-2026): [{ empresaId, cuentaId }] (vacío = la general).
    const porEmpresa = Array.isArray(data.cuentasPorEmpresa)
      ? data.cuentasPorEmpresa.map((x) => ({ empresaId: Number(x && x.empresaId) || 0, cuentaId: Number(x && x.cuentaId) || 0 })).filter((x) => x.empresaId && x.cuentaId)
      : null;
    // Nov-2026: ¿lleva seguro? (Seguros → Unidades). Si no viene, no se toca.
    const llevaSeguro = data.llevaSeguro === undefined || data.llevaSeguro === null ? null : (data.llevaSeguro ? 1 : 0);
    let tipoId = Number(id) || 0;
    if (tipoId) {
      await pool.query('UPDATE tipos_unidad SET nombre=?, categoria=?, cuenta_contable_id=?, lleva_seguro = COALESCE(?, lleva_seguro) WHERE id=?', [nombre, categoria, cuentaId, llevaSeguro, tipoId]);
    } else {
      const [result] = await pool.query('INSERT INTO tipos_unidad (nombre, categoria, cuenta_contable_id, lleva_seguro) VALUES (?, ?, ?, ?)', [nombre, categoria, cuentaId, llevaSeguro || 0]);
      tipoId = result.insertId;
    }
    if (porEmpresa) {
      await pool.query('DELETE FROM tipos_unidad_cuentas WHERE tipo_id = ?', [tipoId]);
      for (const x of porEmpresa) await pool.query('INSERT INTO tipos_unidad_cuentas (tipo_id, empresa_id, cuenta_id) VALUES (?, ?, ?)', [tipoId, x.empresaId, x.cuentaId]);
    }
    return { success: true, id: tipoId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe el tipo de unidad con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarTipoUnidad(code, nombreUsuario, id) { return catalogoTiposUnidad_.eliminar(code, nombreUsuario, id); }

// Operadores ya NO es un catálogo simple puro — además de nombre, trae
// dirección/teléfono (datos de contacto) y a qué flotilla pertenece
// ('AGRICOLA' | 'VEHICULAR', ver db/schema.sql) — así que get/guardar
// tienen su propia implementación en vez de usar fabricaCatalogoSimple_
// (mismo patrón que Huertas con empresa/proveedor; eliminar sí la sigue
// usando, no cambia).
// Dic-2026: los rangos (jerarquía) ya no son fijos: catálogo rangos_operador
// (Catálogo → Rangos), ordenados del más alto (orden 1) al más bajo. Varios
// puestos pueden tener el mismo nivel (p. ej. Supervisor e Ingeniero).
async function leerRangosOperador_() {
  const [r] = await pool.query('SELECT id, nombre, orden FROM rangos_operador ORDER BY orden, nombre');
  return r;
}
async function getRangosOperador(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [uso] = await pool.query("SELECT rango, COUNT(*) n FROM operadores WHERE rango IS NOT NULL AND rango <> '' GROUP BY rango");
  return (await leerRangosOperador_()).map((r) => ({ Id: r.id, Nombre: r.nombre, Orden: r.orden, Operadores: Number((uso.find((u) => u.rango === r.nombre) || {}).n || 0) }));
}
async function guardarRangoOperador(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  data = data || {};
  const nombre = String(data.nombre || '').trim().replace(/\s+/g, ' ').toUpperCase().slice(0, 30);
  if (!nombre) return { success: false, error: 'Escribe el nombre del rango.' };
  let orden = Math.round(Number(data.orden));
  id = Number(id) || 0;
  const [[dup]] = await pool.query('SELECT id FROM rangos_operador WHERE nombre = ? AND id <> ?', [nombre, id]);
  if (dup) return { success: false, error: 'Ya existe un rango con ese nombre.' };
  if (!(orden > 0)) { const [[m]] = await pool.query('SELECT COALESCE(MAX(orden), 0) + 1 AS o FROM rangos_operador'); orden = id ? 0 : m.o; }
  if (id) {
    const [[ant]] = await pool.query('SELECT nombre, orden FROM rangos_operador WHERE id = ?', [id]);
    if (!ant) return { success: false, error: 'No existe ese rango.' };
    await pool.query('UPDATE rangos_operador SET nombre = ?, orden = ? WHERE id = ?', [nombre, orden || ant.orden, id]);
    // Renombrar: los operadores que lo tenían se quedan con el nombre nuevo.
    if (ant.nombre !== nombre) await pool.query('UPDATE operadores SET rango = ? WHERE rango = ?', [nombre, ant.nombre]);
    await registrarAuditoria_('rangos_operador', id, 'editar', nombreUsuario, ant.nombre + (ant.nombre !== nombre ? ' → ' + nombre : '') + ' (nivel ' + (orden || ant.orden) + ')');
    return { success: true, id };
  }
  const [r] = await pool.query('INSERT INTO rangos_operador (nombre, orden) VALUES (?, ?)', [nombre, orden]);
  await registrarAuditoria_('rangos_operador', r.insertId, 'crear', nombreUsuario, nombre + ' (nivel ' + orden + ')');
  return { success: true, id: r.insertId };
}
// Dic-2026 (Carlos): "Exportame el listado de operadores para agregarles el rango".
// Excel con un desplegable de rangos (hoja "Rangos"); se llena y se vuelve a subir
// con importarRangosOperadores. Rango vacío = no se cambia.
async function exportarOperadoresRangos(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [ops] = await pool.query('SELECT o.id, o.nombre, o.rango, j.nombre AS jefe FROM operadores o LEFT JOIN operadores j ON j.id = o.jefe_directo_id ORDER BY o.nombre');
  const [uni] = await pool.query("SELECT UPPER(TRIM(operador_asignado)) op, GROUP_CONCAT(codigo_unidad ORDER BY codigo_unidad SEPARATOR ', ') u FROM maquinaria WHERE operador_asignado IS NOT NULL AND operador_asignado <> '' AND baja_fecha IS NULL GROUP BY UPPER(TRIM(operador_asignado))");
  const rangos = await leerRangosOperador_();
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Operadores', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [{ header: 'Id', key: 'id', width: 7 }, { header: 'Operador', key: 'nombre', width: 38 }, { header: 'Rango', key: 'rango', width: 18 },
    { header: 'Jefe directo', key: 'jefe', width: 30 }, { header: 'Unidades asignadas', key: 'unidades', width: 40 }];
  ops.forEach((o) => ws.addRow({ id: o.id, nombre: o.nombre, rango: o.rango || '', jefe: o.jefe || '', unidades: (uni.find((u) => u.op === String(o.nombre).trim().toUpperCase()) || {}).u || '' }));
  ws.getRow(1).eachCell((c) => { c.font = { bold: true, color: { argb: 'FF1C1E1F' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8871E' } }; });
  const wr = wb.addWorksheet('Rangos');
  wr.columns = [{ header: 'Rango', key: 'n', width: 20 }, { header: 'Nivel', key: 'o', width: 8 }];
  rangos.forEach((r) => wr.addRow({ n: r.nombre, o: r.orden }));
  wr.getRow(1).font = { bold: true };
  if (rangos.length) for (let i = 2; i <= ops.length + 1; i++) {
    ws.getCell(i, 3).dataValidation = { type: 'list', allowBlank: true, formulae: ['Rangos!$A$2:$A$' + (rangos.length + 1)], showErrorMessage: true, errorTitle: 'Rango', error: 'Elige un rango de la lista (Catálogo → Rangos).' };
  }
  ws.getCell('G1').value = 'Llena la columna Rango con la lista y sube este archivo en Catálogo → Operadores → "Importar rangos". Vacío = no se cambia.';
  ws.getCell('G1').font = { italic: true, color: { argb: 'FF6B6B6B' } };
  return { success: true, archivoBase64: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64'), operadores: ops.length };
}
async function importarRangosOperadores(code, nombreUsuario, archivoDataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  const m = /^data:[^;]*;base64,(.+)$/.exec(String(archivoDataUrl || ''));
  if (!m) return { success: false, error: 'Sube el Excel (.xlsx) que exportaste.' };
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(Buffer.from(m[1], 'base64')); } catch (e) { return { success: false, error: 'No se pudo leer el archivo: debe ser Excel (.xlsx).' }; }
  const ws = wb.getWorksheet('Operadores') || wb.worksheets[0];
  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  let filaEnc = 0, cId = 0, cNom = 0, cRan = 0;
  for (let f = 1; f <= Math.min(5, ws.rowCount) && !filaEnc; f++) {
    ws.getRow(f).eachCell((c, i) => { const t = norm(c.text); if (t === 'ID') cId = i; if (t === 'OPERADOR' || t === 'NOMBRE') cNom = i; if (t === 'RANGO') cRan = i; });
    if (cNom && cRan) filaEnc = f; else { cId = cNom = cRan = 0; }
  }
  if (!filaEnc) return { success: false, error: 'No encontré las columnas "Operador" y "Rango" en el archivo.' };
  const [ops] = await pool.query('SELECT id, nombre, rango FROM operadores');
  const rangos = await leerRangosOperador_();
  const porRango = {}; rangos.forEach((r) => { porRango[norm(r.nombre)] = r.nombre; });
  let actualizados = 0, sinCambio = 0; const errores = [];
  for (let f = filaEnc + 1; f <= ws.rowCount; f++) {
    const row = ws.getRow(f);
    const nombre = String(row.getCell(cNom).text || '').trim();
    const rangoTxt = norm(row.getCell(cRan).text);
    if (!nombre || !rangoTxt) continue;
    const id = cId ? Number(row.getCell(cId).text) : 0;
    const op = (id && ops.find((o) => o.id === id)) || ops.find((o) => norm(o.nombre) === norm(nombre));
    if (!op) { errores.push('Fila ' + f + ': no existe el operador "' + nombre + '".'); continue; }
    const rango = rangoTxt === 'SIN RANGO' ? null : porRango[rangoTxt];
    if (rango === undefined) { errores.push('Fila ' + f + ' (' + op.nombre + '): el rango "' + row.getCell(cRan).text + '" no está en Catálogo → Rangos.'); continue; }
    if ((op.rango || null) === rango) { sinCambio++; continue; }
    await pool.query('UPDATE operadores SET rango = ? WHERE id = ?', [rango, op.id]);
    op.rango = rango; actualizados++;
  }
  if (actualizados) await registrarAuditoria_('operadores', 0, 'importar_rangos', nombreUsuario, actualizados + ' operador(es) con rango desde Excel');
  return { success: true, actualizados, sinCambio, errores };
}
async function eliminarRangoOperador(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  const [[r]] = await pool.query('SELECT nombre FROM rangos_operador WHERE id = ?', [Number(id)]);
  if (!r) return { success: false, error: 'No existe ese rango.' };
  const [[u]] = await pool.query('SELECT COUNT(*) n FROM operadores WHERE rango = ?', [r.nombre]);
  if (u.n) return { success: false, error: 'Lo tienen ' + u.n + ' operador(es). Cámbiales el rango primero (Catálogo → Operadores).' };
  await pool.query('DELETE FROM rangos_operador WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('rangos_operador', id, 'eliminar', nombreUsuario, r.nombre);
  return { success: true };
}
async function getOperadoresCatalogo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [rows] = await pool.query(
    'SELECT id AS Id, nombre AS Nombre, direccion AS Direccion, telefono AS Telefono, flotilla AS Flotilla, rango AS Rango, '
      + 'telegram_chat_id AS TelegramChatId, telegram_chat_nombre AS TelegramChatNombre, jefe_directo_id AS JefeDirectoId FROM operadores ORDER BY nombre'
  );
  // Dic-2026: las unidades que tienen asignado a ese operador en Maquinaria.
  const [uni] = await pool.query("SELECT codigo_unidad, operador_asignado FROM maquinaria WHERE operador_asignado IS NOT NULL AND operador_asignado <> '' AND baja_fecha IS NULL ORDER BY codigo_unidad");
  const norm = (t) => String(t || '').trim().toUpperCase();
  rows.forEach((r) => { r.Unidades = uni.filter((u) => norm(u.operador_asignado) === norm(r.Nombre)).map((u) => u.codigo_unidad); });
  return rows;
}

async function guardarOperador(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre del operador.' };
    const direccion = (data.direccion || '').toString().trim() || null;
    const telefono = (data.telefono || '').toString().trim() || null;
    const flotillasValidas = ['AGRICOLA', 'VEHICULAR'];
    const flotilla =
      data.flotilla && flotillasValidas.indexOf(String(data.flotilla).toUpperCase()) !== -1
        ? String(data.flotilla).toUpperCase()
        : null;
    const rangoPedido = String(data.rango || '').trim().toUpperCase();
    const rango = rangoPedido && (await leerRangosOperador_()).some((r) => r.nombre === rangoPedido) ? rangoPedido : null;
    // Dic-2026: Telegram y jefe directo (avisos de GPS). Solo si vienen en data.
    const conAvisos = Object.prototype.hasOwnProperty.call(data, 'telegramChatId') || Object.prototype.hasOwnProperty.call(data, 'jefeDirectoId');
    const chatId = String(data.telegramChatId || '').trim();
    if (chatId && !/^-?\d{1,20}$/.test(chatId)) return { success: false, error: 'Chat de Telegram inválido.' };
    const chatNombre = chatId ? (String(data.telegramChatNombre || '').trim().slice(0, 150) || chatId) : null;
    const jefeId = Number(data.jefeDirectoId) || null;
    if (jefeId) {
      if (id && Number(id) === jefeId) return { success: false, error: 'El jefe directo no puede ser el mismo operador.' };
      const [[j]] = await pool.query('SELECT id FROM operadores WHERE id = ?', [jefeId]);
      if (!j) return { success: false, error: 'No existe el jefe directo elegido.' };
    }
    if (id) {
      await pool.query('UPDATE operadores SET nombre=?, direccion=?, telefono=?, flotilla=?, rango=? WHERE id=?', [nombre, direccion, telefono, flotilla, rango, id]);
      if (conAvisos) await pool.query('UPDATE operadores SET telegram_chat_id=?, telegram_chat_nombre=?, jefe_directo_id=? WHERE id=?', [chatId || null, chatNombre, jefeId, id]);
      return { success: true, id: Number(id) };
    }
    const [result] = await pool.query(
      'INSERT INTO operadores (nombre, direccion, telefono, flotilla, rango, telegram_chat_id, telegram_chat_nombre, jefe_directo_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [nombre, direccion, telefono, flotilla, rango, chatId || null, chatNombre, jefeId]
    );
    return { success: true, id: result.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe un operador con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarOperador(code, nombreUsuario, id) { return catalogoOperadores_.eliminar(code, nombreUsuario, id); }

// Empresas (oct-2026): además del nombre, datos fiscales para la OC al
// proveedor (encabezado, "Datos de Facturación", Autoriza) y las siglas de
// "Empresa a contabilizar" de la nota contable.
async function getEmpresasCatalogo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [rows] = await pool.query('SELECT id, nombre, siglas, rfc, razon_social, domicilio, uso_cfdi, autoriza_oc FROM empresas ORDER BY nombre');
  return rows.map((r) => ({ Id: r.id, Nombre: r.nombre, Siglas: r.siglas || '', Rfc: r.rfc || '', RazonSocial: r.razon_social || '',
    Domicilio: r.domicilio || '', UsoCfdi: r.uso_cfdi || '', AutorizaOc: r.autoriza_oc || '' }));
}
async function guardarEmpresa(code, nombreUsuario, id, data) {
  data = data || {};
  const r = await catalogoEmpresas_.guardar(code, nombreUsuario, id, data);
  if (!r || !r.success) return r;
  const t = (v, max) => { const x = (v || '').toString().trim(); return x ? x.slice(0, max) : null; };
  if (['siglas', 'rfc', 'razonSocial', 'domicilio', 'usoCfdi', 'autorizaOc'].some((k) => k in data)) {
    const rfc = t(data.rfc, 20);
    if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(rfc)) return { success: false, error: 'El RFC no tiene el formato correcto (12 o 13 caracteres).', id: r.id };
    await pool.query('UPDATE empresas SET siglas=?, rfc=?, razon_social=?, domicilio=?, uso_cfdi=?, autoriza_oc=? WHERE id=?',
      [t(data.siglas, 20) && t(data.siglas, 20).toUpperCase(), rfc && rfc.toUpperCase(), t(data.razonSocial, 255), t(data.domicilio, 2000), t(data.usoCfdi, 80), t(data.autorizaOc, 150), r.id]);
  }
  return r;
}

// Cuentas contables (oct-2026): MTTO TRACTORES 59060003000, segmento 29...
// Se asignan por Tipo de unidad (Catálogo → Tipos de unidad).
async function getCuentasContables(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_.concat(['refacciones']), 'visualizar');
  const [rows] = await pool.query(
    `SELECT c.id, c.nombre, c.numero, c.segmento, c.huerta, c.empresa_id, e.nombre AS empresa, c.descripcion_oc, c.codigo_comercial, c.uso_combustible,
            (SELECT GROUP_CONCAT(DISTINCT t.nombre ORDER BY t.nombre SEPARATOR ', ') FROM tipos_unidad t
              WHERE t.cuenta_contable_id = c.id OR EXISTS (SELECT 1 FROM tipos_unidad_cuentas x WHERE x.tipo_id = t.id AND x.cuenta_id = c.id)) AS tipos
     FROM cuentas_contables c LEFT JOIN empresas e ON e.id = c.empresa_id ORDER BY c.nombre, e.nombre, c.id`
  );
  return rows.map((r) => ({ Id: r.id, Nombre: r.nombre, Numero: r.numero || '', Segmento: r.segmento || '', Huerta: r.huerta || '',
    EmpresaId: r.empresa_id || null, Empresa: r.empresa || '', DescripcionOc: r.descripcion_oc || '', CodigoComercial: r.codigo_comercial || '', UsoCombustible: r.uso_combustible || '', TiposUnidad: r.tipos || '' }));
}

// Cuenta de un tipo de unidad en una empresa: la de esa empresa o, si no tiene, la general.
const SQL_CUENTA_TIPO_EMPRESA_ = 'COALESCE((SELECT tuc.cuenta_id FROM tipos_unidad_cuentas tuc WHERE tuc.tipo_id = %T.id AND tuc.empresa_id = %M.empresa_id), %T.cuenta_contable_id)';
function sqlCuentaTipoEmpresa_(aliasTipo, aliasMaq) { return SQL_CUENTA_TIPO_EMPRESA_.replace(/%T/g, aliasTipo).replace(/%M/g, aliasMaq); }

// Huerta/segmento de una cuenta (nov-2026: cada cuenta es de una empresa y
// tiene UNA huerta y UN segmento; empresaId ya no cambia nada).
async function cuentaPorEmpresa_(cuentaId, empresaId) { // eslint-disable-line no-unused-vars
  const [r] = await pool.query('SELECT huerta, segmento FROM cuentas_contables WHERE id = ?', [Number(cuentaId) || 0]);
  return r.length ? { huerta: r[0].huerta || '', segmento: r[0].segmento || '' } : null;
}
async function guardarCuentaContable(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  data = data || {};
  const nombre = (data.nombre || '').toString().trim().toUpperCase();
  const numero = (data.numero || '').toString().trim();
  const segmento = (data.segmento || '').toString().trim();
  const descripcionOc = (data.descripcionOc || '').toString().trim().toUpperCase();
  const codigoComercial = (data.codigoComercial || '').toString().trim().toUpperCase().slice(0, 30) || null;
  if (!nombre) return { success: false, error: 'Escribe el nombre de la cuenta (ej. MTTO TRACTORES).' };
  if (!numero) return { success: false, error: 'Escribe el número de cuenta (ej. 59060003000).' };
  if (numero.length > 40 || segmento.length > 20 || descripcionOc.length > 150) return { success: false, error: 'Algún dato es demasiado largo.' };
  try {
    let cuentaId = Number(id) || 0;
    if (cuentaId) {
      await pool.query('UPDATE cuentas_contables SET nombre=?, numero=?, segmento=?, descripcion_oc=?' + ('codigoComercial' in data ? ', codigo_comercial=?' : '') + ' WHERE id=?',
        [nombre, numero, segmento || null, descripcionOc || null].concat('codigoComercial' in data ? [codigoComercial] : []).concat([cuentaId]));
    } else {
      const [res] = await pool.query('INSERT INTO cuentas_contables (nombre, numero, segmento, descripcion_oc, codigo_comercial) VALUES (?, ?, ?, ?, ?)', [nombre, numero, segmento || null, descripcionOc || null, codigoComercial]);
      cuentaId = res.insertId;
    }
    // Nov-2026: empresa de la cuenta y UNA huerta (si no vienen, no se tocan).
    if ('empresaId' in data) await pool.query('UPDATE cuentas_contables SET empresa_id = ? WHERE id = ?', [Number(data.empresaId) || null, cuentaId]);
    if ('huerta' in data) await pool.query('UPDATE cuentas_contables SET huerta = ? WHERE id = ?', [(data.huerta || '').toString().trim().toUpperCase().slice(0, 150) || null, cuentaId]);
    if ('usoCombustible' in data) {
      // Nov-2026: la cuenta que va en la nota de las facturas de combustible (una por uso EN CADA EMPRESA).
      const uso = ['diesel', 'gasolina', 'ieps'].indexOf(String(data.usoCombustible || '')) >= 0 ? String(data.usoCombustible) : null;
      if (uso) await pool.query('UPDATE cuentas_contables a JOIN cuentas_contables b ON b.id = ? SET a.uso_combustible = NULL WHERE a.uso_combustible = ? AND a.id <> b.id AND a.empresa_id <=> b.empresa_id', [cuentaId, uso]);
      await pool.query('UPDATE cuentas_contables SET uso_combustible = ? WHERE id = ?', [uso, cuentaId]);
    }
    return { success: true, id: cuentaId };
  } catch (err) {
    // Nov-2026: el nombre ya se puede repetir (cuentas de otra empresa); si sale esto es que falta correr actualizar_estructura_nube.
    if (err && err.code === 'ER_DUP_ENTRY') return { success: false, error: 'La base todavía no permite cuentas con el mismo nombre: corre actualizar_estructura_nube.bat y vuelve a guardar.' };
    return { success: false, error: err.toString() };
  }
}
async function eliminarCuentaContable(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  await pool.query('UPDATE tipos_unidad SET cuenta_contable_id = NULL WHERE cuenta_contable_id = ?', [id]);
  await pool.query('DELETE FROM tipos_unidad_cuentas WHERE cuenta_id = ?', [id]);
  await pool.query('DELETE FROM cuentas_contables_empresas WHERE cuenta_id = ?', [id]);
  await pool.query('DELETE FROM cuentas_contables WHERE id = ?', [id]);
  return { success: true };
}
async function eliminarEmpresa(code, nombreUsuario, id) {
  const r = await catalogoEmpresas_.eliminar(code, nombreUsuario, id);
  await pool.query('DELETE FROM cuentas_contables_empresas WHERE empresa_id = ?', [id]);
  await pool.query('DELETE FROM tipos_unidad_cuentas WHERE empresa_id = ?', [id]);
  await pool.query('UPDATE cuentas_contables SET empresa_id = NULL WHERE empresa_id = ?', [id]);
  return r;
}

// Nov-2026: la gasolinera trae sus correos (para el formato de cada entrega de diesel).
function limpiarCorreos_(txt) {
  return (txt || '').toString().split(/[,;\s]+/).map((c) => c.trim().toLowerCase()).filter((c) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c)).filter((c, i, a) => a.indexOf(c) === i);
}
async function getProveedoresCombustibleCatalogo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'visualizar');
  const [rows] = await pool.query('SELECT id, nombre, correos FROM proveedores_combustible ORDER BY nombre');
  return rows.map((r) => ({ Id: r.id, Nombre: r.nombre, Correos: r.correos || '' }));
}
async function guardarProveedorCombustible(code, nombreUsuario, id, data) {
  data = data || {};
  const r = await catalogoProveedoresCombustible_.guardar(code, nombreUsuario, id, data);
  if (r.success && 'correos' in data) {
    const txt = (data.correos || '').toString().trim();
    const lista = limpiarCorreos_(txt);
    if (txt && !lista.length) return { success: false, error: 'Revisa los correos (ej. ventas@gasolinera.mx, separados con coma).', id: r.id };
    await pool.query('UPDATE proveedores_combustible SET correos = ? WHERE id = ?', [lista.join(', ') || null, r.id]);
  }
  return r;
}
async function eliminarProveedorCombustible(code, nombreUsuario, id) { return catalogoProveedoresCombustible_.eliminar(code, nombreUsuario, id); }

// El catálogo de marcas/modelos lo administra la pestaña Refacciones, y
// también se puede administrar desde Catálogo y Maquinaria (para elegir o
// dar de alta la marca/modelo de un equipo, y para el "+" del modal de
// equipo) — mismo permiso para las tres.
const PESTANAS_CATALOGO_MARCAS_ = ['refacciones', 'maquinaria', 'catalogo', 'servicios_automotrices'];

async function getMarcas(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const [rows] = await pool.query('SELECT id AS Id, nombre AS Nombre FROM marcas_refacciones ORDER BY nombre');
  return rows.map((r) => ({ Id: r.Id, Nombre: r.Nombre }));
}

async function guardarMarca(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre de la marca.' };

    if (id) {
      await pool.query('UPDATE marcas_refacciones SET nombre=? WHERE id=?', [nombre, id]);
      return { success: true, id: Number(id) };
    }

    const [result] = await pool.query('INSERT INTO marcas_refacciones (nombre) VALUES (?)', [nombre]);
    return { success: true, id: result.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Ya existe una marca con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarMarca(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'capturar');
  const [modelos] = await pool.query('SELECT id FROM modelos_refacciones WHERE marca_id = ?', [id]);
  const modeloIds = modelos.map((m) => m.id);
  if (modeloIds.length > 0) {
    await pool.query('DELETE FROM refacciones_modelos WHERE modelo_id IN (?)', [modeloIds]);
  }
  await pool.query('DELETE FROM modelos_refacciones WHERE marca_id = ?', [id]);
  await pool.query('UPDATE refacciones SET marca_id = NULL WHERE marca_id = ?', [id]);
  await pool.query('DELETE FROM marcas_proveedores WHERE marca_id = ?', [id]);
  await pool.query('DELETE FROM marcas_refacciones WHERE id = ?', [id]);
  return { success: true };
}

// Proveedor(es) de una marca (oct-2026, "a todas las de la marca Kubota
// agrégale el proveedor SAMEI"): se agrega a TODAS las refacciones de esa
// marca (sin quitarles los que ya tengan) y se recuerda para las que se den
// de alta después con esa marca (ver marcas_proveedores).
async function getProveedoresPorMarca(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  const [rows] = await pool.query(`
    SELECT mp.marca_id AS MarcaId, p.id AS ProveedorId, p.nombre AS Nombre
    FROM marcas_proveedores mp JOIN proveedores p ON p.id = mp.proveedor_id
    ORDER BY p.nombre`);
  return rows;
}

async function asignarProveedorAMarca(code, nombreUsuario, marcaId, proveedorId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const mId = Number(marcaId);
  const pId = Number(proveedorId);
  const [m] = await pool.query('SELECT nombre FROM marcas_refacciones WHERE id = ?', [mId]);
  if (!m.length) return { success: false, error: 'No se encontró la marca.' };
  const [p] = await pool.query('SELECT nombre FROM proveedores WHERE id = ?', [pId]);
  if (!p.length) return { success: false, error: 'Elige el proveedor.' };
  await pool.query('INSERT IGNORE INTO marcas_proveedores (marca_id, proveedor_id) VALUES (?, ?)', [mId, pId]);
  const [ins] = await pool.query(
    'INSERT IGNORE INTO refacciones_proveedores (refaccion_id, proveedor_id) SELECT id, ? FROM refacciones WHERE marca_id = ?',
    [pId, mId]
  );
  await pool.query('UPDATE refacciones SET proveedor_id = ? WHERE marca_id = ? AND proveedor_id IS NULL', [pId, mId]);
  const [[t]] = await pool.query('SELECT COUNT(*) AS n FROM refacciones WHERE marca_id = ?', [mId]);
  await registrarAuditoria_('marcas_refacciones', mId, 'asignar_proveedor', nombreUsuario, p[0].nombre + ' a ' + m[0].nombre + ' (' + ins.affectedRows + ' refacciones)');
  return { success: true, agregadas: ins.affectedRows, total: Number(t.n), marca: m[0].nombre, proveedor: p[0].nombre };
}

// Deja de ser proveedor "de la marca" (para las nuevas). Con quitarDeRefacciones
// también se le quita a las refacciones de esa marca que ya lo tenían.
async function quitarProveedorDeMarca(code, nombreUsuario, marcaId, proveedorId, quitarDeRefacciones) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const mId = Number(marcaId);
  const pId = Number(proveedorId);
  await pool.query('DELETE FROM marcas_proveedores WHERE marca_id = ? AND proveedor_id = ?', [mId, pId]);
  let quitadas = 0;
  if (quitarDeRefacciones) {
    const [d] = await pool.query(
      'DELETE rp FROM refacciones_proveedores rp JOIN refacciones r ON r.id = rp.refaccion_id WHERE r.marca_id = ? AND rp.proveedor_id = ?',
      [mId, pId]
    );
    quitadas = d.affectedRows;
    await pool.query(
      `UPDATE refacciones r SET proveedor_id = (SELECT MIN(rp.proveedor_id) FROM refacciones_proveedores rp WHERE rp.refaccion_id = r.id)
       WHERE r.marca_id = ? AND r.proveedor_id = ?`,
      [mId, pId]
    );
  }
  return { success: true, quitadas };
}

async function getModelos(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'visualizar');
  // EsAutomotriz: si ALGÚN equipo de este modelo tiene usa_gasolina = 1
  // (mismo criterio que Combustible Automotriz) — lo usa la pestaña
  // "Servicios Automotrices" para mostrar en su selector de modelo solo
  // los modelos de vehículos, y Preventivos Agrícolas para lo contrario
  // (ver pobladoSelectoresModeloMnt_/pobladoSelectoresModeloAuto_ en
  // Panel.html). No cambia nada para quien ya usaba este listado tal cual.
  const [rows] = await pool.query(`
    SELECT m.id AS Id, m.marca_id AS MarcaId, m.nombre AS Nombre, m.catalogo_por AS CatalogoPor,
      EXISTS(SELECT 1 FROM maquinaria mm WHERE mm.modelo_id = m.id AND mm.usa_gasolina = 1) AS EsAutomotriz
    FROM modelos_refacciones m
    ORDER BY m.nombre
  `);
  return rows.map((r) => ({ Id: r.Id, MarcaId: r.MarcaId, Nombre: r.Nombre, CatalogoPor: r.CatalogoPor === 'serie' ? 'serie' : 'modelo', EsAutomotriz: !!r.EsAutomotriz }));
}

async function guardarModelo(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre del modelo.' };
    const marcaId = (data.marcaId === '' || data.marcaId === undefined || data.marcaId === null)
      ? null : Number(data.marcaId);
    if (!marcaId) return { success: false, error: 'Elige a qué marca pertenece este modelo.' };
    // Nov-2026: catálogo de partes por modelo o por número de serie (si no viene, no se toca).
    const catalogoPor = data.catalogoPor === undefined || data.catalogoPor === null || data.catalogoPor === ''
      ? null : (data.catalogoPor === 'serie' ? 'serie' : 'modelo');

    if (id) {
      await pool.query('UPDATE modelos_refacciones SET marca_id=?, nombre=?, catalogo_por = COALESCE(?, catalogo_por) WHERE id=?', [marcaId, nombre, catalogoPor, id]);
      return { success: true, id: Number(id) };
    }

    const [result] = await pool.query(
      'INSERT INTO modelos_refacciones (marca_id, nombre, catalogo_por) VALUES (?, ?, ?)',
      [marcaId, nombre, catalogoPor || 'modelo']
    );
    return { success: true, id: result.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { success: false, error: 'Esa marca ya tiene un modelo con ese nombre.' };
    }
    return { success: false, error: err.toString() };
  }
}

async function eliminarModelo(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_MARCAS_, 'capturar');
  await pool.query('DELETE FROM refacciones_modelos WHERE modelo_id = ?', [id]);
  await pool.query('DELETE FROM modelos_refacciones WHERE id = ?', [id]);
  return { success: true };
}

// ---------------------------------------------------------------
// Proveedores: catálogo de contacto (dentro de la pestaña "Refacciones")
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// Exportar OC para CONTPAQi Comercial (oct-2026). Ver server/exportarOcContpaqi.js
// (formato de la hoja "Lote" y reglas) y el doc del proyecto
// claude/especificacion-exportar-oc-contpaqi.md.
// ---------------------------------------------------------------
const OC_CONFIG_DEFAULT_ = { serie: 'VER', concepto: 'ORDEN DE COMPRA VRZ', almacen: 'ALMMTTO' };
const OC_CONFIG_GASTO_DEFAULT_ = { serie: 'mtto', concepto: 'ORDEN DE COMPRA GENERALES' };

// Configuración de la exportación. Cada empresa es una base aparte en
// Comercial, así que serie/concepto/almacén y el último folio se guardan POR
// EMPRESA (claves oc_serie_e<ID>...); si una empresa todavía no tiene, toma
// los generales (y si no, VER / ORDEN DE COMPRA VRZ / ALMMTTO).
async function leerConfigOc_(empresaId) {
  const [rows] = await pool.query("SELECT clave, valor FROM configuracion WHERE clave LIKE 'oc\\_%'");
  const v = {};
  rows.forEach((r) => { v[r.clave] = r.valor; });
  const suf = empresaId ? '_e' + Number(empresaId) : '';
  const ultimo = Number(v['oc_ultimo_folio' + suf]) || 0;
  return {
    serie: v['oc_serie' + suf] || v.oc_serie || OC_CONFIG_DEFAULT_.serie,
    concepto: v['oc_concepto' + suf] || v.oc_concepto || OC_CONFIG_DEFAULT_.concepto,
    almacen: v['oc_almacen' + suf] || v.oc_almacen || OC_CONFIG_DEFAULT_.almacen,
    ultimoFolio: ultimo || null,
    siguienteFolio: ultimo ? ultimo + 1 : null,
    // Oct-2026 (Carlos): los GASTOS (refacciones sin folio, con el código
    // genérico de la cuenta, ej. GTS30) van en OC aparte, con su propia
    // serie/concepto/folio: mtto / ORDEN DE COMPRA GENERALES.
    gasto: (() => {
      const ug = Number(v['oc_ultimo_folio_gasto' + suf]) || 0;
      return {
        serie: v['oc_serie_gasto' + suf] || OC_CONFIG_GASTO_DEFAULT_.serie,
        concepto: v['oc_concepto_gasto' + suf] || OC_CONFIG_GASTO_DEFAULT_.concepto,
        ultimoFolio: ug || null,
        siguienteFolio: ug ? ug + 1 : null,
      };
    })(),
    // Nov-2026 (Carlos): en CHULA BRAND DEL GOLFO y DESARROLLO GENETICO todo
    // el refaccionamiento va a ORDEN DE COMPRA GENERALES (al gasto), aunque la
    // refacción tenga código de producto.
    soloGastos: !!empresaId && v['oc_solo_gastos' + suf] === '1',
  };
}

async function guardarConfigOc_(clave, valor) {
  await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [clave, String(valor)]);
}

// Partidas = respuestas de cotización AUTORIZADAS ("Aut"), con lo que ya se
// exportó de cada una. ids (opcional) = solo esas respuestas.
async function partidasOc_(ids) {
  const filtroIds = Array.isArray(ids) && ids.length ? ' AND ri.id IN (?)' : '';
  const [rows] = await pool.query(
    `SELECT ri.id AS respuestaItemId, sci.cantidad AS cantidad, ri.precio_cotizado AS precioCotizado, r.descuento_pct AS descuentoPct, ri.oc_permitir_repetida AS permitirRepetida,
            s.folio AS solicitudFolio, s.orden AS orden, s.proveedor_id AS proveedorId, p.nombre AS proveedor,
            COALESCE(NULLIF(TRIM(pce.codigo), ''), p.codigo_comercial) AS codigoComercial, pce.codigo AS codigoPorEmpresa,
            ref.id AS refaccionId, ref.codigo AS refaccionCodigo, ref.descripcion AS descripcion, ref.no_parte AS noParte, ref.folio_comercial AS folioComercial,
            rep.unidad AS ordenUnidad, rep.codigo_unidad AS codigoUnidad, COALESCE(mq.empresa_id, rep.almacen_empresa_id) AS empresaId, emp.nombre AS empresa, rep.es_agencia AS esAgencia,
            cc.codigo_comercial AS codigoGasto, cc.nombre AS cuentaNombre,
            x.tipo AS expTipo, x.serie AS expSerie, x.folio AS expFolio, x.fecha_oc AS expFecha, x.exportado_por AS expPor, x.exportado_en AS expEn
     FROM solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     JOIN proveedores p ON p.id = s.proveedor_id
     JOIN refacciones ref ON ref.id = sci.refaccion_id
     LEFT JOIN reportes rep ON rep.orden = s.orden
     LEFT JOIN maquinaria mq ON mq.codigo_unidad = rep.codigo_unidad
     LEFT JOIN empresas emp ON emp.id = COALESCE(mq.empresa_id, rep.almacen_empresa_id)
     LEFT JOIN proveedores_codigos_empresa pce ON pce.proveedor_id = p.id AND pce.empresa_id = COALESCE(mq.empresa_id, rep.almacen_empresa_id)
     LEFT JOIN tipos_unidad tu ON LOWER(TRIM(tu.nombre)) = LOWER(TRIM(mq.tipo_unidad))
     LEFT JOIN cuentas_contables cc ON cc.id = ${sqlCuentaTipoEmpresa_('tu', 'mq')}
     LEFT JOIN oc_exportaciones x ON x.respuesta_item_id = ri.id
     WHERE ri.autorizado = 1 AND s.estado <> 'cancelada'${filtroIds}
     ORDER BY s.orden, p.nombre, ref.descripcion, ri.id`,
    filtroIds ? [ids.map(Number)] : []
  );
  // La misma pieza de la misma orden ya exportada desde OTRA cotización
  // (p.ej. se cambió el "Aut" a otro proveedor después de exportar).
  const [otras] = await pool.query("SELECT respuesta_item_id, orden, refaccion_id, tipo, serie, folio FROM oc_exportaciones WHERE orden IS NOT NULL");
  // Empresas donde todo el refaccionamiento va al gasto (ver leerConfigOc_).
  const [sg] = await pool.query("SELECT clave FROM configuracion WHERE clave LIKE 'oc\\_solo\\_gastos\\_e%' AND valor = '1'");
  const soloGastos = new Set(sg.map((c) => Number(c.clave.replace('oc_solo_gastos_e', ''))));
  return rows.map((x) => {
    const precio = calcularPreciosCotizados(x.precioCotizado === null ? null : Number(x.precioCotizado), x.descuentoPct, null).PrecioConDescuento;
    const otra = otras.find((o) => o.respuesta_item_id !== x.respuestaItemId && o.orden === x.orden && o.refaccion_id === x.refaccionId);
    let destino = 'oc';
    let motivo = '';
    // Oct-2026 (Carlos): un GASTO (refacción sin folio comercial) también se
    // carga en Comercial como OC, con el código de producto genérico de la
    // cuenta contable del equipo (ej. GTS30 = SERVICIO MTTO. TRACTORES).
    // Solo si la cuenta no tiene ese código se va a "Gasto directo".
    let codigoPorCuenta = '';
    // Dic-2026: los preventivos de agencia también van todo al gasto (aunque la refacción tenga código de inventario).
    const porAgencia = !!Number(x.esAgencia);
    const todoAlGasto = porAgencia || (!!x.empresaId && soloGastos.has(Number(x.empresaId)));
    if (todoAlGasto) x.folioComercial = ''; // en esta empresa (o preventivo de agencia) no se usa el código de producto
    if (!(x.folioComercial || '').trim() && (x.codigoGasto || '').trim()) {
      codigoPorCuenta = x.codigoGasto.trim();
      x.folioComercial = codigoPorCuenta;
    }
    if (!(x.folioComercial || '').trim()) {
      destino = 'gasto';
      motivo = porAgencia
        ? 'Preventivo de agencia: va al gasto, pero la cuenta contable del equipo no tiene código de gasto: gasto directo.'
        : todoAlGasto
        ? 'En ' + (x.empresa || 'esta empresa') + ' todo va al gasto, pero la cuenta contable del equipo no tiene código de gasto: gasto directo.'
        : 'Sin folio comercial ni código de gasto en la cuenta contable del equipo: gasto directo.';
    }
    else if (!(Number(x.cantidad) > 0)) { destino = 'revisar'; motivo = 'Sin cantidad.'; }
    else if (precio === null) { destino = 'revisar'; motivo = 'Sin precio autorizado.'; }
    else if (!(x.codigoComercial || '').trim()) { destino = 'revisar'; motivo = 'El proveedor no tiene "Código en Comercial"' + (x.empresa ? ' para ' + x.empresa : '') + '.'; }
    else if (!x.empresaId) { destino = 'revisar'; motivo = 'La unidad ' + (x.ordenUnidad || x.codigoUnidad || '') + ' no tiene empresa: asígnala en el Catálogo de maquinaria.'; }
    return {
      respuestaItemId: x.respuestaItemId,
      orden: x.orden || '',
      ordenUnidad: x.ordenUnidad || '',
      empresaId: x.empresaId || null,
      empresa: x.empresa || '',
      solicitudFolio: x.solicitudFolio || '',
      proveedorId: x.proveedorId,
      proveedor: x.proveedor || '',
      codigoComercial: x.codigoComercial || '',
      refaccionId: x.refaccionId,
      refaccionCodigo: x.refaccionCodigo || '',
      descripcion: x.descripcion || '',
      noParte: x.noParte || '',
      folioComercial: x.folioComercial || '',
      codigoPorCuenta, // != '' -> es gasto: va con el código genérico de la cuenta
      cuentaNombre: x.cuentaNombre || '',
      cantidad: Number(x.cantidad),
      precio,
      destino,
      motivo,
      exportada: x.expTipo ? { tipo: x.expTipo, serie: x.expSerie || '', folio: x.expFolio, fecha: fechaSoloOrNull(x.expFecha), por: x.expPor || '', en: isoOrNull(x.expEn) } : null,
      exportadaOtra: !x.expTipo && otra && !x.permitirRepetida ? { tipo: otra.tipo, serie: otra.serie || '', folio: otra.folio } : null,
      // Nov-2026: se autorizó cargarla aunque la orden ya tenga esa pieza (segunda pieza).
      repetidaPermitida: !x.expTipo && otra && x.permitirRepetida ? { tipo: otra.tipo, serie: otra.serie || '', folio: otra.folio } : null,
    };
  });
}

// Panel (nov-2026): "Es otra pieza, cargarla": la partida se carga aunque la misma
// pieza de la orden ya haya salido con otra cotización. Con la carga automática
// prendida, la toma el agente en su siguiente vuelta.
async function permitirOcRepetida(code, nombreUsuario, respuestaItemId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(respuestaItemId) || 0;
  const [u] = await pool.query('UPDATE solicitud_cotizacion_respuesta_items SET oc_permitir_repetida = 1 WHERE id = ? AND autorizado = 1', [id]);
  if (!u.affectedRows) return { success: false, error: 'Esa cotización ya no está autorizada.' };
  await registrarAuditoria_('solicitud_cotizacion_respuesta_items', String(id), 'permitir_oc_repetida', nombreUsuario, 'Segunda pieza: se carga aunque la orden ya tenga esa pieza');
  return { success: true };
}

async function getPartidasParaOC(code, nombreUsuario, incluirExportadas) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const todas = await partidasOc_(null);
  const partidas = incluirExportadas ? todas : todas.filter((p) => !p.exportada);
  const [empresas] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  const configPorEmpresa = {};
  for (const e of empresas) configPorEmpresa[e.id] = await leerConfigOc_(e.id);
  return { success: true, partidas, config: await leerConfigOc_(), empresas: empresas.map((e) => ({ id: e.id, nombre: e.nombre })), configPorEmpresa };
}

async function exportarOCContpaqi(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  return exportarOcInterno_(nombreUsuario, data, {});
}

// Núcleo de la exportación (lo usa el botón "Generar Excel" y la carga
// automática del agente de Comercial). opciones.agente = true: las OC quedan
// "pendientes de cargar en Comercial" (oc_exportaciones.agente_estado) para
// que el agente las cree; no hace falta el Excel.
async function exportarOcInterno_(nombreUsuario, data, opciones) {
  opciones = opciones || {};
  data = data || {};
  const ids = (Array.isArray(data.respuestaItemIds) ? data.respuestaItemIds : []).map(Number).filter((n) => n > 0);
  if (!ids.length) return { success: false, error: 'Palomea al menos una partida.' };
  // Una exportación = UNA empresa (en Comercial cada una es una base aparte).
  const empresaId = Number(data.empresaId) || 0;
  const [empRows] = await pool.query('SELECT id, nombre FROM empresas WHERE id = ?', [empresaId]);
  if (!empRows.length) return { success: false, error: 'Elige la empresa a la que se van a cargar las OC.' };
  const empresaNombre = empRows[0].nombre;
  const serie = (data.serie || '').toString().trim().toUpperCase();
  const concepto = (data.concepto || '').toString().trim();
  const almacen = (data.almacen || '').toString().trim().toUpperCase();
  const folioInicial = Number(data.folioInicial);
  const fecha = (data.fecha || '').toString().slice(0, 10);
  const fechaEntrega = (data.fechaEntrega || '').toString().slice(0, 10);
  if (!serie || serie.length > 10) return { success: false, error: 'Escribe la serie de la OC (ej. VER).' };
  if (!concepto) return { success: false, error: 'Escribe el concepto (ej. ORDEN DE COMPRA VRZ).' };
  if (!almacen) return { success: false, error: 'Escribe el código del almacén (ej. ALMMTTO).' };
  if (!Number.isInteger(folioInicial) || folioInicial < 1 || folioInicial > 999999999) return { success: false, error: 'Escribe el folio inicial (un número entero; no debe existir todavía en Comercial).' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { success: false, error: 'Elige la fecha de la OC.' };
  if (fechaEntrega && (!/^\d{4}-\d{2}-\d{2}$/.test(fechaEntrega) || fechaEntrega < fecha)) return { success: false, error: 'La fecha de entrega no puede ser antes de la fecha de la OC.' };

  const todasSel = await partidasOc_(ids);
  if (!todasSel.length) return { success: false, error: 'Esas partidas ya no están autorizadas. Actualiza la lista.' };
  // Las de otra empresa (o de una unidad sin empresa) no van en este archivo.
  const otrasRevisar = [];
  const partidas = [];
  todasSel.forEach((p) => {
    if (p.destino === 'gasto' && (!p.empresaId || p.empresaId === empresaId)) partidas.push(p);
    else if (!p.empresaId) otrasRevisar.push({ partida: p, motivo: p.motivo || 'La unidad no tiene empresa.' });
    else if (p.empresaId !== empresaId) otrasRevisar.push({ partida: p, motivo: 'Es de ' + p.empresa + ': expórtala eligiendo esa empresa.' });
    else partidas.push(p);
  });
  // Refacciones (con su folio) y gastos (código genérico de la cuenta) van
  // en OC separadas, cada tipo con su serie, concepto y folios.
  const partidasRef = partidas.filter((p) => !p.codigoPorCuenta);
  const partidasGasto = partidas.filter((p) => p.codigoPorCuenta);
  const serieGasto = (data.serieGasto || '').toString().trim();
  const conceptoGasto = (data.conceptoGasto || '').toString().trim();
  const folioInicialGasto = Number(data.folioInicialGasto);
  if (partidasGasto.length) {
    if (!serieGasto || serieGasto.length > 10) return { success: false, error: 'Escribe la serie de las OC de gastos (ej. mtto).' };
    if (!conceptoGasto) return { success: false, error: 'Escribe el concepto de las OC de gastos (ej. ORDEN DE COMPRA GENERALES).' };
    if (!Number.isInteger(folioInicialGasto) || folioInicialGasto < 1 || folioInicialGasto > 999999999) return { success: false, error: 'Escribe el folio inicial de las OC de gastos (un número entero; no debe existir todavía en Comercial).' };
  }
  const plan = exportarOc.planearOcs(partidasRef, { serie, folioInicial, concepto, almacen });
  plan.ocs.forEach((o) => { o.concepto = concepto; o.tipo = 'refacciones'; });
  if (partidasGasto.length) {
    const planG = exportarOc.planearOcs(partidasGasto, { serie: serieGasto, folioInicial: folioInicialGasto });
    planG.ocs.forEach((o) => { o.concepto = conceptoGasto; o.tipo = 'gasto'; });
    plan.ocs = plan.ocs.concat(planG.ocs);
    plan.gasto = plan.gasto.concat(planG.gasto);
    plan.revisar = plan.revisar.concat(planG.revisar);
  }
  plan.revisar = plan.revisar.concat(otrasRevisar);
  if (!plan.ocs.length && !plan.gasto.length) {
    return { success: false, error: 'Ninguna partida se puede exportar todavía: ' + plan.revisar.map((r) => r.motivo).filter((m, i, a) => a.indexOf(m) === i).join(' ') };
  }
  const buffer = opciones.agente ? null : await exportarOc.escribirExcel(plan, { fecha, fechaEntrega, concepto, almacen, empresa: empresaNombre });

  // Se marca lo exportado (OC y gasto directo); lo de "Revisar" no. Se
  // guarda también lo que va a Comercial (código de producto, concepto,
  // almacén, proveedor) para que el agente lo cargue tal cual.
  const por = (nombreUsuario || '').toString().trim() || null;
  const marcar = async (p, tipo, s, f, oc) => {
    await pool.query(
      `INSERT INTO oc_exportaciones (respuesta_item_id, orden, refaccion_id, proveedor_id, tipo, serie, folio, fecha_oc, cantidad, precio, exportado_por, empresa_id, exportado_en,
         codigo_producto, concepto, almacen, codigo_proveedor, fecha_entrega, agente_estado, agente_mensaje, agente_en, agente_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
       ON DUPLICATE KEY UPDATE orden = VALUES(orden), refaccion_id = VALUES(refaccion_id), proveedor_id = VALUES(proveedor_id), tipo = VALUES(tipo), empresa_id = VALUES(empresa_id),
         serie = VALUES(serie), folio = VALUES(folio), fecha_oc = VALUES(fecha_oc), cantidad = VALUES(cantidad), precio = VALUES(precio),
         exportado_por = VALUES(exportado_por), exportado_en = NOW(), codigo_producto = VALUES(codigo_producto), concepto = VALUES(concepto), almacen = VALUES(almacen),
         codigo_proveedor = VALUES(codigo_proveedor), fecha_entrega = VALUES(fecha_entrega), agente_estado = VALUES(agente_estado), agente_mensaje = NULL, agente_en = NULL, agente_total = NULL`,
      [p.respuestaItemId, p.orden || null, p.refaccionId, p.proveedorId, tipo, s, f, fecha, p.cantidad, p.precio, por, p.empresaId || empresaId,
        oc ? (p.folioComercial || null) : null, oc ? oc.concepto : null, oc ? almacen : null, oc ? oc.codigoProveedor : null, oc && fechaEntrega ? fechaEntrega : null,
        oc && opciones.agente ? 'pendiente' : null]
    );
  };
  for (const oc of plan.ocs) for (const p of oc.partidas) await marcar(p, 'oc', oc.serie, oc.folio, oc);
  for (const p of plan.gasto) await marcar(p, 'gasto_directo', null, null);
  const suf = '_e' + empresaId;
  await guardarConfigOc_('oc_serie' + suf, serie);
  await guardarConfigOc_('oc_concepto' + suf, concepto);
  await guardarConfigOc_('oc_almacen' + suf, almacen);
  const ocsRef = plan.ocs.filter((o) => o.tipo !== 'gasto');
  const ocsGasto = plan.ocs.filter((o) => o.tipo === 'gasto');
  const cfgAntes = await leerConfigOc_(empresaId);
  if (ocsRef.length) {
    const ultimo = ocsRef[ocsRef.length - 1].folio;
    if (ultimo > (cfgAntes.ultimoFolio || 0)) await guardarConfigOc_('oc_ultimo_folio' + suf, ultimo);
  }
  if (ocsGasto.length) {
    await guardarConfigOc_('oc_serie_gasto' + suf, serieGasto);
    await guardarConfigOc_('oc_concepto_gasto' + suf, conceptoGasto);
    const ultimoG = ocsGasto[ocsGasto.length - 1].folio;
    if (ultimoG > (cfgAntes.gasto.ultimoFolio || 0)) await guardarConfigOc_('oc_ultimo_folio_gasto' + suf, ultimoG);
  }
  const ordenesOc = Array.from(new Set(plan.ocs.map((o) => o.orden).filter(Boolean)));
  for (const o of ordenesOc) {
    const suyas = plan.ocs.filter((x) => x.orden === o).map((x) => x.serie + ' ' + x.folio + ' (' + x.proveedor + ')');
    await agregarObservacionOrden_(o, opciones.agente
      ? 'Se mandó a cargar en CONTPAQi automáticamente (' + empresaNombre + '): OC ' + suyas.join(', ') + '.'
      : (por || 'Alguien') + ' exportó a CONTPAQi (' + empresaNombre + '): OC ' + suyas.join(', ') + '.');
  }
  await registrarAuditoria_('oc_exportaciones', serie + '-' + folioInicial, opciones.agente ? 'encolar_agente' : 'exportar', nombreUsuario,
    empresaNombre + ': ' + plan.ocs.length + ' OC, ' + plan.gasto.length + ' gasto directo, ' + plan.revisar.length + ' a revisar');

  const empresaCorta = empresaNombre.split(',')[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const rangoTxt = (lista) => lista.length ? lista[0].serie + '_' + lista[0].folio + (lista.length > 1 ? '-' + lista[lista.length - 1].folio : '') : '';
  const partesNombre = [rangoTxt(ocsRef), rangoTxt(ocsGasto)].filter(Boolean);
  const nombre = 'OC_CONTPAQi_' + empresaCorta + '_' + (partesNombre.length ? partesNombre.join('_') : serie + '_sin-OC') + '_' + fecha + '.xlsx';
  return {
    success: true,
    nombreArchivo: nombre,
    empresa: empresaNombre,
    archivoBase64: buffer ? buffer.toString('base64') : null,
    ocs: plan.ocs.map((o) => ({ serie: o.serie, folio: o.folio, orden: o.orden, proveedor: o.proveedor, codigoProveedor: o.codigoProveedor, partidas: o.partidas.length, tipo: o.tipo, concepto: o.concepto })),
    gasto: plan.gasto.length,
    revisar: plan.revisar.map((r) => ({ orden: r.partida.orden, descripcion: r.partida.descripcion, proveedor: r.partida.proveedor, motivo: r.motivo })),
  };
}

// ---------------------------------------------------------------
// Carga AUTOMÁTICA de OC a CONTPAQi (oct-2026, Carlos: "sin estar
// generando el Excel ni pegarlo a la macro o abrir la hoja electrónica").
// Un agente en la PC de Comercial (carpeta agente_oc_comercial/) pregunta
// cada pocos minutos agenteOcTrabajo, abre HojaComercial.xls, crea cada OC
// con el mismo Inserta_Documento que usa la macro, confirma en Comercial
// que existe (Importe_Documento) y reporta con agenteOcResultado.
//  - Se autentica con OC_AGENTE_TOKEN (variable de entorno en Render; la
//    misma clave se captura al instalar el agente). Sin ella, apagado.
//  - Por empresa se prende/pausa en el Panel (configuracion oc_auto_e<ID>,
//    apagado por omisión). Usa la serie/concepto/folio guardados de esa
//    empresa (refacciones y gastos aparte); si falta el folio inicial de un
//    tipo, ese tipo no se carga y el Panel avisa.
// ---------------------------------------------------------------
const AGENTE_OC_FUERA_MS_ = 20 * 60 * 1000;

function tokenAgenteOcValido_(token) {
  const esperado = (process.env.OC_AGENTE_TOKEN || '').toString();
  const dado = (token || '').toString();
  if (esperado.length < 16 || dado.length !== esperado.length) return false;
  return crypto.timingSafeEqual(Buffer.from(dado), Buffer.from(esperado));
}

// ---- Varias PCs con agente (nov-2026, Carlos) ----
// Cada PC atiende las compras de sus usuarios (quien hizo la solicitud de cotización).
// La principal (OC_AGENTE_TOKEN) atiende las de usuarios que no tiene ninguna otra PC.
const normUsuario_ = (n) => (n || '').toString().trim().toUpperCase();
const hashClaveAgente_ = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function usuariosDeJson_(v) { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(normUsuario_).filter(Boolean) : []; } catch (e) { return []; } }
async function agenteDeClave_(token) {
  if (tokenAgenteOcValido_(token)) return { id: 0, principal: true, nombre: 'Principal', usuarios: [] };
  const t = (token || '').toString();
  if (t.length < 20) return null;
  const [r] = await pool.query('SELECT id, nombre, usuarios FROM agentes_comercial WHERE token_hash = ? AND activo = 1', [hashClaveAgente_(t)]);
  if (!r.length) return null;
  return { id: r[0].id, principal: false, nombre: r[0].nombre, usuarios: usuariosDeJson_(r[0].usuarios) };
}
// Filtro: ¿esta PC atiende la compra de este usuario?
// Nov-2026: las solicitudes viejas traen el nombre escrito a mano ("EDITH DOMINGUEZ"):
// cuenta como del usuario EDITH si empieza con ese usuario + espacio (el más largo gana).
function usuarioDeDueno_(dueno, usuarios) {
  const d = normUsuario_(dueno);
  if (!d) return '';
  if (usuarios.has(d)) return d;
  let mejor = '';
  usuarios.forEach((u) => { if (u && d.startsWith(u + ' ') && u.length > mejor.length) mejor = u; });
  return mejor;
}
async function filtroAgente_(ag) {
  if (!ag) return () => true;   // uso interno / pruebas: todo
  const [rows] = await pool.query('SELECT usuarios FROM agentes_comercial WHERE activo = 1');
  const asignados = new Set(); rows.forEach((r) => usuariosDeJson_(r.usuarios).forEach((u) => asignados.add(u)));
  const mios = new Set(ag.usuarios || []);
  return (dueno) => { const u = usuarioDeDueno_(dueno, asignados); return ag.principal ? !u : mios.has(u); };
}
// Dueño de una OC al proveedor = quien hizo la solicitud de cotización de sus piezas.
const SQL_DUENO_OC_ = `(SELECT s.nombre_solicito FROM ordenes_compra_items di
    JOIN solicitud_cotizacion_respuesta_items dri ON dri.id = di.respuesta_item_id
    JOIN solicitud_cotizacion_items dsci ON dsci.id = dri.item_id
    JOIN solicitudes_cotizacion s ON s.id = dsci.solicitud_id
   WHERE di.oc_id = o.id ORDER BY di.id LIMIT 1)`;

function fechaMexico_() {
  // Fecha de hoy en México (Render corre en UTC).
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return p.slice(0, 10);
}

async function leerConfigAgente_() {
  const [rows] = await pool.query("SELECT clave, valor FROM configuracion WHERE clave LIKE 'oc\\_auto\\_e%' OR clave LIKE 'agente\\_oc\\_%'");
  const v = {};
  rows.forEach((r) => { v[r.clave] = r.valor; });
  return v;
}

// Encola (agente_estado = 'pendiente') todo lo autorizado de las empresas
// con carga automática prendida. Regresa avisos por empresa.
async function encolarOcAutomaticas_() {
  const cfgAg = await leerConfigAgente_();
  const [empresas] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  const activas = empresas.filter((e) => cfgAg['oc_auto_e' + e.id] === '1');
  const avisos = {};
  if (!activas.length) return avisos;
  const todas = await partidasOc_(null);
  for (const e of activas) {
    const pend = todas.filter((p) => p.empresaId === e.id && p.destino === 'oc' && !p.exportada && !p.exportadaOtra);
    const cfg = await leerConfigOc_(e.id);
    const avisosE = [];
    const refs = pend.filter((p) => !p.codigoPorCuenta);
    const gastos = pend.filter((p) => p.codigoPorCuenta);
    let ids = [];
    if (refs.length) {
      if (cfg.siguienteFolio) ids = ids.concat(refs.map((p) => p.respuestaItemId));
      else avisosE.push('Hay ' + refs.length + ' partida(s) de refacciones esperando: exporta una vez desde "Exportar OC" para fijar el folio inicial de ' + cfg.serie + '.');
    }
    if (gastos.length) {
      if (cfg.gasto.siguienteFolio) ids = ids.concat(gastos.map((p) => p.respuestaItemId));
      else avisosE.push('Hay ' + gastos.length + ' partida(s) de gastos esperando: exporta una vez desde "Exportar OC" para fijar el folio inicial de ' + cfg.gasto.serie + '.');
    }
    if (ids.length) {
      const r = await exportarOcInterno_('Carga automática', {
        empresaId: e.id, respuestaItemIds: ids, fecha: fechaMexico_(),
        serie: cfg.serie, folioInicial: cfg.siguienteFolio || 1, concepto: cfg.concepto, almacen: cfg.almacen,
        serieGasto: cfg.gasto.serie, folioInicialGasto: cfg.gasto.siguienteFolio || 1, conceptoGasto: cfg.gasto.concepto,
      }, { agente: true });
      if (!r.success) avisosE.push(r.error);
    }
    avisos[e.id] = avisosE;
    await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', ['agente_oc_aviso_e' + e.id, avisosE.join(' ')]);
  }
  return avisos;
}

// OC pendientes de cargar, agrupadas por empresa y serie+folio.
// Solo de empresas con la carga prendida: si la pausan, lo que ya estaba en
// la cola se queda esperando (no se le manda al agente) hasta que la prendan
// o la quiten de la cola.
async function ocsPendientesAgente_(ag) {
  const cfgAg = await leerConfigAgente_();
  const [rows0] = await pool.query(
    `SELECT x.empresa_id, e.nombre AS empresa, x.serie, x.folio, x.fecha_oc, x.fecha_entrega, x.concepto, x.almacen, x.codigo_proveedor,
            x.codigo_producto, x.cantidad, x.precio, x.respuesta_item_id, x.orden, ri.iva_pct, s.nombre_solicito AS dueno
     FROM oc_exportaciones x JOIN empresas e ON e.id = x.empresa_id
     LEFT JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
     LEFT JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     LEFT JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     WHERE x.agente_estado = 'pendiente' AND x.tipo = 'oc'
     ORDER BY e.nombre, x.serie, x.folio, x.id`
  );
  // Una OC de Comercial completa va a UNA sola PC: la del dueño de su primera partida.
  const atiende = await filtroAgente_(ag);
  const duenoOc = {};
  rows0.forEach((r) => { const k = r.empresa_id + '|' + r.serie + '|' + r.folio; if (!(k in duenoOc)) duenoOc[k] = r.dueno; });
  const rows = rows0.filter((r) => cfgAg['oc_auto_e' + r.empresa_id] === '1' && atiende(duenoOc[r.empresa_id + '|' + r.serie + '|' + r.folio]));
  const porEmpresa = {};
  rows.forEach((r) => {
    const emp = porEmpresa[r.empresa_id] || (porEmpresa[r.empresa_id] = { empresaId: r.empresa_id, empresa: r.empresa, ocs: {} });
    const clave = r.serie + '|' + r.folio;
    const oc = emp.ocs[clave] || (emp.ocs[clave] = {
      serie: r.serie, folio: r.folio, fecha: fechaSoloOrNull(r.fecha_oc), fechaEntrega: r.fecha_entrega ? fechaSoloOrNull(r.fecha_entrega) : null,
      concepto: r.concepto, almacen: r.almacen, codigoProveedor: r.codigo_proveedor, orden: r.orden || '', partidas: [],
    });
    // IVA en IMPORTE (columna "Impuesto 1" de la Hoja Electrónica = cantidad × precio × %).
    // Se manda siempre: si va vacío, Comercial solo pone IVA a los productos que
    // lo tienen configurado en su catálogo (GTS30 sí; varias refacciones VRZ no).
    const pct = r.iva_pct === null || r.iva_pct === undefined ? 16 : Number(r.iva_pct);
    const iva = Math.round(Number(r.cantidad) * Number(r.precio) * pct) / 100;
    oc.partidas.push({ codigoProducto: r.codigo_producto, cantidad: Number(r.cantidad), precio: Number(r.precio), ivaPct: pct, iva });
  });
  return Object.values(porEmpresa).map((e) => ({ empresaId: e.empresaId, empresa: e.empresa, ocs: Object.values(e.ocs) }));
}

// Lo usa el instalador del agente para probar la clave (no encola nada).
async function agenteOcPing(token) {
  const ag = await agenteDeClave_(token);
  if (!ag) return { success: false, error: 'Clave del agente no válida (revísala en el Panel: Exportar OC → PCs con agente).' };
  const [emp] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  return { success: true, agente: ag.principal ? 'PC principal' : ag.nombre, usuarios: ag.usuarios, empresas: emp.map((e) => ({ id: e.id, nombre: e.nombre })) };
}

// ---- Actualizar el agente desde el Panel (nov-2026, Carlos) ----
// Los archivos del agente viajan con el código (carpeta agente_oc_comercial en
// GitHub/Render, sin agente_oc_config.json ni logs). En el Panel se pide
// "Actualizar" para una PC; en su siguiente vuelta el agente baja los archivos
// (agenteOcArchivos, con su clave), revisa el sha256 de cada uno, los reemplaza y
// a la vuelta siguiente ya corre la versión nueva.
const AGENTE_DIR_ = process.env.AGENTE_OC_DIR || require('path').join(__dirname, '..', 'agente_oc_comercial');
const AGENTE_VERSION_AUTOACTUALIZA_ = '2026.11.27';
const AGENTE_ARCHIVO_OK_ = /^[A-Za-z0-9_\-]+\.(ps1|bat|txt)$/i;
function archivosAgenteServidor_() {
  const fs = require('fs');
  let nombres = [];
  try { nombres = fs.readdirSync(AGENTE_DIR_); } catch (e) { return []; }
  return nombres.filter((n) => AGENTE_ARCHIVO_OK_.test(n) && fs.statSync(require('path').join(AGENTE_DIR_, n)).isFile()).sort();
}
function versionAgenteServidor_() {
  try {
    const txt = require('fs').readFileSync(require('path').join(AGENTE_DIR_, 'agente_oc_comercial.ps1'), 'utf8');
    const m = txt.match(/\$AGENTE_VERSION\s*=\s*'([^']+)'/);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}
const claveActualizarAgente_ = (ag) => 'agente_oc_actualizar_' + (ag.principal || !ag.id ? 'principal' : String(ag.id));
// ¿Le toca actualizarse a esta PC? Regresa { version } o null.
async function actualizacionAgente_(ag, info) {
  const clave = claveActualizarAgente_(ag);
  const [r] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', [clave]);
  if (!r.length) return null;
  const nueva = versionAgenteServidor_();
  const tiene = (info.version || '').toString();
  const borrar = () => pool.query('DELETE FROM configuracion WHERE clave = ?', [clave]);
  if (info.errorActualizar) {
    await borrar();
    await registrarAuditoria_('agentes_comercial', String(ag.id || 0), 'actualizar_error', ag.nombre, String(info.errorActualizar).slice(0, 300));
    return null;
  }
  // Las versiones antes de la 2026.11.27 no saben actualizarse: si se les mandara
  // { actualizar } se quedarían sin trabajo. Se les da trabajo normal (hay que
  // instalarles el ZIP una vez).
  if (tiene < AGENTE_VERSION_AUTOACTUALIZA_) return null;
  if (!nueva || tiene >= nueva) {
    await borrar();
    if (nueva && tiene === nueva) await registrarAuditoria_('agentes_comercial', String(ag.id || 0), 'actualizado', ag.nombre, 'v' + nueva);
    return null;
  }
  return { version: nueva };
}
// Lo llama el AGENTE: archivos para reemplazar los suyos.
async function agenteOcArchivos(token) {
  const ag = await agenteDeClave_(token);
  if (!ag) return { success: false, error: 'Clave del agente no válida.' };
  const fs = require('fs');
  const archivos = archivosAgenteServidor_().map((n) => {
    const buf = fs.readFileSync(require('path').join(AGENTE_DIR_, n));
    return { nombre: n, base64: buf.toString('base64'), sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
  });
  if (!archivos.some((a) => a.nombre === 'agente_oc_comercial.ps1')) return { success: false, error: 'El servidor no tiene los archivos del agente (falta subir la carpeta agente_oc_comercial).' };
  return { success: true, version: versionAgenteServidor_(), archivos };
}
// Panel: pedir (o cancelar) la actualización de una PC. id 0 = PC principal.
async function pedirActualizarAgente(code, nombreUsuario, id, cancelar) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const n = Number(id) || 0;
  if (n) {
    const [a] = await pool.query('SELECT id FROM agentes_comercial WHERE id = ?', [n]);
    if (!a.length) return { success: false, error: 'No existe esa PC.' };
  }
  const clave = claveActualizarAgente_({ id: n, principal: !n });
  if (cancelar) {
    await pool.query('DELETE FROM configuracion WHERE clave = ?', [clave]);
  } else {
    const version = versionAgenteServidor_();
    if (!version) return { success: false, error: 'El servidor no tiene los archivos del agente: sube la carpeta agente_oc_comercial con subir_a_github.bat y haz Deploy en Render.' };
    await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)',
      [clave, JSON.stringify({ en: new Date().toISOString(), por: (nombreUsuario || '').toString().slice(0, 100), version })]);
  }
  await registrarAuditoria_('agentes_comercial', String(n), cancelar ? 'cancelar_actualizar' : 'pedir_actualizar', nombreUsuario, '');
  return { success: true };
}

// ---- Pausa del agente (dic-2026, Edith/Carlos) ----
// Horarios en que el agente NO hace movimientos en Comercial (p. ej. jueves de
// 08:00 a 12:00, cuando contabilidad trabaja en Comercial). En esos horarios
// agenteOcTrabajo no le entrega trabajo: el agente sigue vivo y retoma al terminar.
// configuracion.agente_pausas = JSON [{ dia: 1..7 (1 = lunes), desde: 'HH:MM', hasta: 'HH:MM' }]
const AGENTE_PAUSAS_DEFAULT_ = [{ dia: 4, desde: '08:00', hasta: '12:00' }];
const DIAS_SEMANA_ = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
function normalizarPausasAgente_(lista) {
  const hhmm = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || '')) ? String(t) : null;
  return (Array.isArray(lista) ? lista : []).map((p) => ({ dia: Number(p && p.dia), desde: hhmm(p && p.desde), hasta: hhmm(p && p.hasta) }))
    .filter((p) => p.dia >= 1 && p.dia <= 7 && p.desde && p.hasta && p.desde < p.hasta).slice(0, 20);
}
async function leerPausasAgente_() {
  const [[r]] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'agente_pausas'");
  if (!r) return AGENTE_PAUSAS_DEFAULT_.slice();
  try { return normalizarPausasAgente_(JSON.parse(r.valor)); } catch (e) { return AGENTE_PAUSAS_DEFAULT_.slice(); }
}
// ¿Ahora (hora de México) cae en una pausa? Regresa la pausa o null.
function pausaVigenteAgente_(pausas, ahora) {
  const t = positrace.horaMexico_(ahora || new Date()); // 'YYYY-MM-DD HH:MM:SS'
  const d = new Date(t.slice(0, 10) + 'T12:00:00Z').getUTCDay(); // 0 = domingo
  const dia = d === 0 ? 7 : d;
  const hm = t.slice(11, 16);
  return (pausas || []).find((p) => p.dia === dia && hm >= p.desde && hm < p.hasta) || null;
}
function textoPausaAgente_(p) { return DIAS_SEMANA_[p.dia] + ' de ' + p.desde + ' a ' + p.hasta; }
async function guardarPausasAgente(code, nombreUsuario, lista) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const pausas = normalizarPausasAgente_(lista);
  await pool.query("INSERT INTO configuracion (clave, valor) VALUES ('agente_pausas', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [JSON.stringify(pausas)]);
  await registrarAuditoria_('configuracion', 'agente_pausas', 'editar', nombreUsuario, pausas.map(textoPausaAgente_).join('; ') || 'sin pausas');
  return { success: true, pausas };
}

// Lo llama el AGENTE (no el Panel). info: { version, equipo, hojaComercialEmpresas }.
async function agenteOcTrabajo(token, info) {
  const ag = await agenteDeClave_(token);
  if (!ag) return { success: false, error: 'Clave del agente no válida.' };
  info = info || {};
  const visto = JSON.stringify({ en: new Date().toISOString(), version: (info.version || '').toString().slice(0, 30), equipo: (info.equipo || '').toString().slice(0, 60),
    empresasHoja: Array.isArray(info.hojaComercialEmpresas) ? info.hojaComercialEmpresas.slice(0, 30).map((x) => String(x).slice(0, 80)) : [], error: (info.error || '').toString().slice(0, 500) });
  if (ag.principal) await pool.query("INSERT INTO configuracion (clave, valor) VALUES ('agente_oc_visto', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [visto]);
  else await pool.query('UPDATE agentes_comercial SET visto = ? WHERE id = ?', [visto, ag.id]);
  const actualizar = await actualizacionAgente_(ag, info);
  if (actualizar) return { success: true, agente: ag.principal ? 'PC principal' : ag.nombre, actualizar, empresas: [], facturas: [], gastos: [] };
  // Dic-2026: en horario de pausa (contabilidad) no se le da trabajo.
  const pausa = pausaVigenteAgente_(await leerPausasAgente_());
  if (pausa) return { success: true, agente: ag.principal ? 'PC principal' : ag.nombre, pausa: 'Pausa: ' + textoPausaAgente_(pausa) + ' (contabilidad)', empresas: [], facturas: [], gastos: [] };
  await encolarOcAutomaticas_();
  return { success: true, agente: ag.principal ? 'PC principal' : ag.nombre, empresas: await ocsPendientesAgente_(ag), facturas: await facturasPorArchivar_(ag), gastos: (await datosOcPorCompletar_(ag)).concat(await gastosPorConvertir_(ag)) };
}

// resultados: [{ empresaId, serie, folio, ok, mensaje, total }]
async function agenteOcResultado(token, resultados) {
  if (!(await agenteDeClave_(token))) return { success: false, error: 'Clave del agente no válida.' };
  const lista = Array.isArray(resultados) ? resultados.slice(0, 500) : [];
  let cargadas = 0, errores = 0;
  // 1) Primero se ubican las partidas de cada OC por el folio que les dio el
  //    sistema (ANTES de mover ninguno: si el agente corrió una OC al folio
  //    de otra de la misma vuelta, no se deben mezclar).
  const filas = [];
  for (const r of lista) {
    const empresaId = Number(r.empresaId) || 0;
    const serie = (r.serie || '').toString();
    const folio = Number(r.folio) || 0;
    const [ids] = await pool.query("SELECT id FROM oc_exportaciones WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado = 'pendiente'", [empresaId, serie, folio]);
    filas.push({ r, empresaId, serie, folio, ids: ids.map((x) => x.id) });
  }
  // 2) Se aplica cada resultado a SUS partidas.
  for (const { r, empresaId, serie, ids } of filas) {
    if (!ids.length) continue;
    let folio = Number(r.folio) || 0;
    // Oct-2026: el agente busca el siguiente folio LIBRE en Comercial (ahí
    // también se capturan OC a mano). Si usó otro, se corrige aquí y el
    // consecutivo del sistema avanza hasta ese folio.
    const folioReal = Number(r.folioReal) || folio;
    if (r.ok && folioReal > 0) folio = folioReal;
    if (r.ok && folio > 0) {
      const cfg = await leerConfigOc_(empresaId);
      const suf = '_e' + empresaId;
      if (serie.toUpperCase() === String(cfg.serie).toUpperCase() && folio > (cfg.ultimoFolio || 0)) await guardarConfigOc_('oc_ultimo_folio' + suf, folio);
      else if (serie.toUpperCase() === String(cfg.gasto.serie).toUpperCase() && folio > (cfg.gasto.ultimoFolio || 0)) await guardarConfigOc_('oc_ultimo_folio_gasto' + suf, folio);
    }
    const mensaje = (r.mensaje || '').toString().slice(0, 1000) || null;
    const total = r.total === null || r.total === undefined || r.total === '' ? null : Number(r.total);
    await pool.query(
      'UPDATE oc_exportaciones SET folio = ?, agente_estado = ?, agente_mensaje = ?, agente_total = ?, agente_en = NOW(), datos_estado = ?, datos_mensaje = NULL WHERE id IN (?)',
      [folio, r.ok ? 'cargada' : 'error', mensaje, Number.isFinite(total) ? total : null, r.ok ? 'pendiente' : null, ids]
    );
    const [ords] = await pool.query('SELECT DISTINCT orden FROM oc_exportaciones WHERE id IN (?) AND orden IS NOT NULL', [ids]);
    for (const o of ords) {
      await agregarObservacionOrden_(o.orden, r.ok
        ? 'OC ' + serie + ' ' + folio + ' cargada en CONTPAQi Comercial' + (Number.isFinite(total) ? ' (total $' + total.toFixed(2) + ')' : '') + '.'
        : 'No se pudo cargar la OC ' + serie + ' ' + folio + ' en CONTPAQi: ' + (mensaje || 'sin detalle') + '.');
    }
    if (r.ok) cargadas++;
    else {
      errores++;
      avisos.avisarTexto_('No se pudo cargar la OC ' + serie + ' ' + folio + ' en Comercial', [['Motivo', mensaje || 'sin detalle'], ['Orden', ords.map((o) => o.orden).join(', ') || '—']], '/panel', 'oc-agente-' + serie + '-' + folio);
    }
  }
  return { success: true, cargadas, errores };
}

// ---- Panel ----
async function getCargaComercial(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const v = await leerConfigAgente_();
  let agente = null;
  try { agente = v.agente_oc_visto ? JSON.parse(v.agente_oc_visto) : null; } catch (e) { agente = null; }
  const conectado = !!(agente && Date.now() - new Date(agente.en).getTime() < AGENTE_OC_FUERA_MS_);
  const [empresas] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  const [cola] = await pool.query(
    `SELECT x.empresa_id, x.serie, x.folio, x.agente_estado, MAX(x.agente_mensaje) AS mensaje, MAX(x.agente_total) AS total, MAX(x.agente_en) AS en,
            MAX(x.datos_estado) AS datos_estado, MAX(x.datos_mensaje) AS datos_mensaje,
            MIN(x.exportado_en) AS encolado, COUNT(*) AS partidas, GROUP_CONCAT(DISTINCT x.orden) AS ordenes, MAX(p.nombre) AS proveedor
     FROM oc_exportaciones x LEFT JOIN proveedores p ON p.id = x.proveedor_id
     WHERE x.agente_estado IS NOT NULL AND (x.agente_estado <> 'cargada' OR x.agente_en > NOW() - INTERVAL 7 DAY)
     GROUP BY x.empresa_id, x.serie, x.folio, x.agente_estado ORDER BY encolado DESC LIMIT 200`
  );
  return {
    success: true,
    tokenConfigurado: (process.env.OC_AGENTE_TOKEN || '').length >= 16,
    agente: agente ? { en: agente.en, version: agente.version, equipo: agente.equipo, empresasHoja: agente.empresasHoja || [], error: agente.error || '', conectado } : null,
    empresas: empresas.map((e) => ({ id: e.id, nombre: e.nombre, automatico: v['oc_auto_e' + e.id] === '1', aviso: v['agente_oc_aviso_e' + e.id] || '' })),
    cola: cola.map((c) => ({ empresaId: c.empresa_id, serie: c.serie, folio: c.folio, estado: c.agente_estado, mensaje: c.mensaje || '', total: c.total === null ? null : Number(c.total),
      en: isoOrNull(c.en), encolado: isoOrNull(c.encolado), partidas: Number(c.partidas), ordenes: c.ordenes || '', proveedor: c.proveedor || '',
      datosEstado: c.datos_estado || '', datosMensaje: c.datos_mensaje || '' })),
  };
}

// ---- Panel: PCs con agente (nov-2026) ----
function agenteVisto_(v) {
  let a = null; try { a = v ? JSON.parse(v) : null; } catch (e) { a = null; }
  return a ? { en: a.en, version: a.version || '', equipo: a.equipo || '', error: a.error || '', conectado: Date.now() - new Date(a.en).getTime() < AGENTE_OC_FUERA_MS_ } : null;
}
function pedidoActualizar_(v) { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }
async function getAgentesComercial(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const [ags] = await pool.query('SELECT id, nombre, usuarios, activo, visto, creado_por, creado_en FROM agentes_comercial ORDER BY nombre');
  const [us] = await pool.query('SELECT nombre, modulos FROM usuarios ORDER BY nombre');
  const v = await leerConfigAgente_();
  return {
    success: true,
    principal: agenteVisto_(v.agente_oc_visto),
    principalActualizar: pedidoActualizar_(v.agente_oc_actualizar_principal),
    versionServidor: versionAgenteServidor_(),
    versionAutoactualiza: AGENTE_VERSION_AUTOACTUALIZA_,
    pausas: await leerPausasAgente_(),
    agentes: ags.map((a) => ({ id: a.id, nombre: a.nombre, usuarios: usuariosDeJson_(a.usuarios), activo: !!a.activo, visto: agenteVisto_(a.visto), actualizar: pedidoActualizar_(v['agente_oc_actualizar_' + a.id]), creadoPor: a.creado_por || '', creadoEn: isoOrNull(a.creado_en) })),
    usuariosPanel: us.filter((u) => tieneAccesoModulo_(u.modulos, 'Panel')).map((u) => u.nombre),
  };
}
// data: { nombre, usuarios: [..] }. Al crear, regresa la clave UNA sola vez.
async function guardarAgenteComercial(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  const nombre = (data.nombre || '').toString().trim().slice(0, 100);
  if (!nombre) return { success: false, error: 'Escribe el nombre de la PC (ej. PC de Edith).' };
  const usuarios = [...new Set((Array.isArray(data.usuarios) ? data.usuarios : []).map(normUsuario_).filter(Boolean))];
  if (!usuarios.length) return { success: false, error: 'Elige al menos un usuario: esta PC atiende las compras que solicitan esos usuarios.' };
  const [otros] = await pool.query('SELECT id, nombre, usuarios FROM agentes_comercial WHERE activo = 1 AND id <> ?', [Number(id) || 0]);
  for (const o of otros) {
    const rep2 = usuariosDeJson_(o.usuarios).filter((u) => usuarios.includes(u));
    if (rep2.length) return { success: false, error: rep2.join(', ') + ' ya lo atiende la PC "' + o.nombre + '". Un usuario solo puede estar en una PC.' };
  }
  if (Number(id)) {
    const [u] = await pool.query('UPDATE agentes_comercial SET nombre = ?, usuarios = ? WHERE id = ?', [nombre, JSON.stringify(usuarios), Number(id)]);
    if (!u.affectedRows) return { success: false, error: 'No se encontró esa PC.' };
    await registrarAuditoria_('agentes_comercial', String(id), 'editar', nombreUsuario, nombre + ': ' + usuarios.join(', '));
    return { success: true, id: Number(id) };
  }
  const clave = crypto.randomBytes(24).toString('hex');
  const [r] = await pool.query('INSERT INTO agentes_comercial (nombre, token_hash, usuarios, creado_por) VALUES (?, ?, ?, ?)', [nombre, hashClaveAgente_(clave), JSON.stringify(usuarios), (nombreUsuario || '').toString().trim() || null]);
  await registrarAuditoria_('agentes_comercial', String(r.insertId), 'crear', nombreUsuario, nombre + ': ' + usuarios.join(', '));
  return { success: true, id: r.insertId, clave };
}
async function nuevaClaveAgenteComercial(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const clave = crypto.randomBytes(24).toString('hex');
  const [u] = await pool.query('UPDATE agentes_comercial SET token_hash = ? WHERE id = ?', [hashClaveAgente_(clave), Number(id) || 0]);
  if (!u.affectedRows) return { success: false, error: 'No se encontró esa PC.' };
  await registrarAuditoria_('agentes_comercial', String(id), 'nueva_clave', nombreUsuario, '');
  return { success: true, clave };
}
async function activarAgenteComercial(code, nombreUsuario, id, activo) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  if (activo) {
    const [a] = await pool.query('SELECT usuarios FROM agentes_comercial WHERE id = ?', [Number(id) || 0]);
    if (!a.length) return { success: false, error: 'No se encontró esa PC.' };
    const mios = usuariosDeJson_(a[0].usuarios);
    const [otros] = await pool.query('SELECT nombre, usuarios FROM agentes_comercial WHERE activo = 1 AND id <> ?', [Number(id)]);
    for (const o of otros) { const r2 = usuariosDeJson_(o.usuarios).filter((u) => mios.includes(u)); if (r2.length) return { success: false, error: r2.join(', ') + ' ya lo atiende la PC "' + o.nombre + '".' }; }
  }
  await pool.query('UPDATE agentes_comercial SET activo = ? WHERE id = ?', [activo ? 1 : 0, Number(id) || 0]);
  await registrarAuditoria_('agentes_comercial', String(id), activo ? 'activar' : 'desactivar', nombreUsuario, '');
  return { success: true };
}
async function eliminarAgenteComercial(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  await pool.query('DELETE FROM agentes_comercial WHERE id = ?', [Number(id) || 0]);
  await registrarAuditoria_('agentes_comercial', String(id), 'eliminar', nombreUsuario, '');
  return { success: true };
}

async function guardarCargaAutomatica(code, nombreUsuario, empresaId, activo) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(empresaId) || 0;
  const [e] = await pool.query('SELECT nombre FROM empresas WHERE id = ?', [id]);
  if (!e.length) return { success: false, error: 'No se encontró la empresa.' };
  await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', ['oc_auto_e' + id, activo ? '1' : '0']);
  await registrarAuditoria_('configuracion', 'oc_auto_e' + id, activo ? 'prender' : 'pausar', nombreUsuario, 'Carga automática a Comercial: ' + e[0].nombre);
  return { success: true, automatico: !!activo };
}

// accion: 'reintentar' (error -> pendiente, mismo folio) | 'liberar' (se
// quita la marca: las partidas vuelven a quedar pendientes y tomarán un
// folio nuevo; úsalo si el folio ya existe en Comercial).
async function accionOcComercial(code, nombreUsuario, empresaId, serie, folio, accion) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const args = [Number(empresaId) || 0, (serie || '').toString(), Number(folio) || 0];
  let n = 0;
  if (accion === 'reintentar') {
    const [u] = await pool.query("UPDATE oc_exportaciones SET agente_estado = 'pendiente', agente_mensaje = NULL WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado = 'error'", args);
    n = u.affectedRows;
  } else if (accion === 'liberar') {
    const [d] = await pool.query("DELETE FROM oc_exportaciones WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado IN ('error', 'pendiente')", args);
    n = d.affectedRows;
  } else if (accion === 'noEsta') {
    // Nov-2026: el agente la dio por cargada pero en Comercial no está (pasó
    // con VER 100029). Vuelve a la cola con su folio; el agente revisa en
    // Comercial y, si ese folio ya es de otra OC, toma el siguiente libre.
    const [u] = await pool.query("UPDATE oc_exportaciones SET agente_estado = 'pendiente', agente_mensaje = 'Marcada como NO creada en Comercial; se vuelve a cargar.', agente_total = NULL WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado = 'cargada'", args);
    n = u.affectedRows;
  } else if (accion === 'datos') {
    // Nov-2026: volver a pedir al agente la referencia/activo/elaboró de la OC.
    const [u] = await pool.query("UPDATE oc_exportaciones SET datos_estado = 'pendiente', datos_mensaje = NULL WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado = 'cargada'", args);
    n = u.affectedRows;
  } else return { success: false, error: 'Acción no válida.' };
  if (!n) return { success: false, error: 'Esa OC ya cambió de estado. Actualiza la lista.' };
  if (accion === 'noEsta' || accion === 'reintentar') {
    // Nov-2026: se vuelve a cargar con el precio y cantidad ACTUALES de la cotización
    // (p.ej. se corrigió el importe después de la primera carga).
    await pool.query(
      `UPDATE oc_exportaciones x
         JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
         JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
         JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
          SET x.cantidad = sci.cantidad,
              x.precio = IF(COALESCE(r.descuento_pct, 0) > 0, ROUND(ri.precio_cotizado * (1 - r.descuento_pct / 100), 2), ri.precio_cotizado)
        WHERE x.empresa_id = ? AND x.serie = ? AND x.folio = ? AND x.agente_estado = 'pendiente' AND ri.precio_cotizado IS NOT NULL`, args);
    // ...y con el código ACTUAL del proveedor en esa empresa (nov-2026: código por empresa).
    await pool.query(
      `UPDATE oc_exportaciones x
         JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
         JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
         JOIN solicitudes_cotizacion s ON s.id = r.solicitud_id
         JOIN proveedores p ON p.id = s.proveedor_id
         LEFT JOIN proveedores_codigos_empresa pce ON pce.proveedor_id = p.id AND pce.empresa_id = x.empresa_id
          SET x.codigo_proveedor = COALESCE(NULLIF(TRIM(pce.codigo), ''), p.codigo_comercial, x.codigo_proveedor)
        WHERE x.empresa_id = ? AND x.serie = ? AND x.folio = ? AND x.agente_estado = 'pendiente'`, args);
    // ...y con el almacén ACTUAL de esa empresa (nov-2026: "El Almacén solicitado no existe"
    // en el Golfo; se corrige el almacén en la ventana y se reintenta).
    const cfgEmp = await leerConfigOc_(args[0]);
    if (cfgEmp.almacen) await pool.query("UPDATE oc_exportaciones SET almacen = ? WHERE empresa_id = ? AND serie = ? AND folio = ? AND agente_estado = 'pendiente'", [cfgEmp.almacen].concat(args));
  }
  await registrarAuditoria_('oc_exportaciones', args[1] + '-' + args[2], 'agente_' + accion, nombreUsuario, n + ' partida(s)');
  return { success: true, partidas: n };
}

// Panel (oct-2026): guardar serie, concepto, almacén y el SIGUIENTE folio
// de cada tipo (refacciones y gastos) de una empresa SIN exportar nada --
// p.ej. para corregir el VER 100000000 de una prueba antes de prender la
// carga automática. Se guarda como "último folio" = siguiente - 1.
async function guardarFoliosOc(code, nombreUsuario, empresaId, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  const id = Number(empresaId) || 0;
  const [e] = await pool.query('SELECT nombre FROM empresas WHERE id = ?', [id]);
  if (!e.length) return { success: false, error: 'Elige la empresa.' };
  const t = (v) => (v === null || v === undefined ? '' : String(v)).trim();
  const serie = t(data.serie).toUpperCase();
  const serieGasto = t(data.serieGasto);
  const concepto = t(data.concepto);
  const conceptoGasto = t(data.conceptoGasto);
  const almacen = t(data.almacen).toUpperCase();
  const folioOk = (v) => v === '' || (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 999999999);
  const sig = t(data.siguienteFolio);
  const sigG = t(data.siguienteFolioGasto);
  if (!serie || serie.length > 10 || !serieGasto || serieGasto.length > 10) return { success: false, error: 'Escribe la serie de refacciones y la de gastos.' };
  if (!concepto || !conceptoGasto || !almacen) return { success: false, error: 'Escribe los conceptos y el almacén.' };
  if (!folioOk(sig) || !folioOk(sigG)) return { success: false, error: 'Los folios deben ser números enteros (el SIGUIENTE folio libre en Comercial).' };
  const suf = '_e' + id;
  await guardarConfigOc_('oc_serie' + suf, serie);
  await guardarConfigOc_('oc_concepto' + suf, concepto);
  await guardarConfigOc_('oc_almacen' + suf, almacen);
  await guardarConfigOc_('oc_serie_gasto' + suf, serieGasto);
  await guardarConfigOc_('oc_concepto_gasto' + suf, conceptoGasto);
  if (sig !== '') await guardarConfigOc_('oc_ultimo_folio' + suf, Number(sig) - 1);
  if (sigG !== '') await guardarConfigOc_('oc_ultimo_folio_gasto' + suf, Number(sigG) - 1);
  if (Object.prototype.hasOwnProperty.call(data, 'soloGastos')) await guardarConfigOc_('oc_solo_gastos' + suf, data.soloGastos ? '1' : '0');
  await registrarAuditoria_('configuracion', 'oc_folios' + suf, 'editar', nombreUsuario,
    e[0].nombre + ': ' + serie + ' sig. ' + (sig || '—') + ', ' + serieGasto + ' sig. ' + (sigG || '—') + (data.soloGastos ? ' · todo al gasto' : ''));
  return { success: true, config: await leerConfigOc_(id) };
}

// Para la orden (Refaccionamiento): OC/gasto directo de cada refacción.
// Nov-2026 (Carlos): fecha en que llega cada refacción AUTORIZADA de la orden
// (la fecha de entrega que dio el proveedor en su cotización; se puede
// cambiar desde "Refacciones necesarias"). refaccion_id -> { fecha, proveedor, folio }
async function llegadasAutorizadasDeOrden_(orden) {
  const [rows] = await pool.query(
    `SELECT sci.refaccion_id, ri.fecha_entrega, p.nombre AS proveedor, s.folio
     FROM solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     LEFT JOIN proveedores p ON p.id = s.proveedor_id
     WHERE ri.autorizado = 1 AND s.estado <> 'cancelada' AND s.orden = ?
     ORDER BY ri.id`,
    [orden]
  );
  const porRef = {};
  rows.forEach((r) => {
    porRef[r.refaccion_id] = { fecha: r.fecha_entrega ? fechaSoloOrNull(r.fecha_entrega) : null, proveedor: r.proveedor || '', folio: r.folio || '' };
  });
  return porRef;
}

// Cambiar la fecha de llegada de una refacción autorizada de la orden
// (aunque ya vaya en una OC: es solo la fecha prometida).
async function cambiarFechaLlegadaRefaccion(code, nombreUsuario, orden, refaccionId, fecha) {
  await requiereAccesoOrdenSeccionPorFolio_(code, nombreUsuario, orden, 'capturar');
  const f = (fecha || '').toString().slice(0, 10) || null;
  if (f && !/^\d{4}-\d{2}-\d{2}$/.test(f)) return { success: false, error: 'La fecha no es válida.' };
  const [r] = await pool.query(
    `UPDATE solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     SET ri.fecha_entrega = ?
     WHERE ri.autorizado = 1 AND s.estado <> 'cancelada' AND s.orden = ? AND sci.refaccion_id = ?`,
    [f, orden, Number(refaccionId) || 0]
  );
  if (!r.affectedRows) return { success: false, error: 'Esa refacción no tiene una cotización autorizada en esta orden.' };
  await registrarAuditoria_('reportes', orden, 'fecha llegada', nombreUsuario, 'Refacción ' + refaccionId + ': llega ' + (f || 'sin fecha'));
  return { success: true, fecha: f };
}

async function ocsDeOrden_(orden) {
  const [rows] = await pool.query(
    'SELECT x.refaccion_id, x.tipo, x.serie, x.folio, x.fecha_oc, x.exportado_por, x.agente_estado, e.nombre AS empresa FROM oc_exportaciones x LEFT JOIN empresas e ON e.id = x.empresa_id WHERE x.orden = ? ORDER BY x.exportado_en',
    [orden]
  );
  const porRef = {};
  rows.forEach((r) => {
    porRef[r.refaccion_id] = { tipo: r.tipo, serie: r.serie || '', folio: r.folio, fecha: fechaSoloOrNull(r.fecha_oc), por: r.exportado_por || '', empresa: r.empresa || '', agente: r.agente_estado || '' };
  });
  return porRef;
}

// ---------------------------------------------------------------
// OC al proveedor + factura con nota contable (oct-2026). Ver
// server/ordenCompraProveedor.js (PDF, totales, nota, CFDI).
//  - Una OC por proveedor + orden con las piezas AUTORIZADAS (Aut) que aún
//    no están en otra OC (no cancelada).
//  - Folio consecutivo propio por empresa (contadores.ocp_e<ID>), serie
//    configurable (configuracion.ocp_serie_e<ID>, "mtto" por omisión).
//  - El Panel abre el correo/WhatsApp ya armado (no hay correo desde el
//    servidor); el proveedor sube PDF+XML en /factura?token=...
// ---------------------------------------------------------------
const OCP_SERIE_DEFAULT_ = 'mtto';
const OCP_HUERTA_DEFAULT_ = 'PRORRATEABLES';

function huertaParaNota_(huerta) {
  const h = (huerta || '').toString().trim().toUpperCase();
  // El taller no es huerta contable: lo de taller se prorratea.
  if (!h || h === 'TALLER') return OCP_HUERTA_DEFAULT_;
  return h;
}

async function serieOcProveedor_(empresaId) {
  const [r] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', ['ocp_serie_e' + Number(empresaId)]);
  return (r.length && r[0].valor) || OCP_SERIE_DEFAULT_;
}
async function ultimoFolioOcProveedor_(empresaId) {
  const [r] = await pool.query('SELECT ultimo FROM contadores WHERE nombre = ?', ['ocp_e' + Number(empresaId)]);
  return r.length ? Number(r[0].ultimo) || 0 : 0;
}

// Piezas autorizadas de un proveedor en una orden que todavía no van en
// ninguna OC (no cancelada).
// solicitudId (nov-2026): solo las piezas de ESA cotización (una OC por cotización).
async function partidasPendientesOcProveedor_(orden, proveedorId, solicitudId) {
  const porSol = Number(solicitudId) > 0;
  const [rows] = await pool.query(
    `SELECT ri.id AS respuestaItemId, s.id AS solicitudId, s.folio AS solicitudFolio, sci.cantidad, ri.precio_cotizado AS precio, ri.iva_pct AS ivaPct, r.descuento_pct AS descuentoPct,
            ri.autorizado_por AS autorizadoPor, s.nombre_solicito AS solicito, ref.id AS refaccionId, ref.codigo, ref.no_parte AS noParte, ref.descripcion
     FROM solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     JOIN refacciones ref ON ref.id = sci.refaccion_id
     WHERE ri.autorizado = 1 AND s.estado <> 'cancelada' AND s.orden = ? AND s.proveedor_id = ?${porSol ? ' AND s.id = ?' : ''}
       AND NOT EXISTS (SELECT 1 FROM ordenes_compra_items oi JOIN ordenes_compra o ON o.id = oi.oc_id
                       WHERE oi.respuesta_item_id = ri.id AND o.estado <> 'cancelada')
     ORDER BY ref.descripcion`,
    [orden, Number(proveedorId)].concat(porSol ? [Number(solicitudId)] : [])
  );
  return rows.map((x) => ({
    respuestaItemId: x.respuestaItemId,
    solicitudId: x.solicitudId,
    solicitudFolio: x.solicitudFolio || '',
    refaccionId: x.refaccionId,
    codigo: x.codigo || '',
    noParte: x.noParte || '',
    descripcion: x.descripcion || '',
    observaciones: ([x.noParte || x.codigo || '', x.descripcion || ''].filter(Boolean).join(' ')).slice(0, 255),
    cantidad: Number(x.cantidad),
    precio: x.precio === null ? null : Number(x.precio),
    descuentoPct: x.descuentoPct === null ? null : Number(x.descuentoPct),
    ivaPct: x.ivaPct === null ? null : Number(x.ivaPct),
    autorizadoPor: x.autorizadoPor || '',
    solicito: x.solicito || '',
  }));
}

// Unidad, huerta, empresa y cuenta (por tipo de unidad) de una orden.
// Dic-2026: si la orden de la cotización ya no existe, decir si se eliminó
// (quién, cuándo, motivo) para restaurarla desde Órdenes → Órdenes eliminadas.
async function motivoOrdenNoEncontrada_(orden) {
  const [el] = await pool.query('SELECT eliminado_por, eliminado_en, motivo FROM ordenes_eliminadas WHERE orden = ? AND restaurado_en IS NULL ORDER BY id DESC LIMIT 1', [orden]);
  if (!el.length) return 'No se encontró la orden ' + orden + '.';
  const f = el[0].eliminado_en ? new Date(el[0].eliminado_en).toLocaleString('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'short', timeStyle: 'short' }) : '';
  return 'La orden ' + orden + ' fue eliminada' + (el[0].eliminado_por ? ' por ' + el[0].eliminado_por : '') + (f ? ' el ' + f : '') + (el[0].motivo ? ' (motivo: ' + el[0].motivo + ')' : '')
    + '. Para generar la OC, restáurala en Órdenes → 🗑 Órdenes eliminadas.';
}
async function contextoOrdenOc_(orden) {
  const [rows] = await pool.query(
    `SELECT rep.orden, rep.unidad, rep.codigo_unidad, rep.huerta, COALESCE(mq.empresa_id, rep.almacen_empresa_id) AS empresa_id, mq.tipo_unidad,
            ${sqlCuentaTipoEmpresa_('t', 'mq')} AS cuenta_contable_id
     FROM reportes rep
     LEFT JOIN maquinaria mq ON mq.codigo_unidad = rep.codigo_unidad
     LEFT JOIN tipos_unidad t ON LOWER(TRIM(t.nombre)) = LOWER(TRIM(mq.tipo_unidad))
     WHERE rep.orden = ?`,
    [orden]
  );
  if (!rows.length) return null;
  const x = rows[0];
  return {
    orden: x.orden, unidad: x.unidad || '', codigoUnidad: x.codigo_unidad || '', huerta: x.huerta || '',
    empresaId: x.empresa_id || null, tipoUnidad: x.tipo_unidad || '', cuentaContableId: x.cuenta_contable_id || null,
  };
}

function faltantesEmpresaOc_(e) {
  const f = [];
  if (!e) return ['empresa'];
  if (!e.rfc) f.push('RFC');
  if (!e.siglas) f.push('siglas (Empresa a contabilizar)');
  if (!e.domicilio) f.push('domicilio');
  return f;
}

// Para el Panel (ventana de la solicitud de cotización): las OC de la orden
// y, por proveedor, cuántas piezas autorizadas faltan de mandar en OC.
async function getOcsProveedorDeOrden(code, nombreUsuario, orden) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  orden = (orden || '').toString().trim();
  if (!orden) return { success: true, ocs: [], pendientes: [] };
  const ocs = await listarOcsProveedor_({ orden });
  // Una línea por cotización (nov-2026): piezas agregadas con otra cotización = otra OC.
  const [sols] = await pool.query(
    "SELECT s.id, s.folio, s.proveedor_id AS proveedorId, p.nombre FROM solicitudes_cotizacion s JOIN proveedores p ON p.id = s.proveedor_id WHERE s.orden = ? AND s.estado <> 'cancelada' ORDER BY s.id",
    [orden]
  );
  const pendientes = [];
  for (const s of sols) {
    const lista = await partidasPendientesOcProveedor_(orden, s.proveedorId, s.id);
    if (lista.length) pendientes.push({ proveedorId: s.proveedorId, proveedor: s.nombre, solicitudId: s.id, solicitudFolio: s.folio, partidas: lista.length });
  }
  return { success: true, ocs, pendientes };
}

// Datos para la ventanita "Generar OC" (todo editable antes de generar).
async function prepararOcProveedor(code, nombreUsuario, orden, proveedorId, solicitudId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const ctx = await contextoOrdenOc_(orden);
  if (!ctx) return { success: false, error: await motivoOrdenNoEncontrada_(orden) };
  const partidas = await partidasPendientesOcProveedor_(orden, proveedorId, solicitudId);
  const [provRows] = await pool.query('SELECT id, nombre, correo, telefono, rfc, domicilio FROM proveedores WHERE id = ?', [Number(proveedorId)]);
  if (!provRows.length) return { success: false, error: 'No se encontró el proveedor.' };
  const [contactos] = await pool.query('SELECT nombre, correo, telefono FROM proveedor_contactos WHERE proveedor_id = ?', [Number(proveedorId)]);
  const [empresas] = await pool.query('SELECT id, nombre, siglas, rfc, domicilio FROM empresas ORDER BY nombre');
  const cuentas = await getCuentasContables(code, nombreUsuario);
  const [huertas] = await pool.query('SELECT nombre FROM huertas ORDER BY nombre');
  // Nota con 2 firmas (nov-2026): Solicita = quien hizo la solicitud de cotización;
  // Autoriza = usuario del Panel que dio "Aut" (el que más piezas autorizó).
  const firmaAutoriza = masComun_(partidas.map((p) => p.autorizadoPor));
  const firma = masComun_(partidas.map((p) => p.solicito)) || (nombreUsuario || '');
  const empresaId = ctx.empresaId || null;
  const prov = provRows[0];
  const totales = ocProv.calcularTotales(partidas.filter((p) => p.precio !== null));
  return {
    success: true,
    orden: ctx.orden,
    solicitudId: Number(solicitudId) || null,
    solicitudFolio: partidas.length ? partidas[0].solicitudFolio : '',
    unidad: ctx.unidad,
    tipoUnidad: ctx.tipoUnidad,
    proveedor: { id: prov.id, nombre: prov.nombre, correo: prov.correo || '', telefono: prov.telefono || '', rfc: prov.rfc || '', domicilio: prov.domicilio || '',
      contactos: contactos.map((c) => ({ nombre: c.nombre || '', correo: c.correo || '', telefono: c.telefono || '' })) },
    partidas: totales.partidas,
    totales: { subtotal: totales.subtotal, descuento: totales.descuento, iva: totales.iva, total: totales.total, piezas: totales.piezas },
    sinPrecio: partidas.filter((p) => p.precio === null).length,
    empresaId,
    empresas: empresas.map((e) => ({ id: e.id, nombre: e.nombre, siglas: e.siglas || '', faltan: faltantesEmpresaOc_(e) })),
    cuentaContableId: ctx.cuentaContableId,
    // Nov-2026: la cuenta del tipo de unidad en cada empresa (para cambiarla si cambias la empresa).
    cuentasTipoPorEmpresa: await (async () => {
      const [tm] = await pool.query('SELECT t.cuenta_contable_id AS general, x.empresa_id, x.cuenta_id FROM tipos_unidad t LEFT JOIN tipos_unidad_cuentas x ON x.tipo_id = t.id WHERE LOWER(TRIM(t.nombre)) = LOWER(TRIM(?))', [ctx.tipoUnidad || '']);
      const m = { general: tm.length ? tm[0].general || null : null };
      tm.forEach((r) => { if (r.empresa_id) m[r.empresa_id] = r.cuenta_id; });
      return m;
    })(),
    cuentas,
    // Huerta/segmento: los que se capturaron para esa cuenta y esa empresa
    // (Catálogo → Cuentas contables); si no hay, huerta de la orden y el
    // segmento general de la cuenta. El Panel los recalcula si cambias
    // empresa o cuenta.
    huerta: await (async () => { const pe = await cuentaPorEmpresa_(ctx.cuentaContableId, empresaId); return (pe && pe.huerta) || huertaParaNota_(ctx.huerta); })(),
    huertaPorOrden: huertaParaNota_(ctx.huerta),
    segmento: await (async () => { const pe = await cuentaPorEmpresa_(ctx.cuentaContableId, empresaId); if (pe && pe.segmento) return pe.segmento; const c = cuentas.find((x) => x.Id === ctx.cuentaContableId); return c ? c.Segmento : ''; })(),
    huertaOrden: ctx.huerta,
    huertas: [OCP_HUERTA_DEFAULT_].concat(huertas.map((h) => h.nombre).filter((h) => h !== OCP_HUERTA_DEFAULT_)),
    observacion: ocProv.observacionDeUnidad(ctx.unidad, ctx.codigoUnidad),
    firma,
    firmaAutoriza,
    seriesPorEmpresa: Object.fromEntries(await Promise.all(empresas.map(async (e) => [e.id, { serie: await serieOcProveedor_(e.id), siguienteFolio: (await ultimoFolioOcProveedor_(e.id)) + 1 }]))),
    fecha: fechaHoyLocal_(),
  };
}

function fechaHoyLocal_() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

async function generarOcProveedor(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  const orden = (data.orden || '').toString().trim();
  const proveedorId = Number(data.proveedorId) || 0;
  const empresaId = Number(data.empresaId) || 0;
  const cuentaId = Number(data.cuentaContableId) || 0;
  const t = (v, max) => (v || '').toString().trim().slice(0, max);
  const huerta = t(data.huerta, 150).toUpperCase();
  const observacion = t(data.observacion, 255);
  const firma = t(data.firma, 150);
  const firmaAutoriza = t(data.firmaAutoriza, 150);
  const fecha = t(data.fecha, 10) || fechaHoyLocal_();
  const serie = t(data.serie, 10) || OCP_SERIE_DEFAULT_;
  const folioPedido = data.folio === undefined || data.folio === null || data.folio === '' ? null : Number(data.folio);
  if (!orden || !proveedorId) return { success: false, error: 'Falta la orden o el proveedor.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { success: false, error: 'La fecha no es válida.' };
  if (folioPedido !== null && (!Number.isInteger(folioPedido) || folioPedido < 1 || folioPedido > 2147483646)) return { success: false, error: 'El folio debe ser un número entero.' };
  const [empRows] = await pool.query('SELECT * FROM empresas WHERE id = ?', [empresaId]);
  if (!empRows.length) return { success: false, error: 'Elige a qué empresa se factura (asígnala a la unidad en el Catálogo de maquinaria).' };
  const emp = empRows[0];
  const faltan = faltantesEmpresaOc_(emp);
  if (faltan.length) return { success: false, error: 'A la empresa ' + emp.nombre + ' le falta: ' + faltan.join(', ') + '. Captúralo en Catálogo → Empresa.' };
  const [cuentaRows] = await pool.query('SELECT * FROM cuentas_contables WHERE id = ?', [cuentaId]);
  if (!cuentaRows.length) return { success: false, error: 'Elige la cuenta contable (o asígnala al tipo de unidad en Catálogo → Tipos de unidad).' };
  const cuenta = cuentaRows[0];
  // Segmento: el que venga de la ventana; si no, el de esa cuenta para esa
  // empresa; si no, el general de la cuenta.
  const pe = await cuentaPorEmpresa_(cuentaId, empresaId);
  const segmento = t(data.segmento, 20) || (pe && pe.segmento) || cuenta.segmento || null;
  if (!huerta) return { success: false, error: 'Escribe la huerta de la nota (ej. PRORRATEABLES).' };
  if (!firma) return { success: false, error: 'Escribe quién solicita (firma de la nota).' };

  const pendientes = await partidasPendientesOcProveedor_(orden, proveedorId, data.solicitudId);
  const ids = Array.isArray(data.respuestaItemIds) && data.respuestaItemIds.length ? data.respuestaItemIds.map(Number) : null;
  const partidas = ids ? pendientes.filter((p) => ids.includes(p.respuestaItemId)) : pendientes;
  if (!partidas.length) return { success: false, error: 'No hay piezas autorizadas de este proveedor pendientes de OC en esta orden.' };
  const sinPrecio = partidas.filter((p) => p.precio === null || !(p.cantidad > 0));
  if (sinPrecio.length) return { success: false, error: 'Hay piezas sin precio o sin cantidad: ' + sinPrecio.map((p) => p.descripcion).join(', ') + '.' };
  const tot = ocProv.calcularTotales(partidas);

  const con = await pool.getConnection();
  let ocId, folio, token;
  try {
    await con.beginTransaction();
    const nombreContador = 'ocp_e' + empresaId;
    await con.query('INSERT IGNORE INTO contadores (nombre, ultimo) VALUES (?, 0)', [nombreContador]);
    const [[cont]] = await con.query('SELECT ultimo FROM contadores WHERE nombre = ? FOR UPDATE', [nombreContador]);
    folio = folioPedido || (Number(cont.ultimo) || 0) + 1;
    const [dup] = await con.query('SELECT id FROM ordenes_compra WHERE empresa_id = ? AND serie = ? AND folio = ?', [empresaId, serie, folio]);
    if (dup.length) { await con.rollback(); return { success: false, error: 'Ya existe la OC ' + serie + ' ' + folio + ' en ' + emp.nombre + '. Usa otro folio.' }; }
    await con.query('UPDATE contadores SET ultimo = GREATEST(ultimo, ?) WHERE nombre = ?', [folio, nombreContador]);
    token = crypto.randomBytes(24).toString('hex');
    const [res] = await con.query(
      `INSERT INTO ordenes_compra (token, empresa_id, proveedor_id, orden, serie, folio, fecha, estado, cuenta_nombre, cuenta_numero, segmento, descripcion_oc,
         huerta, observacion, empresa_siglas, firma, firma_autoriza, subtotal, descuento, iva, total, generado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'generada', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [token, empresaId, proveedorId, orden, serie, folio, fecha, cuenta.nombre, cuenta.numero, segmento, cuenta.descripcion_oc || ('SERVICIO ' + cuenta.nombre),
        huerta, observacion || null, emp.siglas, firma, firmaAutoriza || null, tot.subtotal, tot.descuento, tot.iva, tot.total, (nombreUsuario || '').toString().trim() || null]
    );
    ocId = res.insertId;
    for (const p of tot.partidas) {
      await con.query(
        'INSERT INTO ordenes_compra_items (oc_id, respuesta_item_id, refaccion_id, observaciones, cantidad, precio, descuento_pct, iva_pct, importe) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [ocId, p.respuestaItemId, p.refaccionId, p.observaciones, p.cantidad, p.precio, p.descuentoPct, p.ivaPct, p.importe]
      );
    }
    await con.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', ['ocp_serie_e' + empresaId, serie]);
    await con.commit();
  } catch (err) {
    try { await con.rollback(); } catch (e) { /* nada */ }
    if (err && err.code === 'ER_DUP_ENTRY') return { success: false, error: 'Ese folio ya se usó. Intenta de nuevo.' };
    throw err;
  } finally {
    con.release();
  }
  const [provRows] = await pool.query('SELECT nombre FROM proveedores WHERE id = ?', [proveedorId]);
  await agregarObservacionOrden_(orden, (nombreUsuario || 'Alguien') + ' generó la OC ' + serie + ' ' + folio + ' para ' + (provRows[0] ? provRows[0].nombre : 'el proveedor') + ' ($' + tot.total.toFixed(2) + ').');
  await registrarAuditoria_('ordenes_compra', serie + '-' + folio, 'generar', nombreUsuario, emp.nombre + ' · ' + orden + ' · $' + tot.total.toFixed(2));
  const ocs = await listarOcsProveedor_({ id: ocId });
  return { success: true, oc: ocs[0] };
}

async function listarOcsProveedor_(filtro) {
  const cond = [];
  const params = [];
  if (filtro.id) { cond.push('o.id = ?'); params.push(Number(filtro.id)); }
  if (filtro.orden) { cond.push('o.orden = ?'); params.push(filtro.orden); }
  if (filtro.estado) { cond.push('o.estado = ?'); params.push(filtro.estado); }
  const [rows] = await pool.query(
    `SELECT o.*, e.nombre AS empresa, p.nombre AS proveedor, p.correo AS proveedorCorreo, p.telefono AS proveedorTelefono, rep.unidad AS unidad,
            (SELECT COUNT(*) FROM ordenes_compra_items i WHERE i.oc_id = o.id) AS partidas,
            (SELECT SUM(i.cantidad) FROM ordenes_compra_items i WHERE i.oc_id = o.id) AS piezas
     FROM ordenes_compra o
     JOIN empresas e ON e.id = o.empresa_id
     JOIN proveedores p ON p.id = o.proveedor_id
     LEFT JOIN reportes rep ON rep.orden = o.orden
     ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''}
     ORDER BY o.generado_en DESC, o.id DESC
     LIMIT 500`,
    params
  );
  const ids = rows.map((r) => r.id);
  const correosExtra = {};
  if (rows.length) {
    const [cs] = await pool.query('SELECT proveedor_id, correo, telefono FROM proveedor_contactos WHERE proveedor_id IN (?)', [rows.map((r) => r.proveedor_id)]);
    cs.forEach((c) => { (correosExtra[c.proveedor_id] = correosExtra[c.proveedor_id] || []).push(c); });
  }
  const comercialPorOc = await ocsComercialDeOcsProveedor_(ids);
  return rows.map((r) => ({
    id: r.id,
    token: r.token,
    empresaId: r.empresa_id,
    empresa: r.empresa,
    empresaSiglas: r.empresa_siglas || '',
    proveedorId: r.proveedor_id,
    proveedor: r.proveedor,
    correos: [r.proveedorCorreo].concat((correosExtra[r.proveedor_id] || []).map((c) => c.correo)).filter(Boolean).filter((c, i, a) => a.indexOf(c) === i),
    telefonos: [r.proveedorTelefono].concat((correosExtra[r.proveedor_id] || []).map((c) => c.telefono)).filter(Boolean).filter((c, i, a) => a.indexOf(c) === i),
    orden: r.orden || '',
    unidad: r.unidad || '',
    serie: r.serie,
    folio: r.folio,
    fecha: fechaSoloOrNull(r.fecha),
    estado: r.estado,
    cuentaNombre: r.cuenta_nombre || '',
    cuentaNumero: r.cuenta_numero || '',
    segmento: r.segmento || '',
    huerta: r.huerta || '',
    observacion: r.observacion || '',
    firma: r.firma || '',
    firmaAutoriza: r.firma_autoriza || '',
    subtotal: Number(r.subtotal), descuento: Number(r.descuento), iva: Number(r.iva), total: Number(r.total),
    partidas: Number(r.partidas) || 0,
    piezas: Number(r.piezas) || 0,
    generadoPor: r.generado_por || '',
    generadoEn: isoOrNull(r.generado_en),
    enviadoEn: isoOrNull(r.enviado_en),
    facturaPdfUrl: r.factura_pdf_url || '',
    facturaXmlUrl: r.factura_xml_url || '',
    facturaSelladaUrl: r.factura_sellada_url || '',
    facturaUuid: r.factura_uuid || '',
    facturaTotal: r.factura_total === null ? null : Number(r.factura_total),
    facturaAvisos: r.factura_avisos ? r.factura_avisos.split('\n').filter(Boolean) : [],
    facturaNombre: r.factura_nombre || '',
    facturaEn: isoOrNull(r.factura_en),
    facturaSerie: r.factura_serie || '',
    facturaFolio: r.factura_folio || '',
    facturaFecha: fechaSoloOrNull(r.factura_fecha),
    archivoEstado: r.archivo_estado || '',
    archivoRuta: r.archivo_ruta || '',
    archivoMensaje: r.archivo_mensaje || '',
    archivoEn: isoOrNull(r.archivo_en),
    gastoEstado: r.gasto_estado || '',
    gastoMensaje: r.gasto_mensaje || '',
    gastoEn: isoOrNull(r.gasto_en),
    gastoOcSerie: r.gasto_oc_serie || '',
    gastoOcFolio: r.gasto_oc_folio === null || r.gasto_oc_folio === undefined ? null : Number(r.gasto_oc_folio),
    gastoPaso: r.gasto_paso || '',
    ocsComercial: comercialPorOc[r.id] || [],
    canceladoPor: r.cancelado_por || '',
  })).filter((x) => ids.includes(x.id));
}

async function getOrdenesCompraProveedor(code, nombreUsuario, filtro) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  filtro = filtro || {};
  return { success: true, ocs: await listarOcsProveedor_({ estado: filtro.estado || null, orden: filtro.orden || null }) };
}

// El Panel la llama al abrir el correo/WhatsApp ya armado.
async function marcarOcEnviada(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  await pool.query("UPDATE ordenes_compra SET estado = IF(estado = 'generada', 'enviada', estado), enviado_en = COALESCE(enviado_en, NOW()) WHERE id = ?", [Number(id)]);
  return { success: true };
}

async function cancelarOcProveedor(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const [rows] = await pool.query('SELECT serie, folio, orden, estado FROM ordenes_compra WHERE id = ?', [Number(id)]);
  if (!rows.length) return { success: false, error: 'No se encontró la OC.' };
  if (rows[0].estado === 'cancelada') return { success: true };
  await pool.query("UPDATE ordenes_compra SET estado = 'cancelada', cancelado_por = ? WHERE id = ?", [(nombreUsuario || '').toString().trim() || null, Number(id)]);
  if (rows[0].orden) await agregarObservacionOrden_(rows[0].orden, (nombreUsuario || 'Alguien') + ' canceló la OC ' + rows[0].serie + ' ' + rows[0].folio + '.');
  await registrarAuditoria_('ordenes_compra', rows[0].serie + '-' + rows[0].folio, 'cancelar', nombreUsuario, '');
  return { success: true };
}

// Todo lo que lleva el PDF de la OC (también lo usa la página pública).
async function datosOcCompletos_(token) {
  const [rows] = await pool.query(
    `SELECT o.*, e.nombre AS e_nombre, e.rfc AS e_rfc, e.razon_social AS e_razon, e.domicilio AS e_domicilio, e.uso_cfdi AS e_uso, e.autoriza_oc AS e_autoriza,
            p.nombre AS p_nombre, p.rfc AS p_rfc, p.domicilio AS p_domicilio, p.notas AS p_notas, p.telefono AS p_telefono, p.correo AS p_correo
     FROM ordenes_compra o JOIN empresas e ON e.id = o.empresa_id JOIN proveedores p ON p.id = o.proveedor_id
     WHERE o.token = ?`,
    [(token || '').toString()]
  );
  if (!rows.length) return null;
  const o = rows[0];
  const [items] = await pool.query('SELECT observaciones, cantidad, precio, descuento_pct, iva_pct, importe FROM ordenes_compra_items WHERE oc_id = ? ORDER BY id', [o.id]);
  return {
    id: o.id, token: o.token, serie: o.serie, folio: o.folio, fecha: fechaSoloOrNull(o.fecha), orden: o.orden || '', estado: o.estado,
    empresa: { nombre: o.e_nombre, nombreCorto: (o.e_nombre || '').split(',')[0], rfc: o.e_rfc || '', razonSocial: o.e_razon || o.e_nombre, domicilio: o.e_domicilio || '', usoCfdi: o.e_uso || '', autoriza: o.e_autoriza || '' },
    proveedor: { nombre: o.p_nombre, rfc: o.p_rfc || '', domicilio: o.p_domicilio || '', telefono: o.p_telefono || '', correo: o.p_correo || '' },
    descripcionOc: o.descripcion_oc || '', segmento: o.segmento || '', observacion: o.observacion || '',
    cuentaNombre: o.cuenta_nombre || '', cuentaNumero: o.cuenta_numero || '', huerta: o.huerta || '', empresaSiglas: o.empresa_siglas || '', firma: o.firma || '', firmaAutoriza: o.firma_autoriza || '',
    partidas: items.map((i) => ({ observaciones: i.observaciones || '', cantidad: Number(i.cantidad), precio: Number(i.precio), importe: Number(i.importe) })),
    piezas: items.reduce((s, i) => s + Number(i.cantidad), 0),
    subtotal: Number(o.subtotal), descuento: Number(o.descuento), iva: Number(o.iva), total: Number(o.total),
    facturaEn: isoOrNull(o.factura_en), facturaNombre: o.factura_nombre || '',
  };
}

// PDF de la OC (ruta pública /oc/pdf?token=..., ver server/server.js).
async function pdfOcProveedor_(token, baseUrl) {
  const oc = await datosOcCompletos_(token);
  if (!oc) return null;
  const base = (process.env.PUBLIC_BASE_URL || '').toString().trim().replace(/\/+$/, '') || baseUrl || '';
  oc.enlaceFactura = base + '/factura?token=' + oc.token;
  return { buffer: await ocProv.generarPdfOc(oc), nombre: 'OC_' + oc.serie + '_' + oc.folio + '.pdf' };
}

// Pública (sin clave): la abre el proveedor con /factura?token=...
async function getOcPublica(token) {
  const oc = await datosOcCompletos_(token);
  if (!oc) return { success: false, error: 'Este enlace no es válido o ya no existe.' };
  return {
    success: true,
    serie: oc.serie, folio: oc.folio, fecha: oc.fecha, estado: oc.estado,
    empresa: { razonSocial: oc.empresa.razonSocial, rfc: oc.empresa.rfc, domicilio: oc.empresa.domicilio, usoCfdi: oc.empresa.usoCfdi },
    proveedor: oc.proveedor.nombre,
    partidas: oc.partidas,
    subtotal: oc.subtotal, descuento: oc.descuento, iva: oc.iva, total: oc.total,
    facturaEn: oc.facturaEn, facturaNombre: oc.facturaNombre,
  };
}

function bufferDeDataUrl_(dataUrl) {
  const m = /^data:([^;,]*)(;[^,]*)?,(.*)$/s.exec((dataUrl || '').toString());
  if (!m) return null;
  return /;base64/i.test(m[2] || '') ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
}

const MAX_FACTURA_BYTES_ = 15 * 1024 * 1024;

// Pública (sin clave): el proveedor sube su factura (PDF + XML). Se guarda
// la original, el XML y una copia del PDF con la nota contable.
// =====================================================================
// Factura → ALMACÉN DIGITAL y → GASTO en Comercial (oct-2026, Carlos).
// El agente de la PC de Comercial guarda la factura sellada en
// <ALMACEN DIGITAL>\<EMPRESA>\CFDI RECIBIDOS\01 PDF CFDI\<AÑO>\<MM MES>\
// <PROVEEDOR> F-<folio> $<total>.pdf (fecha de la factura), y las OC de
// gastos quedan "por convertir" a GASTOS EN PESOS con serie/folio/fecha de
// la factura.
// =====================================================================

// OC de Comercial (oc_exportaciones) que salen de las partidas de cada OC al proveedor.
async function ocsComercialDeOcsProveedor_(ids) {
  const res = {};
  if (!ids || !ids.length) return res;
  const [rows] = await pool.query(
    `SELECT DISTINCT i.oc_id, x.empresa_id, x.serie, x.folio, x.concepto, x.agente_estado, x.codigo_producto
       FROM ordenes_compra_items i JOIN oc_exportaciones x ON x.respuesta_item_id = i.respuesta_item_id
      WHERE i.oc_id IN (?) AND x.tipo = 'oc' ORDER BY x.serie, x.folio`, [ids]);
  const cfgs = {};
  for (const r of rows) {
    if (!cfgs[r.empresa_id]) cfgs[r.empresa_id] = await leerConfigOc_(r.empresa_id);
    const g = cfgs[r.empresa_id].gasto || {};
    const esGasto = (!!r.concepto && !!g.concepto && r.concepto.toUpperCase() === String(g.concepto).toUpperCase()) || (!!g.serie && String(r.serie) === String(g.serie));
    const lista = res[r.oc_id] = res[r.oc_id] || [];
    if (!lista.some((y) => y.serie === r.serie && y.folio === r.folio)) {
      // Nov-2026: OC de gastos (GENERALES) → GASTOS EN PESOS; OC de refacciones (VRZ) → COMPRA EN PESOS.
      const concepto = r.concepto || (esGasto ? g.concepto : cfgs[r.empresa_id].concepto) || '';
      lista.push({ serie: r.serie, folio: r.folio, concepto, esGasto, destino: destinoComercial_(esGasto), enComercial: r.agente_estado === 'cargada' || r.agente_estado === null });
    }
  }
  return res;
}

function destinoComercial_(esGasto) { return esGasto ? 'GASTOS EN PESOS' : 'COMPRA EN PESOS'; }

async function marcarGastoPendienteSiAplica_(ocId) {
  const ocs = (await ocsComercialDeOcsProveedor_([ocId]))[ocId] || [];
  if (ocs.length) {
    await pool.query("UPDATE ordenes_compra SET gasto_estado = IF(gasto_estado = 'convertido', gasto_estado, 'pendiente'), gasto_mensaje = NULL WHERE id = ?", [ocId]);
  }
}

// Completa serie/folio/fecha de la factura leyendo el XML guardado (para
// facturas que llegaron antes de oct-2026).
async function completarDatosFactura_(row) {
  if (row.factura_fecha && (row.factura_folio || row.factura_serie)) return row;
  if (!row.factura_xml_url) return row;
  try {
    const buf = await leerArchivoComoBuffer_(row.factura_xml_url);
    const cfdi = ocProv.leerCfdi(buf.toString('utf8').replace(/^﻿/, ''));
    if (cfdi) {
      const fecha = /^\d{4}-\d{2}-\d{2}$/.test(cfdi.fecha || '') ? cfdi.fecha : null;
      await pool.query('UPDATE ordenes_compra SET factura_serie = ?, factura_folio = ?, factura_fecha = ? WHERE id = ?', [cfdi.serie || null, cfdi.folio || null, fecha, row.id]);
      Object.assign(row, { factura_serie: cfdi.serie || null, factura_folio: cfdi.folio || null, factura_fecha: fecha });
    }
  } catch (err) { /* sin XML legible: se reporta al archivar */ }
  return row;
}

// Lo que el agente tiene que guardar en el almacén digital.
async function facturasPorArchivar_(ag) {
  const [todas] = await pool.query(
    `SELECT o.*, e.nombre AS e_nombre, p.nombre AS p_nombre, ${SQL_DUENO_OC_} AS dueno FROM ordenes_compra o
       JOIN empresas e ON e.id = o.empresa_id JOIN proveedores p ON p.id = o.proveedor_id
      WHERE o.archivo_estado = 'pendiente' AND o.estado = 'facturada' ORDER BY o.factura_en`);
  const atiende = await filtroAgente_(ag);
  const rows = todas.filter((r) => atiende(r.dueno)).slice(0, 30);
  const out = [];
  for (let r of rows) {
    r = await completarDatosFactura_(r);
    const url = r.factura_sellada_url || r.factura_pdf_url;
    try {
      const ruta = ocProv.rutaAlmacenFactura_({
        empresaCarpeta: (r.e_nombre || '').split(',')[0].trim().toUpperCase(), fecha: fechaSoloOrNull(r.factura_fecha),
        proveedor: r.p_nombre, folio: r.factura_folio, serie: r.factura_serie, total: r.factura_total !== null ? Number(r.factura_total) : Number(r.total),
      });
      if (!url) throw new Error('La OC no tiene PDF de factura.');
      out.push({ id: r.id, oc: r.serie + ' ' + r.folio, carpeta: ruta.carpeta, archivo: ruta.archivo, url, sellada: !!r.factura_sellada_url });
    } catch (err) {
      await pool.query("UPDATE ordenes_compra SET archivo_estado = 'error', archivo_mensaje = ? WHERE id = ?", [err.message, r.id]);
    }
  }
  // Nov-2026: facturas semanales de combustible (id "C<n>"); las guarda la PC de quien la subió.
  const [comb] = await pool.query(
    `SELECT f.*, e.nombre AS e_nombre, p.nombre AS p_nombre FROM combustible_facturas f
       LEFT JOIN empresas e ON e.id = f.empresa_id LEFT JOIN proveedores_combustible p ON p.id = f.proveedor_id
      WHERE f.archivo_estado = 'pendiente' AND f.eliminado = 0 ORDER BY f.subido_en`);
  for (const r of comb.filter((x) => atiende(x.subido_por)).slice(0, 30)) {
    try {
      const ruta = ocProv.rutaAlmacenFactura_({
        empresaCarpeta: (r.e_nombre || '').split(',')[0].trim().toUpperCase(), fecha: fechaSoloOrNull(r.fecha_factura) || fechaSoloOrNull(r.fecha_hasta),
        proveedor: r.p_nombre || r.nombre_emisor, folio: r.folio, serie: r.serie, total: Number(r.total),
      });
      if (!r.e_nombre) throw new Error('La factura no tiene empresa.');
      out.push({ id: 'C' + r.id, oc: 'combustible ' + [r.serie, r.folio].filter(Boolean).join(' '), carpeta: ruta.carpeta, archivo: ruta.archivo, url: r.sellada_url || r.pdf_url, sellada: !!r.sellada_url });
    } catch (err) {
      await pool.query("UPDATE combustible_facturas SET archivo_estado = 'error', archivo_mensaje = ? WHERE id = ?", [err.message, r.id]);
    }
  }
  return out;
}

// resultados: [{ id, ok, ruta, mensaje }]
async function agenteFacturasResultado(token, resultados) {
  if (!(await agenteDeClave_(token))) return { success: false, error: 'Clave del agente no válida.' };
  if (resultados && !Array.isArray(resultados) && Array.isArray(resultados.value)) resultados = resultados.value;
  let ok = 0, err = 0;
  for (const r of (Array.isArray(resultados) ? resultados : [])) {
    const mc = /^C(\d+)$/.exec(String(r.id || ''));
    if (mc) {   // factura semanal de combustible
      if (r.ok) { ok++; await pool.query("UPDATE combustible_facturas SET archivo_estado = 'archivada', archivo_ruta = ?, archivo_mensaje = NULL, archivo_en = NOW() WHERE id = ?", [String(r.ruta || '').slice(0, 500), Number(mc[1])]); }
      else { err++; await pool.query("UPDATE combustible_facturas SET archivo_estado = 'error', archivo_mensaje = ?, archivo_en = NOW() WHERE id = ?", [String(r.mensaje || 'sin detalle').slice(0, 2000), Number(mc[1])]); }
      continue;
    }
    const id = Number(r.id) || 0;
    if (!id) continue;
    if (r.ok) {
      ok++;
      await pool.query("UPDATE ordenes_compra SET archivo_estado = 'archivada', archivo_ruta = ?, archivo_mensaje = NULL, archivo_en = NOW() WHERE id = ?", [String(r.ruta || '').slice(0, 500), id]);
    } else {
      err++;
      await pool.query("UPDATE ordenes_compra SET archivo_estado = 'error', archivo_mensaje = ?, archivo_en = NOW() WHERE id = ?", [String(r.mensaje || 'sin detalle').slice(0, 2000), id]);
    }
  }
  return { success: true, archivadas: ok, errores: err };
}

// Panel: mandar (o volver a mandar) una factura al almacén digital.
async function archivarFacturaOc(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const [r] = await pool.query("UPDATE ordenes_compra SET archivo_estado = 'pendiente', archivo_mensaje = NULL WHERE id = ? AND estado = 'facturada'", [Number(id) || 0]);
  if (!r.affectedRows) return { success: false, error: 'Esa OC no tiene factura.' };
  return { success: true };
}

// Panel: la conversión a GASTOS EN PESOS ya se hizo (a mano) o se vuelve a pedir.
async function marcarGastoComercial(code, nombreUsuario, id, hecho) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const [rows] = await pool.query('SELECT serie, folio, estado FROM ordenes_compra WHERE id = ?', [Number(id) || 0]);
  if (!rows.length || rows[0].estado !== 'facturada') return { success: false, error: 'Esa OC no tiene factura.' };
  await pool.query('UPDATE ordenes_compra SET gasto_estado = ?, gasto_mensaje = ?, gasto_en = NOW() WHERE id = ?',
    [hecho ? 'convertido' : 'pendiente', hecho ? 'Marcado a mano por ' + ((nombreUsuario || '').toString().trim() || '—') : null, Number(id)]);
  await registrarAuditoria_('ordenes_compra', rows[0].serie + '-' + rows[0].folio, hecho ? 'gasto convertido' : 'gasto pendiente', nombreUsuario, '');
  return { success: true };
}

// ---- Conversión automática a GASTOS EN PESOS (agente, oct-2026) ----
// OC de Comercial que se convierte: la que puso Carlos en el Panel, o la
// única OC de gastos ligada a las partidas.
// Datos de las pestañas "Información Adicional" y "Usuario" del gasto (nov-2026, Carlos):
// referencia (catálogo de equipos), observaciones (equipo), quién elaboró (quien creó la
// solicitud de cotización), forma de pago (catálogo de proveedores) y nombre de la póliza.
async function datosAdicionalesGasto_(r) {
  const [eq] = await pool.query(
    `SELECT m.referencia_comercial AS ref FROM reportes rp JOIN maquinaria m ON m.codigo_unidad = rp.codigo_unidad WHERE rp.orden = ? LIMIT 1`, [r.orden || '']);
  const [sol] = await pool.query(
    `SELECT DISTINCT s.nombre_solicito AS nombre FROM ordenes_compra_items i
       JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = i.respuesta_item_id
       JOIN solicitud_cotizacion_respuestas sr ON sr.id = ri.respuesta_id
       JOIN solicitudes_cotizacion s ON s.id = sr.solicitud_id
      WHERE i.oc_id = ? AND s.nombre_solicito IS NOT NULL LIMIT 1`, [r.id]);
  const [refs] = await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(rf.descripcion), ''), i.observaciones) AS d, rf.no_parte AS np FROM ordenes_compra_items i
       LEFT JOIN refacciones rf ON rf.id = i.refaccion_id WHERE i.oc_id = ? ORDER BY i.id`, [r.id]);
  const [prov] = await pool.query('SELECT nombre, forma_pago_comercial AS fp FROM proveedores WHERE id = ?', [r.proveedor_id]);
  const equipo = (r.observacion || '').trim();
  return {
    referencia: (eq.length && eq[0].ref) || '',
    observaciones: equipo,
    elaboro: (sol.length && sol[0].nombre) || '',
    formaPago: (prov.length && prov[0].fp) || FORMA_PAGO_COMERCIAL_DEFAULT_,
    poliza: ocProv.polizaGasto_({ folio: r.factura_folio, proveedor: prov.length ? prov[0].nombre : '', refacciones: refs.map((x) => ({ descripcion: x.d, noParte: x.np })), equipo }),
  };
}

// ---- Nov-2026 (Edith): la OC que crea el agente en Comercial lleva, como el gasto,
// Referencia (la del equipo), Observaciones (el equipo/activo) y Elaboró (quien pidió
// la cotización). La Hoja Electrónica no los manda, así que el agente abre la OC en
// Comercial y los llena (convertir_gasto.ps1, trabajo tipo 'datosOc', id 'D<id>').
// Nov-2026 (Edith): el SEGMENTO va en cada partida (ventana "Movimiento") y la Hoja
// Comercial no lo manda; el agente lo pone. Valor: el de la OC al proveedor (el de la
// nota contable), si no el de la cuenta del tipo de unidad, si no el de la unidad.
// productos = códigos de las partidas, para confirmar que abrió la partida correcta.
async function segmentoComercialDeOc_(empresaId, serie, folio, segmentoOcProv) {
  // Dic-2026: compra para almacén: segmento por partida (o sin segmento la primera vez).
  const [alm] = await pool.query(
    `SELECT x.codigo_producto AS producto, sci.segmento FROM oc_exportaciones x
       JOIN reportes rp ON rp.orden = x.orden AND rp.es_almacen = 1
       LEFT JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
       LEFT JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
      WHERE x.tipo = 'oc' AND x.empresa_id = ? AND x.serie = ? AND x.folio = ? ORDER BY x.id`, [empresaId, serie, folio]);
  if (alm.length) {
    const segmentos = alm.filter((a) => a.producto).map((a) => ({ producto: a.producto, segmento: (a.segmento || '').trim() }));
    const prodsAlm = Array.from(new Set(segmentos.map((a) => a.producto)));
    if (segmentos.some((a) => a.segmento)) {
      // Las que llevan segmento primero, las que no al final (mismo orden que las partidas de la OC).
      return { segmento: '', productos: prodsAlm, segmentos };
    }
    return { segmento: '', productos: prodsAlm, sinSegmentoMotivo: 'compra para almacén sin segmento (la siguiente compra se reparte por el segmento de las unidades que lo usaron)' };
  }
  const [prods] = await pool.query("SELECT DISTINCT codigo_producto AS c FROM oc_exportaciones WHERE tipo = 'oc' AND empresa_id = ? AND serie = ? AND folio = ? AND codigo_producto IS NOT NULL AND codigo_producto <> ''", [empresaId, serie, folio]);
  let seg = (segmentoOcProv || '').toString().trim();
  if (!seg) {
    const [a] = await pool.query(
      `SELECT o.segmento FROM oc_exportaciones x JOIN ordenes_compra_items i ON i.respuesta_item_id = x.respuesta_item_id
         JOIN ordenes_compra o ON o.id = i.oc_id AND o.estado <> 'cancelada'
        WHERE x.empresa_id = ? AND x.serie = ? AND x.folio = ? AND o.segmento IS NOT NULL AND o.segmento <> '' LIMIT 1`, [empresaId, serie, folio]);
    if (a.length) seg = String(a[0].segmento).trim();
  }
  if (!seg) {
    const [b] = await pool.query(
      `SELECT cc.segmento AS cs, m.segmento AS ms FROM oc_exportaciones x JOIN reportes rp ON rp.orden = x.orden
         JOIN maquinaria m ON m.codigo_unidad = rp.codigo_unidad
         LEFT JOIN tipos_unidad t ON LOWER(TRIM(t.nombre)) = LOWER(TRIM(m.tipo_unidad))
         LEFT JOIN cuentas_contables cc ON cc.id = ${sqlCuentaTipoEmpresa_('t', 'm')}
        WHERE x.empresa_id = ? AND x.serie = ? AND x.folio = ? LIMIT 1`, [empresaId, serie, folio]);
    if (b.length) seg = String(b[0].cs || b[0].ms || '').trim();
  }
  return { segmento: seg, productos: prods.map((x) => x.c) };
}

async function datosOcPorCompletar_(ag) {
  const cfgAg = await leerConfigAgente_();
  const [rows0] = await pool.query(
    `SELECT MIN(x.id) AS id, x.empresa_id, e.nombre AS e_nombre, x.serie, x.folio, MAX(x.concepto) AS concepto, MIN(x.orden) AS orden,
            MIN(s.nombre_solicito) AS dueno
       FROM oc_exportaciones x JOIN empresas e ON e.id = x.empresa_id
       LEFT JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
       LEFT JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       LEFT JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
      WHERE x.tipo = 'oc' AND x.agente_estado = 'cargada' AND x.datos_estado = 'pendiente'
      GROUP BY x.empresa_id, e.nombre, x.serie, x.folio ORDER BY MIN(x.agente_en) LIMIT 20`);
  const atiende = await filtroAgente_(ag);
  const rows = rows0.filter((r) => cfgAg['oc_auto_e' + r.empresa_id] === '1' && atiende(r.dueno)).slice(0, 10);
  const out = [];
  for (const r of rows) {
    const [eq] = await pool.query(
      `SELECT rp.unidad, rp.codigo_unidad, m.referencia_comercial AS ref FROM reportes rp LEFT JOIN maquinaria m ON m.codigo_unidad = rp.codigo_unidad WHERE rp.orden = ? LIMIT 1`, [r.orden || '']);
    const u = eq[0] || {};
    // Nov-2026 (Edith): también la Forma de pago del proveedor (vacía = BAJIO SPEI).
    const [fpr] = await pool.query(
      `SELECT p.forma_pago_comercial AS fp FROM oc_exportaciones x JOIN proveedores p ON p.id = x.proveedor_id
        WHERE x.empresa_id = ? AND x.serie = ? AND x.folio = ? AND x.proveedor_id IS NOT NULL LIMIT 1`, [r.empresa_id, r.serie, r.folio]);
    const formaPago = (fpr.length && String(fpr[0].fp || '').trim()) || FORMA_PAGO_COMERCIAL_DEFAULT_;
    out.push({
      tipo: 'datosOc', formaPago, id: 'D' + r.id, oc: r.serie + ' ' + r.folio, empresa: (r.e_nombre || '').split(',')[0].trim().toUpperCase(),
      ocSerie: r.serie, ocFolio: Number(r.folio), ocConcepto: (r.concepto || '').toUpperCase(),
      referencia: u.ref || '', observaciones: eq.length ? ocProv.observacionDeUnidad(u.unidad, u.codigo_unidad) : '', elaboro: r.dueno || '',
      ...(await segmentoComercialDeOc_(r.empresa_id, r.serie, r.folio, null)),
    });
  }
  return out;
}

// ---- OC cargadas a Comercial con un código de proveedor que ya cambió (nov-2026) ----
const CODIGO_VIEJO_MSG_ = 'Código de proveedor viejo:';
async function ocCodigoProveedorViejo_() {
  const [rows] = await pool.query(
    `SELECT x.empresa_id, MAX(e.nombre) AS emp, x.serie, x.folio, MAX(x.codigo_proveedor) AS cod, MAX(p.nombre) AS prov,
            COALESCE(NULLIF(TRIM(MAX(pce.codigo)), ''), MAX(p.codigo_comercial)) AS actual,
            GROUP_CONCAT(DISTINCT x.orden ORDER BY x.orden) AS ordenes, MIN(x.agente_en) AS en,
            SUM(o.gasto_estado = 'convertido') AS convertidas, MAX(CASE WHEN o.estado = 'facturada' THEN 1 ELSE 0 END) AS facturada
       FROM oc_exportaciones x
       JOIN empresas e ON e.id = x.empresa_id
       JOIN proveedores p ON p.id = x.proveedor_id
       LEFT JOIN proveedores_codigos_empresa pce ON pce.proveedor_id = p.id AND pce.empresa_id = x.empresa_id
       LEFT JOIN ordenes_compra_items i ON i.respuesta_item_id = x.respuesta_item_id
       LEFT JOIN ordenes_compra o ON o.id = i.oc_id
      WHERE x.tipo = 'oc' AND x.agente_estado = 'cargada' AND x.codigo_proveedor IS NOT NULL AND x.codigo_proveedor <> ''
      GROUP BY x.empresa_id, x.serie, x.folio
     HAVING actual IS NOT NULL AND actual <> '' AND UPPER(TRIM(cod)) <> UPPER(TRIM(actual)) AND COALESCE(convertidas, 0) = 0
      ORDER BY MIN(x.agente_en) LIMIT 200`);
  return rows.map((r) => ({ empresaId: r.empresa_id, empresa: (r.emp || '').split(',')[0].trim(), serie: r.serie, folio: Number(r.folio),
    codigoCargado: r.cod, codigoActual: r.actual, proveedor: r.prov || '', ordenes: r.ordenes || '', facturada: !!Number(r.facturada), en: isoOrNull(r.en) }));
}
async function getOcCodigoProveedorViejo(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  return { success: true, ocs: await ocCodigoProveedorViejo_() };
}
// "Ya la corregí": la OC ya tiene en Comercial el proveedor nuevo.
async function marcarOcCodigoCorregido(code, nombreUsuario, empresaId, serie, folio) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const lista = await ocCodigoProveedorViejo_();
  const oc = lista.find((x) => x.empresaId === Number(empresaId) && String(x.serie) === String(serie) && x.folio === Number(folio));
  if (!oc) return { success: false, error: 'Esa OC ya no está en la lista.' };
  await pool.query(`UPDATE oc_exportaciones SET codigo_proveedor = ? WHERE tipo = 'oc' AND empresa_id = ? AND serie = ? AND folio = ?`, [oc.codigoActual, oc.empresaId, oc.serie, oc.folio]);
  // Las facturas que se detuvieron por esto vuelven a quedar por convertir.
  await pool.query(
    `UPDATE ordenes_compra o SET o.gasto_estado = 'pendiente', o.gasto_mensaje = NULL
      WHERE o.gasto_estado = 'error' AND o.gasto_mensaje LIKE ? AND o.id IN (
        SELECT i.oc_id FROM ordenes_compra_items i JOIN oc_exportaciones x ON x.respuesta_item_id = i.respuesta_item_id
         WHERE x.tipo = 'oc' AND x.empresa_id = ? AND x.serie = ? AND x.folio = ?)`, [CODIGO_VIEJO_MSG_ + '%', oc.empresaId, oc.serie, oc.folio]);
  await registrarAuditoria_('oc_exportaciones', oc.serie + ' ' + oc.folio, 'codigo_proveedor_corregido', nombreUsuario, oc.codigoCargado + ' → ' + oc.codigoActual);
  return { success: true };
}

async function gastosPorConvertir_(ag) {
  const [todas] = await pool.query(
    `SELECT o.*, e.nombre AS e_nombre, ${SQL_DUENO_OC_} AS dueno,
            (SELECT MAX(ri.fecha_entrega) FROM ordenes_compra_items i JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = i.respuesta_item_id WHERE i.oc_id = o.id) AS entrega
       FROM ordenes_compra o JOIN empresas e ON e.id = o.empresa_id
      WHERE o.gasto_estado = 'pendiente' AND o.estado = 'facturada' ORDER BY o.factura_en`);
  const atiende = await filtroAgente_(ag);
  const rows = todas.filter((r) => atiende(r.dueno)).slice(0, 10);
  if (!rows.length) return [];
  const ligadas = await ocsComercialDeOcsProveedor_(rows.map((r) => r.id));
  const out = [];
  for (let r of rows) {
    r = await completarDatosFactura_(r);
    const falla = async (m) => pool.query("UPDATE ordenes_compra SET gasto_estado = 'error', gasto_mensaje = ? WHERE id = ?", [m, r.id]);
    let serie = r.gasto_oc_serie, folio = r.gasto_oc_folio !== null ? Number(r.gasto_oc_folio) : null;
    const lig = ligadas[r.id] || [];
    let elegida = null;
    if (!folio) {
      if (lig.length !== 1) { await falla(lig.length ? 'Hay varias OC en Comercial para esta factura (' + lig.map((x) => x.serie + ' ' + x.folio).join(', ') + '): indica cuál en el Panel.' : 'No sé qué OC de Comercial es: indícala en el Panel.'); continue; }
      elegida = lig[0]; serie = elegida.serie; folio = Number(elegida.folio);
    } else {
      elegida = lig.find((x) => String(x.serie).toUpperCase() === String(serie).toUpperCase() && Number(x.folio) === folio) || null;
    }
    // Lista y destino: los de la OC ligada; si se indicó a mano, por la serie configurada.
    let ocConcepto = elegida ? elegida.concepto : '', destino = elegida ? elegida.destino : '';
    if (!elegida) {
      const cfg = await leerConfigOc_(r.empresa_id);
      const esGasto = !(cfg.serie && String(serie).toUpperCase() === String(cfg.serie).toUpperCase());
      ocConcepto = esGasto ? (cfg.gasto && cfg.gasto.concepto) || '' : cfg.concepto || '';
      destino = destinoComercial_(esGasto);
    }
    const fecha = fechaSoloOrNull(r.factura_fecha);
    if (!fecha) { await falla('La factura no trae fecha.'); continue; }
    if (!r.factura_folio) { await falla('La factura no trae folio.'); continue; }
    // Nov-2026: con piezas que llevan LOTE, Comercial no guarda la conversión (OF-00025 / SB 10406
    // quedó como convertida y no existía). Esas se convierten a mano.
    const lotes = await refaccionesConLoteDeOc_(r.id);
    if (lotes.length) { await falla('Requiere lote: ' + lotes.join(', ') + ' maneja lote en Comercial. Conviértela a mano (captura cantidad y lote) y márcala como hecha.'); continue; }
    const [[pc]] = await pool.query(
      `SELECT COALESCE(NULLIF(TRIM(pce.codigo), ''), p.codigo_comercial) AS codigo FROM proveedores p
         LEFT JOIN proveedores_codigos_empresa pce ON pce.proveedor_id = p.id AND pce.empresa_id = ? WHERE p.id = ?`, [r.empresa_id, r.proveedor_id]);
    // Nov-2026 (Tierra Blanca): si la OC se cargó a Comercial con otro código de proveedor
    // (el de antes), al convertirla la compra hereda ese código. No se convierte hasta
    // que la corrijan en Comercial y le den "Ya la corregí" en el Panel.
    const [[cv]] = await pool.query(
      `SELECT MAX(codigo_proveedor) AS cod FROM oc_exportaciones WHERE tipo = 'oc' AND empresa_id = ? AND serie = ? AND folio = ? AND codigo_proveedor IS NOT NULL`, [r.empresa_id, serie, folio]);
    if (pc && pc.codigo && cv && cv.cod && String(cv.cod).trim().toUpperCase() !== String(pc.codigo).trim().toUpperCase()) {
      await falla(CODIGO_VIEJO_MSG_ + ' la OC ' + serie + ' ' + folio + ' se cargó a Comercial con el proveedor ' + cv.cod + ' y ahora es ' + pc.codigo + '. Cámbiale el proveedor en Comercial y dale "Ya la corregí" en Exportar OC → OC con código de proveedor viejo.');
      continue;
    }
    const extra = await datosAdicionalesGasto_(r);
    out.push({
      codigoProveedor: (pc && pc.codigo) || '',
      ...extra,
      ...(await segmentoComercialDeOc_(r.empresa_id, serie, folio, r.segmento)),
      id: r.id, oc: r.serie + ' ' + r.folio, empresa: (r.e_nombre || '').split(',')[0].trim().toUpperCase(),
      ocSerie: serie || '', ocFolio: folio, ocConcepto: ocConcepto || '', destino, facturaSerie: r.factura_serie || '', facturaFolio: r.factura_folio,
      fechaFactura: fecha, fechaRecepcion: fechaSoloOrNull(r.entrega) || fecha,
      total: r.factura_total !== null ? Number(r.factura_total) : Number(r.total),
    });
  }
  return out;
}

// Refacciones de una OC al proveedor marcadas "Lleva lote en Comercial".
async function refaccionesConLoteDeOc_(ocId) {
  const [rows] = await pool.query(
    `SELECT DISTINCT ref.descripcion FROM ordenes_compra_items i
       JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = i.respuesta_item_id
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       JOIN refacciones ref ON ref.id = sci.refaccion_id
      WHERE i.oc_id = ? AND ref.lleva_lote = 1`, [ocId]);
  return rows.map((x) => x.descripcion);
}

// resultados: [{ id, ok, mensaje, paso }]
async function agenteGastosResultado(token, resultados) {
  if (!(await agenteDeClave_(token))) return { success: false, error: 'Clave del agente no válida.' };
  // PowerShell 5.1 a veces manda el arreglo como { value: [...], Count: n } (2-nov: la OC quedó "pendiente").
  if (resultados && !Array.isArray(resultados) && Array.isArray(resultados.value)) resultados = resultados.value;
  let ok = 0, err = 0;
  for (const r of (Array.isArray(resultados) ? resultados : [])) {
    const md = /^D(\d+)$/.exec(String(r.id || ''));
    if (md) {   // nov-2026: datos de la OC (referencia, activo, elaboró)
      const [[x]] = await pool.query('SELECT empresa_id, serie, folio FROM oc_exportaciones WHERE id = ?', [Number(md[1])]);
      if (!x) continue;
      const k = [x.empresa_id, x.serie, x.folio];
      if (r.esperar) { await pool.query("UPDATE oc_exportaciones SET datos_mensaje = ? WHERE empresa_id = ? AND serie = ? AND folio = ? AND datos_estado = 'pendiente'", [String(r.mensaje || '').slice(0, 1000)].concat(k)); continue; }
      if (r.ok) ok++; else err++;
      const msj = String(r.mensaje || (r.ok ? 'Datos puestos por el agente' : 'sin detalle')).slice(0, 1000);
      await pool.query('UPDATE oc_exportaciones SET datos_estado = ?, datos_mensaje = ?, datos_en = NOW() WHERE empresa_id = ? AND serie = ? AND folio = ?', [r.ok ? 'hecho' : 'error', r.ok ? msj : (r.paso ? r.paso + ': ' : '') + msj].concat(k));
      continue;
    }
    const id = Number(r.id) || 0;
    if (!id) continue;
    if (r.esperar) {   // la PC estaba ocupada o Comercial no estaba listo: sigue pendiente
      await pool.query("UPDATE ordenes_compra SET gasto_mensaje = ? WHERE id = ? AND gasto_estado = 'pendiente'", [String(r.mensaje || '').slice(0, 2000), id]);
      continue;
    }
    if (r.ok) ok++; else err++;
    let mensaje = String(r.mensaje || (r.ok ? 'Convertido por el agente' : 'sin detalle'));
    if (r.ok) {
      // Nov-2026 (Carlos): con productos que llevan LOTE, Comercial deja la cantidad
      // en 0 al convertir; el agente la convierte igual y se completa a mano.
      const lotes = await refaccionesConLoteDeOc_(id);
      if (lotes.length) mensaje += ' FALTA en Comercial: capturar cantidad y lote de ' + lotes.join(', ') + ' (producto con lotes; quedó en 0).';
    }
    await pool.query('UPDATE ordenes_compra SET gasto_estado = ?, gasto_mensaje = ?, gasto_paso = ?, gasto_en = NOW() WHERE id = ?',
      [r.ok ? 'convertido' : 'error', mensaje.slice(0, 2000), r.ok ? null : String(r.paso || '').slice(0, 80) || null, id]);
    if (!r.ok) {
      const [o] = await pool.query('SELECT serie, folio FROM ordenes_compra WHERE id = ?', [id]);
      if (o.length) avisos.avisarTexto_('No se pudo convertir a gasto la OC ' + o[0].serie + ' ' + o[0].folio, [['Paso', r.paso || '—'], ['Motivo', r.mensaje || 'sin detalle']], '/panel', 'oc-gasto-' + id);
    }
  }
  return { success: true, convertidas: ok, errores: err };
}

// Panel: pedir la conversión indicando la OC de Comercial (serie y folio).
async function pedirGastoComercial(code, nombreUsuario, id, ocSerie, ocFolio) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const serie = (ocSerie || '').toString().trim().slice(0, 10);
  const folio = Number(String(ocFolio || '').replace(/[,\s]/g, ''));
  if (!serie || !Number.isInteger(folio) || folio <= 0) return { success: false, error: 'Escribe la serie y el folio de la OC en Comercial (ej. mtto 100000000).' };
  const [r] = await pool.query("UPDATE ordenes_compra SET gasto_oc_serie = ?, gasto_oc_folio = ?, gasto_estado = 'pendiente', gasto_mensaje = NULL, gasto_paso = NULL WHERE id = ? AND estado = 'facturada'", [serie, folio, Number(id) || 0]);
  if (!r.affectedRows) return { success: false, error: 'Esa OC no tiene factura.' };
  await registrarAuditoria_('ordenes_compra', id, 'pedir gasto', nombreUsuario, serie + ' ' + folio);
  return { success: true };
}

// Una sola vez (nov-2026, Carlos): las OC que ya estaban generadas pasan a la nota con
// 2 firmas: Solicita = quien hizo la solicitud de cotización (si no se sabe, quien generó
// la OC) y Autoriza = quien dio "Aut" a sus piezas. Las que ya tienen factura se vuelven a
// sellar desde el PDF original del proveedor (la sellada anterior se reemplaza).
async function migrarDosFirmasOc_() {
  const MARCA = 'oc_dos_firmas_2026_11';
  const [m] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', [MARCA]);
  if (m.length) return { success: true, yaHecho: true };
  const [ocs] = await pool.query('SELECT id, token, firma, generado_por, factura_pdf_url, factura_uuid, factura_en FROM ordenes_compra WHERE firma_autoriza IS NULL');
  let cambiadas = 0, reselladas = 0; const errores = [];
  for (const o of ocs) {
    const [its] = await pool.query(
      `SELECT ri.autorizado_por AS aut, s.nombre_solicito AS sol FROM ordenes_compra_items i
         JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = i.respuesta_item_id
         JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
         JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
        WHERE i.oc_id = ?`, [o.id]);
    const autoriza = masComun_(its.map((x) => x.aut)) || o.firma || '';
    const solicita = masComun_(its.map((x) => x.sol)) || o.generado_por || o.firma || '';
    if (!autoriza || !solicita) continue;
    await pool.query('UPDATE ordenes_compra SET firma = ?, firma_autoriza = ? WHERE id = ?', [solicita.slice(0, 150), autoriza.slice(0, 150), o.id]);
    cambiadas++;
    if (o.factura_pdf_url) {
      try {
        const oc = await datosOcCompletos_(o.token);
        const pdf = await leerArchivoComoBuffer_(o.factura_pdf_url);
        const fec = o.factura_en ? fechaSoloOrNull(o.factura_en) : null;
        const sellada = await ocProv.estamparNotaFactura(pdf, {
          cuentaNombre: oc.cuentaNombre, cuentaNumero: oc.cuentaNumero, huerta: oc.huerta, segmento: oc.segmento,
          observacion: oc.observacion, empresaSiglas: oc.empresaSiglas, firma: oc.firma, firmaAutoriza: oc.firmaAutoriza, totalPiezas: Math.round(oc.piezas * 100) / 100,
          ocTexto: 'OC ' + oc.serie + ' ' + oc.folio + (oc.orden ? ' · Orden ' + oc.orden : ''),
          fechaTexto: 'Factura recibida ' + (fec ? ocProv.fechaOc_(fec) : '') + (o.factura_uuid ? ' · UUID ' + String(o.factura_uuid).slice(0, 8) + '…' : ''),
        });
        const url = await guardarArchivo_('data:application/pdf;base64,' + sellada.buffer.toString('base64'));
        await pool.query('UPDATE ordenes_compra SET factura_sellada_url = ? WHERE id = ?', [url, o.id]);
        reselladas++;
      } catch (err) { errores.push('OC ' + o.id + ': ' + (err.message || err)); }
    }
  }
  await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [MARCA, JSON.stringify({ cambiadas, reselladas, errores, en: new Date().toISOString() }).slice(0, 2000)]);
  if (cambiadas) console.log('[oc] Dos firmas: ' + cambiadas + ' OC actualizadas, ' + reselladas + ' facturas selladas de nuevo' + (errores.length ? '; errores: ' + errores.join(' | ') : ''));
  return { success: true, cambiadas, reselladas, errores };
}
function masComun_(lista) {
  const l = (lista || []).map((x) => (x || '').toString().trim()).filter(Boolean);
  return l.length ? l.slice().sort((a, b) => l.filter((x) => x === b).length - l.filter((x) => x === a).length)[0] : '';
}

async function subirFacturaOc(token, data) {
  data = data || {};
  const oc = await datosOcCompletos_(token);
  if (!oc) return { success: false, error: 'Este enlace no es válido o ya no existe.' };
  if (oc.estado === 'cancelada') return { success: false, error: 'Esta orden de compra fue cancelada. Comuníquese con Chula Brand.' };
  const nombre = (data.nombre || '').toString().trim().slice(0, 255);
  if (!nombre) return { success: false, error: 'Escriba su nombre.' };
  const pdf = bufferDeDataUrl_(data.pdf);
  const xml = bufferDeDataUrl_(data.xml);
  if (!pdf || !pdf.length) return { success: false, error: 'Adjunte el PDF de la factura.' };
  if (!xml || !xml.length) return { success: false, error: 'Adjunte el XML de la factura.' };
  if (pdf.length > MAX_FACTURA_BYTES_ || xml.length > MAX_FACTURA_BYTES_) return { success: false, error: 'El archivo es demasiado grande (máximo 15 MB).' };
  if (pdf.slice(0, 1024).toString('latin1').indexOf('%PDF') < 0) return { success: false, error: 'El archivo de la factura no es un PDF.' };
  const xmlTexto = xml.toString('utf8').replace(/^﻿/, '');
  const cfdi = ocProv.leerCfdi(xmlTexto);
  if (!cfdi) return { success: false, error: 'El XML no es un CFDI (factura electrónica). Revise que sea el XML de la factura.' };

  const [extra] = await pool.query('SELECT e.rfc AS empresaRfc, p.rfc AS proveedorRfc FROM ordenes_compra o JOIN empresas e ON e.id = o.empresa_id JOIN proveedores p ON p.id = o.proveedor_id WHERE o.id = ?', [oc.id]);
  const avisosCfdi = ocProv.revisarCfdiContraOc(cfdi, { empresaRfc: extra[0].empresaRfc, proveedorRfc: extra[0].proveedorRfc, total: oc.total });

  const pdfUrl = await guardarArchivo_('data:application/pdf;base64,' + pdf.toString('base64'));
  const xmlUrl = await guardarArchivo_('data:application/xml;base64,' + xml.toString('base64'));
  let selladaUrl = null;
  try {
    const sellada = await ocProv.estamparNotaFactura(pdf, {
      cuentaNombre: oc.cuentaNombre, cuentaNumero: oc.cuentaNumero, huerta: oc.huerta, segmento: oc.segmento,
      observacion: oc.observacion, empresaSiglas: oc.empresaSiglas, firma: oc.firma, firmaAutoriza: oc.firmaAutoriza, totalPiezas: Math.round(oc.piezas * 100) / 100,
      ocTexto: 'OC ' + oc.serie + ' ' + oc.folio + (oc.orden ? ' · Orden ' + oc.orden : ''),
      fechaTexto: 'Factura recibida ' + ocProv.fechaOc_(fechaHoyLocal_()) + (cfdi.uuid ? ' · UUID ' + cfdi.uuid.slice(0, 8) + '…' : ''),
    });
    selladaUrl = await guardarArchivo_('data:application/pdf;base64,' + sellada.buffer.toString('base64'));
  } catch (err) {
    avisosCfdi.push('No se pudo agregar la nota contable al PDF (' + (err.message || err) + '): revisar a mano.');
  }
  // Nov-2026 (Edith, SAMEI F-10464): si la factura se reemplaza DESPUÉS de que ya se
  // convirtió a gasto/compra en Comercial, ese documento se quedó con el folio y la
  // fecha de la factura anterior. No se vuelve a convertir (saldría duplicado): se avisa.
  const [[antes]] = await pool.query('SELECT factura_serie, factura_folio, factura_fecha, gasto_estado, gasto_mensaje FROM ordenes_compra WHERE id = ?', [oc.id]);
  const fechaNueva = /^\d{4}-\d{2}-\d{2}$/.test(cfdi.fecha || '') ? cfdi.fecha : null;
  const fechaAntes = antes ? fechaSoloOrNull(antes.factura_fecha) : null;
  const txtFact = (se, fo, fe) => [se, fo].filter(Boolean).join(' ') + (fe ? ' del ' + ocProv.fechaOc_(fe) : '');
  let avisoYaConvertida = '';
  if (antes && antes.gasto_estado === 'convertido' &&
      ((antes.factura_folio || '') !== (cfdi.folio || '') || (antes.factura_serie || '') !== (cfdi.serie || '') || fechaAntes !== fechaNueva)) {
    avisoYaConvertida = 'La factura se reemplazó, pero en Comercial ya se había convertido con la anterior (' + txtFact(antes.factura_serie, antes.factura_folio, fechaAntes) +
      '). Corrige en Comercial la serie, folio y fecha a ' + txtFact(cfdi.serie, cfdi.folio, fechaNueva) + '.';
    avisosCfdi.push(avisoYaConvertida);
  }
  await pool.query(
    `UPDATE ordenes_compra SET estado = 'facturada', factura_pdf_url = ?, factura_xml_url = ?, factura_sellada_url = ?, factura_uuid = ?,
       factura_total = ?, factura_avisos = ?, factura_nombre = ?, factura_en = NOW(),
       factura_serie = ?, factura_folio = ?, factura_fecha = ?, archivo_estado = 'pendiente', archivo_mensaje = NULL, archivo_ruta = NULL
     WHERE id = ?`,
    [pdfUrl, xmlUrl, selladaUrl, cfdi.uuid || null, cfdi.total, avisosCfdi.join('\n') || null, nombre,
      cfdi.serie || null, cfdi.folio || null, /^\d{4}-\d{2}-\d{2}$/.test(cfdi.fecha || '') ? cfdi.fecha : null, oc.id]
  );
  await marcarGastoPendienteSiAplica_(oc.id);
  if (oc.orden) await agregarObservacionOrden_(oc.orden, 'El proveedor ' + oc.proveedor.nombre + ' subió la factura de la OC ' + oc.serie + ' ' + oc.folio + ' (' + nombre + ').' + (avisosCfdi.length ? ' Revisar: ' + avisosCfdi.join(' ') : ''));
  if (avisoYaConvertida) await pool.query('UPDATE ordenes_compra SET gasto_mensaje = ? WHERE id = ?', [avisoYaConvertida.slice(0, 500), oc.id]);
  avisos.avisarTexto_('Llegó factura de la OC ' + oc.serie + ' ' + oc.folio, [
    ['Proveedor', oc.proveedor.nombre], ['Orden', oc.orden || '—'], ['Total', '$' + (cfdi.total !== null ? cfdi.total : oc.total).toFixed(2)],
  ].concat(avisosCfdi.length ? [['Revisar', avisosCfdi.join(' ')]] : []), '/panel', 'oc-factura-' + oc.id);
  return { success: true, avisos: avisosCfdi };
}

async function getProveedores(code, nombreUsuario) {
  // También lo usa el selector de "Atendió" en Llantas y Ponches /
  // Reparaciones con terceros (ver abrirModalEditarOrden en Panel.html), no
  // solo la pestaña Refacciones — por eso acepta cualquiera de los tres
  // permisos.
  await requierePermisoPanel_(code, nombreUsuario, ['refacciones', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia'], 'visualizar');
  const [rows] = await pool.query(`
    SELECT id AS Id, nombre AS Nombre, correo AS Correo, telefono AS Telefono,
           contacto AS Contacto, marcas AS Marcas, notas AS Notas, codigo_comercial AS CodigoComercial,
           rfc AS Rfc, domicilio AS Domicilio, forma_pago_comercial AS FormaPagoComercial
    FROM proveedores
    ORDER BY nombre
  `);
  const [contactosRows] = await pool.query(`
    SELECT id AS Id, proveedor_id AS ProveedorId, nombre AS Nombre, correo AS Correo,
           telefono AS Telefono, notas AS Notas
    FROM proveedor_contactos
    ORDER BY nombre
  `);
  // Código en Comercial por empresa (nov-2026): una fila por empresa, vacía si no tiene.
  const [empresasRows] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  const [codRows] = await pool.query('SELECT proveedor_id, empresa_id, codigo FROM proveedores_codigos_empresa');
  const codigosDe = (provId) => empresasRows.map((e) => {
    const c = codRows.find((x) => x.proveedor_id === provId && x.empresa_id === e.id);
    return { EmpresaId: e.id, Empresa: e.nombre, Codigo: c ? c.codigo : '' };
  });
  const contactosPorProveedor = {};
  contactosRows.forEach((c) => {
    if (!contactosPorProveedor[c.ProveedorId]) contactosPorProveedor[c.ProveedorId] = [];
    contactosPorProveedor[c.ProveedorId].push({
      Id: c.Id,
      Nombre: c.Nombre || '',
      Correo: c.Correo || '',
      Telefono: c.Telefono || '',
      Notas: c.Notas || '',
    });
  });
  return rows.map((r) => ({
    Id: r.Id,
    Nombre: r.Nombre,
    Correo: r.Correo || '',
    Telefono: r.Telefono || '',
    Contacto: r.Contacto || '',
    Marcas: r.Marcas || '',
    Notas: r.Notas || '',
    CodigoComercial: r.CodigoComercial || '',
    FormaPagoComercial: r.FormaPagoComercial || '',
    Rfc: r.Rfc || '',
    Domicilio: r.Domicilio || '',
    Contactos: contactosPorProveedor[r.Id] || [],
    CodigosEmpresa: codigosDe(r.Id),
  }));
}

async function guardarProveedor(code, nombreUsuario, id, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  try {
    const nombre = (data.nombre || '').toString().trim();
    if (!nombre) return { success: false, error: 'Escribe el nombre del proveedor.' };
    const correo = (data.correo || '').toString().trim() || null;
    const telefono = (data.telefono || '').toString().trim() || null;
    const contacto = (data.contacto || '').toString().trim() || null;
    const marcas = (data.marcas || '').toString().trim() || null;
    const notas = (data.notas || '').toString().trim() || null;
    // Código del proveedor en CONTPAQi Comercial (ej. 0283): texto, con ceros.
    const codigoComercial = (data.codigoComercial || '').toString().trim().toUpperCase() || null;
    if (codigoComercial) {
      if (codigoComercial.length > 20) return { success: false, error: 'El código en Comercial es muy largo (máximo 20 caracteres).' };
      // Nov-2026 (Carlos): SÍ se puede repetir: sucursales del mismo proveedor (cada una
      // cotiza aparte) que en Comercial son la misma razón social / el mismo código.
    }
    // RFC y domicilio fiscal: salen en la OC al proveedor (oct-2026).
    const rfc = (data.rfc || '').toString().trim().toUpperCase() || null;
    if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc)) return { success: false, error: 'El RFC del proveedor no tiene el formato correcto (12 o 13 caracteres).' };
    const domicilio = (data.domicilio || '').toString().trim().slice(0, 2000) || null;
    // Contactos adicionales: [{ nombre, correo, telefono, notas }, ...]
    const contactos = Array.isArray(data.contactos) ? data.contactos : [];

    let proveedorId = id ? Number(id) : null;

    if (proveedorId) {
      await pool.query(
        'UPDATE proveedores SET nombre=?, correo=?, telefono=?, contacto=?, marcas=?, notas=?, codigo_comercial=?, rfc=?, domicilio=? WHERE id=?',
        [nombre, correo, telefono, contacto, marcas, notas, codigoComercial, rfc, domicilio, proveedorId]
      );
    } else {
      const [result] = await pool.query(
        'INSERT INTO proveedores (nombre, correo, telefono, contacto, marcas, notas, codigo_comercial, rfc, domicilio) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [nombre, correo, telefono, contacto, marcas, notas, codigoComercial, rfc, domicilio]
      );
      proveedorId = result.insertId;
    }
    // Código en Comercial por empresa (nov-2026): [{ empresaId, codigo }]. Vacío = usa el general.
    if (Array.isArray(data.codigosEmpresa)) {
      const limpios = [];
      for (const c of data.codigosEmpresa) {
        const empresaId = Number(c && c.empresaId) || 0;
        const codigo = String((c && c.codigo) || '').trim().toUpperCase();
        if (!empresaId || !codigo) continue;
        if (codigo.length > 20) return { success: false, error: 'El código en Comercial es muy largo (máximo 20 caracteres).' };
        limpios.push([proveedorId, empresaId, codigo]);
      }
      await pool.query('DELETE FROM proveedores_codigos_empresa WHERE proveedor_id = ?', [proveedorId]);
      if (limpios.length) await pool.query('INSERT INTO proveedores_codigos_empresa (proveedor_id, empresa_id, codigo) VALUES ?', [limpios]);
    }
    // Forma de pago del gasto en Comercial (nov-2026; vacío = BAJIO SPEI). Si no viene (Panel viejo), se conserva.
    if (Object.prototype.hasOwnProperty.call(data, 'formaPagoComercial')) {
      await pool.query('UPDATE proveedores SET forma_pago_comercial = ? WHERE id = ?', [String(data.formaPagoComercial || '').trim().toUpperCase().slice(0, 60) || null, proveedorId]);
    }

    // Reemplaza por completo los contactos adicionales (borra y vuelve a
    // insertar), igual que la asignación de refacciones a una regla.
    await pool.query('DELETE FROM proveedor_contactos WHERE proveedor_id = ?', [proveedorId]);
    for (const c of contactos) {
      const cNombre = (c.nombre || '').toString().trim() || null;
      const cCorreo = (c.correo || '').toString().trim() || null;
      const cTelefono = (c.telefono || '').toString().trim() || null;
      const cNotas = (c.notas || '').toString().trim() || null;
      if (!cNombre && !cCorreo && !cTelefono) continue;
      await pool.query(
        'INSERT INTO proveedor_contactos (proveedor_id, nombre, correo, telefono, notas) VALUES (?, ?, ?, ?, ?)',
        [proveedorId, cNombre, cCorreo, cTelefono, cNotas]
      );
    }

    return { success: true, id: proveedorId };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function eliminarProveedor(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  await pool.query('DELETE FROM refacciones_proveedores WHERE proveedor_id = ?', [id]);
  await pool.query('DELETE FROM marcas_proveedores WHERE proveedor_id = ?', [id]);
  // Si era el principal de alguna refacción, pasa a serlo otro de su lista (o ninguno).
  await pool.query(
    `UPDATE refacciones r SET proveedor_id = (SELECT MIN(rp.proveedor_id) FROM refacciones_proveedores rp WHERE rp.refaccion_id = r.id)
     WHERE r.proveedor_id = ?`,
    [id]
  );
  await pool.query('DELETE FROM proveedor_contactos WHERE proveedor_id = ?', [id]);
  const [solicitudes] = await pool.query('SELECT id FROM solicitudes_cotizacion WHERE proveedor_id = ?', [id]);
  for (const s of solicitudes) {
    await pool.query('DELETE FROM solicitud_cotizacion_items WHERE solicitud_id = ?', [s.id]);
  }
  await pool.query('DELETE FROM solicitudes_cotizacion WHERE proveedor_id = ?', [id]);
  await pool.query('DELETE FROM proveedores_codigos_empresa WHERE proveedor_id = ?', [id]);
  await pool.query('DELETE FROM proveedores WHERE id = ?', [id]);
  return { success: true };
}

// Pública: sin clave de acceso — el frontend la usa para saber con qué
// dirección armar los enlaces /cotizar que se comparten fuera de esta
// computadora (ver PUBLIC_BASE_URL en el .env). Si no está configurada,
// el frontend cae de regreso a window.location.origin.
async function getConfigPublico() {
  return { baseUrl: (process.env.PUBLIC_BASE_URL || '').toString().trim().replace(/\/+$/, '') || null };
}

// ---------------------------------------------------------------
// Configuración general: días y tipo (todas/preventivos/correctivos) del
// letrero de "Reportadas... sin fecha de atención" en Órdenes, guardados
// como tabla clave/valor (configuracion_general) para poder agregar más
// ajustes globales después sin otra migración. Cualquiera que vea
// Órdenes puede CONSULTAR el valor vigente (se necesita para dibujar el
// letrero); solo quien tiene "capturar" en Catálogo o Maquinaria puede
// CAMBIARLO — mismo permiso que el resto de los catálogos simples, para
// que no cualquiera lo pueda editar desde la tabla principal. Quién puede
// VER el letrero en sí (aparte del valor de días/tipo) es otro control,
// por persona, en usuarios.ver_letrero_ord_pend (ver validarUsuario y
// guardarUsuario).
// ---------------------------------------------------------------
const ORD_PEND_ATENCION_DIAS_DEFECTO_ = 5;
const ORD_PEND_ATENCION_TIPO_DEFECTO_ = 'todas';
const ORD_PEND_ATENCION_TIPOS_VALIDOS_ = ['todas', 'preventivos', 'correctivos'];

async function getOrdPendAtencionDias(code, nombreUsuario) {
  // El letrero solo muestra órdenes de la sección principal (ver
  // renderOrdenesSinAtencionReciente_ en el cliente), pero esta función se
  // llama en cuanto se abre la pestaña Órdenes sin importar qué sección(es)
  // tenga el usuario -- por eso basta con 'visualizar' en cualquiera de las
  // tres, para no tronar la pestaña a quien solo tiene Soldadura/Automotriz.
  await requierePermisoPanel_(code, nombreUsuario, ['ordenes', 'ordenes_soldadura', 'ordenes_automotriz', 'ordenes_llantas', 'ordenes_terceros', 'ordenes_agencia'], 'visualizar');
  const [rows] = await pool.query(
    "SELECT clave, valor FROM configuracion_general WHERE clave IN ('ord_pend_atencion_dias', 'ord_pend_atencion_tipo')"
  );
  let diasRaw = null;
  let tipoRaw = null;
  rows.forEach((r) => {
    if (r.clave === 'ord_pend_atencion_dias') diasRaw = r.valor;
    if (r.clave === 'ord_pend_atencion_tipo') tipoRaw = r.valor;
  });
  const n = parseInt(diasRaw, 10);
  const tipo = (tipoRaw || '').toString();
  return {
    dias: (!isNaN(n) && n >= 1) ? n : ORD_PEND_ATENCION_DIAS_DEFECTO_,
    tipo: ORD_PEND_ATENCION_TIPOS_VALIDOS_.includes(tipo) ? tipo : ORD_PEND_ATENCION_TIPO_DEFECTO_,
  };
}

async function guardarOrdPendAtencionDias(code, nombreUsuario, dias, tipo) {
  await requierePermisoPanel_(code, nombreUsuario, PESTANAS_CATALOGO_OPERATIVO_, 'capturar');
  const n = parseInt(dias, 10);
  if (isNaN(n) || n < 1 || n > 90) {
    return { success: false, error: 'El número de días debe ser un entero entre 1 y 90.' };
  }
  const tipoLimpio = ORD_PEND_ATENCION_TIPOS_VALIDOS_.includes(tipo) ? tipo : ORD_PEND_ATENCION_TIPO_DEFECTO_;
  await pool.query(
    `INSERT INTO configuracion_general (clave, valor, modificado_por)
     VALUES ('ord_pend_atencion_dias', ?, ?), ('ord_pend_atencion_tipo', ?, ?)
     ON DUPLICATE KEY UPDATE valor = VALUES(valor), modificado_por = VALUES(modificado_por)`,
    [String(n), nombreUsuario, tipoLimpio, nombreUsuario]
  );
  return { success: true, dias: n, tipo: tipoLimpio };
}

// ---------------------------------------------------------------
// Solicitudes de cotización: pedirle a un proveedor que cotice una lista
// de refacciones mediante un enlace público (sin clave de acceso), que
// abre public/Cotizacion.html vía /cotizar?token=...
// ---------------------------------------------------------------

async function crearSolicitudCotizacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  try {
    const proveedorId = Number(data.proveedorId);
    const items = Array.isArray(data.items) ? data.items : [];
    // Nov-2026: quien solicita = usuario del Panel que la genera (así el reparto entre PCs
    // y la firma "Solicita" no dependen de lo que se escriba a mano).
    const nombreSolicito = ((nombreUsuario || '').toString().trim() || (data.nombreSolicito || '').toString().trim()).toUpperCase();
    const orden = (data.orden || '').toString().trim();

    if (!orden) return { success: false, error: 'Selecciona la orden de trabajo relacionada.' };
    if (!proveedorId) return { success: false, error: 'Selecciona el proveedor.' };
    if (!nombreSolicito) return { success: false, error: 'Escribe quién genera la solicitud.' };
    if (items.length === 0) return { success: false, error: 'Selecciona al menos una refacción para cotizar.' };

    const [proveedores] = await pool.query('SELECT id FROM proveedores WHERE id = ?', [proveedorId]);
    if (proveedores.length === 0) return { success: false, error: 'No se encontró el proveedor.' };

    const [ordenes] = await pool.query('SELECT orden FROM reportes WHERE orden = ?', [orden]);
    if (ordenes.length === 0) return { success: false, error: 'No se encontró esa orden de trabajo.' };

    const mensaje = (data.mensaje || '').toString().trim() || null;
    const folio = await siguienteFolio_(pool, 'cotizacion', 'COT', 5);
    const token = crypto.randomBytes(24).toString('hex');

    const [result] = await pool.query(
      `INSERT INTO solicitudes_cotizacion (folio, token, proveedor_id, mensaje, nombre_solicito, orden)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [folio, token, proveedorId, mensaje, nombreSolicito, orden]
    );
    const solicitudId = result.insertId;

    for (const it of items) {
      const refaccionId = Number(it.refaccionId);
      const cantidad = Number(it.cantidad) || 1;
      if (!refaccionId) continue;
      await pool.query(
        'INSERT INTO solicitud_cotizacion_items (solicitud_id, refaccion_id, cantidad) VALUES (?, ?, ?)',
        [solicitudId, refaccionId, cantidad]
      );
    }

    return { success: true, id: solicitudId, folio, token };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: igual que crearSolicitudCotizacion, pero agrupa automáticamente los
// items por proveedor y genera UNA solicitud (folio/token/liga propios) por
// cada proveedor distinto involucrado, en una sola llamada. Cada item de
// data.items debe traer { refaccionId, cantidad, proveedorId }. Si varias
// piezas comparten el mismo proveedorId, se mandan juntas en una sola
// solicitud para ese proveedor.
async function crearSolicitudesCotizacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  try {
    const items = Array.isArray(data.items) ? data.items : [];
    // Nov-2026: quien solicita = usuario del Panel que la genera (así el reparto entre PCs
    // y la firma "Solicita" no dependen de lo que se escriba a mano).
    const nombreSolicito = ((nombreUsuario || '').toString().trim() || (data.nombreSolicito || '').toString().trim()).toUpperCase();
    let orden = (data.orden || '').toString().trim();
    // Dic-2026: compra para almacén sin orden (p. ej. aceite): se crea su "orden de almacén".
    const paraAlmacen = !!data.paraAlmacen;
    let empresaAlmacen = null;
    if (paraAlmacen) {
      empresaAlmacen = Number(data.empresaId) || 0;
      const [em] = await pool.query('SELECT id FROM empresas WHERE id = ?', [empresaAlmacen]);
      if (!em.length) return { success: false, error: 'Elige a qué empresa se factura la compra para almacén.' };
    }

    if (!paraAlmacen && !orden) return { success: false, error: 'Selecciona la orden de trabajo relacionada.' };
    if (!nombreSolicito) return { success: false, error: 'Escribe quién genera la solicitud.' };
    if (items.length === 0) return { success: false, error: 'Selecciona al menos una refacción para cotizar.' };

    if (!paraAlmacen) {
      const [ordenes] = await pool.query('SELECT orden FROM reportes WHERE orden = ?', [orden]);
      if (ordenes.length === 0) return { success: false, error: 'No se encontró esa orden de trabajo.' };
    }

    // Agrupa por proveedor, validando que cada item traiga al menos uno.
    // Una pieza con varios proveedores (it.proveedorIds) va en la solicitud
    // de cada uno, para comparar precios (oct-2026).
    const grupos = new Map(); // proveedorId -> [items]
    for (const it of items) {
      const refaccionId = Number(it.refaccionId);
      if (!refaccionId) continue;
      const ids = Array.from(new Set((Array.isArray(it.proveedorIds) ? it.proveedorIds : [it.proveedorId]).map(Number).filter((n) => n > 0)));
      if (!ids.length) {
        return { success: false, error: 'Falta asignar proveedor a una o más refacciones antes de generar la solicitud.' };
      }
      const cantidad = Number(it.cantidad) || 1;
      ids.forEach((proveedorId) => {
        if (!grupos.has(proveedorId)) grupos.set(proveedorId, []);
        grupos.get(proveedorId).push({ refaccionId, cantidad });
      });
    }
    if (grupos.size === 0) return { success: false, error: 'Selecciona al menos una refacción para cotizar.' };
    const repartoAlm = []; // [{ refaccionId, partes, consumos }]
    if (paraAlmacen) {
      const [nr] = await pool.query('SELECT descripcion FROM refacciones WHERE id IN (?)', [Array.from(new Set(items.map((it) => Number(it.refaccionId)).filter(Boolean)))]);
      orden = await crearOrdenAlmacen_(empresaAlmacen, nombreSolicito, 'Compra para almacén: ' + nr.map((x) => x.descripcion).join(', '));
      // Dic-2026: se reparte por el segmento de las unidades que usaron la compra anterior.
      const vistos = new Set();
      for (const it of items) {
        const rid = Number(it.refaccionId); if (!rid || vistos.has(rid)) continue; vistos.add(rid);
        repartoAlm.push(Object.assign({ refaccionId: rid }, await repartoSegmentosAlmacen_(rid, Number(it.cantidad) || 1)));
      }
      for (const [pid, its] of grupos.entries()) {
        const nuevos = [];
        its.forEach((x) => {
          const r = repartoAlm.find((y) => y.refaccionId === x.refaccionId);
          if (r && r.partes.length > 1) r.partes.forEach((pt) => nuevos.push({ refaccionId: x.refaccionId, cantidad: pt.cantidad, segmento: pt.segmento || null }));
          else nuevos.push(Object.assign({}, x, { segmento: r && r.partes[0] && r.partes[0].segmento ? r.partes[0].segmento : null }));
        });
        grupos.set(pid, nuevos);
      }
      const ids = repartoAlm.flatMap((r) => r.consumos);
      if (ids.length) await pool.query('UPDATE stock_consumos SET arrastrado_en = ? WHERE id IN (?)', [orden, ids]);
    }

    const proveedorIds = Array.from(grupos.keys());
    const [proveedoresRows] = await pool.query(
      `SELECT id, nombre FROM proveedores WHERE id IN (${proveedorIds.map(() => '?').join(',')})`,
      proveedorIds
    );
    const proveedoresPorId = new Map(proveedoresRows.map((p) => [p.id, p.nombre]));
    for (const pid of proveedorIds) {
      if (!proveedoresPorId.has(pid)) return { success: false, error: 'No se encontró uno de los proveedores seleccionados.' };
    }

    const mensaje = (data.mensaje || '').toString().trim() || null;
    const solicitudesCreadas = [];
    const lote = crypto.randomBytes(12).toString('hex'); // las de esta vez van juntas (comparar)

    for (const [proveedorId, itemsGrupo] of grupos.entries()) {
      const folio = await siguienteFolio_(pool, 'cotizacion', 'COT', 5);
      const token = crypto.randomBytes(24).toString('hex');

      const [result] = await pool.query(
        `INSERT INTO solicitudes_cotizacion (folio, token, proveedor_id, mensaje, nombre_solicito, orden, lote)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [folio, token, proveedorId, mensaje, nombreSolicito, orden, lote]
      );
      const solicitudId = result.insertId;

      for (const it of itemsGrupo) {
        await pool.query(
          'INSERT INTO solicitud_cotizacion_items (solicitud_id, refaccion_id, cantidad, segmento) VALUES (?, ?, ?, ?)',
          [solicitudId, it.refaccionId, it.cantidad, it.segmento || null]
        );
      }

      solicitudesCreadas.push({
        id: solicitudId,
        folio,
        token,
        proveedorId,
        proveedorNombre: proveedoresPorId.get(proveedorId) || '',
        cantidadPiezas: itemsGrupo.length,
      });
    }

    return { success: true, solicitudes: solicitudesCreadas, orden: paraAlmacen ? orden : undefined,
      reparto: paraAlmacen ? repartoAlm.filter((r) => r.partes.some((p) => p.segmento)).map((r) => ({ refaccionId: r.refaccionId, partes: r.partes })) : undefined };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: cancela una solicitud de cotización — ya no se le puede cotizar
// (el enlace público avisa que fue cancelada y responderCotizacion la
// rechaza), pero las respuestas que ya haya recibido se conservan, se
// siguen viendo en el detalle. No borra nada.
async function cancelarSolicitudCotizacion(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  try {
    const [rows] = await pool.query('SELECT id FROM solicitudes_cotizacion WHERE id = ?', [id]);
    if (rows.length === 0) return { success: false, error: 'No se encontró la solicitud.' };
    await pool.query("UPDATE solicitudes_cotizacion SET estado = 'cancelada' WHERE id = ?", [id]);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: revierte una cancelación (por si se canceló por error). El enlace
// público vuelve a aceptar cotizaciones. El estado al que regresa depende
// de si ya había respuestas recibidas antes de cancelarla.
async function reactivarSolicitudCotizacion(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  try {
    const [rows] = await pool.query('SELECT id FROM solicitudes_cotizacion WHERE id = ?', [id]);
    if (rows.length === 0) return { success: false, error: 'No se encontró la solicitud.' };
    const [[{ n }]] = await pool.query(
      'SELECT COUNT(*) AS n FROM solicitud_cotizacion_respuestas WHERE solicitud_id = ?',
      [id]
    );
    const nuevoEstado = Number(n) > 0 ? 'respondida' : 'pendiente';
    await pool.query('UPDATE solicitudes_cotizacion SET estado = ? WHERE id = ?', [nuevoEstado, id]);
    return { success: true, estado: nuevoEstado };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function getSolicitudesCotizacion(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const [solicitudes] = await pool.query(`
    SELECT s.id AS Id, s.folio AS Folio, s.token AS Token, s.estado AS Estado,
           s.mensaje AS Mensaje, s.nombre_solicito AS NombreSolicito, s.creado_en AS CreadoEn,
           s.orden AS Orden, s.lote AS Lote, rep.unidad AS OrdenUnidad, rep.codigo_unidad AS OrdenCodigoUnidad,
           rep.descripcion AS OrdenDescripcion,
           p.id AS ProveedorId, p.nombre AS ProveedorNombre, p.correo AS ProveedorCorreo
    FROM solicitudes_cotizacion s
    INNER JOIN proveedores p ON p.id = s.proveedor_id
    LEFT JOIN reportes rep ON rep.orden = s.orden
    ORDER BY s.id DESC
  `);
  // Lo pedido (sin precio — el precio ahora vive por respuesta, ver abajo).
  const [items] = await pool.query(`
    SELECT sci.id AS ItemId, sci.solicitud_id AS SolicitudId, sci.cantidad AS Cantidad,
           ref.id AS RefaccionId, ref.codigo AS Codigo, ref.no_parte AS NoParte, ref.descripcion AS Descripcion, ref.folio_comercial AS FolioComercial
    FROM solicitud_cotizacion_items sci
    INNER JOIN refacciones ref ON ref.id = sci.refaccion_id
    ORDER BY ref.descripcion
  `);
  // Cada respuesta es un envío independiente (puede haber varias por
  // solicitud — una por cada persona que cotizó — sin que se pisen entre sí).
  const [respuestas] = await pool.query(`
    SELECT r.id AS RespuestaId, r.solicitud_id AS SolicitudId, r.nombre_responde AS NombreResponde,
           r.comentario AS Comentario, r.pdf_url AS PdfUrl, r.pdf_nombre AS PdfNombre,
           r.descuento_pct AS DescuentoPct, r.creado_en AS CreadoEn
    FROM solicitud_cotizacion_respuestas r
    ORDER BY r.creado_en ASC
  `);
  const [respuestaItems] = await pool.query(`
    SELECT ri.id AS RespuestaItemId, ri.respuesta_id AS RespuestaId, ri.item_id AS ItemId,
           ri.precio_cotizado AS PrecioCotizado, ri.iva_pct AS IvaPct, ri.fecha_entrega AS FechaEntrega,
           ri.comentario AS Comentario, ri.autorizado AS Autorizado
    FROM solicitud_cotizacion_respuesta_items ri
  `);

  const itemsPorSolicitud = {};
  items.forEach((it) => {
    if (!itemsPorSolicitud[it.SolicitudId]) itemsPorSolicitud[it.SolicitudId] = [];
    itemsPorSolicitud[it.SolicitudId].push({
      ItemId: it.ItemId,
      RefaccionId: it.RefaccionId,
      Codigo: it.Codigo || '',
      NoParte: it.NoParte || '',
      FolioComercial: it.FolioComercial || '',
      Descripcion: it.Descripcion,
      Cantidad: Number(it.Cantidad),
    });
  });

  const itemsPorRespuesta = {};
  respuestaItems.forEach((ri) => {
    if (!itemsPorRespuesta[ri.RespuestaId]) itemsPorRespuesta[ri.RespuestaId] = [];
    itemsPorRespuesta[ri.RespuestaId].push({
      RespuestaItemId: ri.RespuestaItemId,
      ItemId: ri.ItemId,
      PrecioCotizado: ri.PrecioCotizado !== null && ri.PrecioCotizado !== undefined ? Number(ri.PrecioCotizado) : null,
      IvaPct: ri.IvaPct !== null && ri.IvaPct !== undefined ? Number(ri.IvaPct) : null,
      FechaEntrega: fechaSoloOrNull(ri.FechaEntrega),
      Comentario: ri.Comentario || '',
      Autorizado: !!ri.Autorizado,
    });
  });

  const respuestasPorSolicitud = {};
  respuestas.forEach((r) => {
    if (!respuestasPorSolicitud[r.SolicitudId]) respuestasPorSolicitud[r.SolicitudId] = [];
    const descuentoPct = r.DescuentoPct !== null && r.DescuentoPct !== undefined ? Number(r.DescuentoPct) : null;
    const itemsRespuesta = (itemsPorRespuesta[r.RespuestaId] || []).map((ri) => {
      const { PrecioConDescuento, PrecioTotal } = calcularPreciosCotizados(ri.PrecioCotizado, descuentoPct, ri.IvaPct);
      return { ...ri, PrecioConDescuento, PrecioTotal };
    });
    respuestasPorSolicitud[r.SolicitudId].push({
      RespuestaId: r.RespuestaId,
      NombreResponde: r.NombreResponde || '',
      Comentario: r.Comentario || '',
      PdfUrl: r.PdfUrl || '',
      PdfNombre: r.PdfNombre || '',
      DescuentoPct: descuentoPct,
      CreadoEn: isoOrNull(r.CreadoEn),
      Items: itemsRespuesta,
    });
  });

  const comercialPorSol = await estadoComercialSolicitudes_();
  return solicitudes.map((s) => ({
    Id: s.Id,
    Folio: s.Folio,
    Token: s.Token,
    Estado: s.Estado,
    Mensaje: s.Mensaje || '',
    NombreSolicito: s.NombreSolicito || '',
    CreadoEn: isoOrNull(s.CreadoEn),
    Orden: s.Orden || '',
    Lote: s.Lote || '',
    OrdenUnidad: s.OrdenUnidad || s.OrdenCodigoUnidad || '',
    OrdenDescripcion: s.OrdenDescripcion || '',
    ProveedorId: s.ProveedorId,
    ProveedorNombre: s.ProveedorNombre,
    ProveedorCorreo: s.ProveedorCorreo || '',
    Items: itemsPorSolicitud[s.Id] || [],
    Respuestas: respuestasPorSolicitud[s.Id] || [],
    Comercial: comercialPorSol[s.Id] || null,
  }));
}

// Letrero arriba de Solicitudes de cotización (nov-2026, Carlos): órdenes de trabajo
// ABIERTAS con refacciones necesarias que todavía no están en ninguna solicitud de
// cotización (no cancelada) de esa orden, ni entregadas. Separadas en Agrícola y
// Automotriz (reportes.es_automotriz). Las capturadas como texto libre (sin ligar al
// catálogo) también cuentan: se marcan aparte porque hay que ligarlas para cotizar.
async function getOrdenesPorCotizar(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'visualizar');
  const [rows] = await pool.query(
    `SELECT rp.orden, rp.unidad, rp.codigo_unidad, rp.es_automotriz, rp.fecha,
            rn.refaccion_id, COALESCE(ref.descripcion, rn.texto_libre) AS pieza
       FROM reportes rp
       JOIN reportes_refacciones_necesarias rn ON rn.orden = rp.orden
       LEFT JOIN refacciones ref ON ref.id = rn.refaccion_id
      WHERE rp.fecha_salida IS NULL AND COALESCE(rn.entregado, 0) = 0
        AND NOT (rn.refaccion_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM solicitudes_cotizacion s JOIN solicitud_cotizacion_items i ON i.solicitud_id = s.id
               WHERE s.orden = rp.orden AND s.estado <> 'cancelada' AND i.refaccion_id = rn.refaccion_id))
      ORDER BY rp.fecha, rp.orden`);
  // Dic-2026 (Carlos, OF-00647): la pieza capturada como texto libre (sin ligar al
  // catálogo) seguía saliendo "por cotizar" aunque ya se pidió en una solicitud con
  // una refacción del catálogo. Cada refacción solicitada para la orden que no es de
  // sus piezas ligadas cubre una pieza sin ligar.
  const ordenesSinLigar = [...new Set(rows.filter((r) => !r.refaccion_id).map((r) => r.orden))];
  const extrasPorOrden = new Map();
  if (ordenesSinLigar.length) {
    const [sol] = await pool.query(
      `SELECT DISTINCT s.orden, i.refaccion_id FROM solicitudes_cotizacion s JOIN solicitud_cotizacion_items i ON i.solicitud_id = s.id
        WHERE s.estado <> 'cancelada' AND s.orden IN (?)`, [ordenesSinLigar]);
    const [lig] = await pool.query('SELECT DISTINCT orden, refaccion_id FROM reportes_refacciones_necesarias WHERE refaccion_id IS NOT NULL AND orden IN (?)', [ordenesSinLigar]);
    const ligadas = new Set(lig.map((x) => x.orden + '|' + x.refaccion_id));
    sol.forEach((x) => { if (!ligadas.has(x.orden + '|' + x.refaccion_id)) extrasPorOrden.set(x.orden, (extrasPorOrden.get(x.orden) || 0) + 1); });
  }
  const porOrden = new Map();
  for (const r of rows) {
    if (!r.refaccion_id && extrasPorOrden.get(r.orden) > 0) { extrasPorOrden.set(r.orden, extrasPorOrden.get(r.orden) - 1); continue; }
    let o = porOrden.get(r.orden);
    if (!o) {
      o = { orden: r.orden, unidad: r.unidad || r.codigo_unidad || '', automotriz: !!r.es_automotriz, fecha: isoOrNull(r.fecha), piezas: [], sinLigar: 0 };
      porOrden.set(r.orden, o);
    }
    o.piezas.push(String(r.pieza || '').trim() || '(sin descripción)');
    if (!r.refaccion_id) o.sinLigar++;
  }
  const lista = [...porOrden.values()];
  return { success: true, agricola: lista.filter((o) => !o.automotriz), automotriz: lista.filter((o) => o.automotriz) };
}

// Columna "Comercial" de Solicitudes de cotización (nov-2026, Carlos): en qué va cada
// solicitud con CONTPAQi, del paso más avanzado al menos avanzado:
//   gasto convertido > gasto por convertir / con error > OC cargada > en cola / con error.
async function estadoComercialSolicitudes_() {
  const res = {};
  const poner = (id, e) => { const a = res[id]; if (!a || e.orden > a.orden) res[id] = e; };
  const [gastos] = await pool.query(
    `SELECT DISTINCT sr.solicitud_id AS sid, o.id, o.serie, o.folio, o.estado, o.gasto_estado, o.gasto_mensaje, o.factura_serie, o.factura_folio
       FROM ordenes_compra o JOIN ordenes_compra_items i ON i.oc_id = o.id
       JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = i.respuesta_item_id
       JOIN solicitud_cotizacion_respuestas sr ON sr.id = ri.respuesta_id
      WHERE o.estado <> 'cancelada'`);
  for (const g of gastos) {
    const fac = ((g.factura_serie || '') + ' ' + (g.factura_folio || '')).trim();
    if (g.gasto_estado === 'convertido') poner(g.sid, { orden: 6, estado: 'convertido', texto: (/COMPRA EN PESOS/.test(g.gasto_mensaje || '') ? 'Compra ' : 'Gasto ') + (fac || 'convertido'), detalle: g.gasto_mensaje || '' });
    else if (g.gasto_estado === 'error') poner(g.sid, { orden: 5, estado: 'error', texto: 'Error al convertir', detalle: g.gasto_mensaje || '' });
    else if (g.gasto_estado === 'pendiente') poner(g.sid, { orden: 4, estado: 'por_convertir', texto: 'Por convertir en Comercial', detalle: (fac ? 'Factura ' + fac + '. ' : '') + (g.gasto_mensaje || '') });
    else if (g.estado === 'facturada') poner(g.sid, { orden: 3.5, estado: 'facturada', texto: 'Factura recibida', detalle: fac ? 'Factura ' + fac : '' });
  }
  const [exps] = await pool.query(
    `SELECT sr.solicitud_id AS sid, x.serie, x.folio, x.agente_estado, MAX(x.agente_mensaje) AS mensaje
       FROM oc_exportaciones x JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
       JOIN solicitud_cotizacion_respuestas sr ON sr.id = ri.respuesta_id
      WHERE x.tipo = 'oc' GROUP BY sr.solicitud_id, x.serie, x.folio, x.agente_estado`);
  for (const x of exps) {
    const oc = ((x.serie || '') + ' ' + (x.folio || '')).trim();
    if (x.agente_estado === 'cargada' || x.agente_estado === null) poner(x.sid, { orden: 3, estado: 'cargada', texto: 'OC ' + oc + ' en Comercial', detalle: '' });
    else if (x.agente_estado === 'error') poner(x.sid, { orden: 2, estado: 'error', texto: 'Error al cargar OC', detalle: x.mensaje || '' });
    else poner(x.sid, { orden: 1, estado: 'en_cola', texto: 'OC ' + oc + ' en cola', detalle: '' });
  }
  return res;
}

// Pública: sin clave de acceso — la abre el proveedor con el enlace que se
// le comparte (/cotizar?token=...). No trae precios de otras respuestas
// (para no influir a quien está por cotizar) — solo cuántas respuestas ya
// se recibieron, como referencia.
async function getSolicitudCotizacionPublica(token) {
  const [solicitudes] = await pool.query(`
    SELECT s.id AS Id, s.folio AS Folio, s.estado AS Estado, s.mensaje AS Mensaje, s.orden AS Orden, s.proveedor_id AS ProveedorId,
           p.nombre AS ProveedorNombre, p.contacto AS ProveedorContacto
    FROM solicitudes_cotizacion s
    INNER JOIN proveedores p ON p.id = s.proveedor_id
    WHERE s.token = ?
  `, [token]);
  if (solicitudes.length === 0) {
    throw new Error('Este enlace de cotización no es válido o ya no existe.');
  }
  const s = solicitudes[0];
  const [items] = await pool.query(`
    SELECT sci.id AS ItemId, sci.cantidad AS Cantidad,
           ref.codigo AS Codigo, ref.no_parte AS NoParte, ref.descripcion AS Descripcion
    FROM solicitud_cotizacion_items sci
    INNER JOIN refacciones ref ON ref.id = sci.refaccion_id
    WHERE sci.solicitud_id = ?
    ORDER BY ref.descripcion
  `, [s.Id]);
  const [[{ RespuestasCount }]] = await pool.query(
    'SELECT COUNT(*) AS RespuestasCount FROM solicitud_cotizacion_respuestas WHERE solicitud_id = ?',
    [s.Id]
  );
  // Oct-2026 (Carlos): en este MISMO enlace el proveedor ve lo que se le
  // autorizó y, ya generada, su orden de compra con la opción de adjuntar
  // la factura (PDF + XML, ver subirFacturaOc). Solo lo de ESTE proveedor
  // en esta orden; nunca precios de otros proveedores.
  const [autRows] = await pool.query(
    `SELECT ref.descripcion, ref.no_parte, sci.cantidad, ri.precio_cotizado, r.descuento_pct
     FROM solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN refacciones ref ON ref.id = sci.refaccion_id
     WHERE sci.solicitud_id = ? AND ri.autorizado = 1
     ORDER BY ref.descripcion`,
    [s.Id]
  );
  const [ocRows] = s.Orden ? await pool.query(
    "SELECT token FROM ordenes_compra WHERE orden = ? AND proveedor_id = ? AND estado <> 'cancelada' ORDER BY id",
    [s.Orden, s.ProveedorId]
  ) : [[]];
  const ordenesCompra = [];
  for (const o of ocRows) {
    const oc = await datosOcCompletos_(o.token);
    if (!oc) continue;
    ordenesCompra.push({
      Token: oc.token, Serie: oc.serie, Folio: oc.folio, Fecha: oc.fecha, Estado: oc.estado,
      Partidas: oc.partidas, Subtotal: oc.subtotal, Descuento: oc.descuento, Iva: oc.iva, Total: oc.total,
      FacturaEn: oc.facturaEn, FacturaNombre: oc.facturaNombre,
      Empresa: { RazonSocial: oc.empresa.razonSocial, Rfc: oc.empresa.rfc, Domicilio: oc.empresa.domicilio, UsoCfdi: oc.empresa.usoCfdi },
    });
  }
  return {
    Autorizadas: autRows.map((x) => ({
      Descripcion: x.descripcion, NoParte: x.no_parte || '', Cantidad: Number(x.cantidad),
      Precio: calcularPreciosCotizados(x.precio_cotizado === null ? null : Number(x.precio_cotizado), x.descuento_pct, null).PrecioConDescuento,
    })),
    OrdenesCompra: ordenesCompra,
    Folio: s.Folio,
    Estado: s.Estado,
    Mensaje: s.Mensaje || '',
    ProveedorNombre: s.ProveedorNombre,
    ProveedorContacto: s.ProveedorContacto || '',
    RespuestasCount: Number(RespuestasCount) || 0,
    Items: items.map((it) => ({
      ItemId: it.ItemId,
      Codigo: it.Codigo || '',
      NoParte: it.NoParte || '',
      Descripcion: it.Descripcion,
      Cantidad: Number(it.Cantidad),
    })),
  };
}

// Pública: sin clave de acceso — el proveedor manda su cotización. Cada
// envío crea una respuesta NUEVA (nunca sobreescribe la de otra persona),
// para poder mandarle la misma solicitud a varios contactos/proveedores y
// que cada quien cargue su propio precio.
async function responderCotizacion(token, data) {
  data = data || {};
  try {
    const [solicitudes] = await pool.query('SELECT id, estado FROM solicitudes_cotizacion WHERE token = ?', [token]);
    if (solicitudes.length === 0) return { success: false, error: 'Este enlace de cotización no es válido o ya no existe.' };
    const solicitudId = solicitudes[0].id;
    if (solicitudes[0].estado === 'cancelada') {
      return { success: false, error: 'Esta solicitud fue cancelada y ya no acepta cotizaciones.' };
    }

    const nombreResponde = (data.nombreResponde || '').toString().trim();
    if (!nombreResponde) return { success: false, error: 'Escribe tu nombre antes de enviar la cotización.' };
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) return { success: false, error: 'No hay refacciones que cotizar.' };

    let pdfUrl = null;
    let pdfNombre = null;
    if (data.pdfBase64) {
      if (!/^data:application\/pdf;base64,/.test(data.pdfBase64)) {
        return { success: false, error: 'El archivo adjunto de la cotización debe ser un PDF.' };
      }
      pdfUrl = await guardarArchivo_(data.pdfBase64);
      pdfNombre = (data.pdfNombre || '').toString().trim() || 'cotizacion.pdf';
    }

    // Descuento (%): un solo valor para toda la cotización de este proveedor.
    let descuentoPct = null;
    if (data.descuentoPct !== '' && data.descuentoPct !== undefined && data.descuentoPct !== null) {
      const d = Number(data.descuentoPct);
      if (!isNaN(d) && d >= 0 && d <= 100) descuentoPct = d;
    }

    const comentarioGeneral = (data.comentario || '').toString().trim() || null;
    const [result] = await pool.query(
      `INSERT INTO solicitud_cotizacion_respuestas (solicitud_id, nombre_responde, comentario, pdf_url, pdf_nombre, descuento_pct)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [solicitudId, nombreResponde, comentarioGeneral, pdfUrl, pdfNombre, descuentoPct]
    );
    const respuestaId = result.insertId;

    for (const it of items) {
      const itemId = Number(it.itemId);
      if (!itemId) continue;
      // Confirma que ese item sí pertenece a esta solicitud (para que nadie
      // pueda mandar precios de otra solicitud con un itemId inventado).
      const [chk] = await pool.query(
        'SELECT id FROM solicitud_cotizacion_items WHERE id = ? AND solicitud_id = ?',
        [itemId, solicitudId]
      );
      if (chk.length === 0) continue;
      const precio = (it.precio === '' || it.precio === undefined || it.precio === null) ? null : Number(it.precio);
      const fechaEntrega = (it.fechaEntrega || '').toString().trim() || null;
      const comentario = (it.comentario || '').toString().trim() || null;
      // IVA (%): este sí lo captura el proveedor pieza por pieza.
      let ivaPct = null;
      if (it.ivaPct !== '' && it.ivaPct !== undefined && it.ivaPct !== null) {
        let iv = Number(it.ivaPct);
        // Oct-2026: un proveedor puso 0.16 queriendo decir 16 %. Un IVA
        // mayor a 0 y de 1 o menos se toma como fracción (0.16 -> 16).
        if (!isNaN(iv) && iv > 0 && iv <= 1) iv = Math.round(iv * 10000) / 100;
        if (!isNaN(iv) && iv >= 0 && iv <= 100) ivaPct = iv;
      }
      await pool.query(
        `INSERT INTO solicitud_cotizacion_respuesta_items (respuesta_id, item_id, precio_cotizado, iva_pct, fecha_entrega, comentario)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [respuestaId, itemId, precio, ivaPct, fechaEntrega, comentario]
      );
    }

    await pool.query(
      "UPDATE solicitudes_cotizacion SET estado='respondida' WHERE id = ? AND estado <> 'respondida'",
      [solicitudId]
    );

    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff (oct-2026, Carlos): corregir lo que capturó el proveedor en una
// pieza de su cotización -- precio unitario (sin IVA), IVA (%) y fecha de
// entrega -- p.ej. cuando puso el IVA como 0.16 o el precio de las 2 piezas
// en vez del unitario. Queda en auditoría y en las observaciones de la
// orden. No se deja si esa pieza ya va en una OC al proveedor (cancélala
// primero). Si la pieza estaba autorizada, se actualiza el precio de
// referencia del catálogo.
async function corregirRespuestaItem(code, nombreUsuario, respuestaItemId, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  data = data || {};
  const id = Number(respuestaItemId) || 0;
  const [rows] = await pool.query(
    `SELECT ri.id, ri.precio_cotizado, ri.iva_pct, ri.fecha_entrega, ri.autorizado, r.descuento_pct, r.nombre_responde,
            sci.refaccion_id, ref.descripcion, s.folio, s.orden
     FROM solicitud_cotizacion_respuesta_items ri
     JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
     JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
     JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
     JOIN refacciones ref ON ref.id = sci.refaccion_id
     WHERE ri.id = ?`,
    [id]
  );
  if (!rows.length) return { success: false, error: 'No se encontró esa cotización.' };
  const x = rows[0];
  const [enOc] = await pool.query(
    "SELECT o.serie, o.folio FROM ordenes_compra_items oi JOIN ordenes_compra o ON o.id = oi.oc_id WHERE oi.respuesta_item_id = ? AND o.estado <> 'cancelada' LIMIT 1",
    [id]
  );
  if (enOc.length) return { success: false, error: 'Esta pieza ya va en la OC ' + enOc[0].serie + ' ' + enOc[0].folio + '. Cancela esa OC para poder corregir el precio.' };
  let precio = data.precio === '' || data.precio === null || data.precio === undefined ? null : Number(data.precio);
  if (precio === null || !Number.isFinite(precio) || precio < 0) return { success: false, error: 'Escribe el precio unitario (sin IVA).' };
  precio = Math.round(precio * 10000) / 10000;
  let iva = data.ivaPct === '' || data.ivaPct === null || data.ivaPct === undefined ? null : Number(data.ivaPct);
  if (iva !== null && Number.isFinite(iva) && iva > 0 && iva <= 1) iva = Math.round(iva * 10000) / 100;
  if (iva !== null && (!Number.isFinite(iva) || iva < 0 || iva > 100)) return { success: false, error: 'El IVA es un porcentaje entre 0 y 100 (ej. 16).' };
  let fecha = data.fechaEntrega === undefined ? (x.fecha_entrega ? fechaSoloOrNull(x.fecha_entrega) : null) : ((data.fechaEntrega || '').toString().slice(0, 10) || null);
  if (fecha && !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { success: false, error: 'La fecha de entrega no es válida.' };
  await pool.query('UPDATE solicitud_cotizacion_respuesta_items SET precio_cotizado = ?, iva_pct = ?, fecha_entrega = ? WHERE id = ?', [precio, iva, fecha, id]);
  if (x.autorizado) {
    const { PrecioConDescuento } = calcularPreciosCotizados(precio, x.descuento_pct, null);
    await pool.query('UPDATE refacciones SET precio = ? WHERE id = ?', [PrecioConDescuento, x.refaccion_id]);
  }
  const fmtP = (v) => (Math.round(Number(v) * 10000) / 10000).toFixed(Math.round(Number(v) * 100) === Number(v) * 100 ? 2 : 4).replace(/(\.\d\d\d?)0+$/, '$1');
  const antes = '$' + (x.precio_cotizado === null ? '—' : fmtP(x.precio_cotizado)) + ' IVA ' + (x.iva_pct === null ? '—' : Number(x.iva_pct)) + '%';
  const despues = '$' + fmtP(precio) + ' IVA ' + (iva === null ? '—' : iva) + '%';
  await registrarAuditoria_('solicitud_cotizacion_respuesta_items', String(id), 'corregir', nombreUsuario,
    x.folio + ' · ' + x.descripcion + ' (' + x.nombre_responde + '): ' + antes + ' -> ' + despues);
  if (x.orden) await agregarObservacionOrden_(x.orden, (nombreUsuario || 'Alguien') + ' corrigió la cotización ' + x.folio + ' de ' + x.descripcion + ': ' + antes + ' → ' + despues + '.');
  return { success: true, precio, ivaPct: iva, fechaEntrega: fecha };
}

// Staff: copia los precios de UNA respuesta específica (una de posiblemente
// varias, si más de una persona cotizó) al catálogo de refacciones — solo
// para los items que sí trajeron precio.
async function aplicarPreciosCotizacion(code, nombreUsuario, respuestaId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  try {
    const [items] = await pool.query(
      `SELECT sci.refaccion_id AS RefaccionId, ri.precio_cotizado AS PrecioCotizado
       FROM solicitud_cotizacion_respuesta_items ri
       INNER JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       WHERE ri.respuesta_id = ? AND ri.precio_cotizado IS NOT NULL`,
      [respuestaId]
    );
    for (const it of items) {
      await pool.query('UPDATE refacciones SET precio = ? WHERE id = ?', [it.PrecioCotizado, it.RefaccionId]);
    }
    return { success: true, actualizadas: items.length };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Staff: marca (o quita) la respuesta de un proveedor como la autorizada
// para UNA pieza específica dentro de la solicitud — a diferencia de
// aplicarPreciosCotizacion (que aplica TODA una respuesta de un jalón), esto
// permite tomar, pieza por pieza, la cotización que más convenga de entre
// las distintas respuestas recibidas, aunque sean de proveedores distintos.
// Solo puede haber UNA fila autorizada por pieza dentro de una misma
// solicitud: antes de marcar la nueva, se desmarcan las demás respuestas que
// también hayan cotizado esa misma pieza. Al autorizar, se copia al
// catálogo de refacciones el precio YA CON DESCUENTO (sin IVA, que es un
// impuesto y no parte del costo de referencia), como precio de referencia.
// ---- Nov-2026 (Carlos): corregir la pieza desde la cotización ----
// OC de Comercial (cargadas o en cola) donde ya va esa pieza de esa orden: para avisar.
async function ocsComercialDePiezaOrden_(orden, refaccionId) {
  const [rows] = await pool.query(
    `SELECT DISTINCT x.serie, x.folio, x.agente_estado FROM oc_exportaciones x
       JOIN solicitud_cotizacion_respuesta_items ri ON ri.id = x.respuesta_item_id
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
      WHERE s.orden = ? AND sci.refaccion_id = ? AND x.tipo = 'oc' AND x.folio IS NOT NULL`, [orden, refaccionId]);
  return rows.map((r) => r.serie + ' ' + r.folio + (r.agente_estado === 'pendiente' ? ' (en cola)' : ''));
}
function avisoComercialPieza_(ocs) {
  return ocs.length ? 'Ojo: esa pieza ya va en la OC ' + ocs.join(', ') + ' de Comercial; ahí corrígela a mano.' : '';
}
// Folio (código de producto) de Comercial de la refacción.
async function guardarFolioComercialCotizacion(code, nombreUsuario, refaccionId, folio, orden) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const id = Number(refaccionId) || 0;
  const f = (folio || '').toString().trim().toUpperCase().slice(0, 30) || null;
  const [[ref]] = await pool.query('SELECT id, codigo, folio_comercial FROM refacciones WHERE id = ?', [id]);
  if (!ref) return { success: false, error: 'No se encontró esa refacción. Actualiza la página.' };
  await pool.query('UPDATE refacciones SET folio_comercial = ? WHERE id = ?', [f, id]);
  await registrarAuditoria_('refacciones', ref.codigo || id, 'folio comercial', nombreUsuario, (ref.folio_comercial || '—') + ' → ' + (f || '—'));
  const aviso = orden ? avisoComercialPieza_(await ocsComercialDePiezaOrden_(orden, id)) : '';
  return { success: true, folio: f || '', aviso };
}
// Cambiar la pieza pedida en las solicitudes de una orden por otra refacción del catálogo.
async function cambiarRefaccionCotizacion(code, nombreUsuario, orden, refaccionIdActual, refaccionIdNueva) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  const ord = (orden || '').toString().trim();
  const vieja = Number(refaccionIdActual) || 0, nueva = Number(refaccionIdNueva) || 0;
  if (!ord) return { success: false, error: 'Esta solicitud no tiene orden; no se puede cambiar la pieza.' };
  if (!nueva || nueva === vieja) return { success: false, error: 'Elige otra refacción.' };
  const [[rn]] = await pool.query('SELECT id, codigo, descripcion, no_parte, folio_comercial FROM refacciones WHERE id = ?', [nueva]);
  if (!rn) return { success: false, error: 'No se encontró la refacción nueva. Actualiza la página.' };
  const [[rv]] = await pool.query('SELECT id, codigo, descripcion FROM refacciones WHERE id = ?', [vieja]);
  const [choque] = await pool.query(
    `SELECT s.folio FROM solicitud_cotizacion_items a JOIN solicitudes_cotizacion s ON s.id = a.solicitud_id
      WHERE s.orden = ? AND a.refaccion_id = ? AND a.solicitud_id IN (SELECT b.solicitud_id FROM solicitud_cotizacion_items b WHERE b.refaccion_id = ?)`, [ord, nueva, vieja]);
  if (choque.length) return { success: false, error: (rn.descripcion || 'Esa refacción') + ' ya está en la solicitud ' + choque.map((c) => c.folio).join(', ') + '.' };
  const ocs = await ocsComercialDePiezaOrden_(ord, vieja);
  const [u] = await pool.query(
    `UPDATE solicitud_cotizacion_items sci JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
        SET sci.refaccion_id = ? WHERE s.orden = ? AND sci.refaccion_id = ?`, [nueva, ord, vieja]);
  if (!u.affectedRows) return { success: false, error: 'Esa pieza ya no está en las solicitudes de la orden. Actualiza la página.' };
  await pool.query('UPDATE reportes_refacciones_necesarias SET refaccion_id = ? WHERE orden = ? AND refaccion_id = ?', [nueva, ord, vieja]);
  // Si ya había una autorizada, su precio (con descuento) pasa también a la refacción nueva.
  const [[aut]] = await pool.query(
    `SELECT ri.precio_cotizado AS p, r.descuento_pct AS d FROM solicitud_cotizacion_respuesta_items ri
       JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
       JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
      WHERE s.orden = ? AND sci.refaccion_id = ? AND ri.autorizado = 1 LIMIT 1`, [ord, nueva]);
  if (aut && aut.p !== null) await pool.query('UPDATE refacciones SET precio = ? WHERE id = ?', [calcularPreciosCotizados(Number(aut.p), aut.d, null).PrecioConDescuento, nueva]);
  await registrarAuditoria_('solicitudes_cotizacion', ord, 'cambiar pieza', nombreUsuario, ((rv && rv.codigo) || vieja) + ' → ' + (rn.codigo || nueva));
  return { success: true, piezas: u.affectedRows, refaccion: { id: rn.id, codigo: rn.codigo || '', descripcion: rn.descripcion || '', folioComercial: rn.folio_comercial || '' }, aviso: avisoComercialPieza_(ocs) };
}

// ¿Dos solicitudes de la misma orden se generaron juntas (para comparar)?
function mismoLoteCot_(a, b) {
  if (a.lote || b.lote) return !!a.lote && a.lote === b.lote;
  if (Number(a.proveedor_id) === Number(b.proveedor_id)) return false;
  return Math.abs(new Date(a.creado_en) - new Date(b.creado_en)) <= 5 * 60 * 1000;
}

async function autorizarPrecioItem(code, nombreUsuario, respuestaItemId) {
  await requierePermisoPanel_(code, nombreUsuario, 'refacciones', 'capturar');
  try {
    const [rows] = await pool.query(
      `SELECT ri.id AS RespuestaItemId, ri.item_id AS ItemId, ri.precio_cotizado AS PrecioCotizado,
              ri.autorizado AS Autorizado, r.solicitud_id AS SolicitudId, r.descuento_pct AS DescuentoPct,
              sci.refaccion_id AS RefaccionId
       FROM solicitud_cotizacion_respuesta_items ri
       INNER JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
       INNER JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
       WHERE ri.id = ?`,
      [respuestaItemId]
    );
    if (rows.length === 0) return { success: false, error: 'No se encontró esa cotización.' };
    const row = rows[0];

    if (row.Autorizado) {
      // Ya estaba autorizada: solo se quita la marca (no revierte el precio
      // que ya se copió al catálogo — eso se corrige a mano si hace falta).
      await pool.query('UPDATE solicitud_cotizacion_respuesta_items SET autorizado = 0 WHERE id = ?', [respuestaItemId]);
      return { success: true, autorizado: false };
    }

    if (row.PrecioCotizado === null || row.PrecioCotizado === undefined) {
      return { success: false, error: 'Esta respuesta no trae precio para esta pieza.' };
    }

    // Desmarca cualquier otra respuesta que también haya cotizado esta misma
    // pieza dentro de la misma solicitud, para que solo quede una autorizada.
    await pool.query(
      `UPDATE solicitud_cotizacion_respuesta_items ri
       INNER JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
       SET ri.autorizado = 0
       WHERE ri.item_id = ? AND r.solicitud_id = ?`,
      [row.ItemId, row.SolicitudId]
    );
    // ...y también la de los OTROS proveedores a los que se les pidió la
    // misma pieza en la misma solicitud (mismo lote: se cotiza con varios,
    // gana uno). Otra solicitud de la misma orden es independiente (nov-2026).
    const [[propia]] = await pool.query('SELECT id, orden, lote, proveedor_id, creado_en FROM solicitudes_cotizacion WHERE id = ?', [row.SolicitudId]);
    if (propia && propia.orden) {
      const [otras] = await pool.query(
        `SELECT ri.id, s.id AS sid, s.lote, s.proveedor_id, s.creado_en
         FROM solicitud_cotizacion_respuesta_items ri
         INNER JOIN solicitud_cotizacion_respuestas r ON r.id = ri.respuesta_id
         INNER JOIN solicitud_cotizacion_items sci ON sci.id = ri.item_id
         INNER JOIN solicitudes_cotizacion s ON s.id = sci.solicitud_id
         WHERE sci.refaccion_id = ? AND s.orden = ? AND s.id <> ? AND ri.autorizado = 1`,
        [row.RefaccionId, propia.orden, propia.id]);
      const quitar = otras.filter((o) => mismoLoteCot_(propia, o)).map((o) => o.id);
      if (quitar.length) await pool.query('UPDATE solicitud_cotizacion_respuesta_items SET autorizado = 0 WHERE id IN (?)', [quitar]);
    }
    // Quién dio el Aut: sale como "Firma" en la nota contable de la factura.
    await pool.query('UPDATE solicitud_cotizacion_respuesta_items SET autorizado = 1, autorizado_por = ?, autorizado_en = NOW() WHERE id = ?', [(nombreUsuario || '').toString().trim() || null, respuestaItemId]);

    const { PrecioConDescuento } = calcularPreciosCotizados(Number(row.PrecioCotizado), row.DescuentoPct, null);
    await pool.query('UPDATE refacciones SET precio = ? WHERE id = ?', [PrecioConDescuento, row.RefaccionId]);

    return { success: true, autorizado: true, precioAplicado: PrecioConDescuento };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

async function actualizarLecturaManual(code, nombreUsuario, codigoUnidad, lectura) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'capturar');
  try {
    if (lectura === '' || lectura === undefined || lectura === null || isNaN(Number(lectura))) {
      return { success: false, error: 'Captura una lectura numérica válida.' };
    }
    await pool.query(
      'UPDATE maquinaria SET lectura_manual = ?, lectura_manual_fecha = CURDATE() WHERE codigo_unidad = ?',
      [Number(lectura), codigoUnidad]
    );
    await cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidad, nombreUsuario);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Genera una orden de trabajo (pestaña Órdenes/Taller) a partir de una
// regla de mantenimiento preventivo, para UN equipo en particular. Antes
// las reglas eran por equipo y `codigoUnidad` no hacía falta (se sacaba de
// la propia regla); ahora una regla aplica a todo un modelo, así que hay
// que decir explícitamente para cuál equipo se está generando la orden
// (se valida que sea del modelo de la regla). Para reglas antiguas (ya
// desactivadas, sin modelo_id) se sigue aceptando el codigoUnidad de la
// propia regla como respaldo, por compatibilidad.
async function generarOrdenMantenimiento(code, nombreUsuario, reglaId, codigoUnidad, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'mantenimiento', 'capturar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  if (huertasRestringidas) {
    // Esto genera directo una orden en `reportes` (pestaña Órdenes), así que
    // debe respetar la misma restricción de huertas que crearOrdenPanel — si
    // no, un usuario restringido podría saltársela generando la orden desde
    // Preventivos en vez de crearla a mano. codigoUnidadResuelto replica el
    // respaldo de crearOrdenDesdeRegla_ para reglas antiguas sin modelo_id.
    let codigoUnidadResuelto = (codigoUnidad || '').toString().trim() || null;
    if (!codigoUnidadResuelto) {
      const [reglas] = await pool.query('SELECT codigo_unidad FROM mantenimiento_reglas WHERE id = ?', [reglaId]);
      if (reglas.length > 0) codigoUnidadResuelto = reglas[0].codigo_unidad || null;
    }
    const ubicMap = await getUbicacionesActuales_();
    const huertaEquipo = codigoUnidadResuelto ? (ubicMap[codigoUnidadResuelto] || '') : '';
    if (!huertaPermitida_(huertasRestringidas, huertaEquipo)) {
      return { success: false, error: 'Tu usuario no tiene acceso a este equipo (huerta ' + (huertaEquipo || 'sin huerta') + ').' };
    }
  }
  return crearOrdenDesdeRegla_(reglaId, codigoUnidad, data);
}

// Mismo botón "Generar orden" pero desde Servicios Automotrices — mismo
// núcleo (crearOrdenDesdeRegla_ ya marca es_automotriz=1 solo, ver arriba),
// solo cambia el permiso que se exige.
async function generarOrdenServicioAutomotriz(code, nombreUsuario, reglaId, codigoUnidad, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'servicios_automotrices', 'capturar');
  const huertasRestringidas = await obtenerHuertasRestringidasUsuario_(nombreUsuario);
  if (huertasRestringidas) {
    let codigoUnidadResuelto = (codigoUnidad || '').toString().trim() || null;
    if (!codigoUnidadResuelto) {
      const [reglas] = await pool.query('SELECT codigo_unidad FROM mantenimiento_reglas WHERE id = ?', [reglaId]);
      if (reglas.length > 0) codigoUnidadResuelto = reglas[0].codigo_unidad || null;
    }
    const ubicMap = await getUbicacionesActuales_();
    const huertaEquipo = codigoUnidadResuelto ? (ubicMap[codigoUnidadResuelto] || '') : '';
    if (!huertaPermitida_(huertasRestringidas, huertaEquipo)) {
      return { success: false, error: 'Tu usuario no tiene acceso a este equipo (huerta ' + (huertaEquipo || 'sin huerta') + ').' };
    }
  }
  return crearOrdenDesdeRegla_(reglaId, codigoUnidad, data);
}

// Núcleo de generarOrdenMantenimiento, sin el chequeo de permiso — lo usa
// tanto la ruta manual (botón "Generar orden" del Panel, ya autenticada más
// arriba) como el job automático (revisarYGenerarOrdenesPreventivasAutomaticas_,
// que no tiene una sesión de usuario real detrás).
async function crearOrdenDesdeRegla_(reglaId, codigoUnidad, data) {
  data = data || {};
  try {
    if (!data.nombre) return { success: false, error: 'Escribe quién genera la orden.' };

    const [reglas] = await pool.query('SELECT * FROM mantenimiento_reglas WHERE id = ?', [reglaId]);
    if (reglas.length === 0) return { success: false, error: 'No se encontró la regla de mantenimiento.' };
    const regla = reglas[0];

    codigoUnidad = (codigoUnidad || '').toString().trim() || null;
    if (regla.modelo_id) {
      if (!codigoUnidad) return { success: false, error: 'Selecciona el equipo para el que se genera la orden.' };
      const [maquinas] = await pool.query('SELECT modelo_id FROM maquinaria WHERE codigo_unidad = ?', [codigoUnidad]);
      if (maquinas.length === 0) return { success: false, error: 'No se encontró el equipo.' };
      if (!(await reglaAplicaAEquipo_(regla.id, regla.modelo_id, codigoUnidad, maquinas[0].modelo_id))) {
        return { success: false, error: 'Ese servicio no aplica a este equipo (no es de su modelo o se le quitó).' };
      }
    } else if (!codigoUnidad) {
      codigoUnidad = regla.codigo_unidad || null; // regla antigua (por equipo)
    }
    if (!codigoUnidad) return { success: false, error: 'No se pudo determinar el equipo de esta orden.' };

    const [maquinasLabel] = await pool.query("SELECT unidad, usa_gasolina, preventivo_agencia, DATE_FORMAT(preventivo_agencia_hasta, '%Y-%m-%d') AS agencia_hasta FROM maquinaria WHERE codigo_unidad = ?", [codigoUnidad]);
    const unidadLabel = maquinasLabel.length > 0 ? maquinasLabel[0].unidad : codigoUnidad;
    // Las órdenes generadas desde una regla de un equipo automotriz
    // (usa_gasolina = 1, el mismo criterio que Combustible Automotriz y
    // Servicios Automotrices) se marcan como "Es trabajo Automotriz" para
    // que aparezcan en el apartado de Automotriz de Órdenes, igual que si
    // alguien hubiera marcado esa casilla a mano — así Carlos las ve ahí,
    // no mezcladas con la tabla principal (que es la de huertas/agrícola).
    const esAutomotriz = maquinasLabel.length > 0 && !!maquinasLabel[0].usa_gasolina;
    // Dic-2026: equipo nuevo cuyos preventivos hace la agencia (hasta la fecha marcada, si hay).
    const esAgencia = maquinasLabel.length > 0 && !!Number(maquinasLabel[0].preventivo_agencia)
      && (!maquinasLabel[0].agencia_hasta || maquinasLabel[0].agencia_hasta >= ahoraMexico_().slice(0, 10));

    const ubicMap = await getUbicacionesActuales_();
    const huerta = ubicMap[codigoUnidad] || '';

    const [asignadas] = await pool.query(
      `SELECT ref.id AS RefaccionId, mrr.cantidad AS Cantidad, ref.no_parte AS NoParte, ref.descripcion AS Descripcion
       FROM mantenimiento_regla_refacciones mrr
       INNER JOIN refacciones ref ON ref.id = mrr.refaccion_id
       WHERE mrr.regla_id = ?
       ORDER BY ref.descripcion`,
      [reglaId]
    );

    // Las refacciones de la regla ya NO se listan en la descripción — se
    // guardan directamente como "piezas" (reportes_refacciones_necesarias)
    // más abajo, para que se vean y se cuenten ahí (botón "+ piezas") en
    // lugar de quedar como texto suelto en la descripción de la orden.
    // "Preventivo <servicio>" (antes "Mantenimiento preventivo: <servicio>")
    // — más corto para que se alcance a leer en la columna Descripción de
    // la tabla de Órdenes sin tener que abrir la orden. Si el nombre del
    // servicio ya empieza con "Preventivo" (varias reglas ya se capturan
    // así, p. ej. "PREVENTIVO SISTEMA HIDRÁULICO"), no se vuelve a anteponer
    // para no duplicarlo ("Preventivo PREVENTIVO...").
    const nombreServicio = (regla.nombre_servicio || '').toString();
    const yaDicePreventivo = /^preventivo\b/i.test(nombreServicio.trim());
    let descripcion = yaDicePreventivo ? nombreServicio : ('Preventivo ' + nombreServicio);
    if (regla.refacciones) descripcion += '\nNotas adicionales: ' + regla.refacciones;
    if (regla.aceite_litros) descripcion += '\nAceite: ' + regla.aceite_litros + ' L';
    if (data.comentario) descripcion += '\nComentario: ' + data.comentario;

    const orden = await siguienteFolio_(pool, 'orden', 'OF', 5);
    await pool.query(
      `INSERT INTO reportes (orden, codigo_unidad, unidad, huerta, descripcion, nombre, fecha, es_automotriz, es_agencia)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?)`,
      [orden, codigoUnidad, unidadLabel, huerta, descripcion, data.nombre, esAutomotriz ? 1 : 0, esAgencia ? 1 : 0]
    );

    const lecturaGeneracion = (data.lecturaActual === '' || data.lecturaActual === undefined || data.lecturaActual === null)
      ? null : Number(data.lecturaActual);
    await pool.query(
      'INSERT INTO mantenimiento_ordenes (regla_id, orden, lectura_generacion, codigo_unidad) VALUES (?, ?, ?, ?)',
      [reglaId, orden, lecturaGeneracion, codigoUnidad]
    );

    const filas = asignadas.map((a) => [orden, a.RefaccionId, null, Number(a.Cantidad) || 1, 'preventivo', null]);
    // El aceite también se guarda como una "pieza" más (texto libre, sin
    // ligar a un no. de parte del catálogo de Refacciones — no es una
    // refacción ahí), con la cantidad en litros, para que se vea y se
    // cuente junto con las demás en el botón "+ piezas".
    if (regla.aceite_litros) {
      filas.push([orden, null, 'Aceite', Number(regla.aceite_litros), 'preventivo', null]);
    }
    if (filas.length > 0) {
      const capturadoPor = (data.nombre || '').toString().trim() || null;
      filas.forEach((f) => { f[5] = capturadoPor; });
      await pool.query(
        'INSERT INTO reportes_refacciones_necesarias (orden, refaccion_id, texto_libre, cantidad, origen, capturado_por) VALUES ?',
        [filas]
      );
    }
    if (esAgencia) await agregarConceptosAgencia_(orden, data.nombre);

    return { success: true, orden };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// Umbral (en horas u kilómetros restantes) a partir del cual se genera la
// orden de trabajo sola, sin que nadie la capture a mano desde el Panel.
const AUTO_ORDEN_UMBRAL_RESTANTE = 20;

// Único lugar que decide "¿este servicio justifica una orden automática
// abierta?" — lo usan tanto la generación (candidatos) como la cancelación
// (yaNoVencidos, que es exactamente lo contrario de esto) para que nunca
// queden desalineadas. Solo aplica a horas/kilómetros (los preventivos por
// tiempo no se generan ni se cancelan solos). OJO: cuando SinLineaBase es
// true o Restante es null (no hay con qué comparar — p. ej. se borró la
// única carga de diesel que traía la lectura, sin dejar una nueva en su
// lugar) esto cuenta como "NO justifica la orden": si ya no se puede
// confirmar que sigue vencido, tampoco hay por qué dejar la orden abierta.
function estaVencidoOProximo_(s) {
  if (s.TipoPeriodicidad !== 'horas' && s.TipoPeriodicidad !== 'kilometros') return false;
  if (s.SinLineaBase) return false;
  if (s.Restante === null || s.Restante === undefined) return false;
  const umbral = s.UmbralGenerar !== undefined && s.UmbralGenerar !== null ? Number(s.UmbralGenerar) : AUTO_ORDEN_UMBRAL_RESTANTE;
  return s.Restante <= umbral;
}

// Job en segundo plano (ver server.js): recorre todos los "servicios" (cada
// combinación regla activa × equipo de su modelo) y, para los de tipo
// horas/kilómetros que ya estén a AUTO_ORDEN_UMBRAL_RESTANTE o menos de su
// próximo servicio, genera la orden de trabajo automáticamente — salvo que
// ese equipo ya tenga una orden ABIERTA (sin fecha_salida) generada por esa
// misma regla, para no duplicar. Pensado para llamarse periódicamente
// (setInterval) y también al arrancar el servidor.
async function revisarYGenerarOrdenesPreventivasAutomaticas_() {
  const generadas = [];
  try {
    const servicios = await obtenerServiciosMantenimiento_();

    // Antes de generar nuevas, cancela las que ya no tienen razón de ser:
    // equipos que tenían una orden abierta (automática o generada a mano)
    // pero cuya lectura ya no los marca como vencidos/próximos a vencer —
    // típicamente porque se corrigió una lectura mal capturada DESPUÉS de
    // que ya se había generado la orden. Esto corre en cada revisión
    // periódica (cada 30 min y al arrancar), así que no depende de que la
    // corrección se haga con esta misma revisión encendida — basta con que
    // el servidor se reinicie o pase el intervalo para que se autolimpie,
    // además del aviso inmediato que ya dan editarCargaDiesel/
    // eliminarCargaDiesel/actualizarLecturaManual (ver
    // cancelarOrdenesPreventivasYaNoVencidas_ abajo).
    const yaNoVencidos = servicios.filter((s) =>
      (s.TipoPeriodicidad === 'horas' || s.TipoPeriodicidad === 'kilometros')
      && !estaVencidoOProximo_(s)
    );
    await cancelarOrdenesDeServicios_(yaNoVencidos, 'Sistema (automático)');

    const candidatos = servicios.filter(estaVencidoOProximo_);

    for (const s of candidatos) {
      try {
        const [abiertas] = await pool.query(
          `SELECT mo.orden
           FROM mantenimiento_ordenes mo
           INNER JOIN reportes rep ON rep.orden = mo.orden
           WHERE mo.regla_id = ? AND mo.codigo_unidad = ? AND rep.fecha_salida IS NULL
           LIMIT 1`,
          [s.ReglaId, s.CodigoUnidad]
        );
        if (abiertas.length > 0) continue; // ya hay una orden pendiente para esta regla+equipo

        const unidad = s.TipoPeriodicidad === 'horas' ? 'horas' : 'km';
        const comentario = s.Restante <= 0
          ? `Generada automáticamente: el servicio ya está vencido (${s.Restante} ${unidad}).`
          : `Generada automáticamente: quedan ${s.Restante} ${unidad} para el próximo servicio.`;

        const resultado = await crearOrdenDesdeRegla_(s.ReglaId, s.CodigoUnidad, {
          nombre: 'Sistema (automático)',
          comentario,
          lecturaActual: s.LecturaActual,
        });

        if (resultado && resultado.success) {
          generadas.push({ orden: resultado.orden, unidad: s.Unidad, servicio: s.NombreServicio, restante: s.Restante });
        } else {
          console.error('[preventivo-auto] No se pudo generar orden para regla', s.ReglaId, 'equipo', s.CodigoUnidad, ':', resultado && resultado.error);
        }
      } catch (errItem) {
        console.error('[preventivo-auto] Error revisando regla', s.ReglaId, 'equipo', s.CodigoUnidad, ':', errItem);
      }
    }
  } catch (err) {
    console.error('[preventivo-auto] Error general en la revisión automática:', err);
  }

  if (generadas.length > 0) {
    console.log(`[preventivo-auto] Se generaron ${generadas.length} orden(es) automáticamente:`, generadas);
  }
  return generadas;
}

// Núcleo compartido: recibe una lista de "servicios" (ver
// obtenerServiciosMantenimiento_) que YA SE DETERMINÓ que no están
// vencidos ni próximos a vencer, y cancela (borra, igual que eliminarOrden)
// cualquier orden de trabajo ABIERTA (sin fecha de salida) ligada a cada
// combinación regla+equipo — generada sola por el sistema o a mano con el
// botón "Generar orden". Lo usan tanto la revisión periódica (para TODOS
// los equipos) como la cancelación puntual tras corregir una lectura (para
// un solo equipo) — ver las dos funciones de abajo.
async function ordenPreventivaConAvance_(orden, fechaAtencion) {
  if (fechaAtencion) return true;
  const [[r]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM solicitudes_cotizacion WHERE orden = ? AND estado <> 'cancelada')
          + (SELECT COUNT(*) FROM ordenes_compra WHERE orden = ? AND estado <> 'cancelada')
          + (SELECT COUNT(*) FROM reportes_refacciones_necesarias WHERE orden = ?) AS n`, [orden, orden, orden]);
  return Number(r.n) > 0;
}
async function guardarCopiaOrdenEliminada_(orden, eliminadoPor, motivo) {
  const [repTodo] = await pool.query('SELECT * FROM reportes WHERE orden = ?', [orden]);
  if (!repTodo.length) return;
  const [mantTodo] = await pool.query('SELECT * FROM mantenimiento_ordenes WHERE orden = ?', [orden]);
  const [fotosTodo] = await pool.query('SELECT * FROM reportes_fotos WHERE orden = ?', [orden]);
  const r = repTodo[0];
  await pool.query('INSERT INTO ordenes_eliminadas (orden, unidad, huerta, descripcion, seccion, motivo, datos, eliminado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [orden, r.unidad || null, r.huerta || null, r.descripcion || null, seccionDeFila_(r), motivo || null,
      JSON.stringify({ reportes: repTodo, mantenimiento_ordenes: mantTodo, reportes_fotos: fotosTodo }), eliminadoPor || 'Desconocido']);
}
async function cancelarOrdenesDeServicios_(serviciosYaNoVencidos, nombreUsuario) {
  for (const s of serviciosYaNoVencidos) {
    try {
      const [abiertas] = await pool.query(
        `SELECT rep.orden, rep.unidad, rep.descripcion, rep.fecha_atencion
         FROM mantenimiento_ordenes mo
         INNER JOIN reportes rep ON rep.orden = mo.orden
         WHERE mo.regla_id = ? AND mo.codigo_unidad = ? AND rep.fecha_salida IS NULL`,
        [s.ReglaId, s.CodigoUnidad]
      );
      for (const o of abiertas) {
        // Dic-2026 (OF-00722): no se cancela sola una orden que ya tiene trabajo
        // (cotizaciones, OC, refacciones o fecha de atención); y si se cancela,
        // queda copia en Órdenes eliminadas para poder restaurarla.
        if (await ordenPreventivaConAvance_(o.orden, o.fecha_atencion)) {
          console.log(`[preventivo-auto] Orden ${o.orden} ya no está vencida pero tiene cotizaciones/OC/refacciones o atención: no se cancela.`);
          continue;
        }
        await guardarCopiaOrdenEliminada_(o.orden, nombreUsuario || 'Sistema (automático)', 'Se canceló sola: la lectura ya no marca este servicio como vencido ni próximo a vencer.');
        await pool.query('DELETE FROM mantenimiento_ordenes WHERE orden = ?', [o.orden]);
        await pool.query('DELETE FROM reportes_fotos WHERE orden = ?', [o.orden]);
        await pool.query('DELETE FROM reportes WHERE orden = ?', [o.orden]);
        await registrarAuditoria_(
          'reportes', o.orden, 'auto-cancelar',
          nombreUsuario || 'Sistema (automático)',
          (o.unidad || '') + ' — se canceló sola: la lectura ya no marca este servicio como vencido ni próximo a vencer.'
        );
        console.log(`[preventivo-auto] Orden ${o.orden} (${o.unidad}) cancelada sola: ya no está vencida.`);
      }
    } catch (errItem) {
      console.error('[preventivo-auto] Error cancelando órdenes de regla', s.ReglaId, 'equipo', s.CodigoUnidad, ':', errItem);
    }
  }
}

// Cuando se corrige la "lectura actual" de un equipo (se edita o se borra
// una carga de diesel con lectura, o se actualiza la lectura manual) puede
// que un servicio que estaba vencido o a punto de vencer ya NO lo esté —
// por ejemplo, si la lectura mal capturada había disparado la generación
// automática de una orden y luego se corrigió. Esto da el aviso INMEDIATO
// (sin esperar a la revisión periódica de cada 30 min — ver
// revisarYGenerarOrdenesPreventivasAutomaticas_ arriba, que hace la misma
// limpieza pero para TODOS los equipos, como red de seguridad). Se llama
// después de editarCargaDiesel, eliminarCargaDiesel y
// actualizarLecturaManual — cualquier acción que pueda cambiar la lectura
// actual de un equipo.
async function cancelarOrdenesPreventivasYaNoVencidas_(codigoUnidad, nombreUsuario) {
  if (!codigoUnidad) return;
  try {
    const servicios = await obtenerServiciosMantenimiento_();
    const yaNoVencidos = servicios.filter((s) =>
      s.CodigoUnidad === codigoUnidad
      && (s.TipoPeriodicidad === 'horas' || s.TipoPeriodicidad === 'kilometros')
      && !estaVencidoOProximo_(s)
    );
    if (yaNoVencidos.length === 0) return;
    await cancelarOrdenesDeServicios_(yaNoVencidos, nombreUsuario);
  } catch (err) {
    console.error('[preventivo-auto] Error cancelando órdenes ya no vencidas para', codigoUnidad, ':', err);
  }
}

// Abierta (sin clave): solo regresa la versión de la pantalla del celular
// -- ver server/versionApp.js y appRevisarVersion_ en public/Index.html.
// Nov-2026: también dice si hay un APK publicado (Panel → Operadores) y si es
// obligatorio (cambios en la parte nativa); la app lo ofrece para descargar.
async function getVersionApp() {
  const out = { version: require('./versionApp').versionActual() };
  try {
    const [r] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'app_apk'");
    const a = r.length ? JSON.parse(r[0].valor) : null;
    if (a && a.url) out.apk = { subidoEn: a.subidoEn, obligatoria: !!a.obligatoria, notas: a.notas || '', ruta: '/app/apk' };
  } catch (e) { /* sin APK publicado */ }
  return out;
}
// Lo baja la app para actualizar su pantalla sin instalar otro APK (ver
// paqueteApp en server/scripts/prepararAppAndroid.js). Abierta, como getVersionApp.
let paqueteAppCache_ = null;
function getPaqueteApp() {
  if (!paqueteAppCache_) paqueteAppCache_ = require('./scripts/prepararAppAndroid').paqueteApp(process.env.APP_SERVIDOR);
  return Object.assign({ success: true }, paqueteAppCache_);
}
async function getApkApp(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, ['operadores', 'usuarios'], 'visualizar');
  const [r] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'app_apk'");
  let a = null; try { a = r.length ? JSON.parse(r[0].valor) : null; } catch (e) { a = null; }
  return { success: true, versionSitio: require('./versionApp').versionActual(), apk: a };
}
// data: { apk: data URL del .apk, obligatoria, notas }
async function subirApkApp(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, ['operadores', 'usuarios'], 'capturar');
  data = data || {};
  const m = /^data:[^;]*;base64,(.+)$/.exec(String(data.apk || ''));
  if (!m) return { success: false, error: 'Elige el archivo .apk.' };
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 100000 || buf.slice(0, 2).toString('latin1') !== 'PK') return { success: false, error: 'Ese archivo no parece un APK de Android (.apk).' };
  if (buf.length > 60 * 1024 * 1024) return { success: false, error: 'El APK es demasiado grande.' };
  const url = await guardarBuffer_(buf, 'apk', 'application/vnd.android.package-archive');
  const valor = { url, subidoEn: new Date().toISOString(), por: (nombreUsuario || '').toString().slice(0, 100), obligatoria: !!data.obligatoria,
    notas: (data.notas || '').toString().slice(0, 300), bytes: buf.length };
  await pool.query("INSERT INTO configuracion (clave, valor) VALUES ('app_apk', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [JSON.stringify(valor)]);
  await registrarAuditoria_('configuracion', 'app_apk', 'subir', nombreUsuario, Math.round(buf.length / 1024) + ' KB' + (valor.obligatoria ? ' · obligatoria' : ''));
  return { success: true, apk: valor };
}
async function urlApkApp_() {
  const [r] = await pool.query("SELECT valor FROM configuracion WHERE clave = 'app_apk'");
  try { return r.length ? JSON.parse(r[0].valor).url : null; } catch (e) { return null; }
}


// ------------------------------------------------------------
// Avisos de recorridos (ver server/avisos.js). Activar los avisos en SU
// equipo: cualquiera que ve Avance Huerta. Configurar el Telegram del
// negocio: quien puede capturar en Avance Huerta.
async function getConfigAvisos(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  return avisos.getConfigAvisos_(nombreUsuario);
}
async function guardarSuscripcionAvisos(code, nombreUsuario, suscripcion, dispositivo) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  return avisos.guardarSuscripcionPush_(nombreUsuario, suscripcion, dispositivo);
}
async function quitarSuscripcionAvisos(code, nombreUsuario, endpoint) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  return avisos.quitarSuscripcionPush_(endpoint);
}
async function probarAvisoEquipo(code, nombreUsuario, endpoint) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  return avisos.probarAvisoPush_(nombreUsuario, endpoint);
}
async function guardarTelegramToken(code, nombreUsuario, token) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const r = await avisos.guardarTelegramToken_(token);
  if (r.success) await registrarAuditoria_('configuracion', 'telegram', 'editar', nombreUsuario, 'Bot de avisos: @' + r.bot);
  return r;
}
async function buscarChatsTelegram(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  return avisos.buscarChatsTelegram_();
}
async function guardarTelegramChat(code, nombreUsuario, chatId, nombre) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const r = await avisos.guardarTelegramChat_(chatId, nombre);
  if (r.success) await registrarAuditoria_('configuracion', 'telegram', 'editar', nombreUsuario, 'Avisos de recorridos a: ' + (nombre || chatId));
  return r;
}
// Dic-2026: prender/apagar por Telegram los avisos de inicio/fin de recorrido (sin quitar el bot).
async function guardarAvisosRecorridosTelegram(code, nombreUsuario, activo) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  await avisos.guardarConfig_('telegram_recorridos_pausado', activo ? null : '1');
  await registrarAuditoria_('configuracion', 'telegram', 'editar', nombreUsuario, activo ? 'Prendió los avisos de recorridos por Telegram' : 'Pausó los avisos de recorridos por Telegram');
  return { success: true, recorridos: !!activo };
}
async function probarAvisoTelegram(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'visualizar');
  return avisos.probarAvisoTelegram_();
}
async function quitarTelegram(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'avance_huerta', 'capturar');
  const r = await avisos.quitarTelegram_();
  await registrarAuditoria_('configuracion', 'telegram', 'eliminar', nombreUsuario, 'Se quitaron los avisos por Telegram');
  return r;
}
avisos.configurarUtilRecorrido_({ filtrarSaltosGps_, tramosDeRecorrido_, distanciaMetros_ });

// =====================================================================
// SEGUROS de las unidades (oct-2026, Carlos). Pestaña "Seguros" del Panel:
// pólizas (una o varias unidades = flotilla), PDF, costo y calendario de
// pagos, contactos para siniestros y bitácora de siniestros. Permiso
// 'seguros'. Avisos por Telegram: revisarAvisosSeguros_ (server.js, cada 30 min).
// =====================================================================
const SEG_COBERTURAS = ['Amplia', 'Limitada', 'Responsabilidad civil', 'Otra'];
const SEG_FORMAS_PAGO = { contado: 1, semestral: 2, trimestral: 4, mensual: 12 };
const SEG_ESTATUS_SINIESTRO = ['abierto', 'en_proceso', 'cerrado'];
const SEG_DIAS_POR_VENCER = 30;

function segTexto_(v, max) {
  const t = (v === null || v === undefined ? '' : String(v)).trim();
  return max ? t.slice(0, max) : t;
}
function segFecha_(v) {
  const t = segTexto_(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
}
function segNum_(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}
// Días entre dos fechas 'YYYY-MM-DD' (b - a).
function segDias_(a, b) {
  const pa = a.split('-').map(Number), pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}
function segSumarMeses_(iso, meses) {
  const p = iso.split('-').map(Number);
  const base = new Date(Date.UTC(p[0], p[1] - 1 + meses, 1));
  const ultimo = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(p[2], ultimo));
  return base.toISOString().slice(0, 10);
}
// Estado de una póliza para hoy: vigente / por_vencer / vencida / cancelada / futura.
function estadoPolizaSeguro_(p, hoy) {
  if (p.cancelada) return { estado: 'cancelada', dias: null };
  const dias = segDias_(hoy, p.vigenciaFin);
  if (segDias_(hoy, p.vigenciaInicio) > 0) return { estado: 'futura', dias };
  if (dias < 0) return { estado: 'vencida', dias };
  if (dias <= SEG_DIAS_POR_VENCER) return { estado: 'por_vencer', dias };
  return { estado: 'vigente', dias };
}
// Calendario de pagos en partes iguales según la forma de pago (el último
// absorbe los centavos). Puro: lo usa el Panel (botón "Generar") y las pruebas.
function calendarioPagosSeguro_(inicio, primaTotal, formaPago) {
  const n = SEG_FORMAS_PAGO[formaPago] || 1;
  const total = Math.round(Number(primaTotal || 0) * 100);
  const base = Math.floor(total / n);
  const pagos = [];
  for (let i = 0; i < n; i++) {
    const cent = i === n - 1 ? total - base * (n - 1) : base;
    pagos.push({ numero: i + 1, fechaVencimiento: segSumarMeses_(inicio, (12 / n) * i), monto: cent / 100 });
  }
  return pagos;
}

async function getSeguros(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'visualizar');
  const hoy = fechaMexico_();
  const [pol] = await pool.query(
    `SELECT p.*, e.nombre AS empresa FROM seguros_polizas p LEFT JOIN empresas e ON e.id = p.empresa_id
     WHERE p.eliminado = 0 ORDER BY p.vigencia_fin DESC, p.id DESC`);
  const ids = pol.map((p) => p.id);
  const [uni] = ids.length ? await pool.query('SELECT * FROM seguros_poliza_unidades WHERE poliza_id IN (?) ORDER BY codigo_unidad', [ids]) : [[]];
  const [pag] = ids.length ? await pool.query('SELECT * FROM seguros_pagos WHERE poliza_id IN (?) ORDER BY fecha_vencimiento, numero', [ids]) : [[]];
  const [sin] = await pool.query('SELECT * FROM seguros_siniestros WHERE eliminado = 0 ORDER BY fecha DESC, id DESC');
  const [tiposSeg] = await pool.query('SELECT nombre FROM tipos_unidad WHERE lleva_seguro = 1');
  const tiposConSeguro = new Set(tiposSeg.map((t) => (t.nombre || '').trim().toUpperCase()));
  const [maq] = await pool.query(
    `SELECT m.codigo_unidad, m.unidad, m.tipo_unidad, m.placa, m.serie, m.anio, m.usa_gasolina, DATE_FORMAT(m.baja_fecha, '%Y-%m-%d') AS baja_fecha, m.baja_motivo,
            COALESCE(mca.nombre, m.marca) AS marca, COALESCE(mdo.nombre, m.modelo) AS modelo, emp.nombre AS empresa,
            m.empresa_id, m.segmento, m.huerta_contable
     FROM maquinaria m
     LEFT JOIN marcas_refacciones mca ON mca.id = m.marca_id
     LEFT JOIN modelos_refacciones mdo ON mdo.id = m.modelo_id
     LEFT JOIN empresas emp ON emp.id = m.empresa_id
     ORDER BY m.codigo_unidad`);
  const polizas = pol.map((p) => {
    const o = {
      id: p.id, aseguradora: p.aseguradora, numeroPoliza: p.numero_poliza, cobertura: p.cobertura || '', coberturaDetalle: p.cobertura_detalle || '',
      vigenciaInicio: fechaSoloOrNull(p.vigencia_inicio), vigenciaFin: fechaSoloOrNull(p.vigencia_fin),
      primaTotal: p.prima_total === null ? null : Number(p.prima_total), formaPago: p.forma_pago || '', deducible: p.deducible || '',
      agenteNombre: p.agente_nombre || '', agenteTelefono: p.agente_telefono || '', agenteCorreo: p.agente_correo || '', telefonoSiniestros: p.telefono_siniestros || '',
      empresaId: p.empresa_id, empresa: p.empresa || '', pdfUrl: p.pdf_url || '', observaciones: p.observaciones || '', cancelada: !!p.cancelada,
      creadoPor: p.creado_por || '', actualizadoPor: p.actualizado_por || '', actualizadoEn: isoOrNull(p.actualizado_en),
      unidades: uni.filter((u) => u.poliza_id === p.id).map((u) => ({ codigoUnidad: u.codigo_unidad, inciso: u.inciso || '', sumaAsegurada: u.suma_asegurada === null ? null : Number(u.suma_asegurada),
        prima: u.prima === null || u.prima === undefined ? null : Number(u.prima), alta: u.alta ? fechaSoloOrNull(u.alta) : null, pdfUrl: u.pdf_url || '',
        descripcionPoliza: u.descripcion_poliza || '', seriePoliza: u.serie_poliza || '',
        bajaFecha: u.baja_fecha ? fechaSoloOrNull(u.baja_fecha) : null, devolucionEstimada: u.devolucion_estimada === null || u.devolucion_estimada === undefined ? null : Number(u.devolucion_estimada) })),
      pagos: pag.filter((x) => x.poliza_id === p.id).map((x) => ({ id: x.id, numero: x.numero, fechaVencimiento: fechaSoloOrNull(x.fecha_vencimiento), monto: Number(x.monto), pagado: !!x.pagado, pagadoEn: fechaSoloOrNull(x.pagado_en), referencia: x.referencia || '', marcadoPor: x.marcado_por || '' })),
    };
    Object.assign(o, estadoPolizaSeguro_(o, hoy));
    const prox = o.pagos.find((x) => !x.pagado);
    o.proximoPago = prox || null;
    return o;
  });
  const siniestros = sin.map((s) => ({
    id: s.id, polizaId: s.poliza_id, codigoUnidad: s.codigo_unidad, fecha: fechaSoloOrNull(s.fecha), numeroReporte: s.numero_reporte || '',
    descripcion: s.descripcion || '', lugar: s.lugar || '', conductor: s.conductor || '', deducible: s.deducible === null ? null : Number(s.deducible),
    estatus: s.estatus, orden: s.orden || '', notas: s.notas || '', creadoPor: s.creado_por || '', actualizadoEn: isoOrNull(s.actualizado_en),
  }));
  // Por unidad: la póliza que la cubre hoy (vigente/por vencer); si no, la más reciente.
  const unidades = maq.map((m) => {
    // Nov-2026: la unidad ya no cuenta en una póliza de la que se dio de baja.
    const suyas = polizas.filter((p) => !p.cancelada && p.unidades.some((u) => u.codigoUnidad === m.codigo_unidad && !u.bajaFecha));
    const actual = suyas.find((p) => p.estado === 'vigente' || p.estado === 'por_vencer') || suyas[0] || null;
    return {
      codigoUnidad: m.codigo_unidad, unidad: m.unidad, tipoUnidad: m.tipo_unidad || '', placa: m.placa || '', serie: m.serie || '', anio: m.anio || '',
      marca: m.marca || '', modelo: m.modelo || '', empresa: m.empresa || '', automotriz: !!m.usa_gasolina,
      // Nov-2026: para filtrar Seguros por empresa y segmento (el de Maquinaria → nota contable).
      empresaId: m.empresa_id || null, segmento: (m.segmento || '').trim(), huertaContable: (m.huerta_contable || '').trim(),
      // Nov-2026: lleva seguro si su tipo de unidad está marcado, o si ya tiene una póliza
      asegurable: !m.baja_fecha && (tiposConSeguro.has((m.tipo_unidad || '').trim().toUpperCase()) || suyas.length > 0),
      polizaId: actual ? actual.id : null, estado: m.baja_fecha ? 'baja' : (actual ? actual.estado : 'sin_seguro'), dias: actual ? actual.dias : null,
      bajaFecha: m.baja_fecha || null, bajaMotivo: m.baja_motivo || '',
      siniestros: siniestros.filter((s) => s.codigoUnidad === m.codigo_unidad).length,
    };
  });
  const [empresas] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  return { success: true, hoy, diasPorVencer: SEG_DIAS_POR_VENCER, coberturas: SEG_COBERTURAS, formasPago: Object.keys(SEG_FORMAS_PAGO), polizas, siniestros, unidades, empresas,
    tiposConSeguro: tiposSeg.map((t) => t.nombre) };
}

async function guardarPolizaSeguro(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  datos = datos || {};
  const id = Number(datos.id) || 0;
  const aseguradora = segTexto_(datos.aseguradora, 150);
  const numero = segTexto_(datos.numeroPoliza, 100);
  const inicio = segFecha_(datos.vigenciaInicio);
  const fin = segFecha_(datos.vigenciaFin);
  if (!aseguradora) return { success: false, error: 'Escribe la aseguradora.' };
  if (!numero) return { success: false, error: 'Escribe el número de póliza.' };
  if (!inicio || !fin) return { success: false, error: 'Captura el inicio y el fin de la vigencia.' };
  if (fin < inicio) return { success: false, error: 'El fin de la vigencia no puede ser antes del inicio.' };
  const prima = segNum_(datos.primaTotal);
  if (Number.isNaN(prima) || (prima !== null && prima < 0)) return { success: false, error: 'La prima debe ser un número.' };
  const formaPago = SEG_FORMAS_PAGO[datos.formaPago] ? datos.formaPago : (datos.formaPago ? null : '');
  if (formaPago === null) return { success: false, error: 'Forma de pago no válida.' };
  const cobertura = segTexto_(datos.cobertura, 60);
  // Unidades: deben existir en el catálogo; sin repetir.
  const codigos = Array.from(new Set((Array.isArray(datos.unidades) ? datos.unidades : []).map((u) => segTexto_(u && u.codigoUnidad, 50)).filter(Boolean)));
  if (!codigos.length) return { success: false, error: 'Elige al menos una unidad asegurada.' };
  const [existen] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad IN (?)', [codigos]);
  const set = new Set(existen.map((r) => r.codigo_unidad));
  const faltan = codigos.filter((c) => !set.has(c));
  if (faltan.length) return { success: false, error: 'Estas unidades no están en el catálogo: ' + faltan.join(', ') };
  const unidades = codigos.map((c) => {
    const u = datos.unidades.find((x) => segTexto_(x && x.codigoUnidad, 50) === c) || {};
    const suma = segNum_(u.sumaAsegurada);
    // Nov-2026: prima por inciso editable en el Panel (si no viene, se conserva la que tenía).
    const tienePrima = Object.prototype.hasOwnProperty.call(u, 'prima');
    const pr = tienePrima ? segNum_(u.prima) : null;
    return { codigo: c, inciso: segTexto_(u.inciso, 30) || null, suma: Number.isNaN(suma) ? null : suma, tienePrima, prima: Number.isNaN(pr) || (pr !== null && pr < 0) ? NaN : pr };
  });
  if (unidades.some((u) => u.tienePrima && Number.isNaN(u.prima))) return { success: false, error: 'La prima de cada vehículo debe ser un número (o vacía).' };
  // Pagos
  const pagos = [];
  for (const x of (Array.isArray(datos.pagos) ? datos.pagos : [])) {
    const f = segFecha_(x && x.fechaVencimiento);
    const m = segNum_(x && x.monto);
    if (!f || m === null || Number.isNaN(m) || m < 0) return { success: false, error: 'Revisa el calendario de pagos: cada pago necesita fecha y monto.' };
    pagos.push({ id: Number(x.id) || 0, fecha: f, monto: m, pagado: !!x.pagado, pagadoEn: x.pagado ? (segFecha_(x.pagadoEn) || fechaMexico_()) : null, referencia: segTexto_(x.referencia, 150) || null });
  }
  let pdfUrl;
  if (datos.pdfDataUrl) {
    if (!/^data:application\/pdf;base64,/.test(datos.pdfDataUrl)) return { success: false, error: 'La póliza debe ser un archivo PDF.' };
    if (datos.pdfDataUrl.length > 14 * 1024 * 1024) return { success: false, error: 'El PDF es muy grande (máximo 10 MB).' };
    pdfUrl = await guardarArchivo_(datos.pdfDataUrl);
  }
  const empresaId = Number(datos.empresaId) || null;
  const valores = [aseguradora, numero, cobertura || null, segTexto_(datos.coberturaDetalle, 2000) || null, inicio, fin, prima, formaPago || null,
    segTexto_(datos.deducible, 120) || null, segTexto_(datos.agenteNombre, 150) || null, segTexto_(datos.agenteTelefono, 60) || null,
    segTexto_(datos.agenteCorreo, 150) || null, segTexto_(datos.telefonoSiniestros, 60) || null, empresaId, segTexto_(datos.observaciones, 4000) || null, datos.cancelada ? 1 : 0];
  const conn = await pool.getConnection();
  let polizaId = id;
  try {
    await conn.beginTransaction();
    if (id) {
      const [ex] = await conn.query('SELECT id FROM seguros_polizas WHERE id = ? AND eliminado = 0 FOR UPDATE', [id]);
      if (!ex.length) { await conn.rollback(); return { success: false, error: 'La póliza ya no existe.' }; }
      await conn.query(
        `UPDATE seguros_polizas SET aseguradora=?, numero_poliza=?, cobertura=?, cobertura_detalle=?, vigencia_inicio=?, vigencia_fin=?, prima_total=?, forma_pago=?,
           deducible=?, agente_nombre=?, agente_telefono=?, agente_correo=?, telefono_siniestros=?, empresa_id=?, observaciones=?, cancelada=?, actualizado_por=?` + (pdfUrl ? ', pdf_url=?' : '') + ' WHERE id=?',
        valores.concat([segTexto_(nombreUsuario, 255)], pdfUrl ? [pdfUrl] : [], [id]));
    } else {
      const [r] = await conn.query(
        `INSERT INTO seguros_polizas (aseguradora, numero_poliza, cobertura, cobertura_detalle, vigencia_inicio, vigencia_fin, prima_total, forma_pago,
           deducible, agente_nombre, agente_telefono, agente_correo, telefono_siniestros, empresa_id, observaciones, cancelada, creado_por, actualizado_por, pdf_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        valores.concat([segTexto_(nombreUsuario, 255), segTexto_(nombreUsuario, 255), pdfUrl || null]));
      polizaId = r.insertId;
    }
    // Nov-2026: lo que trae cada vehículo desde la importación (prima, alta, PDF del endoso…) se conserva al editar.
    const [prevUni] = await conn.query('SELECT codigo_unidad, prima, alta, pdf_url, descripcion_poliza, serie_poliza FROM seguros_poliza_unidades WHERE poliza_id = ?', [polizaId]);
    await conn.query('DELETE FROM seguros_poliza_unidades WHERE poliza_id = ?', [polizaId]);
    await conn.query('INSERT INTO seguros_poliza_unidades (poliza_id, codigo_unidad, inciso, suma_asegurada, prima, alta, pdf_url, descripcion_poliza, serie_poliza) VALUES ?', [unidades.map((u) => {
      const pv = prevUni.find((x) => x.codigo_unidad === u.codigo) || {};
      return [polizaId, u.codigo, u.inciso, u.suma, u.tienePrima ? u.prima : (pv.prima === undefined ? null : pv.prima), pv.alta || null, pv.pdf_url || null, pv.descripcion_poliza || null, pv.serie_poliza || null];
    })]);
    // Pagos: se reemplaza el calendario; los ya pagados conservan quién los marcó.
    const [antes] = await conn.query('SELECT id, pagado, marcado_por FROM seguros_pagos WHERE poliza_id = ?', [polizaId]);
    await conn.query('DELETE FROM seguros_pagos WHERE poliza_id = ?', [polizaId]);
    pagos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
    if (pagos.length) {
      await conn.query('INSERT INTO seguros_pagos (poliza_id, numero, fecha_vencimiento, monto, pagado, pagado_en, referencia, marcado_por) VALUES ?',
        [pagos.map((x, i) => {
          const prev = antes.find((a) => a.id === x.id);
          const por = x.pagado ? ((prev && prev.pagado && prev.marcado_por) || segTexto_(nombreUsuario, 255)) : null;
          return [polizaId, i + 1, x.fecha, x.monto, x.pagado ? 1 : 0, x.pagadoEn, x.referencia, por];
        })]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  await registrarAuditoria_('seguros_polizas', polizaId, id ? 'editar' : 'crear', nombreUsuario,
    aseguradora + ' ' + numero + ' — ' + inicio + ' a ' + fin + ' — ' + codigos.join(', ') + (pdfUrl ? ' (PDF nuevo)' : ''));
  return { success: true, id: polizaId };
}

// ---------------------------------------------------------------
// Nov-2026 (Carlos): importar pólizas desde el PDF de la aseguradora.
// El Panel lee los PDF (public/polizasParser.js) y manda los vehículos
// (incisos); aquí se liga cada uno con su equipo de Maquinaria por número
// de serie (o placas) y se ve si la póliza ya existe. Luego el Panel manda
// cada póliza ya revisada a importarPolizaSeguro.
// ---------------------------------------------------------------
const normSerieSeg_ = (s) => (s || '').toString().toUpperCase().replace(/[^A-Z0-9]/g, '');
function normEmpresaSeg_(s) {
  return ' ' + (s || '').toString().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\b(S ?A|S ?P ?R|S ?DE ?R ?L|DE|R ?L|C ?V|SAPI|SC|SRL)\b/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
}

async function prepararImportPolizas(code, nombreUsuario, incisos) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const lista = (Array.isArray(incisos) ? incisos : []).slice(0, 2000);
  const [maq] = await pool.query('SELECT codigo_unidad, unidad, serie, placa FROM maquinaria');
  const porSerie = new Map(), porPlaca = new Map();
  maq.forEach((m) => {
    const s = normSerieSeg_(m.serie); if (s.length >= 6) porSerie.set(s, (porSerie.get(s) || []).concat(m));
    const p = normSerieSeg_(m.placa); if (p.length >= 5) porPlaca.set(p, (porPlaca.get(p) || []).concat(m));
  });
  const vehiculos = lista.map((x) => {
    x = x || {};
    let encontrado = null, como = '';
    const s = normSerieSeg_(x.serie);
    if (s && porSerie.has(s)) { encontrado = porSerie.get(s); como = 'serie'; }
    else if (s.length === 17) {
      // A veces en Maquinaria solo está una parte de la serie (los últimos 8 del VIN)
      const parcial = maq.filter((m) => { const ms = normSerieSeg_(m.serie); return ms.length >= 8 && (s.endsWith(ms) || ms.endsWith(s.slice(-8))); });
      if (parcial.length === 1) { encontrado = parcial; como = 'serie (parcial)'; }
    }
    if (!encontrado && normSerieSeg_(x.placas).length >= 5 && porPlaca.has(normSerieSeg_(x.placas))) { encontrado = porPlaca.get(normSerieSeg_(x.placas)); como = 'placas'; }
    // El nombre del archivo trae el número económico ("POLIZA DE SEGURO AF-46.pdf")
    if (!encontrado && x.archivo) {
      const m = /(?:^|[^A-Z0-9])AF[\s_-]*0*(\d{1,4})(?!\d)/i.exec(x.archivo);
      if (m) {
        const cand = maq.filter((q) => new RegExp('^AF[\\s_-]*0*' + m[1] + '(?!\\d)', 'i').test(q.codigo_unidad || ''));
        if (cand.length === 1) { encontrado = cand; como = 'archivo'; }
      }
    }
    const uno = encontrado && encontrado.length === 1 ? encontrado[0] : null;
    return { serie: x.serie || '', codigoUnidad: uno ? uno.codigo_unidad : '', como: uno ? como : (encontrado ? 'varios' : ''),
      opciones: encontrado && encontrado.length > 1 ? encontrado.map((q) => q.codigo_unidad) : [] };
  });
  const numeros = Array.from(new Set(lista.map((x) => segTexto_(x && x.poliza, 100)).filter(Boolean)));
  const [exist] = numeros.length ? await pool.query(
    'SELECT p.id, p.aseguradora, p.numero_poliza, p.vigencia_inicio, p.vigencia_fin, (SELECT COUNT(*) FROM seguros_poliza_unidades u WHERE u.poliza_id = p.id) AS unidades FROM seguros_polizas p WHERE p.eliminado = 0 AND p.numero_poliza IN (?)', [numeros]) : [[]];
  const [emps] = await pool.query('SELECT id, nombre FROM empresas');
  const contratantes = Array.from(new Set(lista.map((x) => (x && x.contratante) || '').filter(Boolean)));
  const empresas = {};
  contratantes.forEach((c) => {
    const nc = normEmpresaSeg_(c);
    // Palabras del nombre de la empresa que vienen en el contratante (sin "SPR DE RL DE CV"…)
    const tc = new Set(nc.trim().split(' ').filter((w) => w.length > 1));
    let mejor = null, mejorP = 0;
    emps.forEach((e) => {
      const te = normEmpresaSeg_((e.nombre || '').split(',')[0]).trim().split(' ').filter((w) => w.length > 1);
      if (!te.length) return;
      const p = te.filter((w) => tc.has(w)).length / te.length + (te.length > 1 ? 0.001 * te.length : 0);
      if (p >= 0.75 && p > mejorP) { mejor = e; mejorP = p; }
    });
    empresas[c] = mejor ? mejor.id : null;
  });
  return { success: true, vehiculos, existentes: exist.map((p) => ({ id: p.id, aseguradora: p.aseguradora, numeroPoliza: p.numero_poliza,
    vigenciaInicio: fechaSoloOrNull(p.vigencia_inicio), vigenciaFin: fechaSoloOrNull(p.vigencia_fin), unidades: Number(p.unidades) })), empresas };
}

// Una póliza (flotilla) ya revisada en el Panel. Si ya existe la misma póliza
// (aseguradora + número + fin de vigencia) se le agregan / actualizan los
// vehículos; si no, se crea. archivos = PDFs (data URL) que se suben una vez:
// el de la flotilla (archivoPoliza) y los de los incisos que entraron después.
async function importarPolizaSeguro(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  datos = datos || {};
  const aseguradora = segTexto_(datos.aseguradora, 150);
  const numero = segTexto_(datos.numeroPoliza, 100);
  const inicio = segFecha_(datos.vigenciaInicio), fin = segFecha_(datos.vigenciaFin);
  if (!aseguradora || !numero) return { success: false, error: 'Falta la aseguradora o el número de póliza.' };
  if (!inicio || !fin || fin < inicio) return { success: false, error: 'La vigencia de la póliza ' + numero + ' no es válida.' };
  const unidades = (Array.isArray(datos.unidades) ? datos.unidades : []).filter((u) => u && segTexto_(u.codigoUnidad, 50));
  if (!unidades.length) return { success: false, error: 'La póliza ' + numero + ' no tiene ningún vehículo ligado a un equipo.' };
  const codigos = Array.from(new Set(unidades.map((u) => segTexto_(u.codigoUnidad, 50))));
  if (codigos.length !== unidades.length) return { success: false, error: 'En la póliza ' + numero + ' hay un equipo elegido en dos vehículos.' };
  const [existen] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad IN (?)', [codigos]);
  const faltan = codigos.filter((c) => !existen.some((r) => r.codigo_unidad === c));
  if (faltan.length) return { success: false, error: 'Estas unidades no están en el catálogo: ' + faltan.join(', ') };
  const archivos = Array.isArray(datos.archivos) ? datos.archivos : [];
  const urls = [];
  for (const a of archivos) {
    if (!a) { urls.push(null); continue; }
    if (!/^data:application\/pdf;base64,/.test(a)) return { success: false, error: 'Los archivos deben ser PDF.' };
    if (a.length > 14 * 1024 * 1024) return { success: false, error: 'Un PDF es muy grande (máximo 10 MB).' };
    urls.push(await guardarArchivo_(a));
  }
  const urlDe = (i) => (i === null || i === undefined || i === '' ? null : urls[Number(i)] || null);
  const pdfPoliza = urlDe(datos.archivoPoliza);
  const filas = unidades.map((u) => {
    const prima = segNum_(u.prima);
    return { codigo: segTexto_(u.codigoUnidad, 50), inciso: segTexto_(u.inciso, 30) || null, prima: Number.isNaN(prima) ? null : prima,
      alta: segFecha_(u.alta) || null, pdf: urlDe(u.archivo), desc: segTexto_(u.descripcion, 255) || null, serie: segTexto_(u.serie, 40) || null };
  });
  const formaPago = SEG_FORMAS_PAGO[datos.formaPago] ? datos.formaPago : null;
  const cobertura = SEG_COBERTURAS.indexOf(datos.cobertura) !== -1 ? datos.cobertura : null;
  const conn = await pool.getConnection();
  let polizaId = 0, nueva = false;
  try {
    await conn.beginTransaction();
    const [ex] = await conn.query('SELECT id, vigencia_inicio, pdf_url FROM seguros_polizas WHERE eliminado = 0 AND aseguradora = ? AND numero_poliza = ? AND vigencia_fin = ? ORDER BY id LIMIT 1 FOR UPDATE',
      [aseguradora, numero, fin]);
    if (ex.length) {
      polizaId = ex[0].id;
      const ini = fechaSoloOrNull(ex[0].vigencia_inicio);
      await conn.query(`UPDATE seguros_polizas SET vigencia_inicio = ?, pdf_url = COALESCE(pdf_url, ?), empresa_id = COALESCE(empresa_id, ?),
          cobertura = COALESCE(cobertura, ?), cobertura_detalle = COALESCE(cobertura_detalle, ?), deducible = COALESCE(deducible, ?), forma_pago = COALESCE(forma_pago, ?),
          agente_nombre = COALESCE(agente_nombre, ?), telefono_siniestros = COALESCE(telefono_siniestros, ?), actualizado_por = ? WHERE id = ?`,
        [ini && ini < inicio ? ini : inicio, pdfPoliza, Number(datos.empresaId) || null, cobertura, segTexto_(datos.coberturaDetalle, 2000) || null,
          segTexto_(datos.deducible, 120) || null, formaPago, segTexto_(datos.agenteNombre, 150) || null, segTexto_(datos.telefonoSiniestros, 60) || null,
          segTexto_(nombreUsuario, 255), polizaId]);
    } else {
      nueva = true;
      const [r] = await conn.query(
        `INSERT INTO seguros_polizas (aseguradora, numero_poliza, cobertura, cobertura_detalle, vigencia_inicio, vigencia_fin, prima_total, forma_pago, deducible,
           agente_nombre, telefono_siniestros, empresa_id, observaciones, creado_por, actualizado_por, pdf_url)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [aseguradora, numero, cobertura, segTexto_(datos.coberturaDetalle, 2000) || null, inicio, fin, formaPago, segTexto_(datos.deducible, 120) || null,
          segTexto_(datos.agenteNombre, 150) || null, segTexto_(datos.telefonoSiniestros, 60) || null, Number(datos.empresaId) || null,
          segTexto_(datos.observaciones, 4000) || null, segTexto_(nombreUsuario, 255), segTexto_(nombreUsuario, 255), pdfPoliza]);
      polizaId = r.insertId;
    }
    for (const f of filas) {
      await conn.query(
        `INSERT INTO seguros_poliza_unidades (poliza_id, codigo_unidad, inciso, prima, alta, pdf_url, descripcion_poliza, serie_poliza) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE inciso = VALUES(inciso), prima = VALUES(prima), alta = VALUES(alta), pdf_url = COALESCE(VALUES(pdf_url), pdf_url),
           descripcion_poliza = VALUES(descripcion_poliza), serie_poliza = VALUES(serie_poliza)`,
        [polizaId, f.codigo, f.inciso, f.prima, f.alta, f.pdf, f.desc, f.serie]);
    }
    // Prima de la póliza = suma de las primas de sus vehículos
    await conn.query('UPDATE seguros_polizas SET prima_total = (SELECT SUM(prima) FROM seguros_poliza_unidades WHERE poliza_id = ?) WHERE id = ? AND (SELECT COUNT(*) FROM seguros_poliza_unidades WHERE poliza_id = ? AND prima IS NOT NULL) > 0',
      [polizaId, polizaId, polizaId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  await registrarAuditoria_('seguros_polizas', polizaId, nueva ? 'crear' : 'editar', nombreUsuario,
    'Importada del PDF: ' + aseguradora + ' ' + numero + ' — ' + inicio + ' a ' + fin + ' — ' + codigos.join(', '));
  return { success: true, id: polizaId, nueva, unidades: codigos.length };
}

async function eliminarPolizaSeguro(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const [r] = await pool.query('UPDATE seguros_polizas SET eliminado = 1, actualizado_por = ? WHERE id = ? AND eliminado = 0', [segTexto_(nombreUsuario, 255), Number(id) || 0]);
  if (!r.affectedRows) return { success: false, error: 'La póliza ya no existe.' };
  await registrarAuditoria_('seguros_polizas', id, 'eliminar', nombreUsuario, 'Póliza eliminada');
  return { success: true };
}

async function marcarPagoSeguro(code, nombreUsuario, pagoId, pagado, fecha, referencia) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const [rows] = await pool.query(
    'SELECT x.id, x.numero, p.numero_poliza, p.aseguradora FROM seguros_pagos x JOIN seguros_polizas p ON p.id = x.poliza_id WHERE x.id = ? AND p.eliminado = 0', [Number(pagoId) || 0]);
  if (!rows.length) return { success: false, error: 'El pago ya no existe.' };
  const f = pagado ? (segFecha_(fecha) || fechaMexico_()) : null;
  await pool.query('UPDATE seguros_pagos SET pagado = ?, pagado_en = ?, referencia = COALESCE(?, referencia), marcado_por = ? WHERE id = ?',
    [pagado ? 1 : 0, f, segTexto_(referencia, 150) || null, pagado ? segTexto_(nombreUsuario, 255) : null, rows[0].id]);
  await registrarAuditoria_('seguros_pagos', rows[0].id, 'editar', nombreUsuario,
    rows[0].aseguradora + ' ' + rows[0].numero_poliza + ' pago ' + rows[0].numero + (pagado ? ' pagado el ' + f : ' marcado como NO pagado'));
  return { success: true };
}

async function guardarSiniestroSeguro(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  datos = datos || {};
  const id = Number(datos.id) || 0;
  const codigo = segTexto_(datos.codigoUnidad, 50);
  const fecha = segFecha_(datos.fecha);
  if (!codigo) return { success: false, error: 'Elige la unidad.' };
  if (!fecha) return { success: false, error: 'Captura la fecha del siniestro.' };
  const [m] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
  if (!m.length) return { success: false, error: 'La unidad no está en el catálogo.' };
  const estatus = SEG_ESTATUS_SINIESTRO.includes(datos.estatus) ? datos.estatus : 'abierto';
  const deducible = segNum_(datos.deducible);
  if (Number.isNaN(deducible)) return { success: false, error: 'El deducible debe ser un número.' };
  let polizaId = Number(datos.polizaId) || null;
  if (!polizaId) {
    // La póliza que cubría esa unidad en la fecha del siniestro.
    const [p] = await pool.query(
      `SELECT p.id FROM seguros_polizas p JOIN seguros_poliza_unidades u ON u.poliza_id = p.id
       WHERE u.codigo_unidad = ? AND p.eliminado = 0 AND p.cancelada = 0 AND ? BETWEEN p.vigencia_inicio AND p.vigencia_fin ORDER BY p.vigencia_fin DESC LIMIT 1`, [codigo, fecha]);
    polizaId = p.length ? p[0].id : null;
  }
  const v = [polizaId, codigo, fecha, segTexto_(datos.numeroReporte, 100) || null, segTexto_(datos.descripcion, 4000) || null, segTexto_(datos.lugar, 200) || null,
    segTexto_(datos.conductor, 150) || null, deducible, estatus, segTexto_(datos.orden, 30) || null, segTexto_(datos.notas, 4000) || null];
  let sid = id;
  if (id) {
    const [r] = await pool.query(`UPDATE seguros_siniestros SET poliza_id=?, codigo_unidad=?, fecha=?, numero_reporte=?, descripcion=?, lugar=?, conductor=?, deducible=?, estatus=?, orden=?, notas=?, actualizado_por=?
      WHERE id = ? AND eliminado = 0`, v.concat([segTexto_(nombreUsuario, 255), id]));
    if (!r.affectedRows) return { success: false, error: 'El siniestro ya no existe.' };
  } else {
    const [r] = await pool.query(`INSERT INTO seguros_siniestros (poliza_id, codigo_unidad, fecha, numero_reporte, descripcion, lugar, conductor, deducible, estatus, orden, notas, creado_por, actualizado_por)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, v.concat([segTexto_(nombreUsuario, 255), segTexto_(nombreUsuario, 255)]));
    sid = r.insertId;
  }
  await registrarAuditoria_('seguros_siniestros', sid, id ? 'editar' : 'crear', nombreUsuario, codigo + ' ' + fecha + ' — ' + estatus + (v[3] ? ' — reporte ' + v[3] : ''));
  return { success: true, id: sid, polizaId };
}

// ============================================================
// Verificaciones vehiculares (nov-2026, Carlos): "habilítame un módulo de
// verificaciones... aplica para las unidades automotrices, la idea es que el
// pago sea conforme el número de placa... regístramelo a 2026 únicamente,
// márcame cuáles son las que están pendientes de llenar el dato".
// - Unidades: Maquinaria con usa_gasolina = 1, más las del archivo 2024.
// - Periodo por el ÚLTIMO número de la placa (calendario semestral).
// - Se registra cada verificación hecha (fecha, holograma, folio, costo,
//   comprobante). Solo desde 2026.
// - El archivo "VERIFICACIONES 2024.xlsx" (verificacionesPadron.js) se
//   relaciona una sola vez con Maquinaria por serie, placa o AF, y llena la
//   placa que falte.
// ============================================================
const VERIF_ANIO_MIN = 2026;
const VERIF_MESES_POR_DIGITO = { 5: [1, 7], 6: [1, 7], 7: [2, 8], 8: [2, 8], 3: [3, 9], 4: [3, 9], 1: [4, 10], 2: [4, 10], 9: [5, 11], 0: [5, 11] };
const VERIF_MESES = ['', 'ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
const normAlnum_ = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Último número de la placa ('YA-1500-A' -> 0); null si no trae números.
function terminacionPlaca_(placa) {
  const d = String(placa || '').match(/\d/g);
  return d ? Number(d[d.length - 1]) : null;
}

// [{ periodo: 1, mesInicio, mesFin, texto }, { periodo: 2, ... }] o null sin placa.
function periodosVerificacion_(placa) {
  const t = terminacionPlaca_(placa);
  if (t === null) return null;
  return VERIF_MESES_POR_DIGITO[t].map((m, i) => ({ periodo: i + 1, mesInicio: m, mesFin: m + 1, texto: VERIF_MESES[m] + '-' + VERIF_MESES[m + 1] }));
}

// verificada | en_periodo | proxima | vencida  (hoy 'YYYY-MM-DD')
function estadoPeriodoVerif_(anio, p, hoy, registro) {
  if (registro) return 'verificada';
  const z = (n) => String(n).padStart(2, '0');
  const inicio = anio + '-' + z(p.mesInicio) + '-01';
  const fin = anio + '-' + z(p.mesFin) + '-' + z(new Date(Date.UTC(anio, p.mesFin, 0)).getUTCDate());
  if (hoy < inicio) return 'proxima';
  if (hoy > fin) return 'vencida';
  return 'en_periodo';
}

function afDeTexto_(v) {
  const m = String(v || '').match(/\bAF[\s-]*0*(\d+)/i);
  return m ? Number(m[1]) : null;
}

// Relaciona el archivo 2024 con Maquinaria (una sola vez, la primera vez que
// alguien abre Verificaciones después de publicar).
let verifPadronListo_ = false;
async function asegurarPadronVerificaciones_() {
  if (verifPadronListo_) return;
  const [ya] = await pool.query("SELECT 1 FROM configuracion WHERE clave = 'verif_padron_2024_cargado'");
  if (ya.length) { verifPadronListo_ = true; return; }
  const [ins] = await pool.query("INSERT IGNORE INTO configuracion (clave, valor) VALUES ('verif_padron_2024_cargado', 'en_proceso')");
  if (!ins.affectedRows) return; // otro proceso lo está cargando
  try {
    const padron = require('./verificacionesPadron');
    const [maq] = await pool.query('SELECT codigo_unidad, unidad, serie, placa, usa_gasolina FROM maquinaria');
    for (const r of padron) {
      let m = null, como = null;
      if (normAlnum_(r.serie).length >= 8) { m = maq.find((x) => normAlnum_(x.serie) === normAlnum_(r.serie)); como = m && 'serie'; }
      if (!m && normAlnum_(r.placa)) { m = maq.find((x) => normAlnum_(x.placa) && normAlnum_(x.placa) === normAlnum_(r.placa)); como = m && 'placa'; }
      if (!m) {
        const porAf = maq.filter((x) => Number(x.usa_gasolina) && (afDeTexto_(x.codigo_unidad) === r.af || afDeTexto_(x.unidad) === r.af));
        if (porAf.length === 1) { m = porAf[0]; como = 'af'; }
      }
      let cargada = 0;
      if (m && !String(m.placa || '').trim() && r.placa) {
        await pool.query("UPDATE maquinaria SET placa = ? WHERE codigo_unidad = ? AND (placa IS NULL OR TRIM(placa) = '')", [r.placa, m.codigo_unidad]);
        m.placa = r.placa;
        cargada = 1;
      }
      await pool.query(
        `INSERT INTO verificaciones_padron (af, combustible, conductor, anio_modelo, marca, modelo, color, placa, serie, periodo1, periodo2, codigo_unidad, relacion, placa_cargada)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.af, r.combustible, r.conductor, r.anio, r.marca, r.modelo, r.color, r.placa || null, r.serie || null, r.periodo1 || null, r.periodo2 || null,
          m ? m.codigo_unidad : null, como, cargada]);
    }
    await pool.query("UPDATE configuracion SET valor = 'hecho' WHERE clave = 'verif_padron_2024_cargado'");
    verifPadronListo_ = true;
  } catch (e) {
    await pool.query('DELETE FROM verificaciones_padron');
    await pool.query("DELETE FROM configuracion WHERE clave = 'verif_padron_2024_cargado'");
    throw e;
  }
}

async function getVerificaciones(code, nombreUsuario, anio) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'visualizar');
  await asegurarPadronVerificaciones_();
  const hoy = fechaMexico_();
  const anioHoy = Number(hoy.slice(0, 4));
  const a = Math.max(VERIF_ANIO_MIN, Number(anio) || anioHoy);
  const [pad] = await pool.query('SELECT * FROM verificaciones_padron ORDER BY af');
  const relacionadas = pad.filter((p) => p.codigo_unidad).map((p) => p.codigo_unidad);
  const [maq] = await pool.query(
    `SELECT m.codigo_unidad, m.unidad, m.placa, m.serie, m.anio, m.verificacion_exenta, m.usa_gasolina,
            COALESCE(mca.nombre, m.marca) AS marca, COALESCE(mdo.nombre, m.modelo) AS modelo, emp.nombre AS empresa
       FROM maquinaria m
       LEFT JOIN marcas_refacciones mca ON mca.id = m.marca_id
       LEFT JOIN modelos_refacciones mdo ON mdo.id = m.modelo_id
       LEFT JOIN empresas emp ON emp.id = m.empresa_id
      WHERE m.usa_gasolina = 1` + (relacionadas.length ? ' OR m.codigo_unidad IN (?)' : '') + `
      ORDER BY m.codigo_unidad`, relacionadas.length ? [relacionadas] : []);
  const [regs] = await pool.query('SELECT * FROM verificaciones WHERE anio = ?', [a]);
  const [gestores] = await pool.query('SELECT id, nombre, telefono, costo_gestion, notas, activo FROM verificaciones_gestores ORDER BY activo DESC, nombre');
  const nombreGestor = (id) => { const g = gestores.find((x) => x.id === Number(id)); return g ? g.nombre : ''; };
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const unidades = maq.map((m) => {
    const p = pad.find((x) => x.codigo_unidad === m.codigo_unidad) || null;
    const placa = String(m.placa || '').trim();
    const periodos = periodosVerificacion_(placa);
    const exenta = !!Number(m.verificacion_exenta);
    const pendientes = [];
    if (!placa) pendientes.push('Falta la placa');
    else if (!periodos) pendientes.push('La placa no trae números');
    if (p && p.placa && placa && normAlnum_(p.placa) !== normAlnum_(placa)) pendientes.push('La placa no coincide con el archivo 2024 (' + p.placa + ')');
    return {
      codigoUnidad: m.codigo_unidad, unidad: m.unidad, placa, serie: m.serie || '', anio: m.anio || '', marca: m.marca || '', modelo: m.modelo || '', empresa: m.empresa || '',
      exenta, terminacion: terminacionPlaca_(placa),
      conductor: p ? p.conductor || '' : '', af: p ? p.af : afDeTexto_(m.codigo_unidad) || afDeTexto_(m.unidad),
      enArchivo: !!p, placaArchivo: p ? p.placa || '' : '', placaCargadaDelArchivo: p ? !!p.placa_cargada : false,
      pendientes,
      periodos: (periodos || []).map((per) => {
        const r = regs.find((x) => x.codigo_unidad === m.codigo_unidad && Number(x.periodo) === per.periodo) || null;
        return Object.assign({}, per, {
          estado: exenta && !r ? 'exenta' : estadoPeriodoVerif_(a, per, hoy, r),
          registro: r ? { id: r.id, fecha: fechaSoloOrNull(r.fecha), holograma: r.holograma || '', folio: r.folio || '', costo: num(r.costo),
            costoVerificacion: num(r.costo_verificacion), costoGestion: num(r.costo_gestion), gestorId: r.gestor_id || null, gestor: r.gestor_id ? nombreGestor(r.gestor_id) : '',
            comprobanteUrl: r.comprobante_url || '', observaciones: r.observaciones || '', placa: r.placa || '', registradoPor: r.registrado_por || '' } : null,
        });
      }),
    };
  });
  const sinUnidad = pad.filter((p) => !p.codigo_unidad).map((p) => ({ af: p.af, conductor: p.conductor || '', marca: p.marca || '', modelo: p.modelo || '', anio: p.anio_modelo || '', placa: p.placa || '', serie: p.serie || '' }));
  const anios = [];
  for (let y = VERIF_ANIO_MIN; y <= Math.max(anioHoy + 1, VERIF_ANIO_MIN); y++) anios.push(y);
  const gastoAnio = regs.reduce((t, r) => t + (Number(r.costo) || 0), 0);
  return { success: true, hoy, anio: a, anios, unidades, sinUnidad, gastoAnio: Math.round(gastoAnio * 100) / 100,
    gestores: gestores.map((g) => ({ id: g.id, nombre: g.nombre, telefono: g.telefono || '', costoGestion: num(g.costo_gestion), notas: g.notas || '', activo: !!Number(g.activo) })) };
}

// data: { codigoUnidad, anio, periodo, fecha, holograma, folio, costo, observaciones, archivoDataUrl }
async function guardarVerificacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'capturar');
  data = data || {};
  const codigo = String(data.codigoUnidad || '').trim();
  const anio = Number(data.anio), periodo = Number(data.periodo);
  const fecha = String(data.fecha || '').slice(0, 10);
  if (!codigo) return { success: false, error: 'Falta la unidad.' };
  if (!(anio >= VERIF_ANIO_MIN && anio <= 2100)) return { success: false, error: 'Las verificaciones se registran desde ' + VERIF_ANIO_MIN + '.' };
  if (periodo !== 1 && periodo !== 2) return { success: false, error: 'El periodo debe ser 1 o 2.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { success: false, error: 'Pon la fecha de la verificación.' };
  if (fecha > fechaMexico_()) return { success: false, error: 'La fecha no puede ser futura.' };
  const [[m]] = await pool.query('SELECT codigo_unidad, placa FROM maquinaria WHERE codigo_unidad = ?', [codigo]);
  if (!m) return { success: false, error: 'Esa unidad ya no existe en Maquinaria.' };
  // Dic-2026: costo de verificación + costo de gestión (con su gestor). costo = total.
  const aNum = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
  const costoVerif = aNum(data.costoVerificacion !== undefined ? data.costoVerificacion : data.costo);
  const costoGestion = aNum(data.costoGestion);
  if (costoVerif !== null && !(costoVerif >= 0)) return { success: false, error: 'Revisa el costo de la verificación.' };
  if (costoGestion !== null && !(costoGestion >= 0)) return { success: false, error: 'Revisa el costo de la gestión.' };
  const gestorId = Number(data.gestorId) || null;
  if (gestorId) {
    const [[g]] = await pool.query('SELECT id FROM verificaciones_gestores WHERE id = ?', [gestorId]);
    if (!g) return { success: false, error: 'Ese gestor ya no existe.' };
  }
  const costo = costoVerif === null && costoGestion === null ? null : Math.round(((costoVerif || 0) + (costoGestion || 0)) * 100) / 100;
  let url = null;
  if (data.archivoDataUrl) {
    if (!/^data:(application\/pdf|image\/[a-z0-9.+-]+);base64,/i.test(data.archivoDataUrl)) return { success: false, error: 'El comprobante debe ser PDF o foto.' };
    if (data.archivoDataUrl.length > 14 * 1024 * 1024) return { success: false, error: 'El comprobante es muy grande (máximo 10 MB).' };
    url = await guardarArchivo_(data.archivoDataUrl);
  }
  const t = (v, n) => { const x = String(v === null || v === undefined ? '' : v).trim(); return x ? x.slice(0, n) : null; };
  await pool.query(
    `INSERT INTO verificaciones (codigo_unidad, anio, periodo, placa, fecha, holograma, folio, costo, costo_verificacion, costo_gestion, gestor_id, comprobante_url, observaciones, registrado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE placa = VALUES(placa), fecha = VALUES(fecha), holograma = VALUES(holograma), folio = VALUES(folio), costo = VALUES(costo),
       costo_verificacion = VALUES(costo_verificacion), costo_gestion = VALUES(costo_gestion), gestor_id = VALUES(gestor_id),
       comprobante_url = COALESCE(VALUES(comprobante_url), comprobante_url), observaciones = VALUES(observaciones), registrado_por = VALUES(registrado_por)`,
    [codigo, anio, periodo, t(m.placa, 50), fecha, t(data.holograma, 10), t(data.folio, 60), costo, costoVerif, costoGestion, gestorId, url, t(data.observaciones, 2000), t(nombreUsuario, 255)]);
  await registrarAuditoria_('verificaciones', codigo, 'verificacion', nombreUsuario, anio + ' periodo ' + periodo + ' · ' + fecha + (data.folio ? ' · folio ' + data.folio : ''));
  return { success: true };
}

// Catálogo de gestores de verificación (dic-2026). data: { id?, nombre, telefono, costoGestion, notas, activo }
async function guardarGestorVerificacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'capturar');
  data = data || {};
  const id = Number(data.id) || null;
  const nombre = String(data.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 150);
  if (!nombre) return { success: false, error: 'Escribe el nombre del gestor.' };
  const costo = data.costoGestion === '' || data.costoGestion === null || data.costoGestion === undefined ? null : Number(data.costoGestion);
  if (costo !== null && !(costo >= 0)) return { success: false, error: 'Revisa el costo de gestión.' };
  const [dup] = await pool.query('SELECT id FROM verificaciones_gestores WHERE nombre = ? AND id <> ?', [nombre, id || 0]);
  if (dup.length) return { success: false, error: 'Ya hay un gestor con ese nombre.' };
  const t = (v, n) => { const x = String(v === null || v === undefined ? '' : v).trim(); return x ? x.slice(0, n) : null; };
  const activo = data.activo === false ? 0 : 1;
  let nuevoId = id;
  if (id) {
    const [u] = await pool.query('UPDATE verificaciones_gestores SET nombre = ?, telefono = ?, costo_gestion = ?, notas = ?, activo = ? WHERE id = ?', [nombre, t(data.telefono, 50), costo, t(data.notas, 500), activo, id]);
    if (!u.affectedRows) return { success: false, error: 'Ese gestor ya no existe.' };
  } else {
    const [r] = await pool.query('INSERT INTO verificaciones_gestores (nombre, telefono, costo_gestion, notas, activo) VALUES (?, ?, ?, ?, ?)', [nombre, t(data.telefono, 50), costo, t(data.notas, 500), activo]);
    nuevoId = r.insertId;
  }
  await registrarAuditoria_('verificaciones_gestores', String(nuevoId), id ? 'editar' : 'alta', nombreUsuario, nombre + (activo ? '' : ' (desactivado)'));
  return { success: true, id: nuevoId };
}

async function eliminarVerificacion(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'capturar');
  const [[r]] = await pool.query('SELECT codigo_unidad, anio, periodo FROM verificaciones WHERE id = ?', [Number(id) || 0]);
  if (!r) return { success: false, error: 'Esa verificación ya no existe.' };
  await pool.query('DELETE FROM verificaciones WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('verificaciones', r.codigo_unidad, 'borrar_verif', nombreUsuario, r.anio + ' periodo ' + r.periodo);
  return { success: true };
}

// Llenar la placa que falta desde Verificaciones (se guarda en Maquinaria).
async function guardarPlacaVerificacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'capturar');
  data = data || {};
  const codigo = String(data.codigoUnidad || '').trim();
  const placa = String(data.placa || '').trim().toUpperCase().slice(0, 50);
  if (!codigo) return { success: false, error: 'Falta la unidad.' };
  if (!placa) return { success: false, error: 'Escribe la placa.' };
  if (terminacionPlaca_(placa) === null) return { success: false, error: 'La placa debe traer al menos un número (el último número decide cuándo se verifica).' };
  const [r] = await pool.query('UPDATE maquinaria SET placa = ? WHERE codigo_unidad = ?', [placa, codigo]);
  if (!r.affectedRows) return { success: false, error: 'Esa unidad ya no existe en Maquinaria.' };
  await registrarAuditoria_('maquinaria', codigo, 'placa_verif', nombreUsuario, placa);
  return { success: true, placa, periodos: periodosVerificacion_(placa) };
}

async function marcarExentaVerificacion(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'verificaciones', 'capturar');
  data = data || {};
  const codigo = String(data.codigoUnidad || '').trim();
  const [r] = await pool.query('UPDATE maquinaria SET verificacion_exenta = ? WHERE codigo_unidad = ?', [data.exenta ? 1 : 0, codigo]);
  if (!r.affectedRows) return { success: false, error: 'Esa unidad ya no existe en Maquinaria.' };
  await registrarAuditoria_('maquinaria', codigo, 'exenta_verif', nombreUsuario, data.exenta ? 'No se verifica' : 'Sí se verifica');
  return { success: true };
}

async function eliminarSiniestroSeguro(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const [r] = await pool.query('UPDATE seguros_siniestros SET eliminado = 1, actualizado_por = ? WHERE id = ? AND eliminado = 0', [segTexto_(nombreUsuario, 255), Number(id) || 0]);
  if (!r.affectedRows) return { success: false, error: 'El siniestro ya no existe.' };
  await registrarAuditoria_('seguros_siniestros', id, 'eliminar', nombreUsuario, 'Siniestro eliminado');
  return { success: true };
}

// ---- Inventario de unidades (Excel de Carlos, nov-2026) ----
// "INVENTARIO DE UNIDADES 2025": por secciones ("INVENTARIO DE UNIDADES SEGMENTO 111
// CHULA BRAND PACIFICO"), columnas AF, CONDUCTOR, AÑO, MARCA, MODELO, COLOR, PLACAS,
// EDO, SERIE, SEG, ASEGURADORA, POLIZA, INCISO, ENDOSO, VIGENCIA. Pone el segmento a
// cada unidad y da de alta las pólizas que no son de Banorte (Mapfre, GNP, Inbursa).
const vinInv_ = (s) => normSerieSeg_(s).replace(/I/g, '1').replace(/[OQ]/g, '0');   // los VIN no llevan I, O ni Q
const NOMBRE_ASEGURADORA_ = { BANORTE: 'Seguros Banorte', MAPFRE: 'Mapfre', GNP: 'GNP Seguros', INBURSA: 'Seguros Inbursa', QUALITAS: 'Qualitas', CHUBB: 'Chubb', HDI: 'HDI Seguros', ZURICH: 'Zurich', AXA: 'AXA' };
function nombreAseguradora_(t) { const k = String(t || '').toUpperCase().replace(/[^A-Z]/g, ''); return NOMBRE_ASEGURADORA_[k] || String(t || '').trim(); }
async function leerInventarioUnidades_(buffer) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets.find((w) => /INVENTARIO/i.test(w.name)) || wb.worksheets[0];
  const val = (c) => { let v = c && c.value; if (v && typeof v === 'object') { if (v instanceof Date) return v; if ('result' in v) v = v.result; else if (v.richText) v = v.richText.map((x) => x.text).join(''); else if ('text' in v) v = v.text; } return v; };
  const txt = (v) => (v === null || v === undefined ? '' : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v))).replace(/\s+/g, ' ').trim();
  const filas = [];
  let seccion = '', cols = null;
  const COLS_DEF = { AF: 1, CONDUCTOR: 2, ANIO: 3, MARCA: 4, MODELO: 5, COLOR: 6, PLACAS: 7, EDO: 8, SERIE: 9, SEG: 10, ASEGURADORA: 11, POLIZA: 12, INCISO: 13, ENDOSO: 14, VIGENCIA: 15 };
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    const vals = []; for (let i = 1; i <= 17; i++) vals[i] = val(row.getCell(i));
    const t1 = txt(vals[1]).toUpperCase();
    if (/^INVENTARIO DE UNIDADES/.test(t1)) { seccion = txt(vals[1]); return; }
    if (t1 === 'AF' && /SERIE/i.test(vals.map(txt).join(' '))) {
      cols = {};
      vals.forEach((v, i) => { const k = txt(v).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z]/g, ''); if (k === 'ANO') cols.ANIO = i; else if (k) cols[k] = i; });
      return;
    }
    const c = Object.assign({}, COLS_DEF, cols || {});
    const serie = txt(vals[c.SERIE]);
    if (!txt(vals[c.AF]) && !serie) return;
    if (!serie && !txt(vals[c.PLACAS])) return;
    const vig = vals[c.VIGENCIA];
    const mSeg = /SEGMENTO\s+(\d+)/i.exec(seccion);
    filas.push({
      fila: n, seccion, segmentoSeccion: mSeg ? mSeg[1] : '', empresaSeccion: seccion.replace(/^INVENTARIO DE UNIDADES\s*/i, '').replace(/^SEGMENTO\s+[\d-]+\s*/i, '').replace(/^-/, '').trim(),
      af: txt(vals[c.AF]), conductor: txt(vals[c.CONDUCTOR]), anio: txt(vals[c.ANIO]), marca: txt(vals[c.MARCA]), modelo: txt(vals[c.MODELO]), color: txt(vals[c.COLOR]),
      placas: txt(vals[c.PLACAS]), serie, segmento: txt(vals[c.SEG]).replace(/\.0+$/, ''), aseguradora: txt(vals[c.ASEGURADORA]), poliza: txt(vals[c.POLIZA]).replace(/\.0+$/, ''),
      inciso: txt(vals[c.INCISO]).replace(/\.0+$/, ''), vigencia: vig instanceof Date ? vig.toISOString().slice(0, 10) : (/^\d{4}-\d{2}-\d{2}/.test(txt(vig)) ? txt(vig).slice(0, 10) : null),
    });
  });
  return filas;
}
async function prepararInventarioSeguros(code, nombreUsuario, dataUrl) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const m64 = /^data:[^;]*;base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m64) return { success: false, error: 'Elige el archivo de Excel (.xlsx).' };
  let filas;
  try { filas = await leerInventarioUnidades_(Buffer.from(m64[1], 'base64')); } catch (e) { return { success: false, error: 'No pude leer el Excel: ' + e.message }; }
  if (!filas.length) return { success: false, error: 'No encontré unidades en el archivo (columnas AF, SERIE, SEG…).' };
  const [maq] = await pool.query('SELECT m.codigo_unidad, m.unidad, m.serie, m.placa, m.segmento, m.empresa_id, e.nombre AS empresa FROM maquinaria m LEFT JOIN empresas e ON e.id = m.empresa_id');
  const [pu] = await pool.query(`SELECT u.codigo_unidad, u.serie_poliza, p.aseguradora, p.numero_poliza, DATE_FORMAT(p.vigencia_fin, '%Y-%m-%d') AS fin
      FROM seguros_poliza_unidades u JOIN seguros_polizas p ON p.id = u.poliza_id WHERE p.eliminado = 0 AND p.cancelada = 0 AND u.baja_fecha IS NULL`);
  const [emps] = await pool.query('SELECT id, nombre FROM empresas');
  const maqPorCod = new Map(maq.map((x) => [x.codigo_unidad, x]));
  const empresaDe = (texto) => {
    const t = new Set(normEmpresaSeg_(texto).trim().split(' ').filter((w) => w.length > 2));
    let mejor = null, p = 0;
    emps.forEach((e) => { const w = normEmpresaSeg_((e.nombre || '').split(',')[0]).trim().split(' ').filter((x) => x.length > 2); if (!w.length) return; const k = w.filter((x) => t.has(x)).length / w.length; if (k > p) { p = k; mejor = e; } });
    return p >= 0.6 ? mejor : null;
  };
  const conteoSerie = {};
  filas.forEach((f) => { const v = vinInv_(f.serie); if (v.length >= 8) conteoSerie[v] = (conteoSerie[v] || 0) + 1; });
  const out = filas.map((f) => {
    const v = vinInv_(f.serie);
    let cand = [], como = '';
    if (v.length >= 8) {
      cand = maq.filter((x) => vinInv_(x.serie) === v); como = 'serie';
      if (!cand.length) { const c2 = Array.from(new Set(pu.filter((x) => vinInv_(x.serie_poliza) === v).map((x) => x.codigo_unidad))).map((c) => maqPorCod.get(c)).filter(Boolean); if (c2.length) { cand = c2; como = 'serie de la póliza'; } }
      if (!cand.length && v.length === 17) { cand = maq.filter((x) => { const s = vinInv_(x.serie); return s.length >= 8 && s.length < 17 && v.endsWith(s); }); como = 'serie (parcial)'; }
    }
    const pl = normSerieSeg_(f.placas);
    if (!cand.length && pl.length >= 5) { cand = maq.filter((x) => normSerieSeg_(x.placa) === pl); como = 'placas'; }
    const emp = empresaDe(f.empresaSeccion);
    const afN = (/^0*(\d{1,4})/.exec(f.af) || [])[1];
    if (!cand.length && afN) {
      const re = new RegExp('(?:^|[^A-Z0-9])AF[\\s_-]*0*' + afN + '(?!\\d)', 'i');
      let c3 = maq.filter((x) => re.test(x.codigo_unidad || '') || re.test(x.unidad || ''));
      if (c3.length > 1 && emp) c3 = c3.filter((x) => x.empresa_id === emp.id);
      if (c3.length) { cand = c3; como = 'número AF (revísalo)'; }
    }
    const uno = cand.length === 1 ? cand[0] : null;
    const esBanorte = /BANORTE/i.test(f.aseguradora);
    const enPoliza = uno ? pu.filter((x) => x.codigo_unidad === uno.codigo_unidad) : [];
    return Object.assign(f, {
      descripcion: [f.anio, f.marca, f.modelo, f.color].filter(Boolean).join(' '), esBanorte, aseguradoraNombre: f.aseguradora ? nombreAseguradora_(f.aseguradora) : '',
      empresaId: emp ? emp.id : null, empresa: emp ? (emp.nombre || '').split(',')[0] : '',
      codigoUnidad: uno ? uno.codigo_unidad : '', como: uno ? como : (cand.length > 1 ? 'varios' : ''), opciones: cand.length > 1 ? cand.slice(0, 10).map((x) => x.codigo_unidad) : [],
      unidadSistema: uno ? (uno.unidad || '') : '', segmentoActual: uno ? (uno.segmento || '') : '', serieSistema: uno ? (uno.serie || '') : '', placaSistema: uno ? (uno.placa || '') : '',
      polizasSistema: enPoliza.map((x) => x.aseguradora + ' ' + x.numero_poliza),
      polizaYaEsta: !!(f.poliza && enPoliza.some((x) => normSerieSeg_(x.numero_poliza) === normSerieSeg_(f.poliza))),
      serieRepetida: v.length >= 8 && conteoSerie[v] > 1,
    });
  });
  return { success: true, filas: out };
}
// filas: [{ codigoUnidad, segmento, serie, placas, aseguradora, poliza, inciso, vigencia, esBanorte }]
async function aplicarInventarioSeguros(code, nombreUsuario, filas) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const lista = (Array.isArray(filas) ? filas : []).slice(0, 3000).filter((f) => f && segTexto_(f.codigoUnidad, 50));
  if (!lista.length) return { success: false, error: 'No hay unidades ligadas para aplicar.' };
  const cods = Array.from(new Set(lista.map((f) => segTexto_(f.codigoUnidad, 50))));
  const [maq] = await pool.query('SELECT codigo_unidad, serie, placa, segmento, empresa_id FROM maquinaria WHERE codigo_unidad IN (?)', [cods]);
  const porCod = new Map(maq.map((x) => [x.codigo_unidad, x]));
  const faltan = cods.filter((c) => !porCod.has(c));
  if (faltan.length) return { success: false, error: 'Estas unidades no están en Maquinaria: ' + faltan.join(', ') };
  let segmentos = 0, series = 0, placas = 0, polizasNuevas = 0, unidadesEnPoliza = 0;
  const avisos = [];
  for (const f of lista) {
    const c = segTexto_(f.codigoUnidad, 50), m = porCod.get(c);
    const seg = segTexto_(f.segmento, 20);
    if (seg && seg !== String(m.segmento || '').trim()) { await pool.query('UPDATE maquinaria SET segmento = ? WHERE codigo_unidad = ?', [seg, c]); m.segmento = seg; segmentos++; }
    const se = normSerieSeg_(f.serie);
    if (se.length >= 8 && !normSerieSeg_(m.serie)) { await pool.query('UPDATE maquinaria SET serie = ? WHERE codigo_unidad = ?', [se.slice(0, 50), c]); m.serie = se; series++; }
    const pl = segTexto_(f.placas, 20);
    if (pl && !normSerieSeg_(m.placa)) { await pool.query('UPDATE maquinaria SET placa = ? WHERE codigo_unidad = ?', [pl, c]); m.placa = pl; placas++; }
    // Pólizas que no son de Banorte (las de Banorte se importan de su PDF, con primas)
    const num = segTexto_(f.poliza, 100);
    if (!f.esBanorte && num && f.aseguradora) {
      const fin = segFecha_(f.vigencia);
      if (!fin) { avisos.push(c + ': la póliza ' + num + ' no trae vigencia; no se dio de alta.'); continue; }
      const aseg = nombreAseguradora_(f.aseguradora);
      const pf = fin.split('-').map(Number);
      const ini = (pf[0] - 1) + '-' + String(pf[1]).padStart(2, '0') + '-' + String(pf[2]).padStart(2, '0');
      let [[pol]] = await pool.query('SELECT id FROM seguros_polizas WHERE eliminado = 0 AND aseguradora = ? AND numero_poliza = ? ORDER BY vigencia_fin DESC LIMIT 1', [aseg, num]);
      if (!pol) {
        const [r] = await pool.query(
          `INSERT INTO seguros_polizas (aseguradora, numero_poliza, vigencia_inicio, vigencia_fin, empresa_id, observaciones, creado_por, actualizado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [aseg, num, ini, fin, m.empresa_id || null, 'Dada de alta desde el inventario de unidades (vigencia de inicio estimada: un año antes del fin). Captura la prima y el PDF.', segTexto_(nombreUsuario, 255), segTexto_(nombreUsuario, 255)]);
        pol = { id: r.insertId }; polizasNuevas++;
        await registrarAuditoria_('seguros_polizas', r.insertId, 'crear', nombreUsuario, aseg + ' ' + num + ' (inventario de unidades)');
      }
      const [ins] = await pool.query('INSERT INTO seguros_poliza_unidades (poliza_id, codigo_unidad, inciso, serie_poliza) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE inciso = COALESCE(VALUES(inciso), inciso)',
        [pol.id, c, segTexto_(f.inciso, 30) || null, se || null]);
      if (ins.affectedRows === 1) unidadesEnPoliza++;
    }
  }
  await registrarAuditoria_('maquinaria', 'inventario', 'importar_inventario', nombreUsuario, segmentos + ' segmentos, ' + polizasNuevas + ' pólizas nuevas');
  return { success: true, segmentos, series, placas, polizasNuevas, unidadesEnPoliza, avisos };
}

// ---- Comparativo: cotización de renovación vs pólizas actuales (nov-2026) ----
const normSerie_ = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function diasEntre_(a, b) { const pa = String(a).split('-').map(Number), pb = String(b).split('-').map(Number); return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000); }
// datos: { cotizacion (de PolizasParser.leerCotizacion), pdf (data URL, opcional), archivo }
async function guardarCotizacionSeguro(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const c = (datos && datos.cotizacion) || {};
  const vehs = (Array.isArray(c.vehiculos) ? c.vehiculos : []).slice(0, 2000).map((v) => ({
    numero: Number(v.numero) || null, clave: segTexto_(v.clave, 20), descripcion: segTexto_(v.descripcion, 255), modelo: segTexto_(v.modelo, 10), uso: segTexto_(v.uso, 60),
    serie: normSerie_(v.serie).slice(0, 30), equipoEspecial: segNum_(v.equipoEspecial), primaNeta: segNum_(v.primaNeta), primaTotal: segNum_(v.primaTotal),
    paquete: segTexto_(v.paquete, 20), tipoCarga: segTexto_(v.tipoCarga, 20), valor: segTexto_(v.valor, 60), nivel: Number(v.nivel) || null }));
  if (!vehs.length) return { success: false, error: 'La cotización no trae vehículos.' };
  if (vehs.some((v) => v.primaTotal === null)) return { success: false, error: 'Hay vehículos sin prima total en la cotización.' };
  let pdfUrl = null;
  if (datos.pdf) {
    if (!/^data:application\/pdf;base64,/.test(datos.pdf)) return { success: false, error: 'El archivo debe ser PDF.' };
    pdfUrl = await guardarArchivo_(datos.pdf);
  }
  const suma = (k) => Math.round(vehs.reduce((a, v) => a + (v[k] || 0), 0) * 100) / 100;
  const [r] = await pool.query(
    `INSERT INTO seguros_cotizaciones (aseguradora, folio, cliente, vigencia_inicio, vigencia_fin, vehiculos, prima_neta, derechos, prima_total, datos, pdf_url, archivo, creado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [segTexto_(c.aseguradora, 150) || null, segTexto_(c.folio, 50) || null, segTexto_(c.cliente, 255) || null, segFecha_(c.vigenciaInicio), segFecha_(c.vigenciaFin), vehs.length,
      segNum_(c.primaNeta) !== null ? segNum_(c.primaNeta) : suma('primaNeta'), segNum_(c.derechos), segNum_(c.primaTotal) !== null ? segNum_(c.primaTotal) : suma('primaTotal'),
      JSON.stringify({ vehiculos: vehs, coberturas: Array.isArray(c.coberturas) ? c.coberturas.slice(0, 40) : [], agente: segTexto_(c.agente, 150), formaPago: segTexto_(c.formaPago, 40), iva: segNum_(c.iva) }),
      pdfUrl, segTexto_(datos.archivo, 255) || null, segTexto_(nombreUsuario, 255)]);
  await registrarAuditoria_('seguros_cotizaciones', r.insertId, 'crear', nombreUsuario, 'Cotización ' + (c.folio || '') + ' (' + vehs.length + ' vehículos)');
  return { success: true, id: r.insertId };
}
async function eliminarCotizacionSeguro(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'capturar');
  const [r] = await pool.query('UPDATE seguros_cotizaciones SET eliminado = 1 WHERE id = ? AND eliminado = 0', [Number(id) || 0]);
  if (!r.affectedRows) return { success: false, error: 'La cotización ya no existe.' };
  await registrarAuditoria_('seguros_cotizaciones', id, 'eliminar', nombreUsuario, '');
  return { success: true };
}
// Lista de cotizaciones y, si se pide una (o la más reciente), su comparativo.
async function getComparativoSeguro(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'seguros', 'visualizar');
  const [lista] = await pool.query(
    `SELECT id, aseguradora, folio, cliente, DATE_FORMAT(vigencia_inicio, '%Y-%m-%d') AS ini, DATE_FORMAT(vigencia_fin, '%Y-%m-%d') AS fin, vehiculos, prima_total, archivo, creado_por, creado_en
       FROM seguros_cotizaciones WHERE eliminado = 0 ORDER BY creado_en DESC, id DESC`);
  const cotizaciones = lista.map((x) => ({ id: x.id, aseguradora: x.aseguradora || '', folio: x.folio || '', cliente: x.cliente || '', vigenciaInicio: x.ini, vigenciaFin: x.fin,
    vehiculos: x.vehiculos, primaTotal: x.prima_total === null ? null : Number(x.prima_total), archivo: x.archivo || '', creadoPor: x.creado_por || '', creadoEn: isoOrNull(x.creado_en) }));
  const elegida = id ? lista.find((x) => x.id === Number(id)) : lista[0];
  if (!elegida) return { success: true, cotizaciones, comparativo: null };
  const [[row]] = await pool.query('SELECT * FROM seguros_cotizaciones WHERE id = ?', [elegida.id]);
  let datos = {}; try { datos = JSON.parse(row.datos || '{}'); } catch (e) { datos = {}; }
  const cotIni = fechaSoloOrNull(row.vigencia_inicio) || fechaMexico_();
  // Pólizas "actuales": las que están vigentes el día antes de que empiece la cotización.
  const [pols] = await pool.query(
    `SELECT p.id, p.aseguradora, p.numero_poliza, p.empresa_id, e.nombre AS empresa, DATE_FORMAT(p.vigencia_inicio, '%Y-%m-%d') AS ini, DATE_FORMAT(p.vigencia_fin, '%Y-%m-%d') AS fin, p.prima_total, p.deducible
       FROM seguros_polizas p LEFT JOIN empresas e ON e.id = p.empresa_id
      WHERE p.eliminado = 0 AND p.cancelada = 0 AND p.vigencia_inicio < ? AND p.vigencia_fin >= DATE_SUB(?, INTERVAL 15 DAY)
      ORDER BY p.numero_poliza`, [cotIni, cotIni]);
  const ids = pols.map((p) => p.id);
  const [unis] = ids.length ? await pool.query(
    `SELECT u.poliza_id, u.codigo_unidad, u.inciso, u.prima, DATE_FORMAT(u.alta, '%Y-%m-%d') AS alta, u.serie_poliza, u.descripcion_poliza
       FROM seguros_poliza_unidades u WHERE u.poliza_id IN (?) AND u.baja_fecha IS NULL`, [ids]) : [[]];
  const [maq] = await pool.query(
    `SELECT m.codigo_unidad, m.unidad, m.tipo_unidad, m.serie, m.empresa_id, e.nombre AS empresa, m.segmento, m.huerta_contable
       FROM maquinaria m LEFT JOIN empresas e ON e.id = m.empresa_id`);
  const maqPorCod = new Map(maq.map((m) => [m.codigo_unidad, m]));
  const maqPorSerie = new Map();
  maq.forEach((m) => { const s = normSerie_(m.serie); if (s.length >= 8) maqPorSerie.set(s, m); });
  const porUltimos8 = (s) => { const f = maq.filter((m) => { const x = normSerie_(m.serie); return x.length >= 8 && s.length >= 8 && x.slice(-8) === s.slice(-8); }); return f.length === 1 ? f[0] : null; };
  const polPorId = new Map(pols.map((p) => [p.id, p]));
  // Prima anual de cada unidad actual (los endosos se pagaron por menos días: se anualizan)
  const actuales = unis.map((u) => {
    const p = polPorId.get(u.poliza_id);
    const m = maqPorCod.get(u.codigo_unidad) || null;
    const delaPol = unis.filter((x) => x.poliza_id === u.poliza_id);
    let prima = u.prima === null ? null : Number(u.prima), estimada = false;
    if (prima === null && p.prima_total !== null && delaPol.every((x) => x.prima === null)) { prima = Number(p.prima_total) / delaPol.length; estimada = true; }
    const diasPol = diasEntre_(p.ini, p.fin) || 365;
    const desde = u.alta && u.alta > p.ini ? u.alta : p.ini;
    const dias = diasEntre_(desde, p.fin);
    const prorrateada = prima !== null && dias > 0 && dias < diasPol - 10;
    const anual = prima === null ? null : (prorrateada ? Math.round(prima * diasPol / dias * 100) / 100 : prima);
    return { u, p, m, serie: normSerie_(u.serie_poliza) || normSerie_(m && m.serie), prima, anual, prorrateada, estimada, desde };
  });
  const usados = new Set();
  const filas = [];
  const datosMaq = (m) => m ? { codigoUnidad: m.codigo_unidad, unidad: m.unidad || '', tipoUnidad: m.tipo_unidad || '', empresaId: m.empresa_id || null, empresa: (m.empresa || '').split(',')[0].trim(),
    segmento: (m.segmento || '').trim(), huerta: (m.huerta_contable || '').trim() } : { codigoUnidad: '', unidad: '', tipoUnidad: '', empresaId: null, empresa: '', segmento: '', huerta: '' };
  (datos.vehiculos || []).forEach((v) => {
    const s = normSerie_(v.serie);
    let a = actuales.find((x, i) => !usados.has(i) && x.serie && x.serie === s);
    if (!a && s.length >= 8) { const c = actuales.filter((x, i) => !usados.has(i) && x.serie && x.serie.slice(-8) === s.slice(-8)); if (c.length === 1) a = c[0]; }
    if (a) usados.add(actuales.indexOf(a));
    const m = a && a.m ? a.m : (maqPorSerie.get(s) || porUltimos8(s));
    filas.push(Object.assign(datosMaq(m), {
      estado: a ? 'sigue' : 'nuevo', serie: v.serie, descripcion: v.descripcion, modelo: v.modelo, uso: v.uso,
      polizaId: a ? a.p.id : null, numeroPoliza: a ? a.p.numero_poliza : '', polizaEmpresa: a ? (a.p.empresa || '').split(',')[0].trim() : '', inciso: a ? (a.u.inciso || '') : '',
      primaActual: a ? a.prima : null, primaActualAnual: a ? a.anual : null, prorrateada: !!(a && a.prorrateada), estimada: !!(a && a.estimada), altaActual: a && a.prorrateada ? a.desde : null,
      primaNueva: v.primaTotal, netaNueva: v.primaNeta, equipoEspecial: v.equipoEspecial, valor: v.valor, nivel: v.nivel, numeroCot: v.numero,
    }));
  });
  actuales.forEach((a, i) => {
    if (usados.has(i)) return;
    filas.push(Object.assign(datosMaq(a.m), {
      estado: 'sale', serie: a.serie, descripcion: a.u.descripcion_poliza || (a.m ? a.m.unidad : ''), modelo: '', uso: '',
      polizaId: a.p.id, numeroPoliza: a.p.numero_poliza, polizaEmpresa: (a.p.empresa || '').split(',')[0].trim(), inciso: a.u.inciso || '',
      primaActual: a.prima, primaActualAnual: a.anual, prorrateada: a.prorrateada, estimada: a.estimada, altaActual: a.prorrateada ? a.desde : null,
      primaNueva: null, netaNueva: null, equipoEspecial: null, valor: '', nivel: null, numeroCot: null,
    }));
  });
  return {
    success: true, cotizaciones,
    comparativo: {
      cotizacion: { id: row.id, aseguradora: row.aseguradora || '', folio: row.folio || '', cliente: row.cliente || '', vigenciaInicio: fechaSoloOrNull(row.vigencia_inicio), vigenciaFin: fechaSoloOrNull(row.vigencia_fin),
        vehiculos: row.vehiculos, primaNeta: row.prima_neta === null ? null : Number(row.prima_neta), derechos: row.derechos === null ? null : Number(row.derechos),
        primaTotal: row.prima_total === null ? null : Number(row.prima_total), pdfUrl: row.pdf_url || '', archivo: row.archivo || '', agente: datos.agente || '', formaPago: datos.formaPago || '',
        coberturas: datos.coberturas || [] },
      polizasActuales: pols.map((p) => ({ id: p.id, aseguradora: p.aseguradora, numeroPoliza: p.numero_poliza, empresa: (p.empresa || '').split(',')[0].trim(), vigenciaInicio: p.ini, vigenciaFin: p.fin,
        primaTotal: p.prima_total === null ? null : Number(p.prima_total), deducible: p.deducible || '', unidades: unis.filter((u) => u.poliza_id === p.id).length })),
      filas,
    },
  };
}

// Avisos por Telegram (una vez cada uno, guardado en seguros_avisos):
//  - póliza: 30 y 7 días antes de vencer y el día que vence
//  - pago pendiente: 7 días antes y el día
// Solo de 8:00 a 20:00 (hora de México) para no avisar de madrugada.
// Si el servidor estuvo apagado, se manda el aviso del umbral más cercano
// que ya pasó (p. ej. si ya faltan 5 días, manda el de 7) una sola vez.
function avisosPendientesSeguros_(polizas, hoy) {
  const salida = [];
  for (const p of polizas) {
    if (p.cancelada) continue;
    const dias = segDias_(hoy, p.vigenciaFin);
    const umbral = [0, 7, 30].find((u) => dias >= 0 && dias <= u);
    if (umbral !== undefined && !p.renovada) {
      salida.push({ clave: 'vence-' + p.id + '-' + p.vigenciaFin + '-' + umbral, tipo: 'vence', poliza: p, dias });
    }
    for (const x of p.pagos || []) {
      if (x.pagado) continue;
      const d = segDias_(hoy, x.fechaVencimiento);
      const u = [0, 7].find((k) => d >= 0 && d <= k);
      if (u !== undefined) salida.push({ clave: 'pago-' + x.id + '-' + x.fechaVencimiento + '-' + u, tipo: 'pago', poliza: p, pago: x, dias: d });
    }
  }
  return salida;
}

async function revisarAvisosSeguros_(opciones) {
  opciones = opciones || {};
  const hora = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', hour: 'numeric', hour12: false }).format(new Date()));
  if (!opciones.ignorarHora && (hora < 8 || hora >= 20)) return { enviados: 0 };
  const hoy = opciones.hoy || fechaMexico_();
  const [pol] = await pool.query("SELECT * FROM seguros_polizas WHERE eliminado = 0 AND cancelada = 0 AND vigencia_fin >= ? - INTERVAL 1 DAY", [hoy]);
  if (!pol.length) return { enviados: 0 };
  const ids = pol.map((p) => p.id);
  const [uni] = await pool.query('SELECT poliza_id, codigo_unidad FROM seguros_poliza_unidades WHERE poliza_id IN (?)', [ids]);
  const [pag] = await pool.query('SELECT * FROM seguros_pagos WHERE poliza_id IN (?) AND pagado = 0', [ids]);
  // Una póliza está "renovada" si TODAS sus unidades ya tienen otra póliza que empieza después.
  const [todas] = await pool.query(
    `SELECT u.codigo_unidad, p.vigencia_inicio, p.id FROM seguros_poliza_unidades u JOIN seguros_polizas p ON p.id = u.poliza_id WHERE p.eliminado = 0 AND p.cancelada = 0`);
  const polizas = pol.map((p) => {
    const unidades = uni.filter((u) => u.poliza_id === p.id).map((u) => u.codigo_unidad);
    const fin = fechaSoloOrNull(p.vigencia_fin);
    const renovada = unidades.length > 0 && unidades.every((c) => todas.some((t) => t.codigo_unidad === c && t.id !== p.id && fechaSoloOrNull(t.vigencia_inicio) >= fin));
    return {
      id: p.id, aseguradora: p.aseguradora, numeroPoliza: p.numero_poliza, vigenciaFin: fin, cancelada: !!p.cancelada, renovada, unidades,
      pagos: pag.filter((x) => x.poliza_id === p.id).map((x) => ({ id: x.id, numero: x.numero, fechaVencimiento: fechaSoloOrNull(x.fecha_vencimiento), monto: Number(x.monto), pagado: false })),
    };
  });
  let enviados = 0;
  for (const a of avisosPendientesSeguros_(polizas, hoy)) {
    const [ins] = await pool.query('INSERT IGNORE INTO seguros_avisos (clave) VALUES (?)', [a.clave]);
    if (!ins.affectedRows) continue;  // ya se había mandado
    const p = a.poliza;
    const cuando = a.dias === 0 ? 'HOY' : 'en ' + a.dias + ' día' + (a.dias === 1 ? '' : 's');
    if (a.tipo === 'vence') {
      avisos.avisarTexto_('Seguro vence ' + cuando + ': ' + p.aseguradora + ' ' + p.numeroPoliza,
        [['Unidades', p.unidades.join(', ') || '—'], ['Vence', p.vigenciaFin]], '/panel', 'seguro-vence-' + p.id);
    } else {
      avisos.avisarTexto_('Pago de seguro ' + cuando + ': ' + p.aseguradora + ' ' + p.numeroPoliza,
        [['Pago', a.pago.numero + ' por $' + a.pago.monto.toFixed(2)], ['Fecha', a.pago.fechaVencimiento], ['Unidades', p.unidades.join(', ') || '—']], '/panel', 'seguro-pago-' + a.pago.id);
    }
    enviados++;
  }
  return { enviados };
}

// ============================================================
// Llantas (dic-2026, Carlos): pestaña propia con las órdenes de Llantas y
// Ponches, el montaje por posición, el gasto y avisos de voltear/cambiar
// según topes (km u horas de la unidad) por tipo de unidad, con ajuste por
// unidad. Permiso: el mismo de la sección 'ordenes_llantas'.
// ============================================================
const LLANTAS_PROXIMO_PCT_ = 0.9;
function llantasPosiciones_(txt) {
  const vistas = {};
  return String(txt || '').split(/[,\n;]+/).map((p) => p.trim().toUpperCase()).filter((p) => p && !vistas[p] && (vistas[p] = true));
}
function llantasNum_(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function llantasFecha_(f) { if (!f) return ''; if (f instanceof Date) return f.toISOString().slice(0, 10); return String(f).slice(0, 10); }

// Estado de una posición a partir de sus eventos (ordenados por fecha, id).
function estadoPosicionLlanta_(eventos, lecturaActual, topeVoltear, topeCambio) {
  let montaje = null, baseVolteo = null, volteos = 0;
  eventos.forEach((e) => {
    if (e.tipo === 'montaje') { montaje = e; baseVolteo = e; volteos = 0; }
    else if (e.tipo === 'volteo' && montaje) { baseVolteo = e; volteos++; }
  });
  const r = { montaje: montaje ? { fecha: llantasFecha_(montaje.fecha), lectura: llantasNum_(montaje.lectura), marca: montaje.marca || '', medidaLlanta: montaje.medida_llanta || '', orden: montaje.orden || '' } : null,
    ultimoVolteo: baseVolteo && baseVolteo !== montaje ? { fecha: llantasFecha_(baseVolteo.fecha), lectura: llantasNum_(baseVolteo.lectura) } : null,
    volteos, desdeMontaje: null, desdeVolteo: null, faltaVoltear: null, faltaCambio: null, estado: 'sin' };
  if (!montaje) return r;
  if (lecturaActual === null || montaje.lectura === null || montaje.lectura === undefined) { r.estado = 'sinlectura'; return r; }
  const redo = (n) => Math.round(n * 10) / 10;
  r.desdeMontaje = redo(Math.max(0, lecturaActual - Number(montaje.lectura)));
  const baseLect = baseVolteo && baseVolteo.lectura !== null && baseVolteo.lectura !== undefined ? Number(baseVolteo.lectura) : Number(montaje.lectura);
  r.desdeVolteo = redo(Math.max(0, lecturaActual - baseLect));
  if (topeCambio) r.faltaCambio = redo(topeCambio - r.desdeMontaje);
  if (topeVoltear) r.faltaVoltear = redo(topeVoltear - r.desdeVolteo);
  if (topeCambio && r.desdeMontaje >= topeCambio) r.estado = 'cambio';
  else if (topeVoltear && r.desdeVolteo >= topeVoltear) r.estado = 'voltear';
  else if ((topeCambio && r.desdeMontaje >= topeCambio * LLANTAS_PROXIMO_PCT_) || (topeVoltear && r.desdeVolteo >= topeVoltear * LLANTAS_PROXIMO_PCT_)) r.estado = 'proximo';
  else r.estado = (topeCambio || topeVoltear) ? 'ok' : 'sintope';
  return r;
}
const LLANTAS_PESO_ESTADO_ = { cambio: 5, voltear: 4, proximo: 3, sinlectura: 2, sin: 1, sintope: 1, ok: 0 };

const SQL_ORDEN_LLANTAS_ = 'r.es_llantas = 1 AND r.es_soldadura = 0 AND r.es_automotriz = 0 AND r.es_agencia = 0';

async function getLlantas(code, nombreUsuario, filtros) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'visualizar');
  const f = filtros || {};
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(f.desde || '') ? f.desde : null;
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(f.hasta || '') ? f.hasta : null;
  const [maq] = await pool.query(
    `SELECT m.codigo_unidad, m.unidad, m.tipo_unidad, m.baja_fecha, emp.nombre AS empresa
       FROM maquinaria m LEFT JOIN empresas emp ON emp.id = m.empresa_id ORDER BY m.codigo_unidad`);
  const [tiposCfg] = await pool.query('SELECT * FROM llantas_tipos');
  const [unidCfg] = await pool.query('SELECT * FROM llantas_unidades');
  const [eventos] = await pool.query('SELECT * FROM llantas_eventos ORDER BY codigo_unidad, posicion, fecha, id');
  const condFecha = (desde ? ' AND r.fecha >= ?' : '') + (hasta ? ' AND r.fecha < DATE_ADD(?, INTERVAL 1 DAY)' : '');
  const [ordenes] = await pool.query(
    `SELECT r.orden, r.codigo_unidad FROM reportes r WHERE ${SQL_ORDEN_LLANTAS_} AND r.codigo_unidad IS NOT NULL AND r.codigo_unidad <> ''${condFecha}`,
    [desde, hasta].filter(Boolean));
  const costos = await costoRefaccionesPorOrden_();
  const lecturas = await getLecturasActualesPorEquipo_();

  const tipoMap = {}; tiposCfg.forEach((t) => { tipoMap[String(t.tipo_unidad).toUpperCase()] = t; });
  const unidMap = {}; unidCfg.forEach((u) => { unidMap[u.codigo_unidad] = u; });
  const evPorUnidad = {}; eventos.forEach((e) => { (evPorUnidad[e.codigo_unidad] || (evPorUnidad[e.codigo_unidad] = [])).push(e); });
  const ordPorUnidad = {}; ordenes.forEach((o) => { (ordPorUnidad[o.codigo_unidad] || (ordPorUnidad[o.codigo_unidad] = [])).push(o.orden); });
  const enRango = (fecha) => { const d = llantasFecha_(fecha); return (!desde || d >= desde) && (!hasta || d <= hasta); };

  // Tipos: todos los que existen en Maquinaria (activas) + los ya configurados.
  const nombresTipo = {};
  maq.forEach((m) => { if (!m.baja_fecha && m.tipo_unidad && String(m.tipo_unidad).trim()) nombresTipo[String(m.tipo_unidad).trim().toUpperCase()] = String(m.tipo_unidad).trim(); });
  tiposCfg.forEach((t) => { const k = String(t.tipo_unidad).toUpperCase(); if (!nombresTipo[k]) nombresTipo[k] = t.tipo_unidad; });
  const tipos = Object.keys(nombresTipo).sort().map((k) => {
    const t = tipoMap[k] || {};
    return { tipoUnidad: nombresTipo[k], posiciones: llantasPosiciones_(t.posiciones), medida: t.medida || 'km', topeVoltear: llantasNum_(t.tope_voltear), topeCambio: llantasNum_(t.tope_cambio),
      unidades: maq.filter((m) => !m.baja_fecha && String(m.tipo_unidad || '').trim().toUpperCase() === k).length };
  });

  const unidades = [];
  maq.forEach((m) => {
    const t = tipoMap[String(m.tipo_unidad || '').trim().toUpperCase()] || null;
    const u = unidMap[m.codigo_unidad] || null;
    const evs = evPorUnidad[m.codigo_unidad] || [];
    const ords = ordPorUnidad[m.codigo_unidad] || [];
    const posTxt = (u && u.posiciones) || (t && t.posiciones) || '';
    let posiciones = llantasPosiciones_(posTxt);
    if (m.baja_fecha && !evs.length) return;
    if (!posiciones.length && !evs.length && !ords.length) return;
    evs.forEach((e) => { const p = String(e.posicion).toUpperCase(); if (posiciones.indexOf(p) === -1) posiciones.push(p); });
    const topeVoltear = llantasNum_(u && u.tope_voltear) !== null ? llantasNum_(u.tope_voltear) : llantasNum_(t && t.tope_voltear);
    const topeCambio = llantasNum_(u && u.tope_cambio) !== null ? llantasNum_(u.tope_cambio) : llantasNum_(t && t.tope_cambio);
    const lec = lecturas[m.codigo_unidad] || {};
    const lecturaActual = lec.lecturaActual === null || lec.lecturaActual === undefined ? null : Number(lec.lecturaActual);
    const estadoPos = posiciones.map((p) => Object.assign({ posicion: p }, estadoPosicionLlanta_(evs.filter((e) => String(e.posicion).toUpperCase() === p), lecturaActual, topeVoltear, topeCambio)));
    let estado = 'ok';
    estadoPos.forEach((e) => { if ((LLANTAS_PESO_ESTADO_[e.estado] || 0) > (LLANTAS_PESO_ESTADO_[estado] || 0)) estado = e.estado; });
    if (!estadoPos.length) estado = 'sin';
    let gastoOrdenes = 0;
    ords.forEach((o) => { gastoOrdenes += (costos[o] && costos[o].total) || 0; });
    let gastoMontajes = 0, montajes = 0, volteos = 0;
    evs.forEach((e) => {
      if (!enRango(e.fecha)) return;
      if (e.tipo === 'montaje') { montajes++; if (!e.orden && e.costo !== null) gastoMontajes += Number(e.costo) || 0; } else volteos++;
    });
    const r2 = (n) => Math.round(n * 100) / 100;
    unidades.push({
      codigoUnidad: m.codigo_unidad, unidad: m.unidad, tipoUnidad: m.tipo_unidad || '', empresa: m.empresa || '', baja: !!m.baja_fecha,
      medida: (t && t.medida) || 'km', lecturaActual, lecturaFecha: lec.lecturaActualFecha ? llantasFecha_(new Date(lec.lecturaActualFecha)) : '',
      topeVoltear, topeCambio, ajuste: u ? { posiciones: u.posiciones || '', topeVoltear: llantasNum_(u.tope_voltear), topeCambio: llantasNum_(u.tope_cambio) } : null,
      posiciones: estadoPos, estado,
      gasto: { ordenes: ords.length, gastoOrdenes: r2(gastoOrdenes), montajes, volteos, gastoMontajes: r2(gastoMontajes), total: r2(gastoOrdenes + gastoMontajes) },
    });
  });
  const avisos = [];
  unidades.forEach((u) => u.posiciones.forEach((p) => {
    if (p.estado === 'cambio' || p.estado === 'voltear' || p.estado === 'proximo') avisos.push({ codigoUnidad: u.codigoUnidad, unidad: u.unidad, posicion: p.posicion, estado: p.estado, desdeMontaje: p.desdeMontaje, desdeVolteo: p.desdeVolteo, faltaVoltear: p.faltaVoltear, faltaCambio: p.faltaCambio, medida: u.medida });
  }));
  avisos.sort((a, b) => (LLANTAS_PESO_ESTADO_[b.estado] - LLANTAS_PESO_ESTADO_[a.estado]) || a.codigoUnidad.localeCompare(b.codigoUnidad));
  return { success: true, tipos, unidades, avisos, desde, hasta };
}

async function getLlantasUnidad(code, nombreUsuario, codigoUnidad) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'visualizar');
  const [eventos] = await pool.query('SELECT * FROM llantas_eventos WHERE codigo_unidad = ? ORDER BY fecha DESC, id DESC', [codigoUnidad]);
  const [ordenes] = await pool.query(
    `SELECT r.orden, r.fecha, r.descripcion, r.fecha_salida FROM reportes r WHERE ${SQL_ORDEN_LLANTAS_} AND r.codigo_unidad = ? ORDER BY r.fecha DESC`, [codigoUnidad]);
  const costos = await costoRefaccionesPorOrden_();
  return { success: true,
    eventos: eventos.map((e) => ({ id: e.id, posicion: e.posicion, tipo: e.tipo, fecha: llantasFecha_(e.fecha), lectura: llantasNum_(e.lectura), marca: e.marca || '', medidaLlanta: e.medida_llanta || '', costo: llantasNum_(e.costo), orden: e.orden || '', notas: e.notas || '', creadoPor: e.creado_por || '' })),
    ordenes: ordenes.map((o) => ({ orden: o.orden, fecha: llantasFecha_(o.fecha), descripcion: o.descripcion || '', terminada: !!o.fecha_salida, costo: (costos[o.orden] && costos[o.orden].total) || 0, costoDetalle: (costos[o.orden] && costos[o.orden].detalle) || '' })) };
}

async function guardarLlantasTipo(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'capturar');
  const d = data || {};
  const tipo = String(d.tipoUnidad || '').trim();
  if (!tipo) throw new Error('Falta el tipo de unidad.');
  const medida = d.medida === 'horas' ? 'horas' : 'km';
  const tv = llantasNum_(d.topeVoltear), tc = llantasNum_(d.topeCambio);
  if ((tv !== null && tv <= 0) || (tc !== null && tc <= 0)) throw new Error('Los topes deben ser mayores a cero.');
  const pos = llantasPosiciones_(d.posiciones).join(', ');
  await pool.query(
    `INSERT INTO llantas_tipos (tipo_unidad, posiciones, medida, tope_voltear, tope_cambio) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE posiciones = VALUES(posiciones), medida = VALUES(medida), tope_voltear = VALUES(tope_voltear), tope_cambio = VALUES(tope_cambio)`,
    [tipo, pos || null, medida, tv, tc]);
  return { success: true };
}

async function guardarLlantasUnidad(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'capturar');
  const d = data || {};
  const cod = String(d.codigoUnidad || '').trim();
  const [m] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad = ?', [cod]);
  if (!m.length) throw new Error('No existe la unidad ' + cod + '.');
  const tv = llantasNum_(d.topeVoltear), tc = llantasNum_(d.topeCambio);
  if ((tv !== null && tv <= 0) || (tc !== null && tc <= 0)) throw new Error('Los topes deben ser mayores a cero.');
  const pos = llantasPosiciones_(d.posiciones).join(', ');
  if (!pos && tv === null && tc === null) {
    await pool.query('DELETE FROM llantas_unidades WHERE codigo_unidad = ?', [cod]);
  } else {
    await pool.query(
      `INSERT INTO llantas_unidades (codigo_unidad, posiciones, tope_voltear, tope_cambio) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE posiciones = VALUES(posiciones), tope_voltear = VALUES(tope_voltear), tope_cambio = VALUES(tope_cambio)`,
      [cod, pos || null, tv, tc]);
  }
  return { success: true };
}

async function registrarLlantasEvento(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'capturar');
  const d = data || {};
  const cod = String(d.codigoUnidad || '').trim();
  const [m] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad = ?', [cod]);
  if (!m.length) throw new Error('No existe la unidad ' + cod + '.');
  const tipo = d.tipo === 'volteo' ? 'volteo' : 'montaje';
  const posiciones = llantasPosiciones_(Array.isArray(d.posiciones) ? d.posiciones.join(',') : d.posiciones);
  if (!posiciones.length) throw new Error('Marca al menos una posición.');
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(d.fecha || '') ? d.fecha : fechaMexico_();
  const lectura = llantasNum_(d.lectura);
  if (lectura === null || lectura < 0) throw new Error('Captura la lectura (km u horas) de la unidad.');
  const orden = String(d.orden || '').trim() || null;
  if (orden) {
    const [o] = await pool.query('SELECT codigo_unidad FROM reportes WHERE orden = ?', [orden]);
    if (!o.length) throw new Error('No existe la orden ' + orden + '.');
    if (o[0].codigo_unidad !== cod) throw new Error('La orden ' + orden + ' es de otra unidad.');
  }
  if (tipo === 'volteo') {
    const [mon] = await pool.query("SELECT DISTINCT UPPER(posicion) AS p FROM llantas_eventos WHERE codigo_unidad = ? AND tipo = 'montaje'", [cod]);
    const conMontaje = mon.map((x) => x.p);
    const sin = posiciones.filter((p) => conMontaje.indexOf(p) === -1);
    if (sin.length) throw new Error('Primero registra el montaje de: ' + sin.join(', ') + '.');
  }
  const costo = tipo === 'montaje' ? llantasNum_(d.costo) : null;
  const txt = (v, n) => { const s = String(v || '').trim(); return s ? s.slice(0, n) : null; };
  for (const p of posiciones) {
    await pool.query(
      `INSERT INTO llantas_eventos (codigo_unidad, posicion, tipo, fecha, lectura, marca, medida_llanta, costo, orden, notas, creado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cod, p, tipo, fecha, lectura, tipo === 'montaje' ? txt(d.marca, 100) : null, tipo === 'montaje' ? txt(d.medidaLlanta, 50) : null, costo, orden, txt(d.notas, 255), String(nombreUsuario || '').slice(0, 255)]);
  }
  return { success: true, registrados: posiciones.length };
}

async function eliminarLlantasEvento(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'ordenes_llantas', 'capturar');
  await pool.query('DELETE FROM llantas_eventos WHERE id = ?', [Number(id)]);
  return { success: true };
}

module.exports = {
  gastosPorConvertir_,
  agenteGastosResultado,
  actualizarCodigoPiezaManual,
  getFormatoEntregaDiesel,
  crearSolicitudDieselApp,
  getMisSolicitudesDiesel,
  crearSolicitudDiesel,
  getSolicitudesDiesel,
  firmarSolicitudDiesel,
  autorizarSolicitudDiesel,
  rechazarSolicitudDiesel,
  getEntregaPublica,
  confirmarEntregaPublica,
  pdfEntregaDiesel_,
  guardarFolioComercialCotizacion,
  cambiarRefaccionCotizacion,
  pedirGastoComercial,
  facturasPorArchivar_,
  agenteFacturasResultado,
  archivarFacturaOc,
  marcarGastoComercial,
  quitarServicioUnidad,
  agregarServicioUnidad,
  deshacerAjusteServicioUnidad,
  getAjustesServiciosUnidad,
  getSeguros,
  guardarPolizaSeguro,
  darDeBajaUnidad,
  reactivarUnidad,
  prepararImportPolizas,
  importarPolizaSeguro,
  eliminarPolizaSeguro,
  marcarPagoSeguro,
  guardarSiniestroSeguro,
  getOrdenesEliminadas, restaurarOrdenEliminada, getOperadoresApp, guardarOperadorApp, verPasswordOperadorApp,
  eliminarSiniestroSeguro, prepararInventarioSeguros, aplicarInventarioSeguros, leerInventarioUnidades_, guardarCotizacionSeguro, eliminarCotizacionSeguro, getComparativoSeguro,
  getVerificaciones,
  guardarVerificacion,
  guardarGestorVerificacion,
  eliminarVerificacion,
  guardarPlacaVerificacion,
  marcarExentaVerificacion,
  terminacionPlaca_,
  periodosVerificacion_,
  estadoPeriodoVerif_,
  revisarAvisosSeguros_,
  avisosPendientesSeguros_,
  calendarioPagosSeguro_,
  estadoPolizaSeguro_,
  HUECO_SIN_DATOS_MS,
  getIndicadorPreparacion,
  calcularIndicadorPreparacion_,
  marcarReporteClaro,
  getSalariosOperadores,
  guardarSalarioOperador,
  eliminarSalarioOperador,
  getConfigAvisos,
  guardarSuscripcionAvisos,
  quitarSuscripcionAvisos,
  probarAvisoEquipo,
  guardarTelegramToken,
  buscarChatsTelegram,
  guardarTelegramChat,
  probarAvisoTelegram, guardarAvisosRecorridosTelegram,
  quitarTelegram,
  getVersionApp, getPaqueteApp, getApkApp, subirApkApp, urlApkApp_,
  getSemanas,
  guardarSemana,
  eliminarSemana,
  getIndicadorCumplimientoSemanal,
  calcularIndicadorCumplimiento_,
  registrarProgramacionOrden_,
  fechaYmd_,
  sincronizarAvance,
  segundosDeMs_,
  submitReporte,
  crearOrdenPanel,
  getReportes,
  getReportesTaller,
  actualizarOrden,
  iniciarReparacion,
  pausarReparacion,
  finalizarReparacion,
  confirmarOrdenTerminada,
  regresarOrdenTerminada,
  getIndicadorTiemposReparacion,
  getTiemposOrden,
  corregirTiemposOrden,
  momentoReparacion_,
  marcarOrdenEnProceso,
  editarOrden,
  eliminarOrden,
  getMisOrdenes, getOrdenesEjecutivo, getUnidadesApp,
  guardarVistoBueno,
  submitDiesel,
  getCargasDiesel,
  crearCargaDieselPanel,
  editarCargaDiesel,
  eliminarCargaDiesel,
  restaurarCargaDiesel,
  leerBitacoraDiesel,
  guardarCargasDieselLote,
  getCombustibleAutomotriz,
  crearCargaGasolinaPanel,
  editarCargaGasolina,
  eliminarCargaGasolina,
  restaurarCargaGasolina,
  leerTicketsGasolina,
  guardarCargasGasolinaLote,
  getHuertaPorUsuario,
  getNombresUsuarios,
  validarUsuario,
  getUsuarios,
  guardarUsuario,
  eliminarUsuario,
  getUbicacionesUnidades,
  submitMovimientoSalida,
  getMovimientosDeUsuario,
  confirmarLlegadaMovimiento,
  getMovimientosHistorial,
  crearMovimientoPanel,
  editarMovimiento,
  eliminarMovimiento,
  getMaquinaria,
  getUsuariosOperadoresApp,
  guardarMaquinaria,
  eliminarMaquinaria,
  getResumenHuertas,
  submitDieselEntrega,
  getDieselEntregas,
  editarDieselEntrega,
  eliminarDieselEntrega,
  restaurarDieselEntrega,
  getDieselDisponiblePorHuerta,
  getReporteDieselCombinado,
  getReporteCombustibleGeneral,
  subirFacturaCombustible,
  sellarFacturaCombustible,
  notaFacturaCombustible_,
  inicialesEmpresa_,
  getFacturasCombustible,
  eliminarFacturaCombustible,
  repartoFacturasCombustible_,
  getRendimientoMaquinaria,
  guardarRendimientoMaquinaria,
  getUnidadesDieselPermitidas,
  getTiposPreventivo,
  guardarTipoPreventivo,
  eliminarTipoPreventivo,
  getReglasMantenimiento,
  guardarReglaMantenimiento,
  eliminarReglaMantenimiento,
  getServiciosMantenimiento,
  guardarServicioMantenimiento,
  getReglasServiciosAutomotrices,
  guardarReglaServicioAutomotriz,
  eliminarReglaServicioAutomotriz,
  getServiciosAutomotrices,
  guardarServicioAutomotriz,
  getEquiposAutomotrices,
  importarServiciosAutomotrices,
  actualizarLecturaManual,
  getRefacciones,
  guardarRefaccion,
  eliminarRefaccion,
  getCatalogoInsumos,
  getInsumos,
  guardarInsumo,
  marcarInsumoAutorizado,
  marcarInsumoEntregado,
  marcarInsumoPendiente,
  eliminarInsumo,
  restaurarInsumo,
  interpretarRefaccionesTexto,
  interpretarRefaccionesFoto,
  getRefaccionesNecesarias,
  cambiarFechaLlegadaRefaccion,
  guardarRefaccionesNecesarias,
  getProveedoresPorMarca,
  asignarProveedorAMarca,
  quitarProveedorDeMarca,
  agregarFotosOrden,
  eliminarFotoOrden,
  getPartidasParaOC,
  exportarOCContpaqi,
  getManualesPartes,
  crearManualPartes,
  agregarArchivosManualPartes,
  traducirManualPartes,
  guardarSeriesManualPartes,
  getSeriesModeloCatalogo,
  guardarSeccionManualPartes,
  terminarManualPartes,
  eliminarManualPartes,
  getManualPartes,
  getManualPartesOrden,
  proponerPiezasManual,
  getPuntosDibujoManual,
  leerPaginaCatalogoIa,
  guardarCostoReparacion,
  marcarRefaccionNecesariaEntregada,
  marcarRefaccionNecesariaPendiente,
  getCategorias,
  guardarCategoria,
  eliminarCategoria,
  getMarcas,
  guardarMarca,
  eliminarMarca,
  getModelos,
  guardarModelo,
  eliminarModelo,
  getHuertasCatalogo,
  guardarHuerta,
  eliminarHuerta,
  guardarImagenMapaHuerta,
  getMapaHuerta,
  guardarCalibracionMapaHuerta,
  iniciarAvance,
  agregarPuntoAvance,
  terminarAvance,
  getAvanceAbierto,
  getAvanceHuerta,
  getRecorridosPorFecha,
  eliminarHistoricoAvanceHuerta,
  guardarCuadroHuerta,
  eliminarCuadroHuerta,
  actualizarSurcosCuadro,
  getCuadrosHuerta,
  guardarActividadHuerta,
  eliminarActividadHuerta,
  getActividadesHuerta,
  registrarAvanceManual,
  getPlanAvance,
  asignarTractorPlan,
  eliminarAsignacionPlan,
  guardarRendimientoTractor,
  guardarDiaExtraPlan,
  getAvancesManuales,
  eliminarAvanceManual,
  getActividadesCatalogo,
  guardarActividadCatalogo,
  eliminarActividadCatalogo,
  getRecursosParaAvanceHuerta,
  asignarActividadCatalogoACuadros,
  getDepartamentosCatalogo,
  guardarPausasAgente, pausaVigenteAgente_, normalizarPausasAgente_,
  getExistenciasAlmacen, guardarStockMinimo, sincronizarConsumosOrden_, segmentoComercialDeOc_,
  recrearOrdenSinCopia, cancelarOrdenesDeServicios_,
  getLlantas, getLlantasUnidad, guardarLlantasTipo, guardarLlantasUnidad, registrarLlantasEvento, eliminarLlantasEvento, estadoPosicionLlanta_,
  esperarRecalculoCambioActividad_, recalcularAvanceActividadesHuerta_,
  getSeccionesHuerta, guardarSeccionHuerta, eliminarSeccionHuerta, getRecorridosDeMas, buscarRecorridosDeMas, cambiarActividadRecorrido,
  getRangosOperador, guardarRangoOperador, eliminarRangoOperador, exportarOperadoresRangos, importarRangosOperadores,
  guardarDepartamento,
  eliminarDepartamento,
  getOperadoresCatalogo,
  guardarOperador,
  eliminarOperador,
  getTiposUnidad,
  guardarTipoUnidad,
  eliminarTipoUnidad,
  getEmpresasCatalogo,
  guardarFoliosOc,
  agenteOcTrabajo, agenteOcArchivos, pedirActualizarAgente, getOcCodigoProveedorViejo, marcarOcCodigoCorregido,
  agenteOcPing,
  agenteOcResultado,
  getCargaComercial,
  guardarCargaAutomatica,
  accionOcComercial,
  permitirOcRepetida,
  encolarOcAutomaticas_,
  corregirRespuestaItem,
  getUmbralesPreventivo,
  guardarUmbralesPreventivo,
  leerUmbralesPreventivo_,
  estaVencidoOProximo_,
  getOcsProveedorDeOrden,
  prepararOcProveedor,
  generarOcProveedor,
  getOrdenesCompraProveedor,
  marcarOcEnviada,
  cancelarOcProveedor,
  getOcPublica,
  subirFacturaOc,
  pdfOcProveedor_,
  getCuentasContables,
  guardarCuentaContable,
  eliminarCuentaContable,
  guardarEmpresa,
  eliminarEmpresa,
  getProveedoresCombustibleCatalogo,
  guardarProveedorCombustible,
  eliminarProveedorCombustible,
  generarOrdenMantenimiento,
  generarOrdenServicioAutomotriz,
  revisarYGenerarOrdenesPreventivasAutomaticas_,
  recalcularAvanceActividadesHuerta_,
  diaMexico_,
  dentroParaAvance_,
  avanceDeTramo_,
  pasadasNecesarias_,
  tramosDeRecorrido_,
  mismoTrabajoAvance_,
  filtrarSaltosGps_,
  margenCompletado_,
  normalizarTrabajoAvance_,
  getEquiposAvanceHuerta,
  guardarColorEquipoMapa,
  esEquipoAvanceHuerta_,
  intervaloSurcosValido_,
  guardarDireccionSurcosCuadro,
  rumboTramo_,
  diferenciaRumbos_,
  getAvancePorRango,
  calcularResumenRango_,
  validarVentanasRango_,
  getProveedores,
  guardarProveedor,
  eliminarProveedor,
  crearSolicitudCotizacion,
  crearSolicitudesCotizacion,
  getSolicitudesCotizacion,
  getOrdenesPorCotizar,
  getAgentesComercial, guardarAgenteComercial, nuevaClaveAgenteComercial, activarAgenteComercial, eliminarAgenteComercial,
  migrarDosFirmasOc_,
  getSolicitudCotizacionPublica,
  responderCotizacion,
  aplicarPreciosCotizacion,
  autorizarPrecioItem,
  cancelarSolicitudCotizacion,
  reactivarSolicitudCotizacion,
  getConfigPublico,
  getOrdPendAtencionDias,
  guardarOrdPendAtencionDias,
};


// ------------------------------------------------------------------
// GPS de PosiTrace (nov-2026, Carlos): ver server/positrace.js. Permiso 'gps'.
// Las horas se guardan y se regresan como texto en hora local de México
// ("AAAA-MM-DD HH:MM:SS"), como vienen en el informe de PosiTrace.
// ------------------------------------------------------------------
const positrace = require('./positrace');
const GPS_FMT_ = "'%Y-%m-%d %H:%i:%s'";
const fechaGpsValida_ = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

async function getGpsEstado(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  const [cfg] = await pool.query("SELECT clave, valor FROM configuracion WHERE clave IN ('gps_ultima_revision', 'gps_ultimo_error')");
  const c = {}; cfg.forEach((r) => { c[r.clave] = r.valor; });
  const [archivos] = await pool.query(
    `SELECT id, asunto, DATE_FORMAT(recibido, ${GPS_FMT_}) recibido, nombre, tipo, informe_fechas, filas, procesado, error
     FROM gps_archivos ORDER BY recibido DESC, id DESC LIMIT 15`);
  const [[tot]] = await pool.query(`SELECT COUNT(*) viajes, DATE_FORMAT(MIN(inicio), ${GPS_FMT_}) desde, DATE_FORMAT(MAX(inicio), ${GPS_FMT_}) hasta FROM gps_viajes`);
  const [[sinLiga]] = await pool.query('SELECT COUNT(*) n FROM gps_equipos WHERE codigo_unidad IS NULL');
  return {
    success: true,
    configurado: !!positrace.credenciales_(),
    ultimaRevision: c.gps_ultima_revision || null,
    ultimoError: c.gps_ultimo_error || '',
    archivos, viajes: tot.viajes, desde: tot.desde, hasta: tot.hasta, equiposSinLigar: sinLiga.n,
  };
}

// Dic-2026 (Carlos, AF-616 28/11: el informe del correo traía 14 de 20 viajes): subir a
// mano un informe de Viajes de PosiTrace (Excel/CSV) para completar días. Los viajes que
// ya estaban se actualizan (misma unidad y hora de inicio), los que faltaban se agregan.
async function subirInformeGps(code, nombreUsuario, data) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  data = data || {};
  const nombre = String(data.nombre || 'informe.xlsx').slice(0, 200);
  if (/\.pdf$/i.test(nombre)) return { success: false, error: 'El PDF no trae los datos en tabla. En PosiTrace descarga el mismo informe de Viajes en Excel (.xlsx) y súbelo.' };
  if (!/\.(xlsx|csv)$/i.test(nombre)) return { success: false, error: 'Sube el informe de Viajes de PosiTrace en Excel (.xlsx) o CSV.' };
  const m = String(data.archivoDataUrl || '').match(/^data:[^;]*;base64,(.+)$/);
  if (!m) return { success: false, error: 'No se recibió el archivo.' };
  const buf = Buffer.from(m[1], 'base64');
  if (!buf.length || buf.length > 15 * 1024 * 1024) return { success: false, error: 'El archivo está vacío o pasa de 15 MB.' };
  const id = 'manual-' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 40);
  const [[ya]] = await pool.query('SELECT id FROM gps_archivos WHERE message_id = ?', [id]);
  let r;
  if (ya) r = await positrace.procesarArchivo_(ya.id);
  else r = await positrace.guardarAdjunto_(id, 'Subido a mano por ' + (nombreUsuario || ''), new Date(), nombre, buf);
  if (!r || r.tipo !== 'viajes') return { success: false, error: 'Ese archivo no es un "Informe de Viajes" de PosiTrace.' };
  await registrarAuditoria_('gps_archivos', id, 'subir', nombreUsuario, nombre + ': ' + r.filas + ' viajes, ' + r.nuevos + ' nuevos');
  return { success: true, filas: r.filas, nuevos: r.nuevos };
}

async function revisarCorreoGpsAhora(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  const r = await positrace.revisarCorreoGps();
  if (!r.configurado) return { success: false, error: 'Falta configurar el correo (GPS_CORREO_USUARIO y GPS_CORREO_PASSWORD en Render).' };
  if (r.ocupado) return { success: true, ocupado: true };
  if (r.error) return { success: false, error: r.error };
  return Object.assign({ success: true }, r);
}

// Equipos de PosiTrace con su liga a Maquinaria.
async function getGpsEquipos(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  const [rows] = await pool.query(
    `SELECT e.equipo_gps, e.codigo_unidad, e.ligado, DATE_FORMAT(e.ultimo_viaje, ${GPS_FMT_}) ultimo_viaje, m.unidad, m.tipo_unidad,
            m.empresa_id, emp.nombre AS empresa, m.operador_asignado, o.rango
     FROM gps_equipos e LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     LEFT JOIN empresas emp ON emp.id = m.empresa_id
     LEFT JOIN operadores o ON UPPER(TRIM(o.nombre)) = UPPER(TRIM(m.operador_asignado))
     ORDER BY e.equipo_gps`);
  const [unidades] = await pool.query('SELECT codigo_unidad, unidad FROM maquinaria WHERE baja_fecha IS NULL ORDER BY codigo_unidad');
  const [empresas] = await pool.query('SELECT id, nombre FROM empresas ORDER BY nombre');
  return {
    success: true,
    // Dic-2026: filtros de GPS por empresa y por rango del operador asignado.
    empresas: empresas.map((e) => ({ id: e.id, nombre: e.nombre })),
    rangos: (await leerRangosOperador_()).map((r) => r.nombre),
    asignacion: rows.map((r) => ({ equipoGps: r.equipo_gps, empresaId: r.empresa_id || null, empresa: r.empresa || '', operador: r.operador_asignado || '', rango: r.rango || '' })),
    unidades: unidades.map((u) => ({ codigo: u.codigo_unidad, unidad: u.unidad || '' })),
    equipos: rows.map((r) => ({ equipoGps: r.equipo_gps, codigoUnidad: r.codigo_unidad, ligado: r.ligado, ultimoViaje: r.ultimo_viaje, unidad: r.unidad || '', tipo: r.tipo_unidad || '', numeroAf: positrace.numeroAf_(r.equipo_gps) })),
  };
}

async function guardarLigaGps(code, nombreUsuario, equipoGps, codigoUnidad) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  const eq = String(equipoGps || '').trim();
  const cod = String(codigoUnidad || '').trim() || null;
  const [[e]] = await pool.query('SELECT equipo_gps FROM gps_equipos WHERE equipo_gps = ?', [eq]);
  if (!e) return { success: false, error: 'No existe ese equipo de PosiTrace.' };
  if (cod) {
    const [[m]] = await pool.query('SELECT codigo_unidad FROM maquinaria WHERE codigo_unidad = ?', [cod]);
    if (!m) return { success: false, error: 'No existe la unidad ' + cod + ' en Maquinaria.' };
  }
  await pool.query("UPDATE gps_equipos SET codigo_unidad = ?, ligado = 'manual' WHERE equipo_gps = ?", [cod, eq]);
  await registrarAuditoria_('gps_equipos', eq, 'ligar', nombreUsuario, cod ? 'Ligado a ' + cod : 'Sin liga');
  return { success: true };
}

function filaViajeGps_(r) {
  return {
    equipoGps: r.equipo_gps, codigoUnidad: r.codigo_unidad || '', unidad: r.unidad || '',
    inicio: r.inicio, fin: r.fin, km: r.km === null ? null : Number(r.km), duracionSeg: r.duracion_seg, paradaSeg: r.parada_seg,
    llegada: r.llegada || '', lat: r.lat === null ? null : Number(r.lat), lng: r.lng === null ? null : Number(r.lng),
    odometro: r.odometro === null ? null : Number(r.odometro), horasMotorSeg: r.horas_motor_seg, sospechoso: !!r.sospechoso,
  };
}

// Viajes entre dos fechas (máx. 31 días), opcionalmente de un equipo.
async function getGpsViajes(code, nombreUsuario, filtros) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  filtros = filtros || {};
  const desde = fechaGpsValida_(filtros.desde) ? filtros.desde : null;
  const hasta = fechaGpsValida_(filtros.hasta) ? filtros.hasta : desde;
  if (!desde) return { success: false, error: 'Elige la fecha.' };
  if ((new Date(hasta) - new Date(desde)) / 86400000 > 31) return { success: false, error: 'Elige un rango de 31 días o menos.' };
  const cond = ['v.inicio >= ?', 'v.inicio < DATE_ADD(?, INTERVAL 1 DAY)'];
  const params = [desde, hasta];
  if (filtros.equipo) { cond.push('v.equipo_gps = ?'); params.push(String(filtros.equipo)); }
  const [rows] = await pool.query(
    `SELECT v.equipo_gps, e.codigo_unidad, m.unidad, DATE_FORMAT(v.inicio, ${GPS_FMT_}) inicio, DATE_FORMAT(v.fin, ${GPS_FMT_}) fin,
            v.km, v.duracion_seg, v.parada_seg, v.llegada, v.lat, v.lng, v.odometro, v.horas_motor_seg, v.sospechoso
     FROM gps_viajes v LEFT JOIN gps_equipos e ON e.equipo_gps = v.equipo_gps LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     WHERE ${cond.join(' AND ')} ORDER BY v.equipo_gps, v.inicio LIMIT 20000`, params);
  // Para dibujar el recorrido: el punto de donde salió el primer viaje = donde terminó el viaje anterior.
  let anterior = null;
  if (filtros.equipo && rows.length) {
    const [[a]] = await pool.query('SELECT lat, lng FROM gps_viajes WHERE equipo_gps = ? AND inicio < ? ORDER BY inicio DESC LIMIT 1', [String(filtros.equipo), desde]);
    if (a && a.lat !== null) anterior = { lat: Number(a.lat), lng: Number(a.lng) };
  }
  return { success: true, viajes: rows.map(filaViajeGps_), puntoInicial: anterior };
}

// Resumen de un fin de semana (sábado y domingo) por equipo.
async function getGpsFinDeSemana(code, nombreUsuario, sabado, hora) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  return calcularFindeGps_(sabado, hora);
}
// hora (dic-2026): desde qué hora cuenta como "de noche" (Carlos: 10 p.m. o 8 p.m.). 'HH:MM', default 22:00.
async function calcularFindeGps_(sabado, hora) {
  const corte = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(hora || '')) ? String(hora) : '22:00';
  if (!fechaGpsValida_(sabado) || new Date(sabado + 'T12:00:00Z').getUTCDay() !== 6) return { success: false, error: 'Elige un sábado.' };
  const [rows] = await pool.query(
    `SELECT v.equipo_gps, e.codigo_unidad, m.unidad, DATE_FORMAT(v.inicio, ${GPS_FMT_}) inicio, DATE_FORMAT(v.fin, ${GPS_FMT_}) fin,
            v.km, v.duracion_seg, v.parada_seg, v.llegada, v.lat, v.lng, v.odometro, v.horas_motor_seg, v.sospechoso
     FROM gps_viajes v LEFT JOIN gps_equipos e ON e.equipo_gps = v.equipo_gps LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     WHERE v.inicio >= ? AND v.inicio < DATE_ADD(?, INTERVAL 2 DAY) ORDER BY v.equipo_gps, v.inicio`, [sabado, sabado]);
  const [equipos] = await pool.query('SELECT e.equipo_gps, e.codigo_unidad, m.unidad FROM gps_equipos e LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad');
  const [[cubre]] = await pool.query('SELECT COUNT(*) n FROM gps_viajes WHERE inicio >= ? AND inicio < DATE_ADD(?, INTERVAL 2 DAY)', [sabado, sabado]);
  const por = {};
  // Dic-2026 (Carlos, formato "USO FIN DE SEMANA"): por día, km, duración de los
  // viajes y si anduvo después de las 10:00 p.m. (hasta qué hora).
  const nuevo = (equipoGps, codigo, unidad) => ({ equipoGps, codigoUnidad: codigo || '', unidad: unidad || '', kmSab: 0, kmDom: 0, segSab: 0, segDom: 0, tardeSab: null, tardeDom: null, kmTardeSab: 0, kmTardeDom: 0,
    segMov: 0, viajes: 0, primero: null, ultimo: null, lugares: {}, sospechosos: 0 });
  equipos.forEach((e) => { por[e.equipo_gps] = nuevo(e.equipo_gps, e.codigo_unidad, e.unidad); });
  const domingo = sumarDias_(sabado, 1);
  rows.forEach((r) => {
    const x = por[r.equipo_gps] || (por[r.equipo_gps] = nuevo(r.equipo_gps, r.codigo_unidad, r.unidad));
    if (r.sospechoso) { x.sospechosos++; return; }
    const km = Number(r.km) || 0;
    const esSab = r.inicio.slice(0, 10) === sabado;
    const dia = esSab ? sabado : domingo;
    if (esSab) { x.kmSab += km; x.segSab += Number(r.duracion_seg) || 0; } else { x.kmDom += km; x.segDom += Number(r.duracion_seg) || 0; }
    const hasta = r.fin || r.inicio;
    const limite = dia + ' ' + corte + ':00';
    if (hasta > limite && km >= 0.1) {
      const k = esSab ? 'tardeSab' : 'tardeDom';
      if (!x[k] || hasta > x[k]) x[k] = hasta;
      // Km después de la hora: todo el viaje si empezó después; si la cruzó, la parte proporcional al tiempo.
      const t = (v) => Date.parse(v.replace(' ', 'T') + 'Z');
      const ti = t(r.inicio), tf = t(hasta), tc = t(limite);
      const parte = r.inicio >= limite || !(tf > ti) ? 1 : Math.max(0, Math.min(1, (tf - tc) / (tf - ti)));
      x[esSab ? 'kmTardeSab' : 'kmTardeDom'] += km * parte;
    }
    x.segMov += Number(r.duracion_seg) || 0;
    x.viajes++;
    if (!x.primero || r.inicio < x.primero) x.primero = r.inicio;
    if (!x.ultimo || (r.fin || r.inicio) > x.ultimo) x.ultimo = r.fin || r.inicio;
    if (km >= 0.5 && r.llegada) { const l = r.llegada.replace(/^[,\s]+/, ''); x.lugares[l] = (x.lugares[l] || 0) + 1; }
  });
  const lista = Object.values(por).map((x) => {
    const lugares = Object.keys(x.lugares).sort((a, b) => x.lugares[b] - x.lugares[a]).slice(0, 3);
    return Object.assign(x, { kmSab: Math.round(x.kmSab * 10) / 10, kmDom: Math.round(x.kmDom * 10) / 10,
      kmTardeSab: Math.round(x.kmTardeSab * 10) / 10, kmTardeDom: Math.round(x.kmTardeDom * 10) / 10, kmTotal: Math.round((x.kmSab + x.kmDom) * 10) / 10, lugares });
  }).sort((a, b) => b.kmTotal - a.kmTotal || a.equipoGps.localeCompare(b.equipoGps, 'es'));
  return { success: true, sabado, hora: corte, hayDatos: cubre.n > 0, equipos: lista };
}

// ---------- Zonas (límites de huertas) y salidas ----------
// Horario normal configurable (Carlos: "8 pm sería fuera de horario").
const GPS_HORARIO_DEF_ = { inicio: '05:00', fin: '20:00', domingo: false };
// Dos horarios aparte (nov-2026, Carlos): el de las salidas de huerta
// ('gps_horario') y el del "Uso fuera de horario" + su aviso por Telegram
// ('gps_horario_uso'), cada uno con su propia pestaña.
async function horarioGps_(tipo) {
  const clave = tipo === 'uso' ? 'gps_horario_uso' : 'gps_horario';
  const [rows] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', [clave]);
  try { return Object.assign({}, GPS_HORARIO_DEF_, rows.length ? JSON.parse(rows[0].valor) : {}); } catch (e) { return Object.assign({}, GPS_HORARIO_DEF_); }
}
function minutosDeHora_(hhmm) { const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
// ¿Esta hora local ("AAAA-MM-DD HH:MM:SS") cae fuera del horario normal?
function fueraDeHorario_(s, h) {
  if (!s) return false;
  const min = Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16));
  const ini = minutosDeHora_(h.inicio), fin = minutosDeHora_(h.fin);
  if (h.domingo && new Date(s.slice(0, 10) + 'T12:00:00Z').getUTCDay() === 0) return true;
  return min < ini || min >= fin;
}

// Contorno sugerido de una huerta a partir de sus cuadros de Avance Huerta:
// envolvente convexa de todos los vértices (el margen se aplica aparte).
function envolventeConvexa_(puntos) {
  const p = puntos.map((v) => ({ lat: Number(v.lat), lng: Number(v.lng) })).filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng))
    .sort((a, b) => a.lng - b.lng || a.lat - b.lat);
  if (p.length < 3) return p;
  const cruz = (o, a, b) => (a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng);
  const abajo = [], arriba = [];
  p.forEach((v) => { while (abajo.length >= 2 && cruz(abajo[abajo.length - 2], abajo[abajo.length - 1], v) <= 0) abajo.pop(); abajo.push(v); });
  p.slice().reverse().forEach((v) => { while (arriba.length >= 2 && cruz(arriba[arriba.length - 2], arriba[arriba.length - 1], v) <= 0) arriba.pop(); arriba.push(v); });
  return abajo.slice(0, -1).concat(arriba.slice(0, -1)).map((v) => ({ lat: Math.round(v.lat * 1e6) / 1e6, lng: Math.round(v.lng * 1e6) / 1e6 }));
}
function zonaDePunto_(punto, zonas) {
  if (!punto || punto.lat === null || punto.lat === undefined) return null;
  for (const z of zonas) {
    if (puntoDentroDePoligono_(punto, z.poligono) || distanciaPuntoAPoligonoMetros_(punto, z.poligono) <= z.margen) return z;
  }
  return null;
}
async function leerZonasGps_() {
  const [rows] = await pool.query('SELECT id, nombre, tipo, poligono, margen_m, origen, actualizado_por FROM gps_zonas ORDER BY nombre');
  return rows.map((r) => ({ id: r.id, nombre: r.nombre, tipo: r.tipo, poligono: parsearPoligono_(r.poligono), margen: r.margen_m, origen: r.origen, actualizadoPor: r.actualizado_por || '' }))
    .filter((z) => z.poligono.length >= 3);
}

async function getGpsZonas(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  const zonas = await leerZonasGps_();
  const [cuadros] = await pool.query('SELECT huerta, poligono FROM huerta_cuadros');
  const porHuerta = {};
  cuadros.forEach((c) => { (porHuerta[c.huerta] = porHuerta[c.huerta] || []).push(...parsearPoligono_(c.poligono)); });
  const tienen = new Set(zonas.map((z) => z.nombre.toUpperCase()));
  const sugeridas = Object.keys(porHuerta).filter((h) => !tienen.has(h.toUpperCase())).map((h) => ({ nombre: h, poligono: envolventeConvexa_(porHuerta[h]) }))
    .filter((z) => z.poligono.length >= 3);
  const [huertas] = await pool.query('SELECT nombre FROM huertas ORDER BY nombre');
  return { success: true, zonas, sugeridas, huertas: huertas.map((x) => x.nombre), horario: await horarioGps_() };
}

async function guardarZonaGps(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  datos = datos || {};
  const nombre = String(datos.nombre || '').trim().slice(0, 150);
  const poligono = (Array.isArray(datos.poligono) ? datos.poligono : []).map((v) => ({ lat: Number(v.lat), lng: Number(v.lng) }))
    .filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng) && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180);
  if (!nombre) return { success: false, error: 'Ponle nombre a la zona.' };
  if (poligono.length < 3) return { success: false, error: 'Marca al menos 3 puntos en el mapa.' };
  const margen = Math.max(0, Math.min(1000, Math.round(Number(datos.margen) || 0)));
  const tipo = ['huerta', 'taller', 'oficina', 'otro'].includes(datos.tipo) ? datos.tipo : 'huerta';
  const origen = datos.origen === 'cuadros' ? 'cuadros' : 'manual';
  const [[dup]] = await pool.query('SELECT id FROM gps_zonas WHERE nombre = ? AND id <> ?', [nombre, Number(datos.id) || 0]);
  if (dup) return { success: false, error: 'Ya hay una zona con ese nombre.' };
  let id = Number(datos.id) || 0;
  if (id) {
    await pool.query('UPDATE gps_zonas SET nombre = ?, tipo = ?, poligono = ?, margen_m = ?, origen = ?, actualizado_por = ? WHERE id = ?', [nombre, tipo, JSON.stringify(poligono), margen, origen, nombreUsuario, id]);
  } else {
    const [r] = await pool.query('INSERT INTO gps_zonas (nombre, tipo, poligono, margen_m, origen, actualizado_por) VALUES (?, ?, ?, ?, ?, ?)', [nombre, tipo, JSON.stringify(poligono), margen, origen, nombreUsuario]);
    id = r.insertId;
  }
  await registrarAuditoria_('gps_zonas', id, 'guardar', nombreUsuario, nombre + ' (' + poligono.length + ' puntos, margen ' + margen + ' m)');
  return { success: true, id };
}

async function eliminarZonaGps(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  const [[z]] = await pool.query('SELECT nombre FROM gps_zonas WHERE id = ?', [Number(id)]);
  if (!z) return { success: false, error: 'No existe esa zona.' };
  await pool.query('DELETE FROM gps_zonas WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('gps_zonas', id, 'eliminar', nombreUsuario, z.nombre);
  return { success: true };
}

async function guardarHorarioGps(code, nombreUsuario, h, tipo) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  h = h || {};
  const ini = minutosDeHora_(h.inicio), fin = minutosDeHora_(h.fin);
  if (ini === null || fin === null || ini >= fin) return { success: false, error: 'El horario no es válido (la hora de inicio debe ser antes que la de fin).' };
  const valor = { inicio: String(h.inicio).slice(0, 5), fin: String(h.fin).slice(0, 5), domingo: !!h.domingo };
  await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [tipo === 'uso' ? 'gps_horario_uso' : 'gps_horario', JSON.stringify(valor)]);
  await registrarAuditoria_('configuracion', tipo === 'uso' ? 'gps_horario_uso' : 'gps_horario', 'editar', nombreUsuario, valor.inicio + ' a ' + valor.fin + (valor.domingo ? ', domingo fuera' : ''));
  return { success: true, horario: valor };
}

// Salidas: con los viajes de cada unidad (orden de hora), una salida empieza
// cuando un viaje arranca dentro de una zona y termina fuera de ella, y
// acaba cuando un viaje termina dentro de una zona (la misma = regreso; otra
// = llegó a otra huerta). El punto de arranque de un viaje es donde terminó
// el anterior (PosiTrace no trae la ubicación inicial).
// Uso fuera de horario (nov-2026, Carlos): CUALQUIER viaje fuera del horario
// normal (salga o no de una huerta), de 0.3 km o más y que no sea "sin
// señal", agrupado por unidad y noche. Lo de la madrugada (antes de la hora
// de inicio) cuenta para la noche anterior. desde/hasta = noches (AAAA-MM-DD).
async function usoFueraDeHorarioGps_(desde, hasta, horario, equipos) {
  horario = horario || await horarioGps_('uso');
  const params = [desde, hasta];
  let extra = '';
  if (equipos) { if (!equipos.length) return []; extra = ' AND v.equipo_gps IN (?)'; params.push(equipos); }
  const [vs] = await pool.query(
    `SELECT v.equipo_gps, e.codigo_unidad, m.unidad, DATE_FORMAT(v.inicio, ${GPS_FMT_}) inicio, DATE_FORMAT(v.fin, ${GPS_FMT_}) fin, v.km, v.llegada, v.lat, v.lng
     FROM gps_viajes v LEFT JOIN gps_equipos e ON e.equipo_gps = v.equipo_gps LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     WHERE v.inicio >= ? AND v.inicio < DATE_ADD(?, INTERVAL 2 DAY) AND v.sospechoso = 0 AND v.km >= 0.3${extra} ORDER BY v.equipo_gps, v.inicio`, params);
  const iniMin = minutosDeHora_(horario.inicio);
  const noche = (t) => (Number(t.slice(11, 13)) * 60 + Number(t.slice(14, 16)) < iniMin ? sumarDias_(t.slice(0, 10), -1) : t.slice(0, 10));
  const grupos = {};
  vs.filter((v) => fueraDeHorario_(v.inicio, horario)).forEach((v) => {
    const n = noche(v.inicio);
    if (n < desde || n > hasta) return;
    const k = v.equipo_gps + '|' + n;
    (grupos[k] = grupos[k] || { equipoGps: v.equipo_gps, codigoUnidad: v.codigo_unidad || '', unidad: v.unidad || '', noche: n, viajes: [] }).viajes.push({
      inicio: v.inicio, fin: v.fin, km: Math.round(Number(v.km) * 10) / 10, llegada: String(v.llegada || '').replace(/^[,\s]+/, ''), lat: v.lat === null ? null : Number(v.lat), lng: v.lng === null ? null : Number(v.lng) });
  });
  return Object.values(grupos).map((g) => Object.assign(g, {
    km: Math.round(g.viajes.reduce((a, v) => a + v.km, 0) * 10) / 10,
    primero: g.viajes[0].inicio, ultimo: g.viajes[g.viajes.length - 1].fin || g.viajes[g.viajes.length - 1].inicio,
  })).sort((a, b) => (a.primero < b.primero ? 1 : -1));
}

// Pestaña "Uso fuera de horario" (con su propio horario).
async function getGpsUsoFuera(code, nombreUsuario, filtros) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  filtros = filtros || {};
  const desde = fechaGpsValida_(filtros.desde) ? filtros.desde : null;
  const hasta = fechaGpsValida_(filtros.hasta) ? filtros.hasta : desde;
  if (!desde) return { success: false, error: 'Elige la fecha.' };
  if ((new Date(hasta) - new Date(desde)) / 86400000 > 31) return { success: false, error: 'Elige un rango de 31 días o menos.' };
  const horario = await horarioGps_('uso');
  return { success: true, horario, usoFuera: await usoFueraDeHorarioGps_(desde, hasta, horario, filtros.equipo ? [String(filtros.equipo)] : null) };
}

async function getGpsSalidas(code, nombreUsuario, filtros) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  return calcularSalidasGps_(filtros);
}
async function calcularSalidasGps_(filtros) {
  filtros = filtros || {};
  const desde = fechaGpsValida_(filtros.desde) ? filtros.desde : null;
  const hasta = fechaGpsValida_(filtros.hasta) ? filtros.hasta : desde;
  if (!desde) return { success: false, error: 'Elige la fecha.' };
  if ((new Date(hasta) - new Date(desde)) / 86400000 > 31) return { success: false, error: 'Elige un rango de 31 días o menos.' };
  const zonas = await leerZonasGps_();
  const horario = await horarioGps_();
  if (!zonas.length) return { success: true, salidas: [], sinZonas: true, horario };
  const cond = ['v.inicio >= DATE_SUB(?, INTERVAL 2 DAY)', 'v.inicio < DATE_ADD(?, INTERVAL 1 DAY)'];
  const params = [desde, hasta];
  if (filtros.equipo) { cond.push('v.equipo_gps = ?'); params.push(String(filtros.equipo)); }
  const [rows] = await pool.query(
    `SELECT v.equipo_gps, e.codigo_unidad, m.unidad, DATE_FORMAT(v.inicio, ${GPS_FMT_}) inicio, DATE_FORMAT(v.fin, ${GPS_FMT_}) fin, v.km, v.llegada, v.lat, v.lng, v.sospechoso
     FROM gps_viajes v LEFT JOIN gps_equipos e ON e.equipo_gps = v.equipo_gps LEFT JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     WHERE ${cond.join(' AND ')} ORDER BY v.equipo_gps, v.inicio`, params);
  const porEquipo = {};
  rows.forEach((r) => { (porEquipo[r.equipo_gps] = porEquipo[r.equipo_gps] || []).push(r); });
  const salidas = [];
  Object.keys(porEquipo).forEach((eq) => {
    const vs = porEquipo[eq];
    let pos = null, abierta = null;
    vs.forEach((v) => {
      const zIni = zonaDePunto_(pos, zonas);
      const fin = v.lat === null ? null : { lat: Number(v.lat), lng: Number(v.lng) };
      const zFin = zonaDePunto_(fin, zonas);
      if (!abierta && zIni && zFin !== zIni && fin) {
        abierta = { equipoGps: eq, codigoUnidad: v.codigo_unidad || '', unidad: v.unidad || '', zona: zIni.nombre, salida: v.inicio, regreso: null, llegoA: '', km: 0, viajes: 0, lugares: [], sinSenal: false };
      }
      if (abierta) {
        if (v.sospechoso) abierta.sinSenal = true; else abierta.km += Number(v.km) || 0;
        abierta.viajes++;
        if (zFin) {
          abierta.regreso = v.fin || v.inicio;
          abierta.llegoA = zFin === null ? '' : zFin.nombre;
          salidas.push(abierta);
          abierta = null;
        } else if (v.llegada && (Number(v.km) || 0) >= 0.3) {
          const l = String(v.llegada).replace(/^[,\s]+/, '');
          if (!abierta.lugares.includes(l)) abierta.lugares.push(l);
        }
      }
      if (fin) pos = fin;
    });
    if (abierta) salidas.push(abierta);
  });
  const lista = salidas.filter((s) => s.salida.slice(0, 10) >= desde && s.salida.slice(0, 10) <= hasta)
    .filter((s) => !filtros.zona || s.zona === filtros.zona)
    .map((s) => {
      const fuera = fueraDeHorario_(s.salida, horario) || fueraDeHorario_(s.regreso, horario) || (s.regreso && s.regreso.slice(0, 10) !== s.salida.slice(0, 10));
      const minutos = s.regreso ? Math.round((new Date(s.regreso.replace(' ', 'T') + 'Z') - new Date(s.salida.replace(' ', 'T') + 'Z')) / 60000) : null;
      return Object.assign(s, { km: Math.round(s.km * 10) / 10, minutosFuera: minutos, fueraDeHorario: !!fuera, regresoMismaZona: !!s.regreso && s.llegoA === s.zona, lugares: s.lugares.slice(0, 6) });
    })
    .sort((a, b) => (a.salida < b.salida ? 1 : -1));
  return { success: true, salidas: lista, horario };
}

// ---------- Avisos por Telegram a los jefes (por unidad) ----------
const GPS_HORA_DIARIO_ = '07:30';   // resumen de las salidas de ayer
const GPS_HORA_FINDE_ = '08:00';    // lunes: resumen del fin de semana
const GPS_HORA_SIN_DATOS_ = '12:00'; // si a esta hora no llegó el informe de ayer, se avisa igual
function ahoraMexico_(d) { return positrace.horaMexico_(d || new Date()); }
function sumarDias_(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const DIAS_GPS_ = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
function diaCorto_(s) { return DIAS_GPS_[new Date(s.slice(0, 10) + 'T12:00:00Z').getUTCDay()] + ' ' + s.slice(8, 10) + '/' + s.slice(5, 7); }
function horasMin_(min) { if (min === null || min === undefined) return ''; const h = Math.floor(min / 60), m = min % 60; return h ? h + ' h ' + String(m).padStart(2, '0') + ' min' : m + ' min'; }
const esc_ = (t) => avisos.escHtml_(t);
function nombreUnidadGps_(s) { return esc_(s.equipoGps) + (s.codigoUnidad ? ' (' + esc_(s.codigoUnidad) + ')' : ''); }

async function leerJefesGps_(soloActivos) {
  const [jefes] = await pool.query('SELECT * FROM gps_jefes' + (soloActivos ? ' WHERE activo = 1 AND chat_id IS NOT NULL' : '') + ' ORDER BY nombre');
  const [uni] = await pool.query('SELECT jefe_id, equipo_gps FROM gps_jefes_unidades');
  return jefes.map((j) => ({
    id: j.id, nombre: j.nombre, chatId: j.chat_id || '', chatNombre: j.chat_nombre || '', activo: !!j.activo,
    avisoFuera: !!j.aviso_fuera, avisoDiario: !!j.aviso_diario, avisoFinde: !!j.aviso_finde,
    unidades: uni.filter((u) => u.jefe_id === j.id).map((u) => u.equipo_gps).sort(),
  }));
}

// Dic-2026 (Carlos): "que los avisos le lleguen al operador y a su jefe directo
// con una leyenda que pongamos nosotros". Operador de la unidad = Maquinaria →
// "Operador asignado"; su jefe directo, Telegram = Catálogo → Operadores.
async function leerOperadoresAvisoGps_() {
  const [ops] = await pool.query('SELECT id, nombre, rango, telegram_chat_id, telegram_chat_nombre, jefe_directo_id FROM operadores ORDER BY nombre');
  const [uni] = await pool.query(`SELECT e.equipo_gps, m.operador_asignado FROM gps_equipos e JOIN maquinaria m ON m.codigo_unidad = e.codigo_unidad
     WHERE m.operador_asignado IS NOT NULL AND m.operador_asignado <> ''`);
  const norm = (t) => String(t || '').trim().toUpperCase();
  const porId = {};
  const lista = ops.map((o) => {
    const x = { id: o.id, nombre: o.nombre, rango: o.rango || '', chatId: o.telegram_chat_id || '', chatNombre: o.telegram_chat_nombre || '', jefeId: o.jefe_directo_id || null,
      unidades: uni.filter((u) => norm(u.operador_asignado) === norm(o.nombre)).map((u) => u.equipo_gps).sort() };
    porId[o.id] = x; return x;
  });
  lista.forEach((o) => { const j = o.jefeId && porId[o.jefeId]; o.jefeNombre = j ? j.nombre : ''; o.jefeChat = !!(j && j.chatId); });
  return lista;
}
const GPS_LEYENDAS_ = { operador: 'gps_leyenda_operador', jefe: 'gps_leyenda_jefe' };
async function leerLeyendasGps_() {
  const [r] = await pool.query('SELECT clave, valor FROM configuracion WHERE clave IN (?, ?)', [GPS_LEYENDAS_.operador, GPS_LEYENDAS_.jefe]);
  const v = (k) => ((r.find((x) => x.clave === k) || {}).valor || '');
  return { operador: v(GPS_LEYENDAS_.operador), jefe: v(GPS_LEYENDAS_.jefe) };
}
// Destinatarios "virtuales" para revisarAvisosGps_: el operador con sus unidades
// y su jefe directo con las unidades de su gente. No se repite una unidad a un
// chat que ya la tiene en la lista de Jefes GPS.
function destinatariosOperadoresGps_(operadores, jefesGps) {
  const yaTiene = (chat, eq) => jefesGps.some((j) => j.chatId === chat && j.unidades.indexOf(eq) !== -1);
  const operadorDe = {};
  operadores.forEach((o) => o.unidades.forEach((u) => { operadorDe[u] = o.nombre; }));
  const out = [];
  const base = { activo: true, avisoFuera: true, avisoDiario: true, avisoFinde: true, operadorDe };
  operadores.filter((o) => o.chatId && o.unidades.length).forEach((o) => {
    const unidades = o.unidades.filter((u) => !yaTiene(o.chatId, u));
    if (unidades.length) out.push(Object.assign({}, base, { id: 'op' + o.id, nombre: o.nombre, chatId: o.chatId, rol: 'operador', unidades }));
  });
  operadores.filter((j) => j.chatId).forEach((j) => {
    const gente = operadores.filter((o) => o.jefeId === j.id && o.id !== j.id);
    const unidades = Array.from(new Set(gente.flatMap((o) => o.unidades))).filter((u) => !yaTiene(j.chatId, u)).sort();
    if (unidades.length) out.push(Object.assign({}, base, { id: 'jd' + j.id, nombre: j.nombre, chatId: j.chatId, rol: 'jefe', unidades }));
  });
  return out;
}
// {nombre} {operador} {unidad} {hora} {km} {viajes} {fecha}
function leyendaGps_(plantilla, vars) {
  const t = String(plantilla || '').trim();
  if (!t) return '';
  return esc_(t).replace(/\{(nombre|operador|unidad|hora|km|viajes|fecha)\}/gi, (m, k) => esc_(vars[k.toLowerCase()] === undefined || vars[k.toLowerCase()] === null ? '' : String(vars[k.toLowerCase()])));
}
function conLeyendaGps_(html, j, leyendas, vars) {
  if (!j.rol) return html;
  const ley = leyendaGps_(leyendas[j.rol], Object.assign({ nombre: j.nombre }, vars));
  if (!ley) return html;
  const i = html.indexOf('\n');
  return i < 0 ? html + '\n\n' + ley : html.slice(0, i) + '\n📝 ' + ley + '\n' + html.slice(i);
}

async function getGpsJefes(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'visualizar');
  return { success: true, jefes: await leerJefesGps_(false), telegram: await avisos.botTelegram_(), horas: { diario: GPS_HORA_DIARIO_, finde: GPS_HORA_FINDE_ },
    operadores: (await leerOperadoresAvisoGps_()).filter((o) => o.chatId || o.jefeId || o.unidades.length), leyendas: await leerLeyendasGps_() };
}
async function guardarLeyendasGps(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  datos = datos || {};
  for (const rol of ['operador', 'jefe']) {
    const t = String(datos[rol] || '').trim().slice(0, 1000);
    if (t) await pool.query('INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [GPS_LEYENDAS_[rol], t]);
    else await pool.query('DELETE FROM configuracion WHERE clave = ?', [GPS_LEYENDAS_[rol]]);
  }
  await registrarAuditoria_('configuracion', 'gps_leyendas', 'editar', nombreUsuario, 'Leyendas de avisos GPS (operador / jefe directo)');
  return { success: true };
}
async function probarAvisoOperadorGps(code, nombreUsuario, id, rol) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  const ops = await leerOperadoresAvisoGps_();
  const o = ops.find((x) => x.id === Number(id));
  if (!o || !o.chatId) return { success: false, error: 'Ese operador no tiene chat de Telegram (Catálogo → Operadores).' };
  rol = rol === 'jefe' ? 'jefe' : 'operador';
  const gente = ops.filter((x) => x.jefeId === o.id);
  const unidad = rol === 'jefe' ? ((gente.find((g) => g.unidades.length) || {}).unidades || [])[0] : o.unidades[0];
  const opNombre = rol === 'jefe' ? ((gente.find((g) => g.unidades.length) || {}).nombre || '') : o.nombre;
  const html = conLeyendaGps_('🔔 <b>Prueba de aviso de GPS</b> (' + (rol === 'jefe' ? 'como jefe directo' : 'como operador') + ')\nAsí te va a llegar el aviso cuando ' + (rol === 'jefe' ? 'una unidad de tu gente' : 'tu unidad') + ' se use fuera de horario.',
    { rol, nombre: o.nombre }, await leerLeyendasGps_(), { operador: opNombre || '(operador)', unidad: unidad || '(unidad)', hora: '22:15', km: 12.5, viajes: 1, fecha: diaCorto_(ahoraMexico_().slice(0, 10)) });
  try { await avisos.enviarTelegram_(o.chatId, html); } catch (err) { return { success: false, error: 'Telegram respondió: ' + err.message }; }
  return { success: true };
}
async function guardarGpsJefe(code, nombreUsuario, datos) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  datos = datos || {};
  const nombre = String(datos.nombre || '').trim().slice(0, 150);
  if (!nombre) return { success: false, error: 'Escribe el nombre del jefe.' };
  const chatId = String(datos.chatId || '').trim();
  if (chatId && !/^-?\d{1,20}$/.test(chatId)) return { success: false, error: 'Chat de Telegram inválido.' };
  const [[dup]] = await pool.query('SELECT id FROM gps_jefes WHERE nombre = ? AND id <> ?', [nombre, Number(datos.id) || 0]);
  if (dup) return { success: false, error: 'Ya hay un jefe con ese nombre.' };
  const valores = [nombre, chatId || null, chatId ? String(datos.chatNombre || '').slice(0, 150) || chatId : null, datos.avisoFuera ? 1 : 0, datos.avisoDiario ? 1 : 0, datos.avisoFinde ? 1 : 0, datos.activo === false ? 0 : 1];
  let id = Number(datos.id) || 0;
  if (id) {
    const [[ya]] = await pool.query('SELECT chat_id FROM gps_jefes WHERE id = ?', [id]);
    if (!ya) return { success: false, error: 'No existe ese jefe.' };
    await pool.query('UPDATE gps_jefes SET nombre = ?, chat_id = ?, chat_nombre = ?, aviso_fuera = ?, aviso_diario = ?, aviso_finde = ?, activo = ? WHERE id = ?', valores.concat([id]));
  } else {
    const [r] = await pool.query('INSERT INTO gps_jefes (nombre, chat_id, chat_nombre, aviso_fuera, aviso_diario, aviso_finde, activo) VALUES (?, ?, ?, ?, ?, ?, ?)', valores);
    id = r.insertId;
  }
  const unidades = Array.from(new Set((Array.isArray(datos.unidades) ? datos.unidades : []).map((u) => String(u).trim()).filter(Boolean)));
  await pool.query('DELETE FROM gps_jefes_unidades WHERE jefe_id = ?', [id]);
  if (unidades.length) await pool.query('INSERT INTO gps_jefes_unidades (jefe_id, equipo_gps) VALUES ?', [unidades.map((u) => [id, u.slice(0, 150)])]);
  await registrarAuditoria_('gps_jefes', id, 'guardar', nombreUsuario, nombre + ': ' + unidades.length + ' unidad(es)' + (chatId ? ', Telegram ' + (datos.chatNombre || chatId) : ', sin Telegram'));
  return { success: true, id };
}
async function eliminarGpsJefe(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  const [[j]] = await pool.query('SELECT nombre FROM gps_jefes WHERE id = ?', [Number(id)]);
  if (!j) return { success: false, error: 'No existe ese jefe.' };
  await pool.query('DELETE FROM gps_jefes_unidades WHERE jefe_id = ?', [Number(id)]);
  await pool.query('DELETE FROM gps_jefes WHERE id = ?', [Number(id)]);
  await registrarAuditoria_('gps_jefes', id, 'eliminar', nombreUsuario, j.nombre);
  return { success: true };
}
async function buscarChatsTelegramGps(code, nombreUsuario) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  return avisos.buscarChatsTelegram_();
}
async function probarGpsJefe(code, nombreUsuario, id) {
  await requierePermisoPanel_(code, nombreUsuario, 'gps', 'capturar');
  const j = (await leerJefesGps_(false)).find((x) => x.id === Number(id));
  if (!j || !j.chatId) return { success: false, error: 'Ese jefe no tiene chat de Telegram.' };
  try {
    await avisos.enviarTelegram_(j.chatId, '🔔 <b>Prueba de avisos de GPS</b>\nHola ' + esc_(j.nombre) + ', aquí te van a llegar los avisos de tus ' + j.unidades.length + ' unidad(es):'
      + (j.avisoFuera ? '\n• Uso de tus unidades fuera de horario (en cuanto llega el informe)' : '') + (j.avisoDiario ? '\n• Resumen diario de salidas (' + GPS_HORA_DIARIO_ + ')' : '') + (j.avisoFinde ? '\n• Resumen del fin de semana (lunes ' + GPS_HORA_FINDE_ + ')' : ''));
  } catch (err) { return { success: false, error: 'Telegram respondió: ' + err.message }; }
  return { success: true };
}

async function yaEnviadoGps_(clave) { const [r] = await pool.query('SELECT 1 FROM gps_avisos_enviados WHERE clave = ?', [clave]); return r.length > 0; }
async function marcarEnviadoGps_(clave) { await pool.query('INSERT IGNORE INTO gps_avisos_enviados (clave) VALUES (?)', [clave.slice(0, 255)]); }
async function enviarUnaVezGps_(clave, chatId, html, res) {
  if (await yaEnviadoGps_(clave)) return;
  try { await avisos.enviarTelegram_(chatId, html); await marcarEnviadoGps_(clave); res.enviados++; }
  catch (err) { res.errores.push(clave + ': ' + err.message); }
}
function lineaSalida_(s, conUnidad) {
  const reg = s.regreso ? s.regreso.slice(11, 16) + (s.regreso.slice(0, 10) !== s.salida.slice(0, 10) ? ' (' + diaCorto_(s.regreso) + ')' : '') + (s.regresoMismaZona ? '' : ' a ' + esc_(s.llegoA)) : 'sin regreso';
  return '• ' + (conUnidad ? '<b>' + nombreUnidadGps_(s) + '</b> ' : '') + esc_(s.zona) + ' ' + s.salida.slice(11, 16) + ' → ' + reg
    + (s.minutosFuera !== null ? ' (' + horasMin_(s.minutosFuera) + ', ' + s.km + ' km)' : ' (' + s.km + ' km)') + (s.fueraDeHorario ? ' 🌙' : '')
    + (s.lugares.length ? '\n   ' + esc_(s.lugares.slice(0, 3).join(' · ')) : '');
}

// Se corre después de leer el correo y cada 15 min. opciones.ahora: Date (pruebas).
async function revisarAvisosGps_(opciones) {
  opciones = opciones || {};
  const res = { enviados: 0, errores: [] };
  const tg = await avisos.botTelegram_();
  if (!tg.tieneToken) return res;
  const jefesGps = await leerJefesGps_(true);
  const jefes = jefesGps.concat(destinatariosOperadoresGps_(await leerOperadoresAvisoGps_(), jefesGps));
  if (!jefes.length) return res;
  const leyendas = await leerLeyendasGps_();
  const ahora = ahoraMexico_(opciones.ahora);
  const hoy = ahora.slice(0, 10), ayer = sumarDias_(hoy, -1), hhmm = ahora.slice(11, 16);
  const deUnidad = (j) => new Set(j.unidades);

  // 1) Uso fuera de horario (nov-2026, Carlos: "cuando se usen las unidades
  // después de una hora indicada, por ejemplo las 8"): CUALQUIER viaje de la
  // unidad fuera del horario normal, salga o no de una huerta. Un aviso por
  // unidad y noche; si llegan más viajes de esa misma noche, otro aviso con
  // la lista completa. Solo viajes de las últimas 36 h y de 0.3 km o más.
  if (jefes.some((j) => j.avisoFuera && j.unidades.length)) {
    const horario = await horarioGps_('uso');
    const limite = new Date(new Date(ahora.replace(' ', 'T') + 'Z').getTime() - 36 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const unidadesFuera = Array.from(new Set(jefes.filter((j) => j.avisoFuera).flatMap((j) => j.unidades)));
    const grupos = (await usoFueraDeHorarioGps_(sumarDias_(limite.slice(0, 10), -1), hoy, horario, unidadesFuera))
      .map((g) => Object.assign(g, { viajes: g.viajes.filter((v) => v.inicio >= limite) })).filter((g) => g.viajes.length);
    for (const g of grupos) {
      const km = Math.round(g.viajes.reduce((a, v) => a + (Number(v.km) || 0), 0) * 10) / 10;
      for (const j of jefes.filter((x) => x.avisoFuera && deUnidad(x).has(g.equipoGps))) {
        const clave = 'uso|' + j.id + '|' + g.equipoGps + '|' + g.noche;
        const [[prev]] = await pool.query('SELECT COUNT(*) n FROM gps_avisos_enviados WHERE clave LIKE ?', [clave.replace(/[\\%_]/g, (c) => '\\' + c) + '|%']);
        const yaAntes = prev.n > 0;
        const html = '🌙 <b>Unidad en uso fuera de horario</b>' + (yaAntes ? ' (siguió en uso)' : '')
          + '\nUnidad: <b>' + nombreUnidadGps_(g) + '</b>\nHorario normal: ' + horario.inicio + ' a ' + horario.fin
          + '\n\n' + g.viajes.map((v) => '• ' + diaCorto_(v.inicio) + ' ' + v.inicio.slice(11, 16) + ' → ' + (v.fin ? v.fin.slice(11, 16) : '?') + ' · ' + (Math.round(Number(v.km) * 10) / 10) + ' km'
            + (v.llegada ? '\n   llegó a ' + esc_(String(v.llegada).replace(/^[,\s]+/, '')) : '')).join('\n')
          + '\n\nTotal: ' + g.viajes.length + ' viaje(s), ' + km + ' km';
        const vars = { operador: (j.operadorDe && j.operadorDe[g.equipoGps]) || '', unidad: g.equipoGps + (g.codigoUnidad ? ' (' + g.codigoUnidad + ')' : ''), hora: g.viajes[0].inicio.slice(11, 16), km, viajes: g.viajes.length, fecha: diaCorto_(g.noche) };
        await enviarUnaVezGps_(clave + '|' + g.viajes.length, j.chatId, conLeyendaGps_(html, j, leyendas, vars), res);
      }
    }
  }

  // 2) Resumen diario de ayer
  const diarios = jefes.filter((j) => j.avisoDiario && j.unidades.length);
  if (diarios.length && hhmm >= GPS_HORA_DIARIO_) {
    const [[datosAyer]] = await pool.query('SELECT COUNT(*) n FROM gps_viajes WHERE inicio >= ? AND inicio < DATE_ADD(?, INTERVAL 1 DAY)', [ayer, ayer]);
    const sinDatos = !datosAyer.n;
    if (!sinDatos || hhmm >= GPS_HORA_SIN_DATOS_) {
      const r = sinDatos ? { salidas: [] } : await calcularSalidasGps_({ desde: ayer, hasta: ayer });
      for (const j of diarios) {
        const clave = 'diario|' + j.id + '|' + ayer;
        if (await yaEnviadoGps_(clave)) continue;
        const mias = (r.salidas || []).filter((s) => deUnidad(j).has(s.equipoGps)).sort((a, b) => (a.equipoGps + a.salida < b.equipoGps + b.salida ? -1 : 1));
        // Al operador solo le llega si su unidad salió (no el "todo bien" diario).
        if (j.rol === 'operador' && (sinDatos || r.sinZonas || !mias.length)) continue;
        let html = '📋 <b>Salidas de ayer ' + diaCorto_(ayer) + '</b> · tus unidades';
        if (sinDatos) html += '\nTodavía no llega el informe de PosiTrace de ayer; en cuanto llegue lo puedes ver en el Panel (GPS → Salidas de huerta).';
        else if (r.sinZonas) html += '\nTodavía no hay límites de huertas en el Panel (GPS → Salidas de huerta → ✏ Límites de huertas).';
        else if (!mias.length) html += '\nNinguna de tus ' + j.unidades.length + ' unidades salió de su huerta. ✅';
        else {
          const fuera = mias.filter((s) => s.fueraDeHorario).length;
          html += '\n' + mias.length + ' salida(s)' + (fuera ? ', <b>' + fuera + ' fuera de horario 🌙</b>' : '') + '\n\n' + mias.map((s) => lineaSalida_(s, true)).join('\n');
        }
        const uni = Array.from(new Set(mias.map((s) => s.equipoGps)));
        const varsD = { operador: Array.from(new Set(uni.map((u) => (j.operadorDe && j.operadorDe[u]) || '').filter(Boolean))).join(', '), unidad: uni.join(', '),
          hora: mias.length ? mias[0].salida.slice(11, 16) : '', km: Math.round(mias.reduce((a, s) => a + (Number(s.km) || 0), 0) * 10) / 10, viajes: mias.length, fecha: diaCorto_(ayer) };
        await enviarUnaVezGps_(clave, j.chatId, conLeyendaGps_(html, j, leyendas, varsD), res);
      }
    }
  }

  // 3) Lunes: resumen del fin de semana
  const findes = jefes.filter((j) => j.avisoFinde && j.unidades.length);
  if (findes.length && new Date(hoy + 'T12:00:00Z').getUTCDay() === 1 && hhmm >= GPS_HORA_FINDE_) {
    const sabado = sumarDias_(hoy, -2);
    const r = await calcularFindeGps_(sabado);
    if (r.success && (r.hayDatos || hhmm >= GPS_HORA_SIN_DATOS_)) {
      for (const j of findes) {
        const mias = r.equipos.filter((x) => deUnidad(j).has(x.equipoGps));
        const movidas = mias.filter((x) => x.viajes).sort((a, b) => b.kmTotal - a.kmTotal);
        const quietas = mias.filter((x) => !x.viajes);
        if (j.rol === 'operador' && (!r.hayDatos || !movidas.length)) continue;
        let html = '🗓 <b>Fin de semana ' + diaCorto_(sabado) + ' – ' + diaCorto_(sumarDias_(sabado, 1)) + '</b> · tus unidades';
        if (!r.hayDatos) html += '\nTodavía no llegan los informes de PosiTrace del fin de semana.';
        else {
          html += '\nSe movieron <b>' + movidas.length + '</b> de ' + j.unidades.length + (movidas.length ? ' · ' + Math.round(movidas.reduce((a, x) => a + x.kmTotal, 0) * 10) / 10 + ' km en total' : ' ✅');
          if (movidas.length) html += '\n\n' + movidas.map((x) => '• <b>' + esc_(x.equipoGps) + '</b>' + (x.codigoUnidad ? ' (' + esc_(x.codigoUnidad) + ')' : '') + ': ' + x.kmTotal + ' km (sáb ' + x.kmSab + ' · dom ' + x.kmDom + '), ' + x.viajes + ' viaje(s)'
            + (x.lugares.length ? '\n   ' + esc_(x.lugares.join(' · ')) : '')).join('\n');
          if (quietas.length) html += '\n\nNo se movieron: ' + quietas.map((x) => esc_(x.equipoGps)).join(', ');
        }
        const varsF = { operador: Array.from(new Set(movidas.map((x) => (j.operadorDe && j.operadorDe[x.equipoGps]) || '').filter(Boolean))).join(', '), unidad: movidas.map((x) => x.equipoGps).join(', '),
          hora: '', km: Math.round(movidas.reduce((a, x) => a + x.kmTotal, 0) * 10) / 10, viajes: movidas.reduce((a, x) => a + (x.viajes || 0), 0), fecha: diaCorto_(sabado) };
        await enviarUnaVezGps_('finde|' + j.id + '|' + sabado, j.chatId, conLeyendaGps_(html, j, leyendas, varsF), res);
      }
    }
  }
  if (res.errores.length) console.error('[gps-avisos] ' + res.errores.join(' | '));
  return res;
}

Object.assign(module.exports, {
  getGpsJefes, guardarGpsJefe, eliminarGpsJefe, buscarChatsTelegramGps, probarGpsJefe, revisarAvisosGps_, guardarLeyendasGps, probarAvisoOperadorGps,
  getGpsUsoFuera, getGpsZonas, guardarZonaGps, eliminarZonaGps, guardarHorarioGps, getGpsSalidas,
  getGpsEstado, revisarCorreoGpsAhora, subirInformeGps, getGpsEquipos, guardarLigaGps, getGpsViajes, getGpsFinDeSemana,
  revisarCorreoGps_: () => positrace.revisarCorreoGps(),
});
