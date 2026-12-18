<#
  Dic-2026: lee los CONCEPTOS de documento (código y nombre) de cada empresa con el SDK y los guarda en
  agente_oc_config.json (conceptosSdk), para que el agente encuentre "COMPRA EN PESOS", "GASTOS EN PESOS",
  "ORDEN DE COMPRA GENERALES", etc. por su código. Solo LEE Comercial.
  En el SDK 12.1 recorrer los conceptos daña la memoria del proceso (17-dic), así que cada empresa se lee
  en un proceso aparte que termina en cuanto guarda su lista.
  Uso: listar_conceptos_sdk.bat (pregunta las empresas).
#>
param([string]$Empresa = '', [string]$Salida = '', [string]$Codigos = '')
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfgPath = Join-Path $Dir 'agente_oc_config.json'

if ($Empresa) {
  # ---- Proceso hijo: UNA empresa ----
  . (Join-Path $Dir 'sdk_comercial.ps1')
  $out = @{ empresa = $Empresa; ok = $false; conceptos = @{}; error = '' }
  try {
    $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    [void](Cargar-SdkComercial)
    Entrar-SdkComercial ([string]$cfg.sdkUsuario) (ConvertTo-SecureString ([string]$cfg.sdkClaveCifrada)) ([string]$cfg.sdkContaUsuario) $(if ($cfg.sdkContaClaveCifrada) { ConvertTo-SecureString ([string]$cfg.sdkContaClaveCifrada) } else { $null })
    $todas = @(Empresas-SdkComercial)
    $e = @($todas | Where-Object { $_.Nombre.Trim().ToUpper() -eq $Empresa.ToUpper() }) + @($todas | Where-Object { $_.Nombre.ToUpper().Contains($Empresa.ToUpper()) }) | Select-Object -First 1
    if (-not $e) { throw ('no encontré la empresa ' + $Empresa) }
    $r = [Sdk]::fAbreEmpresa($e.Ruta); if ($r -ne 0) { throw ('no pude abrir la empresa: ' + [Sdk]::Err($r)) }
    $out.empresa = $e.Nombre.Trim()
    # 17-dic: buscar un id que NO existe tarda varios segundos en el SDK 12.1 (por eso se colgaba), así que
    # solo se leen los de fábrica (1, 2, 3...) hasta el primer hueco. Los conceptos propios (ORDEN DE COMPRA
    # GENERALES, GASTOS EN PESOS) se buscan por el CÓDIGO que escribe el usuario.
    for ($id = 1; $id -le 400; $id++) {
      if ([Sdk]::fBuscaIdConceptoDocto($id) -ne 0) { break }
      $cod = [Sdk]::Con('CCODIGOCONCEPTO').Trim(); $nom = [Sdk]::Con('CNOMBRECONCEPTO').Trim()
      if ($cod) { $out.conceptos[$cod] = $nom }
    }
    # Códigos que escribió el usuario (los ve en Comercial, en el documento o en Configuración → Conceptos).
    foreach ($c in ($Codigos -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
      if ([Sdk]::fBuscaConceptoDocto($c) -eq 0) { $out.conceptos[[Sdk]::Con('CCODIGOCONCEPTO').Trim()] = [Sdk]::Con('CNOMBRECONCEPTO').Trim() }
      else { $out.error += ('No existe el concepto con código ' + $c + '. ') }
    }
    $out.ok = $out.conceptos.Count -gt 0
  } catch { $out.error = $_.Exception.Message }
  ($out | ConvertTo-Json -Depth 4) | Set-Content -Path $Salida -Encoding UTF8
  # No se cierra la empresa ni el SDK: se MATA el proceso (Environment.Exit se quedaba colgado al descargar el SDK).
  Stop-Process -Id $PID -Force
}

# ---- Proceso principal ----
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not ($cfg.segmentoSdk -and $cfg.sdkUsuario)) { Write-Host 'Primero corre configurar_segmento_sdk.bat en esta PC.' -ForegroundColor Red; exit 1 }
Write-Host ''
Write-Host '=== Conceptos de Comercial para el agente (solo lectura) ===' -ForegroundColor Cyan
$r = Read-Host 'Empresas (separadas por coma) [CHULA BRAND MEXICO, CHULA BRAND DEL GOLFO]'
if (-not $r.Trim()) { $r = 'CHULA BRAND MEXICO, CHULA BRAND DEL GOLFO' }
Write-Host 'Si ya sabes el CÓDIGO de "ORDEN DE COMPRA GENERALES" y "GASTOS EN PESOS" en Comercial, escríbelos; si no, solo Enter.'
$cods = Read-Host 'Códigos extra (separados por coma)'
$ps32 = Join-Path $env:WINDIR 'SysWOW64\WindowsPowerShell\v1.0\powershell.exe'
$mapa = [ordered]@{}
if ($cfg.conceptosSdk) { foreach ($p in $cfg.conceptosSdk.PSObject.Properties) { $mapa[$p.Name] = $p.Value } }
foreach ($emp in ($r -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
  Write-Host ('Leyendo ' + $emp + '...')
  $sal = Join-Path $Dir ('logs\conceptos_' + ([guid]::NewGuid().ToString('N').Substring(0, 8)) + '.json')
  $p = Start-Process -FilePath $ps32 -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $MyInvocation.MyCommand.Path + '"'), '-Empresa', ('"' + $emp + '"'), '-Salida', ('"' + $sal + '"'), '-Codigos', ('"' + $cods + '"'))
  # Se espera al archivo de resultado (no a que el proceso cierre: el SDK a veces deja colgado el cierre).
  $fin = (Get-Date).AddSeconds(240)
  while (-not $p.HasExited -and -not (Test-Path $sal) -and (Get-Date) -lt $fin) { Start-Sleep -Milliseconds 500 }
  Start-Sleep -Seconds 2
  if (-not $p.HasExited) { try { $p.Kill() } catch { } }
  if (-not (Test-Path $sal)) { Write-Host ('  ' + $emp + ': tardó demasiado (¿salió una ventana pidiendo usuario?).') -ForegroundColor Red; continue }
  if (-not (Test-Path $sal)) { Write-Host ('  ' + $emp + ': no dejó resultado.') -ForegroundColor Red; continue }
  $x = Get-Content $sal -Raw -Encoding UTF8 | ConvertFrom-Json; Remove-Item $sal -Force
  if (-not $x.ok) { Write-Host ('  ' + $emp + ': ' + $x.error) -ForegroundColor Red; continue }
  $mapa[([string]$x.empresa).ToUpper()] = $x.conceptos
  $lista = @($x.conceptos.PSObject.Properties | ForEach-Object { $_.Name + '=' + $_.Value })
  Write-Host ('  ' + $x.empresa + ': ' + $lista.Count + ' conceptos') -ForegroundColor Green
  Write-Host ('    ' + (($lista | Where-Object { $_ -match 'COMPRA|GASTO' }) -join ' | '))
  if ($x.error) { Write-Host ('    ' + $x.error) -ForegroundColor Yellow }
  if (-not ($lista | Where-Object { $_ -match 'GASTO' })) { Write-Host '    OJO: no salió ningún concepto de GASTOS; los gastos seguirán con segmento/datos en pantalla.' -ForegroundColor Yellow }
}
$cfg | Add-Member -NotePropertyName conceptosSdk -NotePropertyValue ([pscustomobject]$mapa) -Force
$cfg | ConvertTo-Json -Depth 6 | Set-Content -Path $cfgPath -Encoding UTF8
Write-Host ''
Write-Host 'LISTO: guardado en la configuración del agente.' -ForegroundColor Green
