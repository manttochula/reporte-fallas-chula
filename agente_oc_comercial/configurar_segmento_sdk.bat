@echo off
net session >nul 2>&1
if errorlevel 1 (
  echo Pidiendo permiso de administrador ^(Comercial corre como administrador^)...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
rem El SDK de Comercial es de 32 bits: se usa el PowerShell de 32 bits.
"%WINDIR%\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0configurar_segmento_sdk.ps1"
echo.
pause
