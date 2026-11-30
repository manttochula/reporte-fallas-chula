<#
  Prueba del SEGMENTO por partida (nov-2026) sobre una OC que YA está en Comercial.
  Sirve en cualquier PC con el agente, aunque el sistema no le mande trabajo.
  Abre la OC, le pone el segmento a cada partida (ventana "Movimiento") y guarda la OC.
  Pregunta antes de cada GUARDAR. No toca Referencia, activo ni Elaboró.
  Si sale bien, deja la marca logs\segmento_probado.txt y desde ahí el agente lo hace solo.
#>
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Join-Path $Dir 'agente_oc_config.json'
if (-not (Test-Path $cfg)) { Write-Host 'Falta agente_oc_config.json: corre instalar_agente_oc.bat.' -ForegroundColor Red; exit 1 }
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
function Pedir([string]$texto, [string]$def) { $r = Read-Host ($texto + $(if ($def) { ' [' + $def + ']' } else { '' })); if (-not $r) { $r = $def }; return $r.Trim() }

Write-Host ''
Write-Host '=== Prueba: segmento en las partidas de una OC de Comercial ===' -ForegroundColor Cyan
Write-Host 'Escoge una OC que ya esté en Comercial y a la que le toque ese segmento.'
Write-Host 'Enter = usar lo que está entre corchetes.'
Write-Host ''
$empresa = Pedir 'Empresa (como sale en Comercial)' 'CHULA BRAND MEXICO'
$concepto = Pedir 'Lista / concepto de la OC' 'ORDEN DE COMPRA VRZ'
$serie = Pedir 'Serie de la OC' 'VER'
$folio = Pedir 'Folio de la OC' ''
if ($folio -notmatch '^\d+$') { Write-Host 'El folio debe ser un número.' -ForegroundColor Red; exit 1 }
$segmento = Pedir 'Segmento' '29'

$trabajo = Join-Path $Dir 'logs\segmento_prueba_trabajo.json'
$resultado = Join-Path $Dir 'logs\segmento_prueba_resultado.json'
$log = Join-Path $Dir ('logs\segmento_prueba_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.log')
if (Test-Path $resultado) { Remove-Item $resultado -Force }
$g = [ordered]@{ tipo = 'datosOc'; id = ('PRUEBA-' + (Get-Date -Format 'yyyyMMddHHmmss')); empresa = $empresa.ToUpper(); ocConcepto = $concepto.ToUpper();
  ocSerie = $serie.ToUpper(); ocFolio = [long]$folio; segmento = $segmento; productos = @(); referencia = ''; observaciones = ''; elaboro = ''; formaPago = '' }
(ConvertTo-Json -InputObject @($g) -Depth 4) | Set-Content -Path $trabajo -Encoding UTF8

Write-Host ''
Write-Host ('Voy a abrir ' + $serie + ' ' + $folio + ' en ' + $empresa + ' y ponerle Segmento ' + $segmento + ' a cada partida.') -ForegroundColor Yellow
Write-Host 'Entre pregunta y pregunta no uses el mouse ni el teclado.'
Read-Host 'Enter para empezar (o cierra esta ventana para cancelar)' | Out-Null
& (Join-Path $Dir 'convertir_gasto.ps1') -Trabajo $trabajo -Resultado $resultado -Config $cfg -Forzar -Probar -Log $log
Write-Host ''
if (Test-Path $resultado) {
  $r = @(Get-Content $resultado -Raw -Encoding UTF8 | ConvertFrom-Json)[0]
  if ($r.ok) { Write-Host ('RESULTADO: ' + $r.mensaje) -ForegroundColor Green } else { Write-Host ('RESULTADO: ' + $r.mensaje) -ForegroundColor Red }
}
Write-Host ('Registro: ' + $log)
if (Test-Path (Join-Path $Dir 'logs\segmento_probado.txt')) { Write-Host 'Quedó marcada como probada: el agente ya pone el segmento solo.' -ForegroundColor Green }
