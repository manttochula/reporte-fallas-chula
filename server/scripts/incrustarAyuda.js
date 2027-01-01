// e392: copia public/ayuda.js dentro de Panel.html e Index.html (entre <!-- AYUDA:INICIO --> y <!-- AYUDA:FIN -->).
// La app del celular trae la página adentro y no puede bajar archivos aparte; así la ayuda funciona sin internet.
// Uso: node server/scripts/incrustarAyuda.js
const fs = require('fs'); const path = require('path');
const pub = path.join(__dirname, '..', '..', 'public');
const fuente = fs.readFileSync(path.join(pub, 'ayuda.js'), 'utf8').replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
if (fuente.indexOf('AYUDA:FIN') !== -1 && /<!-- AYUDA:FIN -->/.test(fuente)) throw new Error('ayuda.js no debe traer las marcas');
for (const [archivo, pagina] of [['Panel.html', 'panel'], ['Index.html', 'app']]) {
  const ruta = path.join(pub, archivo);
  const html = fs.readFileSync(ruta, 'utf8');
  const ini = html.indexOf('<!-- AYUDA:INICIO -->'), fin = html.lastIndexOf('<!-- AYUDA:FIN -->');
  if (ini === -1 || fin === -1 || fin < ini) { console.error('Faltan las marcas AYUDA en ' + archivo); process.exitCode = 1; continue; }
  const bloque = '<!-- AYUDA:INICIO -->\n<script>window.AYUDA_PAGINA = ' + JSON.stringify(pagina) + ';</script>\n<script>\n' + fuente + '\n</script>\n';
  fs.writeFileSync(ruta, html.slice(0, ini) + bloque + html.slice(fin));
  console.log('Ayuda incrustada en ' + archivo);
}
