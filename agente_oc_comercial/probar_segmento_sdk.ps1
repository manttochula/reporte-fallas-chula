<#
  Dic-2026: PRUEBA del segmento por medio del SDK de CONTPAQi Comercial (MGWServicios.dll),
  sin abrir la pantalla de Comercial (la PC se puede seguir usando).
  1) Entra con el usuario/clave de Comercial que ya guardó el agente (guardar_clave_contpaqi.bat).
  2) Abre la empresa, busca la OC y muestra el segmento de cada partida.
  3) Pregunta antes de cambiar nada; pone el segmento y lo vuelve a leer para confirmar.
  Todo queda en logs\sdk_prueba_*.log (sin claves). Debe correr en PowerShell de 32 bits (lo hace el .bat).
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
$log = Join-Path $Dir ('logs\sdk_prueba_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.log')
function L([string]$t, [string]$c = 'Gray') { Add-Content -Path $log -Value ((Get-Date -Format 'HH:mm:ss') + '  ' + $t) -Encoding UTF8; Write-Host $t -ForegroundColor $c }
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }

if ([IntPtr]::Size -ne 4) { L 'Esta prueba tiene que correr en PowerShell de 32 bits: ábrela con probar_segmento_sdk.bat.' 'Red'; exit 1 }
$cfgPath = Join-Path $Dir 'agente_oc_config.json'
if (-not (Test-Path $cfgPath)) { L 'Falta agente_oc_config.json: corre instalar_agente_oc.bat.' 'Red'; exit 1 }
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $cfg.contpaqiClaveCifrada) { L 'No hay clave de Comercial guardada: corre guardar_clave_contpaqi.bat.' 'Red'; exit 1 }

# Carpeta de Comercial (donde está MGWServicios.dll)
$sdkDir = $null
foreach ($d in @("${env:ProgramFiles(x86)}\Compac\COMERCIAL", "$env:ProgramFiles\Compac\COMERCIAL")) { if ($d -and (Test-Path -LiteralPath (Join-Path $d 'MGWServicios.dll'))) { $sdkDir = $d; break } }
if (-not $sdkDir) { L 'No encontré MGWServicios.dll en Archivos de programa (x86)\Compac\COMERCIAL.' 'Red'; exit 1 }
L ('SDK: ' + (Join-Path $sdkDir 'MGWServicios.dll') + ' · versión ' + (Get-Item (Join-Path $sdkDir 'MGWServicios.dll')).VersionInfo.FileVersion)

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
  public static string Err(int c) { var s = new StringBuilder(512); fError(c, s, 512); return c + ": " + s.ToString(); }
  public static string Mov(string c) { var s = new StringBuilder(256); int r = fLeeDatoMovimiento(c, s, 256); return r == 0 ? s.ToString() : "(error " + Err(r) + ")"; }
  public static string Doc(string c) { var s = new StringBuilder(256); int r = fLeeDatoDocumento(c, s, 256); return r == 0 ? s.ToString() : "(error " + Err(r) + ")"; }
  public static string Con(string c) { var s = new StringBuilder(256); int r = fLeeDatoConceptoDocto(c, s, 256); return r == 0 ? s.ToString() : ""; }
}
'@

[void][Sdk]::SetDllDirectory($sdkDir)
$prevDir = Get-Location
Set-Location -LiteralPath $sdkDir
# El SDK busca CAC.ini en la carpeta actual del PROCESO (Set-Location no la cambia).
$prevProc = [IO.Directory]::GetCurrentDirectory()
[IO.Directory]::SetCurrentDirectory($sdkDir)
$h = [Sdk]::LoadLibrary((Join-Path $sdkDir 'MGWServicios.dll'))
if ($h -eq [IntPtr]::Zero) { L 'Windows no pudo cargar MGWServicios.dll.' 'Red'; exit 1 }
$faltan = @('fSetNombrePAQ','fInicioSesionSDK','fPosPrimerEmpresa','fAbreEmpresa','fPosPrimerConceptoDocto','fLeeDatoConceptoDocto','fBuscarDocumento','fLeeDatoDocumento','fSetFiltroMovimiento','fPosPrimerMovimiento','fPosSiguienteMovimiento','fPosMovimientoEOF','fLeeDatoMovimiento','fBuscarIdMovimiento','fEditarMovimiento','fSetDatoMovimiento','fGuardaMovimiento') | Where-Object { [Sdk]::GetProcAddress($h, $_) -eq [IntPtr]::Zero }
if ($faltan) { L ('Esta versión del SDK no tiene: ' + ($faltan -join ', ')) 'Red'; exit 1 }
L 'El SDK tiene todas las funciones que se necesitan.' 'Green'

