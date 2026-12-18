<#
  Dic-2026: PRUEBA de SOLO LECTURA (no cambia nada en Comercial).
  Lee una OC ya convertida y el documento al que se convirtió (p. ej. VER 100172 → COMPRA EN PESOS SB 10543)
  y muestra todos sus campos y los de sus partidas, para ver cómo liga Comercial la conversión
  (documento/movimiento origen, pendientes, surtido) antes de hacer la conversión por SDK.
  Todo queda en logs\conversion_sdk_lectura_*.log. Corre en PowerShell de 32 bits (lo hace el .bat).
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
$log = Join-Path $Dir ('logs\conversion_sdk_lectura_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.log')
function L([string]$t, [string]$c = 'Gray') { Add-Content -Path $log -Value $t -Encoding UTF8; Write-Host $t -ForegroundColor $c }
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }
. (Join-Path $Dir 'sdk_comercial.ps1')
$cfg = Get-Content (Join-Path $Dir 'agente_oc_config.json') -Raw -Encoding UTF8 | ConvertFrom-Json

$CAMPOS_DOC = @('CIDDOCUMENTO','CIDDOCUMENTODE','CIDCONCEPTODOCUMENTO','CSERIEDOCUMENTO','CFOLIO','CFECHA','CFECHAVENCIMIENTO','CFECHAENTREGARECEPCION','CFECHAPRONTOPAGO','CFECHAULTIMOINTERES',
  'CIDCLIENTEPROVEEDOR','CRAZONSOCIAL','CRFC','CIDAGENTE','CIDMONEDA','CTIPOCAMBIO','CREFERENCIA','COBSERVACIONES','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CFECHAEXTRA',
  'CIMPORTEEXTRA1','CIMPORTEEXTRA2','CIMPORTEEXTRA3','CIMPORTEEXTRA4','CNATURALEZA','CIDDOCUMENTOORIGEN','CPLANTILLA','CUSACLIENTE','CUSAPROVEEDOR',
  'CAFECTADO','CIMPRESO','CCANCELADO','CDEVUELTO','CIDPREPOLIZA','CIDPREPOLIZACANCELACION','CESTADOCONTABLE','CNETO','CIMPUESTO1','CIMPUESTO2','CIMPUESTO3','CRETENCION1','CRETENCION2',
  'CDESCUENTOMOV','CDESCUENTODOC1','CDESCUENTODOC2','CGASTO1','CGASTO2','CGASTO3','CTOTAL','CPENDIENTE','CTOTALUNIDADES','CUNIDADESPENDIENTES','CDESCUENTOPRONTOPAGO','CPORCENTAJEIMPUESTO1',
  'CPORCENTAJEINTERES','CDESTINATARIO','CNUMEROGUIA','CMENSAJERIA','CCUENTAMENSAJERIA','CNUMEROCAJAS','CPESO','CUSUARIO','CIDPROYECTO','CIDCUENTA','CIDCOPIADE','CMETODOPAG','CCONDIPAGO','CLUGAREXPE','CSISTORIG')
$CAMPOS_MOV = @('CIDMOVIMIENTO','CIDDOCUMENTO','CNUMEROMOVIMIENTO','CIDDOCUMENTODE','CIDPRODUCTO','CIDALMACEN','CUNIDADES','CUNIDADESNC','CUNIDADESCAPTURADAS','CIDUNIDAD','CIDUNIDADNC',
  'CPRECIO','CPRECIOCAPTURADO','CCOSTOCAPTURADO','CCOSTOESPECIFICO','CNETO','CIMPUESTO1','CPORCENTAJEIMPUESTO1','CIMPUESTO2','CRETENCION1','CRETENCION2','CDESCUENTO1','CPORCENTAJEDESCUENTO1','CTOTAL',
  'CREFERENCIA','COBSERVAMOV','CAFECTAEXISTENCIA','CAFECTADOSALDOS','CAFECTADOINVENTARIO','CFECHA','CMOVTOOCULTO','CIDMOVTOOWNER','CIDMOVTOORIGEN','CIDMOVTODESTINO','CUNIDADESPENDIENTES','CUNIDADESNCPENDIENTES',
  'CUNIDADESORIGEN','CUNIDADESNCORIGEN','CTIPOTRASPASO','CIDVALORCLASIFICACION','CTEXTOEXTRA1','CTEXTOEXTRA2','CTEXTOEXTRA3','CFECHAEXTRA','CIMPORTEEXTRA1','CIMPORTEEXTRA2','CIMPORTEEXTRA3','CIMPORTEEXTRA4',
  'CGTOMOVTO','CSCMOVTO','CCOMVENTA','CNUMEROCONSOLIDACIONES','COBJIMPU01')

