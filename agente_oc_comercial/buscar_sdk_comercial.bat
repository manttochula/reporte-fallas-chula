@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0buscar_sdk_comercial.ps1"
echo.
pause
