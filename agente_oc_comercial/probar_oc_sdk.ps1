<#
  Dic-2026: PRUEBA por SDK de Comercial (sin abrir la pantalla), en dos partes:
  1) LEE una OC que ya tenga sus datos puestos (referencia, observaciones, elaboró, forma de pago) y
     muestra todos sus campos, para ver en qué campo guarda Comercial cada dato. No cambia nada.
  2) (si dices que sí) CREA una OC de prueba copiando esa misma OC (proveedor, partidas, precios, IVA,
     segmento y datos) con el siguiente folio, la compara con la original y al final pregunta si la BORRA.
  Todo queda en logs\oc_sdk_prueba_*.log (sin claves). Corre en PowerShell de 32 bits (lo hace el .bat).
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
$log = Join-Path $Dir ('logs\oc_sdk_prueba_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.log')
function L([string]$t, [string]$c = 'Gray') { Add-Content -Path $log -Value ((Get-Date -Format 'HH:mm:ss') + '  ' + $t) -Encoding UTF8; Write-Host $t -ForegroundColor $c }
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }
. (Join-Path $Dir 'sdk_comercial.ps1')
$cfg = Get-Content (Join-Path $Dir 'agente_oc_config.json') -Raw -Encoding UTF8 | ConvertFrom-Json

$CAMPOS_DOC = @('CIDDOCUMENTO','CSERIEDOCUMENTO','CFOLIO','CFECHA','CFECHAVENCIMIENTO','CFECHAENTREGARECEPCION','CIDCLIENTEPROVEEDOR','CRAZONSOCIAL','CRFC','CIDAGENTE','CIDMONEDA','CTIPOCAMBIO',
  'CREFERENCIA','COBSERVACIONES','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CFECHAEXTRA','CIMPORTEEXTRA1','CIMPORTEEXTRA2','CIMPORTEEXTRA3','CIMPORTEEXTRA4',
  'CDESTINATARIO','CNUMEROGUIA','CMENSAJERIA','CCUENTAMENSAJERIA','CNUMEROCAJAS','CPESO','CMETODOPAG','CCONDIPAGO','CLUGAREXPE','CUSUARIO','CUSOCFDI','CFORMAPAGO',
  'CNETO','CIMPUESTO1','CIMPUESTO2','CDESCUENTOMOV','CDESCUENTODOC1','CTOTAL','CPENDIENTE','CTOTALUNIDADES','CAFECTADO','CIMPRESO','CCANCELADO','CDOCTOPENDIENTE')
$CAMPOS_MOV = @('CIDMOVIMIENTO','CNUMEROMOVIMIENTO','CIDPRODUCTO','CIDALMACEN','CUNIDADES','CUNIDADESCAPTURADAS','CIDUNIDAD','CPRECIO','CPRECIOCAPTURADO','CCOSTOCAPTURADO','CNETO',
  'CPORCENTAJEDESCUENTO1','CDESCUENTO1','CPORCENTAJEIMPUESTO1','CIMPUESTO1','CPORCENTAJEIMPUESTO2','CIMPUESTO2','CTOTAL','CSCMOVTO','CREFERENCIA','COBSERVAMOV',
  'CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CFECHAEXTRA','CIMPORTEEXTRA1','CAFECTAEXISTENCIA','CUNIDADESPENDIENTES','CMOVTOOCULTO')
# Textos que se copian a la OC de prueba (si la original los tiene).
$COPIAR_DOC = @('CREFERENCIA','COBSERVACIONES','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CMETODOPAG','CCONDIPAGO','CFECHAVENCIMIENTO','CFECHAENTREGARECEPCION')