function Leer-Doc { $h = [ordered]@{}; foreach ($c in $CAMPOS_DOC) { $v = [Sdk]::Doc($c); $h[$c] = $(if ($null -eq $v) { '(no existe)' } else { $v.Trim() }) }; return $h }
function Leer-Movs([int]$idDoc) {
  $l = @()
  $r = [Sdk]::fSetFiltroMovimiento($idDoc); if ($r -ne 0) { throw ('fSetFiltroMovimiento ' + [Sdk]::Err($r)) }
  try {
    # Primero solo los ids (como en la prueba que sí funcionó); los campos se leen después, uno por uno.
    $ids = @()
    $r = [Sdk]::fPosPrimerMovimiento()
    L ('  (partidas del documento ' + $idDoc + ': primer movimiento → ' + $r + ', fin → ' + [Sdk]::fPosMovimientoEOF() + ')') 'DarkGray'
    $vis = @{}
    for ($i = 0; $r -eq 0 -and $i -lt 500; $i++) {
      if ([Sdk]::fPosMovimientoEOF() -ne 0) { break }
      $dd = [string]([Sdk]::Mov('CIDDOCUMENTO')); $im = [string]([Sdk]::Mov('CIDMOVIMIENTO'))
      if ($vis.ContainsKey($im)) { L ('  (el cursor de partidas no avanza después de ' + $vis.Count + ')') 'DarkGray'; break }
      $vis[$im] = 1
      if ($dd -eq [string]$idDoc -and $im -match '^\d+$') { $ids += [int]$im }
      $r = [Sdk]::fPosSiguienteMovimiento()
    }
  } finally { [void][Sdk]::fCancelaFiltroMovimiento() }
  foreach ($im in $ids) {
    if ([Sdk]::fBuscarIdMovimiento($im) -ne 0) { L ('  no pude posicionarme en la partida ' + $im) 'Red'; continue }
    if ([string]([Sdk]::Mov('CIDMOVIMIENTO')) -ne [string]$im) { L ('  OJO: fBuscarIdMovimiento(' + $im + ') quedó en ' + [Sdk]::Mov('CIDMOVIMIENTO')) 'Red' }
    $h = [ordered]@{}; foreach ($c in $CAMPOS_MOV) { $v = [Sdk]::Mov($c); $h[$c] = $(if ($null -eq $v) { '(no existe)' } else { $v.Trim() }) }
    $l += $h
  }
  foreach ($h in $l) { $h['codigoProducto'] = $(if ($h.CIDPRODUCTO -match '^\d+$' -and [Sdk]::fBuscaIdProducto([int]$h.CIDPRODUCTO) -eq 0) { ([string]([Sdk]::Prod('CCODIGOPRODUCTO'))).Trim() } else { '?' }) }
  return $l
}
function Mostrar([string]$titulo, $h) {
  L ('--- ' + $titulo + ' ---') 'Cyan'
  foreach ($k in $h.Keys) { if ($h[$k] -ne '' -and $h[$k] -notmatch '^0(\.0+)?$' -and $h[$k] -ne '(no existe)' -and $h[$k] -notmatch '^12/30/1899') { L ('  ' + $k + ' = ' + $h[$k]) } }
  $no = @($h.Keys | Where-Object { $h[$_] -eq '(no existe)' }); if ($no) { L ('  (no existen: ' + ($no -join ', ') + ')') 'DarkGray' }
}
function Buscar-Doc([string]$concepto, [string]$serie, [string]$folio) {
  # Si se escribe el código (número) del concepto, se usa directo (sin recorrer conceptos).
  $cod = $(if ($concepto -match '^\d+$') { $concepto } else { Codigo-ConceptoSdk $concepto })
  if (-not $cod) {
    # Lista los conceptos que se parecen para encontrar el nombre/código exacto.
    $vistos = @(@(Conceptos-Sdk) | ForEach-Object { $_.Codigo + ' = ' + $_.Nombre })
    $pal = ($concepto -split '\s+')[0]
    L ('  No encontré el concepto "' + $concepto + '". Leí ' + $vistos.Count + ' conceptos; los que dicen ' + $pal + ': ' + ((@($vistos | Where-Object { $_ -match [regex]::Escape($pal) })) -join ' | ')) 'Yellow'
    $cod = Pedir ('Escribe el CÓDIGO del concepto ' + $concepto + ' (de la lista de arriba)') ''
    if (-not $cod) { throw ('No encontré el concepto ' + $concepto) }
  }
  $r = [Sdk]::fBuscarDocumento($cod, $serie, $folio); if ($r -ne 0) { throw ('No encontré ' + $concepto + ' ' + $serie + ' ' + $folio + ': ' + [Sdk]::Err($r)) }
  return $cod
}

