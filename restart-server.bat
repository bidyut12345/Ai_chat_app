@echo off
rem ============================================================
rem  RiSriGPT - restart the server
rem  Stops any server already listening on the port, starts a
rem  fully detached instance (outside any terminal Job Object),
rem  and verifies /api/health responds and stays live.
rem ============================================================
setlocal
cd /d "%~dp0"
if not "%~1"=="" set "PORT=%~1"
if "%PORT%"=="" set "PORT=3000"

rem ---------- self elevate (once, preserving PORT) ----------
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator rights...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList '%PORT%' -Verb RunAs -Wait"
  exit /b %errorlevel%
)

rem ---------- stop any existing listener (IPv4 & IPv6) ----------
echo Stopping any existing server on port %PORT%...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$port = [int]'%PORT%'; " ^
  "$pids = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); " ^
  "foreach ($p in $pids) { " ^
  "  if ($p -le 4) { continue }; " ^
  "  Write-Host ('Stopping existing server PID ' + $p); " ^
  "  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p) -ErrorAction SilentlyContinue; " ^
  "  $parentId = if ($proc) { $proc.ParentProcessId } else { $null }; " ^
  "  & taskkill /f /t /pid $p 2>&1 | Out-Null; " ^
  "  if ($parentId -and $parentId -gt 4) { " ^
  "    $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $parentId) -ErrorAction SilentlyContinue; " ^
  "    if ($parent -and $parent.Name -eq 'cmd.exe' -and $parent.CommandLine -match 'server\\index\.js') { " ^
  "      & taskkill /f /pid $parentId 2>&1 | Out-Null " ^
  "    } " ^
  "  } " ^
  "}; " ^
  "$deadline = (Get-Date).AddSeconds(10); " ^
  "while ((Get-Date) -lt $deadline) { " ^
  "  $still = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 }); " ^
  "  if ($still.Count -eq 0) { exit 0 }; " ^
  "  Start-Sleep -Milliseconds 250 " ^
  "}; " ^
  "Write-Host ('Port ' + $port + ' is still in use after waiting 10s.'); exit 1"
if errorlevel 1 (
  echo Could not stop the existing server on port %PORT%.
  exit /b 1
)

rem ---------- start fully detached ----------
if not exist logs mkdir logs
if not exist data mkdir data

echo Starting RiSriGPT on 0.0.0.0:%PORT%, logging to logs\server.log ...
cscript //nologo "%~dp0start-server-hidden.vbs" %PORT%
if errorlevel 1 (
  echo Failed to launch start-server-hidden.vbs.
  exit /b 1
)

rem ---------- verify /api/health answers AND stays live ----------
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$port = [int]'%PORT%'; $url = 'http://127.0.0.1:' + $port + '/api/health'; " ^
  "$deadline = (Get-Date).AddSeconds(15); $firstPid = $null; " ^
  "while ((Get-Date) -lt $deadline) { " ^
  "  try { " ^
  "    $r = Invoke-RestMethod -Uri $url -TimeoutSec 2; " ^
  "    if ($r -and $r.ok -eq $true) { $firstPid = $r.pid; break } " ^
  "  } catch {} " ^
  "  Start-Sleep -Milliseconds 300 " ^
  "}; " ^
  "if (-not $firstPid) { Write-Host 'Server did not become healthy within 15s.'; exit 1 }; " ^
  "Start-Sleep -Seconds 3; " ^
  "try { " ^
  "  $r2 = Invoke-RestMethod -Uri $url -TimeoutSec 3; " ^
  "  if (-not $r2 -or $r2.ok -ne $true -or $r2.pid -ne $firstPid) { " ^
  "    Write-Host 'Server exited or restarted unexpectedly right after boot.'; exit 1 " ^
  "  }; " ^
  "  Write-Host ('RiSriGPT restarted and verified live on port ' + $port + ' (PID ' + $r2.pid + ', uptime ' + [math]::Round($r2.uptime, 1) + 's).'); " ^
  "  exit 0 " ^
  "} catch { " ^
  "  Write-Host ('Server became inaccessible after startup: ' + $_.Exception.Message); exit 1 " ^
  "}"
if errorlevel 1 (
  echo --- Last lines of logs\server.log ---
  powershell -NoProfile -Command "if (Test-Path 'logs\server.log') { Get-Content 'logs\server.log' -Tail 25 -Encoding UTF8 }"
  exit /b 1
)
exit /b 0