function Leer-Doc { $h = [ordered]@{}; foreach ($c in $CAMPOS_DOC) { $v = [Sdk]::Doc($c); $h[$c] = $(if ($null -eq $v) { '(no existe)' } else { $v.Trim() }) }; return $h }
function Leer-Movs([int]$idDoc) {
  $l = @()
  $r = [Sdk]::fSetFiltroMovimiento($idDoc); if ($r -ne 0) { throw ('fSetFiltroMovimiento ' + [Sdk]::Err($r)) }
  try {
    $r = [Sdk]::fPosPrimerMovimiento()
    for ($i = 0; $r -eq 0 -and $i -lt 500; $i++) {
      if ([Sdk]::fPosMovimientoEOF() -ne 0) { break }
      if ([string]([Sdk]::Mov('CIDDOCUMENTO')) -eq [string]$idDoc) { $h = [ordered]@{}; foreach ($c in $CAMPOS_MOV) { $v = [Sdk]::Mov($c); $h[$c] = $(if ($null -eq $v) { '(no existe)' } else { $v.Trim() }) }; $l += $h }
      $r = [Sdk]::fPosSiguienteMovimiento()
    }
  } finally { [void][Sdk]::fCancelaFiltroMovimiento() }
  foreach ($h in $l) {
    $h['codigoProducto'] = $(if ($h.CIDPRODUCTO -match '^\d+$' -and [Sdk]::fBuscaIdProducto([int]$h.CIDPRODUCTO) -eq 0) { ([string]([Sdk]::Prod('CCODIGOPRODUCTO'))).Trim() } else { '?' })
    $h['codigoAlmacen'] = $(if ($h.CIDALMACEN -match '^\d+$' -and [Sdk]::fBuscaIdAlmacen([int]$h.CIDALMACEN) -eq 0) { ([string]([Sdk]::Almacen('CCODIGOALMACEN'))).Trim() } else { '?' })
  }
  return $l
}
function Mostrar([string]$titulo, $h) { L ('--- ' + $titulo + ' ---') 'Cyan'; foreach ($k in $h.Keys) { if ($h[$k] -ne '' -and $h[$k] -ne '0' -and $h[$k] -ne '(no existe)') { L ('  ' + $k + ' = ' + $h[$k]) } }; $no = @($h.Keys | Where-Object { $h[$_] -eq '(no existe)' }); if ($no) { L ('  (no existen: ' + ($no -join ', ') + ')') 'DarkGray' } }

