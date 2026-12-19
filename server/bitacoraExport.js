// Dic-2026 (Carlos): bitácoras de Inocuidad en Excel y PDF, con el formato de sus plantillas
// (banda verde con el título, renglón de semana/fechas, subtítulo de la empresa, secciones A, B...).
// El Panel arma el "modelo" (ver inoModeloExport_ en public/Panel.html) y aquí solo se le da formato.
//   modelo = { titulo, datos:[{etiqueta, valor}], subtitulo, secciones:[{titulo, columnas:[{header, key, width, num}],
//              filas:[{...}], total:{...}|null, nota}], firmas:['Elaboró', 'Revisó', ...] }
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

const VERDE = 'FF1F5F3F';
const VERDE_SUAVE = 'FFE6F2EA';
const VERDE_TEXTO = 'FF1F5F3F';
const BORDE = 'FFBFBFBF';

function texto_(v) { return v === null || v === undefined ? '' : String(v); }
function validar_(m) {
  if (!m || !Array.isArray(m.secciones) || !m.secciones.length) throw new Error('No hay datos para la bitácora.');
  return m;
}

async function construirExcelBitacora(modelo) {
  const m = validar_(modelo);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Bitácora', { pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1 } });
  const nCols = Math.max.apply(null, m.secciones.map((s) => s.columnas.length).concat([6]));
  const borde = { top: { style: 'thin', color: { argb: BORDE } }, left: { style: 'thin', color: { argb: BORDE } }, bottom: { style: 'thin', color: { argb: BORDE } }, right: { style: 'thin', color: { argb: BORDE } } };
  const anchos = new Array(nCols).fill(10);
  m.secciones.forEach((s) => s.columnas.forEach((c, i) => { anchos[i] = Math.max(anchos[i], Math.min(45, Number(c.width) || 12)); }));
  anchos.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  let r = 1;
  ws.mergeCells(r, 1, r, nCols);
  const t = ws.getCell(r, 1);
  t.value = texto_(m.titulo); t.font = { bold: true, size: 18, color: { argb: 'FFFFFFFF' } };
  t.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VERDE } }; t.alignment = { vertical: 'middle' };
  ws.getRow(r).height = 32; r++;
  if (Array.isArray(m.datos) && m.datos.length) {
    let c = 1;
    m.datos.forEach((d) => {
      if (c + 1 > nCols) return;
      const e = ws.getCell(r, c); e.value = texto_(d.etiqueta); e.font = { bold: true }; e.alignment = { horizontal: 'right' };
      const v = ws.getCell(r, c + 1); v.value = texto_(d.valor); v.font = { bold: true, color: { argb: VERDE_TEXTO } };
      v.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VERDE_SUAVE } }; v.alignment = { horizontal: 'center' }; v.border = borde;
      c += 2;
    });
    ws.getRow(r).height = 20; r++;
  }
  if (m.subtitulo) {
    ws.mergeCells(r, 1, r, nCols);
    const s = ws.getCell(r, 1); s.value = texto_(m.subtitulo); s.font = { italic: true, color: { argb: 'FF555555' } }; r++;
  }
  m.secciones.forEach((sec) => {
    r++;
    ws.mergeCells(r, 1, r, nCols);
    const st = ws.getCell(r, 1); st.value = texto_(sec.titulo); st.font = { bold: true, size: 12, color: { argb: VERDE_TEXTO } };
    st.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VERDE_SUAVE } }; r++;
    sec.columnas.forEach((c, i) => {
      const h = ws.getCell(r, i + 1); h.value = texto_(c.header); h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VERDE } }; h.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; h.border = borde;
    });
    ws.getRow(r).height = 32; r++;
    const filas = (sec.filas || []).concat(sec.total ? [Object.assign({ __total: true }, sec.total)] : []);
    if (!filas.length) { ws.mergeCells(r, 1, r, sec.columnas.length); ws.getCell(r, 1).value = 'Sin registros en estas fechas.'; ws.getCell(r, 1).font = { italic: true, color: { argb: 'FF777777' } }; r++; }
    filas.forEach((f) => {
      sec.columnas.forEach((c, i) => {
        const cel = ws.getCell(r, i + 1); const v = f[c.key];
        cel.value = c.num && v !== '' && v !== null && v !== undefined && !isNaN(Number(v)) ? Number(v) : texto_(v);
        if (c.num) { cel.numFmt = c.fmt || '#,##0.00'; cel.alignment = { horizontal: 'right', vertical: 'top' }; } else cel.alignment = { wrapText: true, vertical: 'top' };
        cel.border = borde;
        if (f.__total) { cel.font = { bold: true }; cel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VERDE_SUAVE } }; }
      });
      r++;
    });
    if (sec.nota) { ws.mergeCells(r, 1, r, nCols); const n = ws.getCell(r, 1); n.value = texto_(sec.nota); n.font = { bold: true, color: { argb: VERDE_TEXTO }, size: 10 }; r++; }
  });
  if (Array.isArray(m.firmas) && m.firmas.length) {
    r += 3;
    const paso = Math.max(2, Math.floor(nCols / m.firmas.length));
    m.firmas.forEach((f, i) => {
      const c0 = 1 + i * paso, c1 = Math.min(nCols, c0 + paso - 1);
      if (c1 > c0) ws.mergeCells(r, c0, r, c1);
      const cel = ws.getCell(r, c0); cel.value = texto_(f); cel.alignment = { horizontal: 'center' }; cel.font = { bold: true };
      cel.border = { top: { style: 'thin', color: { argb: 'FF333333' } } };
    });
  }
  return wb.xlsx.writeBuffer();
}

