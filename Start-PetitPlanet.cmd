@echo off
rem PetitPlanet local relay - portable one-click start.
rem Asks nothing: works for any user/UID (your in-game UID is detected from the
rem game traffic). Bundled Node runtime in runtime\node.exe is used when present.
rem Self-elevates because WinDivert needs Administrator.
setlocal EnableExtensions
cd /d "%~dp0"

rem ---------- make sure a local tunnel token exists (runs in both paths) ----------
powershell -NoProfile -Command "$p = Join-Path (Get-Location) 'client-config.json'; $c = Get-Content -Raw -Encoding UTF8 $p | ConvertFrom-Json; if ([string]::IsNullOrWhiteSpace([string]$c.token)) { $c.token = [guid]::NewGuid().ToString('N'); [IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 5)); Write-Host 'Generated local tunnel token (client-config.json)' }"

if /i "%~1"=="elevated" goto :elevated
net session >nul 2>&1
if not errorlevel 1 goto :elevated
echo Requesting Administrator rights...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
exit /b 0

rem ---------- elevated: start everything ----------
:elevated
set "ROOT=%~dp0"
set "PORT=9443"
set "HTTP=8787"
if defined PP_PORT set "PORT=%PP_PORT%"
if defined PP_HTTP set "HTTP=%PP_HTTP%"

set "NODE="
if exist "%ROOT%runtime\node.exe" set "NODE=%ROOT%runtime\node.exe"
if not defined NODE (
  for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE set "NODE=%%N"
)
if not defined NODE (
  echo [ERROR] Node runtime missing: runtime\node.exe not found and no node in PATH.
  pause
  exit /b 1
)

set "TOKEN="
set "GPROC="
for /f "usebackq tokens=1,* delims==" %%A in (`""%NODE%" "server\tools\read-config.cjs""`) do (
  if /i "%%A"=="token" set "TOKEN=%%B"
  if /i "%%A"=="gameProcess" set "GPROC=%%B"
  if /i "%%A"=="relayPort" if not defined PP_PORT set "PORT=%%B"
)
if "%GPROC%"=="" set "GPROC=PetitPlanet"
if "%TOKEN%"=="" (
  echo [ERROR] token missing in client-config.json
  pause
  exit /b 1
)

if not defined PP_SKIP_STOP (
  echo Stopping previous relay / proxy...
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'relay\.js|local-proxy\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  ping -n 2 127.0.0.1 >nul
)

echo Starting local relay + dashboard on http://127.0.0.1:%HTTP%/ ...
powershell -NoProfile -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'server\src\relay.js','--host','127.0.0.1','--port','%PORT%','--http-port','%HTTP%' -WorkingDirectory '%ROOT%' -WindowStyle Hidden -RedirectStandardOutput '%ROOT%server\relay.log' -RedirectStandardError '%ROOT%server\relay.err.log'"

powershell -NoProfile -Command "$u='http://127.0.0.1:%HTTP%/api/state'; for($i=0;$i -lt 40;$i++){ try { Invoke-WebRequest -UseBasicParsing $u -TimeoutSec 1 | Out-Null; exit 0 } catch { Start-Sleep -Milliseconds 250 } }; exit 1"
if errorlevel 1 echo [WARN] dashboard did not answer yet, check server\relay.err.log

if not defined PP_RELAY_ONLY (
  echo Starting WinDivert proxy ^(game process: %GPROC%^) ...
  powershell -NoProfile -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'client\local-proxy.js','--server','127.0.0.1','--port','%PORT%','--plain','--token','%TOKEN%','--process','%GPROC%' -WorkingDirectory '%ROOT%' -WindowStyle Hidden -RedirectStandardOutput '%ROOT%client\client.log' -RedirectStandardError '%ROOT%client\client.err.log'"
  ping -n 3 127.0.0.1 >nul
)

echo Opening dashboard in browser...
start "" "http://127.0.0.1:%HTTP%/"

echo.
echo PetitPlanet local cheat is running in the background.
echo   dashboard : http://127.0.0.1:%HTTP%/
echo   relay log : server\relay.log
echo   proxy log : client\client.log
echo Run Stop-PetitPlanet.cmd to stop it.
echo.
ping -n 4 127.0.0.1 >nul
