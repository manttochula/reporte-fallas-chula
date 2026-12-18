<#
  Dic-2026: funciones comunes para usar el SDK de CONTPAQi Comercial (MGWServicios.dll)
  SIN abrir la pantalla de Comercial. Lo usan segmento_sdk.ps1 y configurar_segmento_sdk.ps1.
  Tiene que correr en PowerShell de 32 bits. Probado el 16-dic-2026 en la PC de Carlos (SDK 12.1.0.2):
  - la carpeta actual del PROCESO debe ser la de Comercial (ahí está CAC.ini);
  - primero fInicioSesionSDK (usuario de Comercial) y luego fSetNombrePAQ;
  - la empresa está ligada a Contabilidad: si no se da fInicioSesionSDKCONTPAQi, sale la ventana
    "Ingreso a CONTPAQi Contabilidad" al abrir la empresa;
  - el segmento de cada partida es el campo CSCMOVTO del movimiento.
#>
function Cargar-SdkComercial {
  if ([IntPtr]::Size -ne 4) { throw 'El SDK de Comercial necesita PowerShell de 32 bits.' }
  $dir = $null
  foreach ($d in @("${env:ProgramFiles(x86)}\Compac\COMERCIAL", "$env:ProgramFiles\Compac\COMERCIAL")) { if ($d -and (Test-Path -LiteralPath (Join-Path $d 'MGWServicios.dll'))) { $dir = $d; break } }
  if (-not $dir) { throw 'No encontré MGWServicios.dll (SDK de Comercial) en Archivos de programa (x86)\Compac\COMERCIAL.' }
  if (-not ('Sdk' -as [type])) {
    Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class Sdk {
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] public static extern bool SetDllDirectory(string p);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] public static extern IntPtr LoadLibrary(string p);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] public static extern IntPtr GetProcAddress(IntPtr h, string n);
  const string D = "MGWServicios.dll";
  [DllImport(D)] public static extern int fSetNombrePAQ(string n);
  [DllImport(D)] public static extern void fInicioSesionSDK(string u, string p);
  [DllImport(D)] public static extern void fInicioSesionSDKCONTPAQi(string u, string p);
  [DllImport(D)] public static extern void fTerminaSDK();
  [DllImport(D)] public static extern void fError(int c, StringBuilder m, int l);
  [DllImport(D)] public static extern int fPosPrimerEmpresa(ref int id, StringBuilder nom, StringBuilder dir);
  [DllImport(D)] public static extern int fPosSiguienteEmpresa(ref int id, StringBuilder nom, StringBuilder dir);
  [DllImport(D)] public static extern int fAbreEmpresa(string dir);
  [DllImport(D)] public static extern void fCierraEmpresa();
  [DllImport(D)] public static extern int fPosPrimerConceptoDocto();
  [DllImport(D)] public static extern int fPosSiguienteConceptoDocto();
  [DllImport(D)] public static extern int fLeeDatoConceptoDocto(string c, StringBuilder v, int l);
  [DllImport(D)] public static extern int fBuscaIdConceptoDocto(int id);
  [DllImport(D)] public static extern int fBuscaConceptoDocto(string codigo);
  [DllImport(D)] public static extern int fBuscarDocumento(string concepto, string serie, string folio);
  [DllImport(D)] public static extern int fLeeDatoDocumento(string c, StringBuilder v, int l);
  [DllImport(D)] public static extern int fSetFiltroMovimiento(int idDocto);
  [DllImport(D)] public static extern int fCancelaFiltroMovimiento();
  [DllImport(D)] public static extern int fPosPrimerMovimiento();
  [DllImport(D)] public static extern int fPosSiguienteMovimiento();
  [DllImport(D)] public static extern int fPosMovimientoEOF();
  [DllImport(D)] public static extern int fLeeDatoMovimiento(string c, StringBuilder v, int l);
  [DllImport(D)] public static extern int fBuscarIdMovimiento(int id);
  [DllImport(D)] public static extern int fEditarMovimiento();
  [DllImport(D)] public static extern int fSetDatoMovimiento(string c, string v);
  [DllImport(D)] public static extern int fGuardaMovimiento();
  [DllImport(D)] public static extern int fBuscaIdProducto(int id);
  [DllImport(D)] public static extern int fLeeDatoProducto(string c, StringBuilder v, int l);
  // Crear documentos y partidas (dic-2026, prueba de crear la OC por SDK).
  [DllImport(D)] public static extern int fBuscarIdDocumento(int id);
  [DllImport(D)] public static extern int fEditarDocumento();
  [DllImport(D)] public static extern int fSetDatoDocumento(string c, string v);
  [DllImport(D)] public static extern int fGuardaDocumento();
  [DllImport(D)] public static extern int fBorraDocumento();
  [DllImport(D)] public static extern int fSiguienteFolio(string concepto, StringBuilder serie, ref double folio);
  [DllImport(D)] public static extern int fAltaDocumento(ref int idDoc, ref tDocumento d);
  [DllImport(D)] public static extern int fAltaMovimiento(int idDoc, ref int idMov, ref tMovimiento m);
  [DllImport(D)] public static extern int fBuscaIdCteProv(int id);
  [DllImport(D)] public static extern int fLeeDatoCteProv(string c, StringBuilder v, int l);
  [DllImport(D)] public static extern int fBuscaIdAlmacen(int id);
  [DllImport(D)] public static extern int fLeeDatoAlmacen(string c, StringBuilder v, int l);
  public static string CteProv(string c) { var s = new StringBuilder(B); int r = fLeeDatoCteProv(c, s, B); return r == 0 ? s.ToString() : null; }
  public static string Almacen(string c) { var s = new StringBuilder(B); int r = fLeeDatoAlmacen(c, s, B); return r == 0 ? s.ToString() : null; }
  [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Ansi)]
  public struct tDocumento {
    public double aFolio; public int aNumMoneda; public double aTipoCambio; public double aImporte;
    public double aDescuentoDoc1; public double aDescuentoDoc2; public int aSistemaOrigen;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodConcepto;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 12)] public string aSerie;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 24)] public string aFecha;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodigoCteProv;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodigoAgente;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string aReferencia;
    public int aAfecta; public double aGasto1; public double aGasto2; public double aGasto3;
  }
  [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Ansi)]
  public struct tMovimiento {
    public int aConsecutivo; public double aUnidades; public double aPrecio; public double aCosto;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodProdSer;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodAlmacen;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string aReferencia;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 31)] public string aCodClasificacion;
  }
  // Dic-2026: buffers grandes. Con 256, un campo largo (memo) desbordaba la memoria (AccessViolation
  // al cerrar la empresa y lecturas cruzadas entre documentos en leer_conversion_sdk).
  const int B = 16384;
  public static string Err(int c) { var s = new StringBuilder(512); fError(c, s, 512); return c + ": " + s.ToString(); }
  public static string Mov(string c) { var s = new StringBuilder(B); int r = fLeeDatoMovimiento(c, s, B); return r == 0 ? s.ToString() : null; }
  public static string Doc(string c) { var s = new StringBuilder(B); int r = fLeeDatoDocumento(c, s, B); return r == 0 ? s.ToString() : null; }
  public static string Con(string c) { var s = new StringBuilder(B); int r = fLeeDatoConceptoDocto(c, s, B); return r == 0 ? s.ToString() : ""; }
  public static string Prod(string c) { var s = new StringBuilder(B); int r = fLeeDatoProducto(c, s, B); return r == 0 ? s.ToString() : null; }
}
'@
  }
  [void][Sdk]::SetDllDirectory($dir)
  [IO.Directory]::SetCurrentDirectory($dir)
  $h = [Sdk]::LoadLibrary((Join-Path $dir 'MGWServicios.dll'))
  if ($h -eq [IntPtr]::Zero) { throw 'Windows no pudo cargar MGWServicios.dll.' }
  $faltan = @('fSetNombrePAQ','fInicioSesionSDK','fInicioSesionSDKCONTPAQi','fPosPrimerEmpresa','fAbreEmpresa','fPosPrimerConceptoDocto','fLeeDatoConceptoDocto','fBuscarDocumento','fLeeDatoDocumento','fSetFiltroMovimiento','fPosPrimerMovimiento','fPosSiguienteMovimiento','fPosMovimientoEOF','fLeeDatoMovimiento','fBuscarIdMovimiento','fEditarMovimiento','fSetDatoMovimiento','fGuardaMovimiento','fBuscaIdProducto','fLeeDatoProducto') | Where-Object { [Sdk]::GetProcAddress($h, $_) -eq [IntPtr]::Zero }
  if ($faltan) { throw ('Esta versión del SDK no tiene: ' + ($faltan -join ', ')) }
  return [pscustomobject]@{ Dir = $dir; Version = (Get-Item (Join-Path $dir 'MGWServicios.dll')).VersionInfo.FileVersion }
}

