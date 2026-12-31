@echo off
rem ============================================================
rem  Installs the RiSriGPT Remote Desktop Windows Service.
rem  Enables lock-screen remote desktop when RDP is not connected.
rem ============================================================
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-remote-service.ps1" %*
pause
