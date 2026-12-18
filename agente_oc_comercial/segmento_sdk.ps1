<#
  Dic-2026 (Carlos): pone los DATOS de las OC con el SDK de Comercial, sin abrir la pantalla (la PC se
  puede seguir usando): el SEGMENTO de cada partida (CSCMOVTO) y, en el documento, Referencia (CREFERENCIA),
  Observaciones (COBSERVACIONES), Forma de pago (CTEXTOEXTRA2) y Elaboró (CTEXTOEXTRA3) — campos
  confirmados el 16-dic-2026 con la VER 100172. Lo corre agente_oc_comercial.ps1 en PowerShell de 32 bits
  justo después de crear las OC y en cada vuelta mientras falten los datos.
  Entrada: -Trabajo (JSON con los trabajos "datosOc" del sistema). Salida: -Resultado (JSON):
    [{ id, ocSerie, ocFolio, firma, ok, mensaje, datosOk, mensajeDatos }]
    ok = el segmento quedó (o ya estaba) en todas sus partidas; datosOk = además quedaron los datos del documento.
  Lo que no se pueda aquí lo intenta después el paso de la pantalla (convertir_gasto.ps1), como antes.
#>
param([string]$Trabajo, [string]$Resultado, [string]$Config, [string]$Log = '')
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Log) { $Log = Join-Path $Dir ('logs\agente_' + (Get-Date -Format 'yyyy-MM') + '.log') }
function Write-L([string]$m) { try { Add-Content -Path $Log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  [SDK] ' + $m) -Encoding UTF8 } catch { } }
. (Join-Path $Dir 'sdk_comercial.ps1')

$trabajos = @((Get-Content $Trabajo -Raw -Encoding UTF8 | ConvertFrom-Json) | Where-Object { $_ })
$salida = @()
function Firma($g) { return ([string]$g.segmento).Trim() + '|' + ((@($g.segmentos) | Where-Object { $_ } | ForEach-Object { ([string]$_.producto).Trim().ToUpper() + '=' + ([string]$_.segmento).Trim() }) -join ',') }

$sesion = $false; $abierta = $null
try {
  $cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
  Cargar-MapaConceptosSdk $cfg
  if (-not $cfg.segmentoSdk -or -not $cfg.sdkUsuario -or -not $cfg.sdkClaveCifrada) { throw 'El segmento por SDK no está configurado en esta PC (corre configurar_segmento_sdk.bat).' }
  $sdk = Cargar-SdkComercial
  $secCt = $(if ($cfg.sdkContaUsuario -and $cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
  Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) $(if ($secCt) { [string]$cfg.sdkContaUsuario } else { '' }) $secCt
  $sesion = $true
  $empresas = Empresas-SdkComercial
  $conceptos = @{}
  foreach ($g in ($trabajos | Sort-Object { [string]$_.empresa })) {
    $firma = Firma $g
    $quien = 'OC ' + $g.ocSerie + ' ' + $g.ocFolio
    try {
      $seg = ([string]$g.segmento).Trim()
      $colas = @{}; $porPartida = $false
      foreach ($sp in @($g.segmentos)) {
        if ($sp -and $sp.producto) {
          $k = ([string]$sp.producto).Trim().ToUpper()
          if (-not $colas.ContainsKey($k)) { $colas[$k] = New-Object 'System.Collections.Generic.Queue[string]' }
          $colas[$k].Enqueue(([string]$sp.segmento).Trim()); $porPartida = $true
        }
      }
      $emp = ([string]$g.empresa).Trim().ToUpper()
      $e = @($empresas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $emp }) + @($empresas | Where-Object { $_.Nombre.ToUpper().Contains($emp) }) | Select-Object -First 1
      if (-not $e) { throw ('no encontré la empresa ' + $emp + ' en Comercial') }
      if ($abierta -ne $e.Ruta) {
        if ($abierta) { [Sdk]::fCierraEmpresa(); $abierta = $null }
        $r = [Sdk]::fAbreEmpresa($e.Ruta); if ($r -ne 0) { throw ('no pude abrir la empresa ' + $e.Nombre + ': ' + [Sdk]::Err($r)) }
        Reiniciar-ConceptosSdk
        $abierta = $e.Ruta; $conceptos = @{}
      }
      $lst = ([string]$g.ocConcepto).Trim().ToUpper()
      if (-not $conceptos.ContainsKey($lst)) { $conceptos[$lst] = Codigo-ConceptoSdk $lst $e.Nombre }
      if (-not $conceptos[$lst]) { throw ('no encontré el concepto ' + $lst) }
      $r = [Sdk]::fBuscarDocumento($conceptos[$lst], [string]$g.ocSerie, [string]$g.ocFolio)
      if ($r -ne 0) { throw ('no encontré la ' + $quien + ': ' + [Sdk]::Err($r)) }
      $idDoc = [int]([Sdk]::Doc('CIDDOCUMENTO'))

      # --- Segmento de las partidas ---
      $segOk = $true
      if (-not $seg -and -not $porPartida) {
        $msg = $(if ($g.sinSegmentoMotivo) { 'Segmento: ' + [string]$g.sinSegmentoMotivo } else { 'Segmento: (el sistema no tiene segmento para esta OC; ponlo a mano)' })
      } else {
        $movs = @(Partidas-Sdk $idDoc)
        if (-not $movs.Count) { throw ('la ' + $quien + ' no tiene partidas') }
        $prods = @(@($g.productos) | Where-Object { $_ } | ForEach-Object { ([string]$_).Trim().ToUpper() })
        $hechos = @(); $pend = New-Object 'System.Collections.Generic.List[string]'; foreach ($p in $prods) { if (-not $pend.Contains($p)) { [void]$pend.Add($p) } }
        foreach ($m in $movs) {
          $cod = $m.Codigo
          if ($porPartida) {
            if (-not $cod -or -not $colas.ContainsKey($cod) -or $colas[$cod].Count -eq 0) { continue }
            $segFila = $colas[$cod].Dequeue()
            if (-not $segFila) { $hechos += ($cod + ' sin segmento'); continue }
          } else {
            if ($prods.Count -and $cod -and -not $prods.Contains($cod)) { continue }
            $segFila = $seg
          }
          if ($m.Segmento -eq $segFila) { $hechos += ($cod + ' ya tenía ' + $segFila) }
          else { Poner-SegmentoMovSdk $m.Id $segFila; $hechos += ($cod + ' = ' + $segFila) }
          [void]$pend.Remove($cod)
        }
        $falta = $(if ($porPartida) { $q2 = @($colas.Keys | ForEach-Object { $k = $_; @($colas[$k].ToArray() | Where-Object { $_ }) | ForEach-Object { $k + '=' + $_ } }); if ($q2.Count) { ' · FALTA en: ' + ($q2 -join ', ') } else { '' } }
                   elseif ($pend.Count) { ' · FALTA en: ' + ($pend -join ', ') } else { '' })
        if (-not $hechos.Count) { throw 'ninguna partida coincidió con las piezas de la OC' }
        $msg = 'Segmento: ' + ($hechos -join ', ') + $falta + ' (SDK)'
        $segOk = -not $falta
      }

      # --- Datos del documento (pestañas 3 y Usuario) ---
      $datosOk = $false; $msgDatos = ''
      try {
        $campos = [ordered]@{
          'Referencia' = @('CREFERENCIA', ([string]$g.referencia).Trim())
          'Observaciones' = @('COBSERVACIONES', ([string]$g.observaciones).Trim())
          'Elaboró' = @('CTEXTOEXTRA3', ([string]$g.elaboro).Trim())
          'Forma de pago' = @('CTEXTOEXTRA2', ([string]$g.formaPago).Trim())
        }
        # Gasto/compra convertida (dic-2026): también el "Nombre de la Póliza Contable".
        if ($g.PSObject.Properties['poliza'] -and ([string]$g.poliza).Trim()) { $campos['Póliza'] = @('CTEXTOEXTRA1', ([string]$g.poliza).Trim()) }
        if ($campos['Referencia'][1].Length -gt 20) { $campos['Referencia'][1] = $campos['Referencia'][1].Substring(0, 20) }
        $partes = @()
        $r = [Sdk]::fBuscarIdDocumento($idDoc); if ($r -ne 0) { throw ('no encontré el documento: ' + [Sdk]::Err($r)) }
        $r = [Sdk]::fEditarDocumento(); if ($r -ne 0) { throw ('no pude editar la OC (¿la tiene abierta alguien en Comercial?): ' + [Sdk]::Err($r)) }
        foreach ($n in $campos.Keys) {
          $c = $campos[$n][0]; $v = $campos[$n][1]
          if (-not $v) { $partes += ($n + ': (sin dato, no se cambia)'); continue }
          $r = [Sdk]::fSetDatoDocumento($c, $v); if ($r -ne 0) { throw ($n + ': ' + [Sdk]::Err($r)) }
          $partes += ($n + ': ' + $v)
        }
        $r = [Sdk]::fGuardaDocumento(); if ($r -ne 0) { throw ('no pude guardar la OC: ' + [Sdk]::Err($r)) }
        # Confirmar leyendo de nuevo.
        [void][Sdk]::fBuscarIdDocumento($idDoc)
        foreach ($n in $campos.Keys) { $v = $campos[$n][1]; if ($v -and ([string]([Sdk]::Doc($campos[$n][0]))).Trim() -ne $v) { throw ($n + ' no quedó (dice "' + ([string]([Sdk]::Doc($campos[$n][0]))).Trim() + '")') } }
        $datosOk = $true
        $msgDatos = 'Datos puestos en la ' + $quien + ' (SDK): ' + ($partes -join ' · ') + ' · ' + $msg
      } catch {
        Write-L ($quien + ': datos del documento no puestos con el SDK: ' + $_.Exception.Message)
        $msgDatos = 'Datos (SDK): ' + $_.Exception.Message
      }
      $salida += @{ id = $g.id; ocSerie = [string]$g.ocSerie; ocFolio = [string]$g.ocFolio; firma = $firma; ok = $segOk; mensaje = $msg; datosOk = $datosOk; mensajeDatos = $msgDatos }
      Write-L ($quien + ': ' + $(if ($datosOk) { $msgDatos } else { $msg }))
    } catch {
      $salida += @{ id = $g.id; ocSerie = [string]$g.ocSerie; ocFolio = [string]$g.ocFolio; firma = $firma; ok = $false; mensaje = ('Segmento (SDK): ' + $_.Exception.Message); datosOk = $false; mensajeDatos = '' }
      Write-L ($quien + ': no se pudo con el SDK: ' + $_.Exception.Message)
    }
  }
} catch {
  Write-L ('No pude usar el SDK: ' + $_.Exception.Message)
  foreach ($g in $trabajos) { if (-not ($salida | Where-Object { $_.id -eq $g.id })) { $salida += @{ id = $g.id; ocSerie = [string]$g.ocSerie; ocFolio = [string]$g.ocFolio; firma = (Firma $g); ok = $false; mensaje = ('Segmento (SDK): ' + $_.Exception.Message); datosOk = $false; mensajeDatos = '' } } }
} finally {
  if ($abierta) { try { [Sdk]::fCierraEmpresa() } catch { } }
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
  (ConvertTo-Json -InputObject @($salida) -Depth 4) | Set-Content -Path $Resultado -Encoding UTF8
}
