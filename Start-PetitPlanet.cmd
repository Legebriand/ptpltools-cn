@echo off
rem PetitPlanet local relay - portable one-click start/stop (visible consoles).
rem Launches relay + WinDivert proxy in VISIBLE console windows and keeps a control
rem console open (no auto-close). Stop logic is built in: press S in the control console,
rem run Start-PetitPlanet.cmd stop, or double-click legacy Stop-PetitPlanet.cmd.
setlocal EnableExtensions
cd /d "%~dp0"

rem ---------- entry routing & self-elevation ----------
if /i "%~1"=="elevated" goto :elevated_start
if /i "%~1"=="stop-elevated" goto :elevated_stop
if /i "%~1"=="stop" goto :cli_stop

net session >nul 2>&1
if not errorlevel 1 goto :elevated_start
echo Requesting Administrator rights...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
exit /b 0

:cli_stop
net session >nul 2>&1
if not errorlevel 1 goto :elevated_stop
echo Requesting Administrator rights to stop services...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'stop-elevated' -Verb RunAs"
exit /b 0

:elevated_stop
call :stop_services
echo Done. All local relay / proxy services stopped.
pause
exit /b 0

:elevated_start
rem ---------- first run: choose region once + make sure a tunnel token exists ----------
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $p = Join-Path (Get-Location) 'client-config.json'; $c = Get-Content -Raw -Encoding UTF8 $p | ConvertFrom-Json; $ids = @('america','europe','asia','tw-hk-mo','china'); $cur = ([string]$c.region).Trim().ToLower(); $rid = $cur; if ([string]::IsNullOrWhiteSpace($rid) -or ($ids -notcontains $rid)) { $rid = ''; if (-not [string]::IsNullOrWhiteSpace($env:PP_REGION)) { $r = $env:PP_REGION.Trim().ToLower(); if ($ids -contains $r) { $rid = $r } elseif ($r -eq 'na') { $rid = 'america' } elseif ($r -eq 'eu') { $rid = 'europe' } elseif ($r -eq 'tw/hk/mo') { $rid = 'tw-hk-mo' } elseif ($r -eq 'cn') { $rid = 'china' } }; if ([string]::IsNullOrWhiteSpace($rid)) { Write-Host ''; Write-Host 'First run: choose your Petit Planet server region'; Write-Host '  1) America      EST / UTC-5  (North, Central, South America)'; Write-Host '  2) Europe       CET / UTC+1  (UK, Europe)'; Write-Host '  3) Asia         SGT / UTC+8  (East/Southeast/South Asia, Oceania)'; Write-Host '  4) TW, HK, MO   TST / UTC+8  (Taiwan, Hong Kong, Macao)'; Write-Host '  5) China (CN)    CST / UTC+8  (Mainland China)'; do { $choice = Read-Host 'Enter 1-5' } while ($choice -notmatch '^[1-5]$'); switch ($choice) { '1' { $rid = 'america' } '2' { $rid = 'europe' } '3' { $rid = 'asia' } '4' { $rid = 'tw-hk-mo' } '5' { $rid = 'china' } } }; if ($c.PSObject.Properties.Name -contains 'region') { $c.region = $rid } else { $c | Add-Member -NotePropertyName region -NotePropertyValue $rid }; [IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 5)); Write-Host ('Region saved: ' + $rid) }; if ([string]::IsNullOrWhiteSpace([string]$c.token)) { $c.token = [guid]::NewGuid().ToString('N'); [IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 5)); Write-Host 'Generated local tunnel token (client-config.json)' }"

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
  call :stop_services
  ping -n 2 127.0.0.1 >nul
)

:start_services
echo Starting local relay (visible window PetitPlanet-Relay) on http://127.0.0.1:%HTTP%/ ^(region: %REGIONLABEL% ^) ...
start "PetitPlanet-Relay" /D "%ROOT%" cmd /c ""%NODE%" server\src\relay.js --host 127.0.0.1 --port %PORT% --http-port %HTTP% --region %REGION% & echo. & echo [PetitPlanet-Relay exited] Window closes in 5s... & timeout /t 5 >nul"

powershell -NoProfile -Command "$u='http://127.0.0.1:%HTTP%/api/state'; for($i=0;$i -lt 40;$i++){ try { Invoke-WebRequest -UseBasicParsing $u -TimeoutSec 1 | Out-Null; exit 0 } catch { Start-Sleep -Milliseconds 250 } }; exit 1"
if errorlevel 1 echo [WARN] dashboard did not answer yet - check the PetitPlanet-Relay window for errors

if not defined PP_RELAY_ONLY (
  echo Starting WinDivert proxy in visible window PetitPlanet-Proxy ^(game process: %GPROC%, region: %REGIONLABEL%^) ...
  start "PetitPlanet-Proxy" /D "%ROOT%" cmd /c ""%NODE%" client\local-proxy.js --server 127.0.0.1 --port %PORT% --plain --token %TOKEN% --process %GPROC% --region %REGION% --game-port %GAMEPORT% & echo. & echo [PetitPlanet-Proxy exited] Window closes in 5s... & timeout /t 5 >nul"
  ping -n 3 127.0.0.1 >nul
)
if not defined STARTED_ONCE echo Opening dashboard in browser...
if not defined STARTED_ONCE start "" "http://127.0.0.1:%HTTP%/"
set "STARTED_ONCE=1"
goto :menu_loop

goto :menu_loop

:menu_loop
echo.
echo ============================================================
echo  PetitPlanet local relay is running ^(service consoles VISIBLE^)
echo    Relay console : window title PetitPlanet-Relay
if not defined PP_RELAY_ONLY echo  Proxy console : window title PetitPlanet-Proxy
echo    Dashboard     : http://127.0.0.1:%HTTP%/  ^(%REGIONLABEL%^)
echo ------------------------------------------------------------
echo  This control window stays OPEN. Choose an action:
echo    S = Stop ALL services (relay + proxy + windivert) and exit
echo    R = Restart all services now
echo    Q = Close ONLY this control window ^(keep services running^)
echo  Command line stop is also available: Start-PetitPlanet.cmd stop
echo ============================================================
choice /c SRQ /n /m "Press S, R or Q: "
if errorlevel 3 goto :quit_control_only
if errorlevel 2 goto :restart_services
if errorlevel 1 goto :stop_and_exit
goto :menu_loop

:restart_services
echo.
echo Restarting services...
call :stop_services
ping -n 2 127.0.0.1 >nul
goto :start_services

:stop_and_exit
echo.
call :stop_services
echo All services stopped. Closing control window...
timeout /t 2 /nobreak >nul
exit /b 0

:quit_control_only
echo Keeping services running in their visible windows. Bye.
timeout /t 2 /nobreak >nul
exit /b 0

rem ---------- shared stop routine (merged from Stop-PetitPlanet.cmd) ----------
:stop_services
echo Stopping previous/current relay, proxy and windivert helpers...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'relay\.js|local-proxy\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
powershell -NoProfile -Command "Get-Process -Name 'windivert-pipe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue"
exit /b 0