$sesion = $false; $abierta = $false
try {
  $sdk = Cargar-SdkComercial
  L ('SDK ' + $sdk.Version + ' · ' + (Get-Date -Format 's')) 'Green'
  if (-not ($cfg.segmentoSdk -and $cfg.sdkUsuario)) { throw 'Primero corre configurar_segmento_sdk.bat en esta PC.' }
  Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) ([string]$cfg.sdkContaUsuario) $(if ($cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
  $sesion = $true
  Write-Host ''
  Write-Host '=== Solo lectura: OC ya convertida y el documento al que se convirtió ===' -ForegroundColor Cyan
  $empresa = Pedir 'Empresa' 'CHULA BRAND MEXICO'
  $cOc = Pedir 'Código del concepto de la OC (19 = ORDEN DE COMPRA VRZ)' '19'; $sOc = Pedir 'Serie de la OC' 'VER'; $fOc = Pedir 'Folio de la OC' '100172'
  $cDe = Pedir 'Código del concepto del documento al que se convirtió (21 = COMPRA EN PESOS)' '21'; $sDe = Pedir 'Serie' 'SB'; $fDe = Pedir 'Folio' '10543'
  $todas = @(Empresas-SdkComercial)
  $e = @($todas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $empresa.ToUpper() }) + @($todas | Where-Object { $_.Nombre.ToUpper().Contains($empresa.ToUpper()) }) | Select-Object -First 1
  if (-not $e) { throw ('No encontré la empresa ' + $empresa) }
  $r = [Sdk]::fAbreEmpresa($e.Ruta); if ($r -ne 0) { throw ('No pude abrir la empresa: ' + [Sdk]::Err($r)) }
  $abierta = $true
  L ('Empresa: ' + $e.Nombre) 'Green'

  # Dic-2026: primero se ubican los dos documentos y sus partidas (ids) y DESPUÉS se leen sus campos,
  # volviendo a posicionarse con fBuscarIdDocumento / fBuscarIdMovimiento y comprobando serie y folio.
  [void](Buscar-Doc $cOc $sOc $fOc); $idOc = [int]([Sdk]::Doc('CIDDOCUMENTO'))
  L ('OC ' + $sOc + ' ' + $fOc + ' = id ' + $idOc) 'Green'
  [void](Buscar-Doc $cDe $sDe $fDe); $idDe = [int]([Sdk]::Doc('CIDDOCUMENTO'))
  L ($cDe + ' ' + $sDe + ' ' + $fDe + ' = id ' + $idDe + ' (serie ' + [Sdk]::Doc('CSERIEDOCUMENTO') + ', folio ' + [Sdk]::Doc('CFOLIO') + ')') 'Green'
  if ($idDe -eq $idOc) { throw ('El SDK dio el mismo id para los dos documentos (' + $idOc + '): no encontró ' + $sDe + ' ' + $fDe + '.') }
  $mOc = @(Leer-Movs $idOc)
  $mDe = @(Leer-Movs $idDe)
  [void][Sdk]::fBuscarIdDocumento($idOc); $dOc = Leer-Doc
  Mostrar ('OC ' + $cOc + ' ' + $sOc + ' ' + $fOc) $dOc
  $n = 0; foreach ($m in $mOc) { $n++; Mostrar ('OC partida ' + $n + ': ' + $m.codigoProducto) $m }
  [void][Sdk]::fBuscarIdDocumento($idDe); $dDe = Leer-Doc
  if ($dDe.CSERIEDOCUMENTO -ne $sDe) { L ('  OJO: el SDK sigue en otro documento (' + $dDe.CSERIEDOCUMENTO + ' ' + $dDe.CFOLIO + '), no en ' + $sDe + ' ' + $fDe) 'Red' }
  Mostrar ($cDe + ' ' + $sDe + ' ' + $fDe) $dDe
  $n = 0; foreach ($m in $mDe) { $n++; Mostrar ($cDe + ' partida ' + $n + ': ' + $m.codigoProducto) $m }

  L '=== Pistas de la liga ===' 'Yellow'
  $idsOc = @($mOc | ForEach-Object { $_.CIDMOVIMIENTO })
  foreach ($m in $mDe) {
    foreach ($c in @('CIDMOVTOORIGEN','CIDMOVTOOWNER','CIDMOVTODESTINO')) { if ($m[$c] -and $idsOc -contains $m[$c]) { L ('  ' + $cDe + ' partida ' + $m.CIDMOVIMIENTO + ': ' + $c + ' = ' + $m[$c] + ' (es la partida de la OC)') 'Green' } }
  }
  foreach ($m in $mOc) { foreach ($c in @('CIDMOVTODESTINO','CIDMOVTOOWNER')) { if ($m[$c] -and @($mDe | ForEach-Object { $_.CIDMOVIMIENTO }) -contains $m[$c]) { L ('  OC partida ' + $m.CIDMOVIMIENTO + ': ' + $c + ' = ' + $m[$c] + ' (es la partida del documento nuevo)') 'Green' } } }
  foreach ($c in @('CIDDOCUMENTOORIGEN','CIDDOCUMENTODESTINO','CIDCOPIADE')) { if ($dDe[$c] -eq $dOc.CIDDOCUMENTO) { L ('  ' + $cDe + ': ' + $c + ' = id de la OC') 'Green' }; if ($dOc[$c] -eq $dDe.CIDDOCUMENTO) { L ('  OC: ' + $c + ' = id del documento nuevo') 'Green' } }
  L 'Listo (no se cambió nada). Mándale a Claude el registro:' 'Cyan'
} catch {
  L ('ERROR: ' + $_.Exception.Message) 'Red'
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  L ('Registro: ' + $log)
}
