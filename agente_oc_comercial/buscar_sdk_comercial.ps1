<#
  Dic-2026: busca el SDK de CONTPAQi Comercial (MGWServicios.dll) en esta PC.
  Solo LEE: no abre Comercial, no entra a ninguna empresa y no pide claves.
  El resultado queda en logs\sdk_comercial.txt (mándaselo a Claude).
#>
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'logs') | Out-Null
$sal = Join-Path $Dir 'logs\sdk_comercial.txt'
$lin = New-Object System.Collections.Generic.List[string]
function L([string]$t) { $lin.Add($t); Write-Host $t }
L ('Equipo: ' + $env:COMPUTERNAME + ' · ' + (Get-Date -Format 's'))
L ('PowerShell de 32 bits: ' + $(if (Test-Path "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe") { 'sí' } else { 'NO' }))

# 1) Registro: dónde está instalado Comercial
$claves = @('HKLM:\SOFTWARE\WOW6432Node\Computación en Acción, SA CV\CONTPAQ I COMERCIAL', 'HKLM:\SOFTWARE\Computación en Acción, SA CV\CONTPAQ I COMERCIAL',
            'HKLM:\SOFTWARE\WOW6432Node\Computación en Acción, SA CV', 'HKLM:\SOFTWARE\Computación en Acción, SA CV')
$dirs = New-Object System.Collections.Generic.List[string]
foreach ($k in $claves) {
  if (Test-Path -LiteralPath $k) {
    L ('Registro: ' + $k)
    try {
      Get-ChildItem -LiteralPath $k -Recurse -ErrorAction SilentlyContinue | Select-Object -First 40 | ForEach-Object {
        $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
        foreach ($n in @('DIRECTORIOBASE', 'DirectorioBase', 'RutaInstalacion', 'InstallDir')) { if ($p.$n) { L ('   ' + $_.PSChildName + ' ' + $n + ' = ' + $p.$n); $dirs.Add([string]$p.$n) } }
      }
      $p0 = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue
      foreach ($n in @('DIRECTORIOBASE', 'DirectorioBase')) { if ($p0.$n) { L ('   ' + $n + ' = ' + $p0.$n); $dirs.Add([string]$p0.$n) } }
    } catch { }
  }
}
# 2) Carpetas típicas
foreach ($d in @("${env:ProgramFiles(x86)}\Compac\COMERCIAL", "$env:ProgramFiles\Compac\COMERCIAL", "${env:ProgramFiles(x86)}\Compac", "$env:ProgramFiles\Compac", 'C:\Compac')) { if ($d -and (Test-Path -LiteralPath $d)) { $dirs.Add($d) } }
# 3) Busca la DLL del SDK
$encontradas = @()
foreach ($d in ($dirs | Select-Object -Unique)) {
  $encontradas += @(Get-ChildItem -LiteralPath $d -Filter 'MGWServicios.dll' -Recurse -ErrorAction SilentlyContinue -Depth 3)
}
$encontradas = @($encontradas | Sort-Object FullName -Unique)
if (-not $encontradas.Count) { L 'MGWServicios.dll: NO la encontré en las carpetas de Comercial.' }
foreach ($f in $encontradas) {
  $v = $f.VersionInfo
  $bits = '?'
  try { $b = [IO.File]::ReadAllBytes($f.FullName); $pe = [BitConverter]::ToInt32($b, 60); $m = [BitConverter]::ToUInt16($b, $pe + 4); $bits = $(if ($m -eq 0x14c) { '32 bits' } elseif ($m -eq 0x8664) { '64 bits' } else { '0x' + $m.ToString('x') }) } catch { }
  L ('MGWServicios.dll: ' + $f.FullName + ' · versión ' + $v.FileVersion + ' · ' + $bits + ' · ' + $f.LastWriteTime.ToString('yyyy-MM-dd'))
}
# 4) Comercial instalado (programas)
Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -match 'COMERCIAL|CONTPAQ|SDK' } | ForEach-Object { L ('Instalado: ' + $_.DisplayName + ' ' + $_.DisplayVersion + ' · ' + $_.InstallLocation) }
$lin | Set-Content -Path $sal -Encoding UTF8
Write-Host ''
Write-Host ('Listo. El resultado quedó en ' + $sal) -ForegroundColor Green