function Texto-Seguro($sec) { return [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)) }

# Entra con el usuario de Comercial y, si se da, el de Contabilidad (sin ventana).
function Entrar-SdkComercial([string]$usu, $secClave, [string]$usuCt, $secClaveCt) {
  [Sdk]::fInicioSesionSDK($usu, (Texto-Seguro $secClave))
  if ($usuCt) { [Sdk]::fInicioSesionSDKCONTPAQi($usuCt, (Texto-Seguro $secClaveCt)) }
  $r = [Sdk]::fSetNombrePAQ('CONTPAQ I COMERCIAL')
  if ($r -ne 0) { throw ('No pude entrar al SDK con el usuario ' + $usu + ' (' + [Sdk]::Err($r) + '). Revisa el usuario y la clave con configurar_segmento_sdk.bat.') }
}

function Reiniciar-ConceptosSdk { $script:ConceptosSdk = $null }
function Empresas-SdkComercial {
  $id = 0; $l = @()
  $nom = New-Object Text.StringBuilder 256; $dir = New-Object Text.StringBuilder 512
  $r = [Sdk]::fPosPrimerEmpresa([ref]$id, $nom, $dir)
  for ($i = 0; $r -eq 0 -and $i -lt 200; $i++) {
    $l += [pscustomobject]@{ Nombre = $nom.ToString(); Ruta = $dir.ToString() }
    $nom = New-Object Text.StringBuilder 256; $dir = New-Object Text.StringBuilder 512
    $r = [Sdk]::fPosSiguienteEmpresa([ref]$id, $nom, $dir)
  }
  return $l
}

