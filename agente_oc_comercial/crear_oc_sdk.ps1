<#
  Dic-2026 (Carlos): CREA las OC en Comercial con el SDK (sin Excel/HojaComercial y sin abrir la pantalla).
  Probado el 16-dic-2026 (VER 100172 → copia VER 100176 idéntica: neto, IVA, total, pendientes).
  Lo corre agente_oc_comercial.ps1 en PowerShell de 32 bits cuando la PC tiene configurar_segmento_sdk.bat.
  Entrada: -Trabajo (JSON: empresas del sistema con sus OC). Salida: -Resultado (JSON) por OC:
    { empresaId, serie, folio (el del sistema), folioReal, ok, total, mensaje }
    ok = $false → el agente la intenta después por Excel (como antes); nunca deja una OC a medias.
  Usa la misma bitácora que el camino de Excel (logs\cargadas.json) para no duplicar.
#>
param([string]$Trabajo, [string]$Resultado, [string]$Config, [string]$Log = '')
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Log) { $Log = Join-Path $Dir ('logs\agente_' + (Get-Date -Format 'yyyy-MM') + '.log') }
function Write-L([string]$m) { try { Add-Content -Path $Log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  [SDK] ' + $m) -Encoding UTF8 } catch { } }
. (Join-Path $Dir 'sdk_comercial.ps1')
$INV = [Globalization.CultureInfo]::InvariantCulture

$empresasTrabajo = @((Get-Content $Trabajo -Raw -Encoding UTF8 | ConvertFrom-Json) | Where-Object { $_ })
$salida = @()
$journalPath = Join-Path $Dir 'logs\cargadas.json'
$journal = @{}
if (Test-Path $journalPath) { try { (Get-Content $journalPath -Raw -Encoding UTF8 | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $journal[$_.Name] = $_.Value } } catch { } }
function Save-Journal { ($journal | ConvertTo-Json -Depth 3) | Set-Content -Path $journalPath -Encoding UTF8 }

function Neto-Oc($oc) { $t = 0.0; foreach ($pa in $oc.partidas) { $t += [double]$pa.cantidad * [double]$pa.precio }; return [math]::Round($t, 2) }
function Total-Oc($oc) { $t = 0.0; foreach ($pa in $oc.partidas) { if ($null -eq $pa.iva) { return $null }; $t += [double]$pa.cantidad * [double]$pa.precio + [double]$pa.iva }; return [math]::Round($t, 2) }
function Fecha-Sdk([datetime]$d) { return $d.ToString('MM/dd/yyyy', $INV) + ' 00:00:00:000' }
function Iso-Fecha([string]$iso) { return [datetime]::ParseExact($iso.Substring(0, 10), 'yyyy-MM-dd', $INV) }
function Num([string]$v) { $n = 0.0; [void][double]::TryParse(([string]$v).Trim(), [Globalization.NumberStyles]::Any, $INV, [ref]$n); return $n }

# ¿El documento que está posicionado es esta OC? (mismo proveedor y total)
function Doc-EsDeOc($oc) {
  $idp = [string]([Sdk]::Doc('CIDCLIENTEPROVEEDOR'))
  $prov = ''; if ($idp -match '^\d+$' -and [Sdk]::fBuscaIdCteProv([int]$idp) -eq 0) { $prov = ([string]([Sdk]::CteProv('CCODIGOCLIENTE'))).Trim() }
  if ($prov.TrimStart('0') -ne ([string]$oc.codigoProveedor).Trim().TrimStart('0')) { return ('es del proveedor ' + $prov) }
  $tot = Total-Oc $oc
  if ($null -ne $tot) { $t = Num ([Sdk]::Doc('CTOTAL')); if ([math]::Abs($t - $tot) -gt 0.05) { return ('su total es $' + $t.ToString('0.00', $INV)) } }
  return ''
}

# Borra el documento recién creado (para no dejar una OC a medias).
function Borrar-Doc([int]$id) { try { if ([Sdk]::fBuscarIdDocumento($id) -eq 0) { [void][Sdk]::fBorraDocumento() } } catch { } }

function Crear-Oc($oc, [string]$codConcepto, [long]$folio) {
  $serie = ([string]$oc.serie).Trim()
  $fecha = Iso-Fecha ([string]$oc.fecha)
  $d = New-Object 'Sdk+tDocumento'
  $d.aFolio = [double]$folio; $d.aNumMoneda = 1; $d.aTipoCambio = 1; $d.aSistemaOrigen = 205
  $d.aCodConcepto = $codConcepto; $d.aSerie = $serie; $d.aFecha = $fecha.ToString('MM/dd/yyyy', $INV)
  $d.aCodigoCteProv = ([string]$oc.codigoProveedor).Trim(); $d.aCodigoAgente = ''; $d.aReferencia = ''; $d.aAfecta = 0
  $idDoc = 0
  $r = [Sdk]::fAltaDocumento([ref]$idDoc, [ref]$d)
  if ($r -ne 0) { throw ('no se pudo crear el documento: ' + [Sdk]::Err($r)) }
  try {
    foreach ($pa in $oc.partidas) {
      $t = New-Object 'Sdk+tMovimiento'
      $t.aConsecutivo = 0; $t.aUnidades = [double]$pa.cantidad; $t.aPrecio = [double]$pa.precio; $t.aCosto = 0
      $t.aCodProdSer = ([string]$pa.codigoProducto).Trim(); $t.aCodAlmacen = ([string]$oc.almacen).Trim(); $t.aReferencia = ''; $t.aCodClasificacion = ''
      $idMov = 0
      $r = [Sdk]::fAltaMovimiento($idDoc, [ref]$idMov, [ref]$t)
      if ($r -ne 0) { throw ('partida ' + $t.aCodProdSer + ': ' + [Sdk]::Err($r)) }
      # IVA como lo manda el sistema (por partida).
      $pct = $(if ($null -ne $pa.ivaPct) { [double]$pa.ivaPct } elseif ($null -ne $pa.iva -and ([double]$pa.cantidad * [double]$pa.precio) -gt 0) { [math]::Round([double]$pa.iva / ([double]$pa.cantidad * [double]$pa.precio) * 100, 2) } else { $null })
      if ($null -ne $pct) {
        $r = [Sdk]::fBuscarIdMovimiento($idMov); if ($r -eq 0) { $r = [Sdk]::fEditarMovimiento() }
        if ($r -eq 0) { $r = [Sdk]::fSetDatoMovimiento('CPORCENTAJEIMPUESTO1', $pct.ToString('0.######', $INV)) }
        if ($r -eq 0) { $r = [Sdk]::fGuardaMovimiento() }
        if ($r -ne 0) { throw ('IVA de la partida ' + $t.aCodProdSer + ': ' + [Sdk]::Err($r)) }
      }
    }
    # Vencimiento = fecha + días de crédito del proveedor; entrega = la que manda el sistema (no antes de la fecha).
    $dias = 0
    [void][Sdk]::fBuscarIdDocumento($idDoc)
    $idp = [string]([Sdk]::Doc('CIDCLIENTEPROVEEDOR'))
    if ($idp -match '^\d+$' -and [Sdk]::fBuscaIdCteProv([int]$idp) -eq 0) { $vd = [Sdk]::CteProv('CDIASCREDITOPROVEEDOR'); if ($null -eq $vd) { Write-L '  No pude leer CDIASCREDITOPROVEEDOR del proveedor (vence el mismo día).' } else { $dias = [int](Num $vd) } }
    if ($dias -lt 0 -or $dias -gt 365) { $dias = 0 }
    $entrega = $fecha
    if ($oc.fechaEntrega) { $fe = Iso-Fecha ([string]$oc.fechaEntrega); if ($fe -gt $fecha) { $entrega = $fe } }
    $r = [Sdk]::fBuscarIdDocumento($idDoc); if ($r -eq 0) { $r = [Sdk]::fEditarDocumento() }
    if ($r -eq 0) { $r = [Sdk]::fSetDatoDocumento('CFECHAVENCIMIENTO', (Fecha-Sdk $fecha.AddDays($dias))) }
    if ($r -eq 0) { $r = [Sdk]::fSetDatoDocumento('CFECHAENTREGARECEPCION', (Fecha-Sdk $entrega)) }
    if ($r -eq 0) { $r = [Sdk]::fGuardaDocumento() }
    if ($r -ne 0) { throw ('fechas de la OC: ' + [Sdk]::Err($r)) }
  } catch {
    Borrar-Doc $idDoc
    throw
  }
  return @{ id = $idDoc; dias = $dias }
}

$sesion = $false; $abierta = $null
try {
  $cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
  Cargar-MapaConceptosSdk $cfg
  if (-not $cfg.segmentoSdk -or -not $cfg.sdkUsuario -or -not $cfg.sdkClaveCifrada) { throw 'El SDK no está configurado en esta PC (corre configurar_segmento_sdk.bat).' }
  [void](Cargar-SdkComercial)
  $secCt = $(if ($cfg.sdkContaUsuario -and $cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
  Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) $(if ($secCt) { [string]$cfg.sdkContaUsuario } else { '' }) $secCt
  $sesion = $true
  $empresas = @(Empresas-SdkComercial)
  foreach ($e in $empresasTrabajo) {
    $emp = (([string]$e.empresa) -split ',')[0].Trim().ToUpper()
    $ce = @($empresas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $emp }) + @($empresas | Where-Object { $_.Nombre.ToUpper().Contains($emp) }) | Select-Object -First 1
    $conceptos = @{}
    foreach ($oc in @($e.ocs)) {
      $serie = ([string]$oc.serie).Trim(); $folioSistema = [long]$oc.folio
      $res = @{ empresaId = $e.empresaId; serie = $serie; folio = $folioSistema; folioReal = $folioSistema; ok = $false; total = $null; mensaje = '' }
      try {
        if (-not $ce) { throw ('no encontré la empresa ' + $emp + ' en Comercial') }
        if ($abierta -ne $ce.Ruta) {
          if ($abierta) { [Sdk]::fCierraEmpresa(); $abierta = $null }
          $r = [Sdk]::fAbreEmpresa($ce.Ruta); if ($r -ne 0) { throw ('no pude abrir la empresa ' + $ce.Nombre + ': ' + [Sdk]::Err($r)) }
          Reiniciar-ConceptosSdk
          $abierta = $ce.Ruta; $conceptos = @{}
        }
        $lst = ([string]$oc.concepto).Trim().ToUpper()
        if (-not $conceptos.ContainsKey($lst)) { $conceptos[$lst] = Codigo-ConceptoSdk $lst $ce.Nombre }
        $cod = $conceptos[$lst]; if (-not $cod) { throw ('no encontré el concepto ' + $lst) }
        $tot = Total-Oc $oc
        $clave = [string]$e.empresaId + '|' + $serie + '|' + $folioSistema + '|' + (Neto-Oc $oc).ToString('0.00', $INV)
        # ¿Ya se creó en una vuelta anterior (por SDK o por Excel)?
        if ($journal.ContainsKey($clave)) {
          $fj = [long]$journal[$clave].folio
          if ([Sdk]::fBuscarDocumento($cod, $serie, [string]$fj) -eq 0 -and -not (Doc-EsDeOc $oc)) {
            $res.folioReal = $fj; $res.ok = $true; $res.total = $tot; $res.mensaje = 'Ya se había creado en Comercial en una vuelta anterior (folio ' + $fj + ').'
            $salida += $res; continue
          }
          Write-L ('  ' + $serie + ' ' + $fj + ' estaba en la bitácora pero en Comercial no está o es otra OC; se vuelve a crear.')
          $journal.Remove($clave); Save-Journal
        }
        $hecho = $null
        for ($i = 0; $i -lt 200 -and -not $hecho; $i++) {
          $f = $folioSistema + $i
          if ([Sdk]::fBuscarDocumento($cod, $serie, [string]$f) -eq 0) { Write-L ('  Folio ' + $serie + ' ' + $f + ' ya existe en Comercial; pruebo el siguiente.'); continue }
          $hecho = Crear-Oc $oc $cod $f
          $res.folioReal = $f
        }
        if (-not $hecho) { throw ('no encontré folio libre en 200 intentos a partir del ' + $folioSistema) }
        $journal[$clave] = @{ folio = [long]$res.folioReal; en = (Get-Date -Format 's'); via = 'sdk' }; Save-Journal
        # Comprobar leyendo de nuevo.
        $m = 'Creada en Comercial por SDK (vence en ' + $hecho.dias + ' días).'
        if ([Sdk]::fBuscarDocumento($cod, $serie, [string]$res.folioReal) -ne 0) { $m += ' (No pude volver a leerla; revísala.)' }
        else { $dif = Doc-EsDeOc $oc; if ($dif) { $m += ' OJO: en Comercial ' + $dif + '; revísala.' } }
        if ($res.folioReal -ne $folioSistema) { $m = 'Se usó el folio ' + $res.folioReal + ' (el ' + $folioSistema + ' ya estaba ocupado en Comercial). ' + $m }
        $res.ok = $true; $res.total = $tot; $res.mensaje = $m
      } catch {
        $res.ok = $false; $res.mensaje = 'SDK: ' + $_.Exception.Message
      }
      Write-L ('OC ' + $serie + ' ' + $res.folioReal + ': ' + $(if ($res.ok) { 'OK' } else { 'no (se intenta por Excel)' }) + ' - ' + $res.mensaje)
      $salida += $res
    }
  }
} catch {
  Write-L ('No pude usar el SDK para crear las OC: ' + $_.Exception.Message)
  foreach ($e in $empresasTrabajo) { foreach ($oc in @($e.ocs)) {
    if (-not ($salida | Where-Object { $_.empresaId -eq $e.empresaId -and $_.serie -eq ([string]$oc.serie).Trim() -and [long]$_.folio -eq [long]$oc.folio })) {
      $salida += @{ empresaId = $e.empresaId; serie = ([string]$oc.serie).Trim(); folio = [long]$oc.folio; folioReal = [long]$oc.folio; ok = $false; total = $null; mensaje = ('SDK: ' + $_.Exception.Message) } } } }
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  (ConvertTo-Json -InputObject @($salida) -Depth 4) | Set-Content -Path $Resultado -Encoding UTF8
}