function construirPdfBitacora(modelo) {
  const m = validar_(modelo);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 28 });
    const partes = []; doc.on('data', (b) => partes.push(b)); doc.on('end', () => resolve(Buffer.concat(partes))); doc.on('error', reject);
    const X0 = doc.page.margins.left, W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const fondo = (y, h, color) => { doc.save().rect(X0, y, W, h).fill(color).restore(); };
    const saltoSi = (h) => { if (doc.y + h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = doc.page.margins.top; return true; } return false; };
    // Título
    fondo(doc.y, 30, '#1F5F3F');
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#FFFFFF').text(texto_(m.titulo), X0 + 8, doc.y + 8, { width: W - 16 });
    doc.y += 12;
    if (Array.isArray(m.datos) && m.datos.length) {
      const y = doc.y; let x = X0;
      const w = W / m.datos.length;
      m.datos.forEach((d) => {
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#333333').text(texto_(d.etiqueta) + ':', x, y + 4, { width: w * 0.45, align: 'right' });
        doc.save().rect(x + w * 0.47, y, w * 0.5, 18).fill('#E6F2EA').restore();
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#1F5F3F').text(texto_(d.valor), x + w * 0.47, y + 4, { width: w * 0.5, align: 'center' });
        x += w;
      });
      doc.y = y + 24;
    }
    if (m.subtitulo) { doc.font('Helvetica-Oblique').fontSize(9).fillColor('#555555').text(texto_(m.subtitulo), X0, doc.y, { width: W }); doc.moveDown(0.4); }
    m.secciones.forEach((sec) => {
      saltoSi(60);
      fondo(doc.y, 16, '#E6F2EA');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1F5F3F').text(texto_(sec.titulo), X0 + 4, doc.y + 4, { width: W - 8 });
      doc.y += 4;
      const total = sec.columnas.reduce((t, c) => t + (Number(c.width) || 12), 0);
      const ws = sec.columnas.map((c) => (Number(c.width) || 12) / total * W);
      const cabecera = () => {
        doc.font('Helvetica-Bold').fontSize(7.5);
        const h = Math.max(18, Math.max.apply(null, sec.columnas.map((c, i) => doc.heightOfString(texto_(c.header), { width: ws[i] - 6 }))) + 8);
        const y = doc.y; fondo(y, h, '#1F5F3F');
        let x = X0; sec.columnas.forEach((c, i) => { doc.fillColor('#FFFFFF').text(texto_(c.header), x + 3, y + 4, { width: ws[i] - 6, align: 'center' }); x += ws[i]; });
        doc.y = y + h;
      };
      cabecera();
      const filas = (sec.filas || []).concat(sec.total ? [Object.assign({ __total: true }, sec.total)] : []);
      if (!filas.length) { doc.font('Helvetica-Oblique').fontSize(8).fillColor('#777777').text('Sin registros en estas fechas.', X0 + 4, doc.y + 4); doc.moveDown(0.5); }
      filas.forEach((f, n) => {
        doc.font(f.__total ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5);
        const vals = sec.columnas.map((c) => { const v = f[c.key]; return c.num && v !== '' && v !== null && v !== undefined && !isNaN(Number(v)) ? Number(v).toLocaleString('es-MX', { minimumFractionDigits: c.dec === undefined ? 2 : c.dec, maximumFractionDigits: c.dec === undefined ? 2 : c.dec }) : texto_(v); });
        const h = Math.max(14, Math.max.apply(null, vals.map((v, i) => doc.heightOfString(v, { width: ws[i] - 6 }))) + 6);
        if (saltoSi(h)) cabecera();
        const y = doc.y;
        if (f.__total) fondo(y, h, '#E6F2EA'); else if (n % 2) fondo(y, h, '#F6F6F6');
        let x = X0;
        vals.forEach((v, i) => {
          doc.fillColor('#222222').text(v, x + 3, y + 3, { width: ws[i] - 6, align: sec.columnas[i].num ? 'right' : 'left' });
          doc.save().lineWidth(0.4).strokeColor('#BFBFBF').rect(x, y, ws[i], h).stroke().restore();
          x += ws[i];
        });
        doc.y = y + h;
      });
      if (sec.nota) { doc.font('Helvetica-Bold').fontSize(8).fillColor('#1F5F3F').text(texto_(sec.nota), X0, doc.y + 4, { width: W }); }
      doc.moveDown(0.8);
    });
    if (Array.isArray(m.firmas) && m.firmas.length) {
      saltoSi(70);
      const y = doc.y + 40, w = W / m.firmas.length;
      m.firmas.forEach((f, i) => {
        const x = X0 + i * w + 20;
        doc.save().lineWidth(0.8).strokeColor('#333333').moveTo(x, y).lineTo(x + w - 40, y).stroke().restore();
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#333333').text(texto_(f), x, y + 4, { width: w - 40, align: 'center' });
      });
    }
    doc.end();
  });
}

module.exports = { construirExcelBitacora, construirPdfBitacora };