$sesion = $false; $abierta = $false
try {
  $sdk = Cargar-SdkComercial
  L ('SDK ' + $sdk.Version + ' en ' + $sdk.Dir) 'Green'
  if ($cfg.segmentoSdk -and $cfg.sdkUsuario) {
    L ('Uso el usuario guardado con configurar_segmento_sdk.bat (Comercial: ' + $cfg.sdkUsuario + ', Contabilidad: ' + $cfg.sdkContaUsuario + ')')
    Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) ([string]$cfg.sdkContaUsuario) $(if ($cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
  } else {
    $u = Pedir 'Usuario de COMERCIAL' $(if ($cfg.contpaqiUsuario) { [string]$cfg.contpaqiUsuario } else { 'SUPERVISOR' })
    $s1 = Read-Host ('Clave de ' + $u + ' en Comercial (no se ve ni se guarda)') -AsSecureString
    $uc = Pedir 'Usuario de CONTABILIDAD (vacío = te sale la ventana de Contabilidad)' ''
    $s2 = $null; if ($uc) { $s2 = Read-Host ('Clave de ' + $uc + ' en Contabilidad (no se ve ni se guarda)') -AsSecureString }
    Entrar-SdkComercial $u $s1 $uc $s2
  }
  $sesion = $true
  L 'Entré al SDK.' 'Green'

  Write-Host ''
  Write-Host '=== PARTE 1: leer una OC que YA tenga referencia, observaciones, elaboró y forma de pago ===' -ForegroundColor Cyan
  $empresa = Pedir 'Empresa (parte del nombre)' 'CHULA BRAND MEXICO'
  $concepto = Pedir 'Lista / concepto de la OC' 'ORDEN DE COMPRA VRZ'
  $serie = Pedir 'Serie de la OC' 'VER'
  $folio = Pedir 'Folio de la OC (una con datos puestos, p. ej. 100158)' '100158'
  $todas = @(Empresas-SdkComercial)
  # Primero el nombre exacto (hay "it-CHULA BRAND MEXICO" y "pruebaDESARROLLO...").
  $e = @($todas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $empresa.ToUpper() }) + @($todas | Where-Object { $_.Nombre.ToUpper().Contains($empresa.ToUpper()) }) | Select-Object -First 1
  if (-not $e) { throw ('No encontré la empresa ' + $empresa) }
  $r = [Sdk]::fAbreEmpresa($e.Ruta); if ($r -ne 0) { throw ('No pude abrir la empresa: ' + [Sdk]::Err($r)) }
  $abierta = $true
  L ('Empresa abierta: ' + $e.Nombre) 'Green'
  $cod = Codigo-ConceptoSdk $concepto
  if (-not $cod) { throw ('No encontré el concepto ' + $concepto) }
  $r = [Sdk]::fBuscarDocumento($cod, $serie, $folio); if ($r -ne 0) { throw ('No encontré la OC ' + $serie + ' ' + $folio + ': ' + [Sdk]::Err($r)) }
  $docO = Leer-Doc
  $idO = [int]$docO.CIDDOCUMENTO
  if ($docO.CIDDOCUMENTO -notmatch '^\d+$') { throw 'No pude leer el id de la OC (CIDDOCUMENTO).' }
  $prov = ''
  if ($docO.CIDCLIENTEPROVEEDOR -match '^\d+$' -and [Sdk]::fBuscaIdCteProv([int]$docO.CIDCLIENTEPROVEEDOR) -eq 0) { $prov = ([string]([Sdk]::CteProv('CCODIGOCLIENTE'))).Trim() }
  if (-not $prov) { $prov = Pedir 'No pude leer el código del proveedor. Escríbelo (como en Comercial, p. ej. 0350)' '' }
  Mostrar ('OC ' + $serie + ' ' + $folio + ' (proveedor ' + $prov + ')') $docO
  $movsO = @(Leer-Movs $idO)
  $n = 0; foreach ($m in $movsO) { $n++; Mostrar ('Partida ' + $n + ': ' + $m.codigoProducto + ' en ' + $m.codigoAlmacen) $m }
  L 'Revisa arriba en qué campo quedó cada dato (Referencia, Observaciones, Elaboró, Forma de pago, Póliza).' 'Yellow'

  Write-Host ''
  Write-Host '=== PARTE 2: crear una OC de PRUEBA copiando esta (con el siguiente folio) ===' -ForegroundColor Cyan
  $sb = New-Object Text.StringBuilder 32; $sig = [double]0
  $r = [Sdk]::fSiguienteFolio($cod, $sb, [ref]$sig); if ($r -ne 0) { throw ('fSiguienteFolio ' + [Sdk]::Err($r)) }
  $serieN = $(if ($sb.ToString().Trim()) { $sb.ToString().Trim() } else { $serie })
  $ok = Pedir ('¿Creo la OC de prueba ' + $serieN + ' ' + $sig + ' copiando la ' + $serie + ' ' + $folio + '? (s/n)') 'n'
  if ($ok -notmatch '^[sS]') { L 'No creé nada.' 'Yellow'; return }

  $d = New-Object 'Sdk+tDocumento'
  $d.aFolio = $sig; $d.aNumMoneda = 1; $d.aTipoCambio = 1; $d.aSistemaOrigen = 205
  $d.aCodConcepto = $cod; $d.aSerie = $serieN; $d.aFecha = (Get-Date).ToString('MM/dd/yyyy', [Globalization.CultureInfo]::InvariantCulture)
  $d.aCodigoCteProv = $prov; $d.aCodigoAgente = ''; $d.aReferencia = ''; $d.aAfecta = 0
  $idN = 0
  $r = [Sdk]::fAltaDocumento([ref]$idN, [ref]$d); if ($r -ne 0) { throw ('No pude crear la OC: ' + [Sdk]::Err($r)) }
  L ('OC de prueba creada: ' + $serieN + ' ' + $sig + ' (id ' + $idN + ')') 'Green'
  foreach ($m in $movsO) {
    $t = New-Object 'Sdk+tMovimiento'
    $t.aConsecutivo = 0; $t.aUnidades = [double]$m.CUNIDADES; $t.aPrecio = [double]$m.CPRECIO; $t.aCosto = 0
    $t.aCodProdSer = $m.codigoProducto; $t.aCodAlmacen = $m.codigoAlmacen; $t.aReferencia = ''; $t.aCodClasificacion = ''
    $idM = 0
    $r = [Sdk]::fAltaMovimiento($idN, [ref]$idM, [ref]$t)
    if ($r -ne 0) { L ('  Partida ' + $m.codigoProducto + ': no se pudo crear: ' + [Sdk]::Err($r)) 'Red'; continue }
    # Descuento, IVA y segmento como la original.
    $r = [Sdk]::fBuscarIdMovimiento($idM); if ($r -eq 0) { $r = [Sdk]::fEditarMovimiento() }
    if ($r -eq 0) {
      foreach ($c in @('CPORCENTAJEDESCUENTO1','CPORCENTAJEIMPUESTO1','CSCMOVTO')) {
        if ($m[$c] -and $m[$c] -ne '(no existe)') { $r2 = [Sdk]::fSetDatoMovimiento($c, $m[$c]); if ($r2 -ne 0) { L ('  ' + $c + ': ' + [Sdk]::Err($r2)) 'Red' } }
      }
      $r = [Sdk]::fGuardaMovimiento()
    }
    L ('  Partida ' + $m.codigoProducto + ' creada (id ' + $idM + ')' + $(if ($r -ne 0) { ' pero al ajustar IVA/segmento: ' + [Sdk]::Err($r) } else { '' })) $(if ($r -eq 0) { 'Green' } else { 'Red' })
  }
  # Datos del documento como la original.
  $r = [Sdk]::fBuscarIdDocumento($idN); if ($r -eq 0) { $r = [Sdk]::fEditarDocumento() }
  if ($r -eq 0) {
    foreach ($c in $COPIAR_DOC) {
      $v = $docO[$c]; if (-not $v -or $v -eq '(no existe)') { continue }
      $r2 = [Sdk]::fSetDatoDocumento($c, $v); L ('  ' + $c + ' = "' + $v + '"' + $(if ($r2 -ne 0) { ' → ERROR ' + [Sdk]::Err($r2) } else { ' ✓' })) $(if ($r2 -eq 0) { 'Gray' } else { 'Red' })
    }
    $r = [Sdk]::fGuardaDocumento(); if ($r -ne 0) { L ('No pude guardar los datos de la OC: ' + [Sdk]::Err($r)) 'Red' }
  } else { L ('No pude editar la OC para los datos: ' + [Sdk]::Err($r)) 'Red' }

  # Comparación
  [void][Sdk]::fBuscarIdDocumento($idN)
  $docN = Leer-Doc
  $movsN = @(Leer-Movs $idN)
  L '=== Comparación (original → prueba) ===' 'Cyan'
  foreach ($c in @('CFECHA','CFECHAVENCIMIENTO','CFECHAENTREGARECEPCION','CIDCLIENTEPROVEEDOR','CREFERENCIA','COBSERVACIONES','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CMETODOPAG','CNETO','CIMPUESTO1','CTOTAL','CPENDIENTE','CAFECTADO')) {
    $igual = $docO[$c] -eq $docN[$c]; L ('  ' + $c + ': "' + $docO[$c] + '" → "' + $docN[$c] + '"' + $(if ($igual) { '  ✓' } else { '  ≠' })) $(if ($igual) { 'Gray' } else { 'Yellow' })
  }
  for ($i = 0; $i -lt [Math]::Max($movsO.Count, $movsN.Count); $i++) {
    $a = $(if ($i -lt $movsO.Count) { $movsO[$i] } else { @{} }); $b = $(if ($i -lt $movsN.Count) { $movsN[$i] } else { @{} })
    foreach ($c in @('codigoProducto','codigoAlmacen','CUNIDADES','CPRECIO','CNETO','CPORCENTAJEIMPUESTO1','CIMPUESTO1','CTOTAL','CSCMOVTO','CUNIDADESPENDIENTES')) {
      $igual = $a[$c] -eq $b[$c]; L ('  Partida ' + ($i + 1) + ' ' + $c + ': "' + $a[$c] + '" → "' + $b[$c] + '"' + $(if ($igual) { '  ✓' } else { '  ≠' })) $(if ($igual) { 'Gray' } else { 'Yellow' })
    }
  }
  Write-Host ''
  Write-Host ('Abre en Comercial la OC ' + $serieN + ' ' + $sig + ' y compárala con la ' + $serie + ' ' + $folio + ' (pestañas 1, 2, 3 y Usuario). Ciérrala antes de contestar.') -ForegroundColor Yellow
  $b = Pedir ('¿BORRO la OC de prueba ' + $serieN + ' ' + $sig + '? (s/n)') 's'
  if ($b -match '^[sS]') {
    $r = [Sdk]::fBuscarIdDocumento($idN); if ($r -eq 0) { $r = [Sdk]::fBorraDocumento() }
    if ($r -eq 0) { L ('OC de prueba ' + $serieN + ' ' + $sig + ' borrada.') 'Green' } else { L ('No pude borrarla (' + [Sdk]::Err($r) + '): bórrala a mano en Comercial.') 'Red' }
  } else { L ('La OC de prueba ' + $serieN + ' ' + $sig + ' se quedó en Comercial.') 'Yellow' }
} catch {
  L ('ERROR: ' + $_.Exception.Message) 'Red'
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  L ('Registro: ' + $log)
}
