<#
  Dic-2026: deja listo en ESTA PC el segmento por SDK (sin abrir la pantalla de Comercial).
  Pide el usuario y la clave de Comercial y los de Contabilidad (la empresa está ligada), prueba que
  entren y los guarda CIFRADOS con tu usuario de Windows (DPAPI): solo este usuario en esta PC los lee.
  Las claves no se ven, no se escriben en ningún registro y no se mandan a ningún lado.
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfgPath = Join-Path $Dir 'agente_oc_config.json'
if (-not (Test-Path $cfgPath)) { Write-Host 'Falta agente_oc_config.json: primero corre instalar_agente_oc.bat.' -ForegroundColor Red; exit 1 }
. (Join-Path $Dir 'sdk_comercial.ps1')
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }

Write-Host ''
Write-Host '=== Segmento por SDK de Comercial (sin abrir la pantalla) ===' -ForegroundColor Cyan
if ($cfg.segmentoSdk) { Write-Host ('Ya está prendido en esta PC (Comercial: ' + $cfg.sdkUsuario + ', Contabilidad: ' + $(if ($cfg.sdkContaUsuario) { $cfg.sdkContaUsuario } else { 'sin usuario' }) + ').') }
$op = Pedir 'Escribe 1 para configurarlo, 2 para APAGARLO' '1'
if ($op -eq '2') {
  $cfg | Add-Member -NotePropertyName segmentoSdk -NotePropertyValue $false -Force
  $cfg | ConvertTo-Json -Depth 5 | Set-Content -Path $cfgPath -Encoding UTF8
  Write-Host 'Apagado: el segmento se vuelve a poner por la pantalla.' -ForegroundColor Yellow; exit 0
}
try { $sdk = Cargar-SdkComercial; Write-Host ('SDK encontrado: ' + $sdk.Dir + ' (versión ' + $sdk.Version + ')') -ForegroundColor Green }
catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }
$usu = Pedir 'Usuario de COMERCIAL' $(if ($cfg.sdkUsuario) { [string]$cfg.sdkUsuario } elseif ($cfg.contpaqiUsuario) { [string]$cfg.contpaqiUsuario } else { 'SUPERVISOR' })
$sec = Read-Host ('Clave de ' + $usu + ' en Comercial (no se ve)') -AsSecureString
$usuCt = Pedir 'Usuario de CONTABILIDAD (Enter vacío si la empresa no pide Contabilidad)' $(if ($cfg.sdkContaUsuario) { [string]$cfg.sdkContaUsuario } else { '' })
$secCt = $null; if ($usuCt) { $secCt = Read-Host ('Clave de ' + $usuCt + ' en Contabilidad (no se ve)') -AsSecureString }

Write-Host ''
Write-Host 'Probando que entren (si sale una ventana de Contabilidad pidiendo usuario, el de Contabilidad no sirvió: dale Cancelar)...'
$sesion = $false; $ok = $false
try {
  Entrar-SdkComercial $usu $sec $usuCt $secCt
  $sesion = $true
  $emps = @(Empresas-SdkComercial)
  if (-not $emps.Count) { throw 'El SDK no muestra ninguna empresa.' }
  Write-Host ('Empresas: ' + (($emps | ForEach-Object { $_.Nombre }) -join ' | '))
  $abrir = @($emps | Where-Object { $_.Nombre.Trim().ToUpper() -eq 'CHULA BRAND MEXICO' }) + $emps | Select-Object -First 1
  $r = [Sdk]::fAbreEmpresa($abrir.Ruta)
  if ($r -ne 0) { throw ('No pude abrir ' + $abrir.Nombre + ': ' + [Sdk]::Err($r)) }
  [Sdk]::fCierraEmpresa()
  Write-Host ('Entró y abrió ' + $abrir.Nombre + '.') -ForegroundColor Green
  $ok = $true
} catch {
  Write-Host ('NO quedó: ' + $_.Exception.Message) -ForegroundColor Red
} finally {
  if ($sesion) { try { [Sdk]::fTerminaSDK() } catch { } }
}
if (-not $ok) { Write-Host 'No guardé nada. Revisa los usuarios y claves y vuelve a correrlo.' -ForegroundColor Yellow; exit 1 }
$cfg | Add-Member -NotePropertyName sdkUsuario -NotePropertyValue $usu -Force
$cfg | Add-Member -NotePropertyName sdkClaveCifrada -NotePropertyValue (ConvertFrom-SecureString $sec) -Force
$cfg | Add-Member -NotePropertyName sdkContaUsuario -NotePropertyValue $usuCt -Force
$cfg | Add-Member -NotePropertyName sdkContaClaveCifrada -NotePropertyValue $(if ($secCt) { ConvertFrom-SecureString $secCt } else { '' }) -Force
$cfg | Add-Member -NotePropertyName segmentoSdk -NotePropertyValue $true -Force
$cfg | ConvertTo-Json -Depth 5 | Set-Content -Path $cfgPath -Encoding UTF8
Write-Host ''
Write-Host 'LISTO. Desde ahora el agente de esta PC crea las OC con el SDK y les pone segmento, referencia, observaciones, elaboró y forma de pago, sin Excel y sin abrir la pantalla. (Si algo falla, usa Excel como antes.)' -ForegroundColor Green