# Dic-2026: fPosSiguienteConceptoDocto no avanza en esta versión del SDK (se quedaba en el mismo
# concepto), así que se recorren los conceptos por id (fBuscaIdConceptoDocto 1..600).
$script:ConceptosSdk = $null
function Conceptos-Sdk {
  if ($script:ConceptosSdk) { return $script:ConceptosSdk }
  $l = @(); $vacios = 0
  for ($id = 1; $id -le 600 -and $vacios -lt 80; $id++) {
    if ([Sdk]::fBuscaIdConceptoDocto($id) -ne 0) { $vacios++; continue }
    $vacios = 0
    $l += [pscustomobject]@{ Id = $id; Codigo = [Sdk]::Con('CCODIGOCONCEPTO').Trim(); Nombre = [Sdk]::Con('CNOMBRECONCEPTO').Trim() }
  }
  $script:ConceptosSdk = $l
  return $l
}
# Dic-2026: nombre "normal" de un concepto para compararlo: sin acentos, sin espacios dobles y sin la S
# final de cada palabra (en GOLFO es "GASTO EN PESOS" y en MEXICO "GASTOS EN PESOS").
function Normal-ConceptoSdk([string]$t) {
  $n = (($t.Normalize([Text.NormalizationForm]::FormD) -replace '\p{Mn}', '').ToUpper() -replace '[^A-Z0-9 ]', ' ').Trim()
  return ((($n -split '\s+') | Where-Object { $_ } | ForEach-Object { $_ -replace 'S$', '' }) -join ' ')
}
# Mapa de conceptos por empresa que guarda listar_conceptos_sdk.bat en la config:
#   conceptosSdk = { "CHULA BRAND MEXICO": { "19": "ORDEN DE COMPRA VRZ", "21": "COMPRA EN PESOS", ... } }
$script:MapaConceptosSdk = $null
function Cargar-MapaConceptosSdk($cfg) { $script:MapaConceptosSdk = $(if ($cfg -and $cfg.conceptosSdk) { $cfg.conceptosSdk } else { $null }) }
function Codigo-ConceptoMapaSdk([string]$nombre, [string]$empresa) {
  if (-not $script:MapaConceptosSdk -or -not $empresa) { return $null }
  $emp = Normal-ConceptoSdk (($empresa -split ',')[0])
  $buscado = Normal-ConceptoSdk $nombre
  foreach ($pe in $script:MapaConceptosSdk.PSObject.Properties) {
    if ((Normal-ConceptoSdk $pe.Name) -ne $emp) { continue }
    foreach ($pc in $pe.Value.PSObject.Properties) { if ((Normal-ConceptoSdk ([string]$pc.Value)) -eq $buscado) { return [string]$pc.Name } }
  }
  return $null
}
function Codigo-ConceptoSdk([string]$nombre, [string]$empresa = '') {
  # 1) El mapa de la config (listar_conceptos_sdk.bat).
  $m = Codigo-ConceptoMapaSdk $nombre $empresa
  if ($m) { return $m }
  # 2) Método probado en producción (fPosPrimer/fPosSiguienteConceptoDocto). En el SDK 12.1 el cursor no
  #    avanza y solo encuentra el concepto donde se queda; si no lo encuentra, el agente usa la pantalla/Excel.
  #    (NO recorrer por id en el mismo proceso: el 17-dic eso dañó la memoria del SDK.)
  $n = Normal-ConceptoSdk $nombre; $visto = @{}
  $r = [Sdk]::fPosPrimerConceptoDocto()
  for ($i = 0; $r -eq 0 -and $i -lt 3000; $i++) {
    $cod = [Sdk]::Con('CCODIGOCONCEPTO').Trim()
    if ($visto.ContainsKey($cod)) { break }
    $visto[$cod] = 1
    if ((Normal-ConceptoSdk ([Sdk]::Con('CNOMBRECONCEPTO'))) -eq $n) { return $cod }
    $r = [Sdk]::fPosSiguienteConceptoDocto()
  }
  return $null
}
# Partidas de un documento: id del movimiento, código del producto y segmento actual.
function Partidas-Sdk([int]$idDoc) {
  $movs = @()
  $r = [Sdk]::fSetFiltroMovimiento($idDoc); if ($r -ne 0) { throw ('No pude leer las partidas: ' + [Sdk]::Err($r)) }
  try {
    $r = [Sdk]::fPosPrimerMovimiento(); $vistos = @{}
    for ($i = 0; $r -eq 0 -and $i -lt 500; $i++) {
      if ([Sdk]::fPosMovimientoEOF() -ne 0) { break }
      $idm = [string]([Sdk]::Mov('CIDMOVIMIENTO'))
      if ($vistos.ContainsKey($idm)) { break }   # el cursor ya no avanza
      $vistos[$idm] = 1
      if ([string]([Sdk]::Mov('CIDDOCUMENTO')) -eq [string]$idDoc) {
        $movs += [pscustomobject]@{ Id = [int]$idm; IdProducto = [int]([Sdk]::Mov('CIDPRODUCTO')); Segmento = ([string]([Sdk]::Mov('CSCMOVTO'))).Trim(); Codigo = '' }
      }
      $r = [Sdk]::fPosSiguienteMovimiento()
    }
  } finally { [void][Sdk]::fCancelaFiltroMovimiento() }
  foreach ($m in $movs) { if ([Sdk]::fBuscaIdProducto($m.IdProducto) -eq 0) { $m.Codigo = ([string]([Sdk]::Prod('CCODIGOPRODUCTO'))).Trim().ToUpper() } }
  return $movs
}

function Poner-SegmentoMovSdk([int]$idMov, [string]$seg) {
  $r = [Sdk]::fBuscarIdMovimiento($idMov); if ($r -ne 0) { throw ('no encontré la partida: ' + [Sdk]::Err($r)) }
  $r = [Sdk]::fEditarMovimiento(); if ($r -ne 0) { throw ('no pude editar la partida: ' + [Sdk]::Err($r)) }
  $r = [Sdk]::fSetDatoMovimiento('CSCMOVTO', $seg); if ($r -ne 0) { throw ('no aceptó el segmento: ' + [Sdk]::Err($r)) }
  $r = [Sdk]::fGuardaMovimiento(); if ($r -ne 0) { throw ('no pude guardar la partida: ' + [Sdk]::Err($r)) }
  [void][Sdk]::fBuscarIdMovimiento($idMov)
  $ahora = ([string]([Sdk]::Mov('CSCMOVTO'))).Trim()
  if ($ahora -ne $seg) { throw ('la guardé pero dice "' + $ahora + '"') }
}
