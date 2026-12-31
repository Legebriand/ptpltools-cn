@echo off
rem PetitPlanet local relay - portable one-click start.
rem First run asks for the game server region once (saved in client-config.json).
rem Works for any user/UID and any server region; UID and key are detected from
rem the running game. Bundled Node runtime in runtime\node.exe is used when present.
rem Self-elevates because WinDivert needs Administrator.
setlocal EnableExtensions
cd /d "%~dp0"

rem ---------- first run: choose region once + make sure a tunnel token exists ----------
rem Runs in both the normal and elevated path; elevated copy sees the saved values.
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $p = Join-Path (Get-Location) 'client-config.json'; $c = Get-Content -Raw -Encoding UTF8 $p | ConvertFrom-Json; $ids = @('america','europe','asia','tw-hk-mo','china'); $cur = ([string]$c.region).Trim().ToLower(); $rid = $cur; if ([string]::IsNullOrWhiteSpace($rid) -or ($ids -notcontains $rid)) { $rid = ''; if (-not [string]::IsNullOrWhiteSpace($env:PP_REGION)) { $r = $env:PP_REGION.Trim().ToLower(); if ($ids -contains $r) { $rid = $r } elseif ($r -eq 'na') { $rid = 'america' } elseif ($r -eq 'eu') { $rid = 'europe' } elseif ($r -eq 'tw/hk/mo') { $rid = 'tw-hk-mo' } elseif ($r -eq 'cn') { $rid = 'china' } }; if ([string]::IsNullOrWhiteSpace($rid)) { Write-Host ''; Write-Host 'First run: choose your Petit Planet server region'; Write-Host '  1) America      EST / UTC-5  (North, Central, South America)'; Write-Host '  2) Europe       CET / UTC+1  (UK, Europe)'; Write-Host '  3) Asia         SGT / UTC+8  (East/Southeast/South Asia, Oceania)'; Write-Host '  4) TW, HK, MO   TST / UTC+8  (Taiwan, Hong Kong, Macao)'; Write-Host '  5) China (CN)    CST / UTC+8  (Mainland China)'; do { $choice = Read-Host 'Enter 1-5' } while ($choice -notmatch '^[1-5]$'); switch ($choice) { '1' { $rid = 'america' } '2' { $rid = 'europe' } '3' { $rid = 'asia' } '4' { $rid = 'tw-hk-mo' } '5' { $rid = 'china' } } }; if ($c.PSObject.Properties.Name -contains 'region') { $c.region = $rid } else { $c | Add-Member -NotePropertyName region -NotePropertyValue $rid }; [IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 5)); Write-Host ('Region saved: ' + $rid) }; if ([string]::IsNullOrWhiteSpace([string]$c.token)) { $c.token = [guid]::NewGuid().ToString('N'); [IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 5)); Write-Host 'Generated local tunnel token (client-config.json)' }"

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
set "REGION="
set "REGIONLABEL="
set "GAMEPORT=5341"
for /f "usebackq tokens=1,* delims==" %%A in (`""%NODE%" "server\tools\read-config.cjs""`) do (
  if /i "%%A"=="token" set "TOKEN=%%B"
  if /i "%%A"=="gameProcess" set "GPROC=%%B"
  if /i "%%A"=="relayPort" if not defined PP_PORT set "PORT=%%B"
  if /i "%%A"=="region" set "REGION=%%B"
  if /i "%%A"=="regionLabel" set "REGIONLABEL=%%B"
  if /i "%%A"=="gamePort" set "GAMEPORT=%%B"
)
if "%GPROC%"=="" set "GPROC=PetitPlanet"
if "%GAMEPORT%"=="" set "GAMEPORT=5341"
if "%TOKEN%"=="" (
  echo [ERROR] token missing in client-config.json
  pause
  exit /b 1
)
if "%REGION%"=="" (
  echo [ERROR] region missing in client-config.json - delete client-config.json or set region
  pause
  exit /b 1
)

if not defined PP_SKIP_STOP (
  echo Stopping previous relay / proxy...
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'relay\.js|local-proxy\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  ping -n 2 127.0.0.1 >nul
)

echo Starting local relay + dashboard on http://127.0.0.1:%HTTP%/ ^(region: %REGIONLABEL% ^) ...
powershell -NoProfile -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'server\src\relay.js','--host','127.0.0.1','--port','%PORT%','--http-port','%HTTP%','--region','%REGION%' -WorkingDirectory '%ROOT%' -WindowStyle Hidden -RedirectStandardOutput '%ROOT%server\relay.log' -RedirectStandardError '%ROOT%server\relay.err.log'"

powershell -NoProfile -Command "$u='http://127.0.0.1:%HTTP%/api/state'; for($i=0;$i -lt 40;$i++){ try { Invoke-WebRequest -UseBasicParsing $u -TimeoutSec 1 | Out-Null; exit 0 } catch { Start-Sleep -Milliseconds 250 } }; exit 1"
if errorlevel 1 echo [WARN] dashboard did not answer yet, check server\relay.err.log

if not defined PP_RELAY_ONLY (
  echo Starting WinDivert proxy ^(game process: %GPROC%, region: %REGIONLABEL%^) ...
  powershell -NoProfile -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'client\local-proxy.js','--server','127.0.0.1','--port','%PORT%','--plain','--token','%TOKEN%','--process','%GPROC%','--region','%REGION%','--game-port','%GAMEPORT%' -WorkingDirectory '%ROOT%' -WindowStyle Hidden -RedirectStandardOutput '%ROOT%client\client.log' -RedirectStandardError '%ROOT%client\client.err.log'"
  ping -n 3 127.0.0.1 >nul
)

echo Opening dashboard in browser...
start "" "http://127.0.0.1:%HTTP%/"

echo.
echo PetitPlanet local cheat is running in the background.
echo   region    : %REGIONLABEL% (%REGION%)
echo   dashboard : http://127.0.0.1:%HTTP%/
echo   relay log : server\relay.log
echo   proxy log : client\client.log
echo Run Stop-PetitPlanet.cmd to stop it.
echo.
ping -n 4 127.0.0.1 >nul
