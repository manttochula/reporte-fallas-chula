// Dic-2026 (Carlos: "no tengo buen internet"): la estructura de la base (db/schema.sql)
// se aplica SOLA al arrancar el servidor en Render, que sí llega a Aiven. Así ya no hace
// falta correr actualizar_estructura_nube.bat desde la computadora.
//  - Solo en la nube (DB_SSL / DB_SSL_CA puestos) o con AUTO_SCHEMA=true; AUTO_SCHEMA=false lo apaga.
//  - Solo cuando schema.sql cambió (se guarda su huella en configuracion.schema_hash).
//  - schema.sql se puede correr varias veces (cada cambio revisa si ya está). Si falla,
//    se anota en configuracion.schema_error y el servidor sigue funcionando.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

function debeCorrer_() {
  const v = String(process.env.AUTO_SCHEMA || '').toLowerCase();
  if (v === 'false' || v === '0') return false;
  if (v === 'true' || v === '1') return true;
  return !!(process.env.DB_SSL_CA || String(process.env.DB_SSL || '').toLowerCase() === 'true');
}

function sqlDelSchema_() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  // Igual que actualizar-estructura-nube.js: la base es la de DB_NAME (en Aiven, defaultdb).
  return sql.replace(/CREATE DATABASE IF NOT EXISTS reporte_fallas[\s\S]*?;/i, '').replace(/USE reporte_fallas;/i, '');
}

async function aplicarSchemaAlIniciar(opciones) {
  opciones = opciones || {};
  if (!opciones.forzar && !debeCorrer_()) return { corrio: false, motivo: 'apagado' };
  const sql = sqlDelSchema_();
  const huella = crypto.createHash('sha256').update(sql).digest('hex');
  let ssl;
  if (process.env.DB_SSL_CA) ssl = { ca: process.env.DB_SSL_CA, rejectUnauthorized: true };
  else if (String(process.env.DB_SSL || '').toLowerCase() === 'true') ssl = { rejectUnauthorized: false };
  const con = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'reporte_fallas', multipleStatements: true, ...(ssl ? { ssl } : {}),
  });
  try {
    let anterior = null;
    try { const [r] = await con.query("SELECT valor FROM configuracion WHERE clave = 'schema_hash'"); anterior = r.length ? r[0].valor : null; } catch (e) { /* tabla aún no existe */ }
    if (anterior === huella && !opciones.forzar) return { corrio: false, motivo: 'sin cambios' };
    const t0 = Date.now();
    try {
      await con.query(sql);
    } catch (err) {
      const msg = (new Date().toISOString()) + ' ' + ((err && err.message) || String(err));
      try { await con.query("INSERT INTO configuracion (clave, valor) VALUES ('schema_error', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [msg.slice(0, 2000)]); } catch (e) { /* nada */ }
      throw err;
    }
    await con.query("INSERT INTO configuracion (clave, valor) VALUES ('schema_hash', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [huella]);
    await con.query("DELETE FROM configuracion WHERE clave = 'schema_error'");
    return { corrio: true, ms: Date.now() - t0 };
  } finally {
    await con.end();
  }
}

module.exports = { aplicarSchemaAlIniciar, debeCorrer_ };