Write-Host ''
Write-Host '=== Prueba: segmento con el SDK (sin abrir la pantalla de Comercial) ===' -ForegroundColor Cyan
Write-Host 'Escoge una OC que ya esté en Comercial. Ten CERRADA esa OC en Comercial. Enter = lo de corchetes.'
$empresa = Pedir 'Empresa (parte del nombre)' 'CHULA BRAND MEXICO'
$concepto = Pedir 'Lista / concepto de la OC' 'ORDEN DE COMPRA VRZ'
$serie = Pedir 'Serie de la OC' 'VER'
$folio = Pedir 'Folio de la OC' ''
if ($folio -notmatch '^\d+$') { L 'El folio debe ser un número.' 'Red'; exit 1 }
$segmento = Pedir 'Segmento' '29'

$abierta = $false; $sesion = $false
try {
  # Según el manual del SDK: primero fInicioSesionSDK y después fSetNombrePAQ.
  # Dic-2026: se puede probar con otro usuario de Comercial (la clave se escribe aquí y no se guarda).
  $usuarioGuardado = $(if ($cfg.contpaqiUsuario) { [string]$cfg.contpaqiUsuario } else { 'SUPERVISOR' })
  $usuario = Pedir ('Usuario de Comercial para el SDK') $usuarioGuardado
  $aMano = $(if ($usuario.ToUpper() -ne $usuarioGuardado.ToUpper()) { 's' } else { Pedir '¿Escribir la clave a mano en vez de la guardada? (s/n)' 'n' })
  if ($aMano -notmatch '^[sS]') { $s = ConvertTo-SecureString ([string]$cfg.contpaqiClaveCifrada) }
  else { $s = Read-Host ('Clave de ' + $usuario + ' en Comercial (no se ve ni se guarda)') -AsSecureString }
  $tieneCq = [Sdk]::GetProcAddress($h, 'fInicioSesionSDKCONTPAQi') -ne [IntPtr]::Zero
  L ('El SDK ' + $(if ($tieneCq) { 'SÍ' } else { 'NO' }) + ' tiene fInicioSesionSDKCONTPAQi')
  $metodo = $(if ($tieneCq) { Pedir 'Forma de entrar: 1 = solo Comercial, 2 = Comercial + usuario de Contabilidad' '2' } else { '1' })
  $clave = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
  [Sdk]::fInicioSesionSDK($usuario, $clave)
  if ($metodo -eq '2') {
    # La empresa está ligada a CONTPAQi Contabilidad: pide SU usuario (puede ser distinto al de Comercial).
    $usuCt = Pedir 'Usuario de CONTABILIDAD' $usuario
    $sCt = Read-Host ('Clave de ' + $usuCt + ' en Contabilidad (no se ve ni se guarda)') -AsSecureString
    $claveCt = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sCt))
    [Sdk]::fInicioSesionSDKCONTPAQi($usuCt, $claveCt); $claveCt = $null
    L ('Usé también fInicioSesionSDKCONTPAQi con el usuario de Contabilidad ' + $usuCt)
  }
  $clave = $null
  $r = [Sdk]::fSetNombrePAQ('CONTPAQ I COMERCIAL')
  if ($r -ne 0) {
    # Dic-2026: diagnóstico de "No existe último usuario" (41719): quién corre y qué guarda Comercial en el registro (sin claves).
    $yo = [Security.Principal.WindowsIdentity]::GetCurrent()
    L ('Windows: ' + $yo.Name + ' · administrador: ' + (New-Object Security.Principal.WindowsPrincipal $yo).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
    foreach ($raiz in @('HKCU:\SOFTWARE\Computación en Acción, SA CV', 'HKCU:\SOFTWARE\WOW6432Node\Computación en Acción, SA CV', 'HKLM:\SOFTWARE\WOW6432Node\Computación en Acción, SA CV', 'HKLM:\SOFTWARE\Computación en Acción, SA CV')) {
      if (-not (Test-Path -LiteralPath $raiz)) { L ('Registro: no existe ' + $raiz); continue }
      Get-ChildItem -LiteralPath $raiz -Recurse -ErrorAction SilentlyContinue | Select-Object -First 80 | ForEach-Object {
        $k = $_; $pp = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
        $vals = @($pp.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { if ($_.Name -match 'clave|pass|contra|pwd|token|key') { $_.Name + '=(oculto)' } else { $_.Name + '=' + ([string]$_.Value).Substring(0, [Math]::Min(80, ([string]$_.Value).Length)) } })
        L ('Registro: ' + ($k.Name -replace '^HKEY_[A-Z_]+\\SOFTWARE\\', '') + ' -> ' + ($vals -join ' | '))
      }
    }
    throw ('No pude entrar al SDK (usuario ' + $usuario + '): ' + [Sdk]::Err($r))
  }
  L ('Entré al SDK con el usuario ' + $usuario) 'Green'
  $sesion = $true

  # Empresa
  $id = 0; $nom = New-Object Text.StringBuilder 256; $dir = New-Object Text.StringBuilder 512; $ruta = $null; $lista = @()
  $r = [Sdk]::fPosPrimerEmpresa([ref]$id, $nom, $dir)
  while ($r -eq 0) {
    $lista += $nom.ToString()
    if (-not $ruta -and $nom.ToString().ToUpper().Contains($empresa.ToUpper())) { $ruta = $dir.ToString(); $nomEmp = $nom.ToString() }
    $nom = New-Object Text.StringBuilder 256; $dir = New-Object Text.StringBuilder 512
    $r = [Sdk]::fPosSiguienteEmpresa([ref]$id, $nom, $dir)
  }
  if (-not $ruta) { throw ('No encontré la empresa "' + $empresa + '". Empresas: ' + ($lista -join ' | ')) }
  $r = [Sdk]::fAbreEmpresa($ruta); if ($r -ne 0) { throw ('No pude abrir la empresa: ' + [Sdk]::Err($r)) }
  $abierta = $true
  L ('Empresa abierta: ' + $nomEmp) 'Green'

  # Código del concepto
  $codConcepto = $null
  $r = [Sdk]::fPosPrimerConceptoDocto()
  for ($i = 0; $r -eq 0 -and $i -lt 2000; $i++) {
    if ([Sdk]::Con('CNOMBRECONCEPTO').Trim().ToUpper() -eq $concepto.ToUpper()) { $codConcepto = [Sdk]::Con('CCODIGOCONCEPTO').Trim(); break }
    $r = [Sdk]::fPosSiguienteConceptoDocto()
  }
  if (-not $codConcepto) { $codConcepto = Pedir ('No encontré el concepto "' + $concepto + '" por nombre. Escribe su CÓDIGO') '' }
  L ('Concepto ' + $concepto + ' = código ' + $codConcepto)

  $r = [Sdk]::fBuscarDocumento($codConcepto, $serie, $folio)
  if ($r -ne 0) { throw ('No encontré la OC ' + $serie + ' ' + $folio + ': ' + [Sdk]::Err($r)) }
  $idDoc = [int]([Sdk]::Doc('CIDDOCUMENTO'))
  L ('OC ' + $serie + ' ' + $folio + ' encontrada (id ' + $idDoc + ', total ' + [Sdk]::Doc('CTOTAL') + ')') 'Green'

  # Partidas
  $movs = @()
  $r = [Sdk]::fSetFiltroMovimiento($idDoc); if ($r -ne 0) { throw ('fSetFiltroMovimiento ' + [Sdk]::Err($r)) }
  $r = [Sdk]::fPosPrimerMovimiento()
  for ($i = 0; $r -eq 0 -and $i -lt 500; $i++) {
    if ([Sdk]::fPosMovimientoEOF() -ne 0) { break }
    $m = @{ id = [Sdk]::Mov('CIDMOVIMIENTO'); doc = [Sdk]::Mov('CIDDOCUMENTO'); prod = [Sdk]::Mov('CIDPRODUCTO'); seg = [Sdk]::Mov('CSCMOVTO'); unid = [Sdk]::Mov('CUNIDADES') }
    if ([string]$m.doc -eq [string]$idDoc) { $movs += $m }
    $r = [Sdk]::fPosSiguienteMovimiento()
  }
  [void][Sdk]::fCancelaFiltroMovimiento()
  if (-not $movs.Count) { throw 'La OC no tiene partidas (o el filtro no las trajo).' }
  foreach ($m in $movs) { L ('  Partida id ' + $m.id + ' · producto id ' + $m.prod + ' · cantidad ' + $m.unid + ' · segmento actual: "' + $m.seg + '"') }

  $ok = Pedir ('¿Pongo el segmento ' + $segmento + ' en estas ' + $movs.Count + ' partidas? (s/n)') 'n'
  if ($ok -notmatch '^[sS]') { L 'No cambié nada.' 'Yellow'; return }
  foreach ($m in $movs) {
    $r = [Sdk]::fBuscarIdMovimiento([int]$m.id); if ($r -ne 0) { L ('  Partida ' + $m.id + ': no la encontré: ' + [Sdk]::Err($r)) 'Red'; continue }
    $r = [Sdk]::fEditarMovimiento(); if ($r -ne 0) { L ('  Partida ' + $m.id + ': no pude editar: ' + [Sdk]::Err($r)) 'Red'; continue }
    $r = [Sdk]::fSetDatoMovimiento('CSCMOVTO', $segmento); if ($r -ne 0) { L ('  Partida ' + $m.id + ': no aceptó el segmento: ' + [Sdk]::Err($r)) 'Red'; continue }
    $r = [Sdk]::fGuardaMovimiento(); if ($r -ne 0) { L ('  Partida ' + $m.id + ': no pude guardar: ' + [Sdk]::Err($r)) 'Red'; continue }
    [void][Sdk]::fBuscarIdMovimiento([int]$m.id)
    L ('  Partida ' + $m.id + ': segmento ahora "' + [Sdk]::Mov('CSCMOVTO') + '"') 'Green'
  }
  L 'Listo. Abre la OC en Comercial y revisa el Segmento de cada partida (ventana Movimiento).' 'Cyan'
} catch {
  L ('ERROR: ' + $_.Exception.Message) 'Red'
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  Set-Location $prevDir
  try { [IO.Directory]::SetCurrentDirectory($prevProc) } catch { }
  L ('Registro: ' + $log)
}
