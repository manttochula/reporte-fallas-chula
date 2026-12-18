<#
  Dic-2026: PRUEBA de conversión por SDK (paso 2), en la empresa real con una OC de prueba.
  1) Crea una OC de PRUEBA copiando una OC existente (siguiente folio).
  2) La "convierte" a COMPRA EN PESOS por SDK como lo hace Comercial (visto el 17-dic con VER 100172 → SB 10543):
     compra con serie/folio/fecha de la factura, CIDDOCUMENTOORIGEN = id de la OC, cada partida con
     CIDMOVTOORIGEN = id de la partida de la OC, y la partida de la OC con 0 pendientes.
  3) Te deja revisarlas en Comercial (Transformaciones, SURTIDO, inventario) y al final pregunta si BORRA las dos.
  Pregunta antes de cada cambio. Todo queda en logs\conversion_sdk_prueba_*.log (sin claves).
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
$log = Join-Path $Dir ('logs\conversion_sdk_prueba_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.log')
function L([string]$t, [string]$c = 'Gray') { Add-Content -Path $log -Value ((Get-Date -Format 'HH:mm:ss') + '  ' + $t) -Encoding UTF8; Write-Host $t -ForegroundColor $c }
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }
# Pregunta s/n: limpia los Enter que se quedaron guardados y no acepta vacío (antes un Enter de más contestaba "n").
function Confirmar-Si([string]$texto) {
  try { $Host.UI.RawUI.FlushInputBuffer() } catch { }
  while ($true) { $r = (Read-Host ($texto + ' (escribe s o n)')).Trim(); if ($r -match '^[sS]') { return $true }; if ($r -match '^[nN]') { return $false } }
}
. (Join-Path $Dir 'sdk_comercial.ps1')
$cfg = Get-Content (Join-Path $Dir 'agente_oc_config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$INV = [Globalization.CultureInfo]::InvariantCulture

function Ids-Movs([int]$idDoc) {
  $ids = @(); $vis = @{}
  $r = [Sdk]::fSetFiltroMovimiento($idDoc); if ($r -ne 0) { throw ('fSetFiltroMovimiento ' + [Sdk]::Err($r)) }
  try {
    $r = [Sdk]::fPosPrimerMovimiento()
    for ($i = 0; $r -eq 0 -and $i -lt 500; $i++) {
      if ([Sdk]::fPosMovimientoEOF() -ne 0) { break }
      $im = [string]([Sdk]::Mov('CIDMOVIMIENTO')); if ($vis.ContainsKey($im)) { break }; $vis[$im] = 1
      if ([string]([Sdk]::Mov('CIDDOCUMENTO')) -eq [string]$idDoc -and $im -match '^\d+$') { $ids += [int]$im }
      $r = [Sdk]::fPosSiguienteMovimiento()
    }
  } finally { [void][Sdk]::fCancelaFiltroMovimiento() }
  return $ids
}
function Mov-Datos([int]$id) {
  if ([Sdk]::fBuscarIdMovimiento($id) -ne 0) { throw ('No encontré la partida ' + $id) }
  $h = [ordered]@{ Id = $id }
  foreach ($c in @('CIDPRODUCTO','CIDALMACEN','CUNIDADES','CPRECIO','CPORCENTAJEIMPUESTO1','CSCMOVTO','CUNIDADESPENDIENTES','CIDMOVTOORIGEN','CNETO','CTOTAL')) { $h[$c] = ([string]([Sdk]::Mov($c))).Trim() }
  $h['codigo'] = $(if ([Sdk]::fBuscaIdProducto([int]$h.CIDPRODUCTO) -eq 0) { ([string]([Sdk]::Prod('CCODIGOPRODUCTO'))).Trim() } else { '?' })
  $h['almacen'] = $(if ([Sdk]::fBuscaIdAlmacen([int]$h.CIDALMACEN) -eq 0) { ([string]([Sdk]::Almacen('CCODIGOALMACEN'))).Trim() } else { '?' })
  return $h
}
function Doc-Datos([int]$id) {
  if ([Sdk]::fBuscarIdDocumento($id) -ne 0) { throw ('No encontré el documento ' + $id) }
  $h = [ordered]@{ Id = $id }
  foreach ($c in @('CSERIEDOCUMENTO','CFOLIO','CFECHA','CFECHAVENCIMIENTO','CFECHAENTREGARECEPCION','CIDCLIENTEPROVEEDOR','CREFERENCIA','COBSERVACIONES','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CIDDOCUMENTOORIGEN','CNETO','CIMPUESTO1','CTOTAL','CPENDIENTE','CUNIDADESPENDIENTES','CAFECTADO')) { $h[$c] = ([string]([Sdk]::Doc($c))).Trim() }
  return $h
}
function Poner-Doc([int]$id, $campos) {
  $r = [Sdk]::fBuscarIdDocumento($id); if ($r -eq 0) { $r = [Sdk]::fEditarDocumento() }
  if ($r -ne 0) { L ('  no pude editar el documento ' + $id + ': ' + [Sdk]::Err($r)) 'Red'; return }
  foreach ($k in $campos.Keys) { $v = [string]$campos[$k]; if (-not $v) { continue }; $r2 = [Sdk]::fSetDatoDocumento($k, $v); L ('  doc ' + $k + ' = "' + $v + '"' + $(if ($r2 -ne 0) { ' → ERROR ' + [Sdk]::Err($r2) } else { ' ✓' })) $(if ($r2 -eq 0) { 'Gray' } else { 'Red' }) }
  $r = [Sdk]::fGuardaDocumento(); if ($r -ne 0) { L ('  no pude guardar el documento: ' + [Sdk]::Err($r)) 'Red' }
}
function Poner-Mov([int]$id, $campos) {
  $r = [Sdk]::fBuscarIdMovimiento($id); if ($r -eq 0) { $r = [Sdk]::fEditarMovimiento() }
  if ($r -ne 0) { L ('  no pude editar la partida ' + $id + ': ' + [Sdk]::Err($r)) 'Red'; return }
  foreach ($k in $campos.Keys) { $v = [string]$campos[$k]; if ($v -eq '') { continue }; $r2 = [Sdk]::fSetDatoMovimiento($k, $v); L ('  partida ' + $id + ' ' + $k + ' = "' + $v + '"' + $(if ($r2 -ne 0) { ' → ERROR ' + [Sdk]::Err($r2) } else { ' ✓' })) $(if ($r2 -eq 0) { 'Gray' } else { 'Red' }) }
  $r = [Sdk]::fGuardaMovimiento(); if ($r -ne 0) { L ('  no pude guardar la partida ' + $id + ': ' + [Sdk]::Err($r)) 'Red' }
}

$sesion = $false; $abierta = $false; $idOcN = 0; $idCo = 0
try {
  $sdk = Cargar-SdkComercial
  L ('SDK ' + $sdk.Version) 'Green'
  if (-not ($cfg.segmentoSdk -and $cfg.sdkUsuario)) { throw 'Primero corre configurar_segmento_sdk.bat en esta PC.' }
  Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) ([string]$cfg.sdkContaUsuario) $(if ($cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
  $sesion = $true
  Write-Host ''
  Write-Host '=== Prueba de conversión por SDK (OC de prueba → COMPRA EN PESOS de prueba) ===' -ForegroundColor Cyan
  $empresa = Pedir 'Empresa' 'CHULA BRAND MEXICO'
  $cOc = Pedir 'Código del concepto de la OC (19 = ORDEN DE COMPRA VRZ)' '19'
  $sOc = Pedir 'Serie de la OC a copiar' 'VER'; $fOc = Pedir 'Folio de la OC a copiar (una OC chica)' '100172'
  $cCo = Pedir 'Código del concepto de la compra (21 = COMPRA EN PESOS)' '21'
  $todas = @(Empresas-SdkComercial)
  $e = @($todas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $empresa.ToUpper() }) + @($todas | Where-Object { $_.Nombre.ToUpper().Contains($empresa.ToUpper()) }) | Select-Object -First 1
  if (-not $e) { throw ('No encontré la empresa ' + $empresa) }
  $r = [Sdk]::fAbreEmpresa($e.Ruta); if ($r -ne 0) { throw ('No pude abrir la empresa: ' + [Sdk]::Err($r)) }
  $abierta = $true
  L ('Empresa: ' + $e.Nombre) 'Green'

  # --- OC original ---
  $r = [Sdk]::fBuscarDocumento($cOc, $sOc, $fOc); if ($r -ne 0) { throw ('No encontré la OC ' + $sOc + ' ' + $fOc + ': ' + [Sdk]::Err($r)) }
  $idO = [int]([Sdk]::Doc('CIDDOCUMENTO'))
  $docO = Doc-Datos $idO
  [void][Sdk]::fBuscaIdCteProv([int]$docO.CIDCLIENTEPROVEEDOR); $prov = ([string]([Sdk]::CteProv('CCODIGOCLIENTE'))).Trim()
  $movsO = @(Ids-Movs $idO | ForEach-Object { Mov-Datos $_ })
  L ('OC ' + $sOc + ' ' + $fOc + ' (id ' + $idO + ', proveedor ' + $prov + '): ' + $movsO.Count + ' partida(s) · ' + (($movsO | ForEach-Object { $_.codigo + ' x' + $_.CUNIDADES + ' $' + $_.CPRECIO }) -join ', ')) 'Green'
  if (-not $movsO.Count) { throw 'La OC no tiene partidas.' }

  # --- 1) OC de prueba ---
  $sb = New-Object Text.StringBuilder 32; $sig = [double]0
  $r = [Sdk]::fSiguienteFolio($cOc, $sb, [ref]$sig); if ($r -ne 0) { throw ('fSiguienteFolio ' + [Sdk]::Err($r)) }
  if (-not (Confirmar-Si ('1) ¿Creo la OC de PRUEBA ' + $sOc + ' ' + $sig + ' copiando la ' + $sOc + ' ' + $fOc + '?'))) { L 'No creé nada.' 'Yellow'; return }
  $d = New-Object 'Sdk+tDocumento'
  $d.aFolio = $sig; $d.aNumMoneda = 1; $d.aTipoCambio = 1; $d.aSistemaOrigen = 205; $d.aCodConcepto = $cOc; $d.aSerie = $sOc
  $d.aFecha = (Get-Date).ToString('MM/dd/yyyy', $INV); $d.aCodigoCteProv = $prov; $d.aCodigoAgente = ''; $d.aReferencia = ''; $d.aAfecta = 0
  $r = [Sdk]::fAltaDocumento([ref]$idOcN, [ref]$d); if ($r -ne 0) { $idOcN = 0; throw ('No pude crear la OC de prueba: ' + [Sdk]::Err($r)) }
  L ('OC de prueba ' + $sOc + ' ' + $sig + ' creada (id ' + $idOcN + ')') 'Green'
  $movsN = @()
  foreach ($m in $movsO) {
    $t = New-Object 'Sdk+tMovimiento'; $t.aUnidades = [double]$m.CUNIDADES; $t.aPrecio = [double]$m.CPRECIO; $t.aCodProdSer = $m.codigo; $t.aCodAlmacen = $m.almacen; $t.aReferencia = ''; $t.aCodClasificacion = ''
    $idM = 0; $r = [Sdk]::fAltaMovimiento($idOcN, [ref]$idM, [ref]$t); if ($r -ne 0) { throw ('Partida de la OC de prueba: ' + [Sdk]::Err($r)) }
    Poner-Mov $idM ([ordered]@{ CPORCENTAJEIMPUESTO1 = $m.CPORCENTAJEIMPUESTO1; CSCMOVTO = $m.CSCMOVTO })
    $movsN += (Mov-Datos $idM)
  }
  Poner-Doc $idOcN ([ordered]@{ CREFERENCIA = $docO.CREFERENCIA; COBSERVACIONES = 'PRUEBA SDK ' + $docO.COBSERVACIONES; CTEXTOEXTRA2 = $docO.CTEXTOEXTRA2; CTEXTOEXTRA3 = $docO.CTEXTOEXTRA3 })
  L ('  Pendientes de la OC de prueba: ' + (($movsN | ForEach-Object { $_.codigo + '=' + $_.CUNIDADESPENDIENTES }) -join ', '))

  # --- 2) Compra (la "conversión") ---
  $serieF = Pedir 'Serie de la FACTURA de prueba (para la compra)' 'ZZPRUEBA'
  $folioF = Pedir 'Folio de la FACTURA de prueba' ([string](Get-Random -Minimum 900000 -Maximum 999999))
  if ([Sdk]::fBuscarDocumento($cCo, $serieF, $folioF) -eq 0) { throw ('Ya existe una compra ' + $serieF + ' ' + $folioF + '; usa otro folio.') }
  if (-not (Confirmar-Si ('2) ¿Creo la COMPRA de prueba ' + $serieF + ' ' + $folioF + ' ligada a la OC de prueba ' + $sOc + ' ' + $sig + '? (mueve inventario hasta que se borre)'))) { L 'No creé la compra.' 'Yellow' }
  else {
    $c = New-Object 'Sdk+tDocumento'
    $c.aFolio = [double]$folioF; $c.aNumMoneda = 1; $c.aTipoCambio = 1; $c.aSistemaOrigen = 205; $c.aCodConcepto = $cCo; $c.aSerie = $serieF
    $c.aFecha = (Get-Date).ToString('MM/dd/yyyy', $INV); $c.aCodigoCteProv = $prov; $c.aCodigoAgente = ''; $c.aReferencia = ''; $c.aAfecta = 0
    $r = [Sdk]::fAltaDocumento([ref]$idCo, [ref]$c); if ($r -ne 0) { $idCo = 0; throw ('No pude crear la compra: ' + [Sdk]::Err($r)) }
    L ('Compra de prueba ' + $serieF + ' ' + $folioF + ' creada (id ' + $idCo + ')') 'Green'
    foreach ($m in $movsN) {
      $t = New-Object 'Sdk+tMovimiento'; $t.aUnidades = [double]$m.CUNIDADES; $t.aPrecio = [double]$m.CPRECIO; $t.aCodProdSer = $m.codigo; $t.aCodAlmacen = $m.almacen; $t.aReferencia = ''; $t.aCodClasificacion = ''
      $idM = 0; $r = [Sdk]::fAltaMovimiento($idCo, [ref]$idM, [ref]$t); if ($r -ne 0) { throw ('Partida de la compra: ' + [Sdk]::Err($r)) }
      Poner-Mov $idM ([ordered]@{ CPORCENTAJEIMPUESTO1 = $m.CPORCENTAJEIMPUESTO1; CSCMOVTO = $m.CSCMOVTO; CIDMOVTOORIGEN = [string]$m.Id })
      # La partida de la OC queda surtida.
      Poner-Mov ([int]$m.Id) ([ordered]@{ CUNIDADESPENDIENTES = '0' })
    }
    Poner-Doc $idCo ([ordered]@{ CIDDOCUMENTOORIGEN = [string]$idOcN; CREFERENCIA = $docO.CREFERENCIA; COBSERVACIONES = 'PRUEBA SDK ' + $docO.COBSERVACIONES; CTEXTOEXTRA1 = 'F-' + $folioF + ' PRUEBA SDK'; CTEXTOEXTRA2 = $docO.CTEXTOEXTRA2; CTEXTOEXTRA3 = $docO.CTEXTOEXTRA3 })

    # --- Resultado ---
    L '=== Cómo quedó (compara con VER 100172 → SB 10543) ===' 'Cyan'
    $dc = Doc-Datos $idCo; foreach ($k in $dc.Keys) { if ($dc[$k] -and $dc[$k] -notmatch '^0(\.0+)?$') { L ('  Compra ' + $k + ' = ' + $dc[$k]) } }
    foreach ($id in (Ids-Movs $idCo)) { $x = Mov-Datos $id; L ('  Compra partida ' + $x.codigo + ': unidades ' + $x.CUNIDADES + ', CIDMOVTOORIGEN ' + $x.CIDMOVTOORIGEN + ', pendientes ' + $x.CUNIDADESPENDIENTES + ', segmento ' + $x.CSCMOVTO + ', total ' + $x.CTOTAL) }
    foreach ($m in $movsN) { $x = Mov-Datos ([int]$m.Id); L ('  OC de prueba partida ' + $x.codigo + ': pendientes ' + $x.CUNIDADESPENDIENTES) $(if ([double]$x.CUNIDADESPENDIENTES -eq 0) { 'Green' } else { 'Yellow' }) }
  }
  Write-Host ''
  Write-Host ('REVISA EN COMERCIAL: la OC ' + $sOc + ' ' + $sig + ' (¿dice SURTIDO? ¿en pestaña 3 "Transformaciones" sale la compra?) y la compra ' + $serieF + ' ' + $folioF + ' (partidas, total, pestañas 3 y Usuario). Ciérralas antes de contestar.') -ForegroundColor Yellow
  if (Confirmar-Si '3) ¿BORRO la compra y la OC de prueba?') {
    foreach ($id in @($idCo, $idOcN)) { if ($id) { $r = [Sdk]::fBuscarIdDocumento($id); if ($r -eq 0) { $r = [Sdk]::fBorraDocumento() }; L ('  Borrar documento ' + $id + ': ' + $(if ($r -eq 0) { 'borrado' } else { 'NO se pudo (' + [Sdk]::Err($r) + '): bórralo a mano en Comercial' })) $(if ($r -eq 0) { 'Green' } else { 'Red' }) } }
  } else { L ('Se quedaron en Comercial: OC ' + $sOc + ' ' + $sig + ' y compra ' + $serieF + ' ' + $folioF + '. Bórralas a mano cuando termines (primero la compra).') 'Yellow' }
} catch {
  L ('ERROR: ' + $_.Exception.Message) 'Red'
  if ($idCo -or $idOcN) { L ('Quedaron documentos de prueba: compra id ' + $idCo + ', OC id ' + $idOcN + '. Revísalos y bórralos en Comercial.') 'Yellow' }
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  L ('Registro: ' + $log)
}
