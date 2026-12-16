@echo off
title WaveRoom
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo Node.js 18+ was not found on this PC.
  echo Attempting automatic install via winget...
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  echo.
  echo Please close this window and double-click Start-WaveRoom.bat again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First-time setup: installing packages...
  call npm install --no-audit --no-fund
  if %errorlevel% neq 0 (
    echo Package installation failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

:: Check if Windows Firewall rule exists; if not, configure it automatically so phones on Wi-Fi can connect
powershell -NoProfile -Command "if (-not (Get-NetFirewallRule -DisplayName 'WaveRoom HTTPS (3443)' -ErrorAction SilentlyContinue)) { Write-Host 'Opening Windows Firewall ports for phone/LAN access...'; Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-ExecutionPolicy Bypass -File scripts\setup-firewall.ps1' }"

:: Stop any stale WaveRoom server (HTTPS 3443 / HTTP 3000)
powershell -NoProfile -Command "foreach($p in 3443,3000){ $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue } }"
timeout /t 1 /nobreak >nul

:: Start the WaveRoom server completely hidden (no terminal window, no taskbar entry). Output goes to logs\server.log.
if not exist logs mkdir logs
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden -RedirectStandardOutput '%~dp0logs\server.log' -RedirectStandardError '%~dp0logs\server-error.log'"

:: Wait until the server answers on HTTP 3000 (up to ~12 s)
powershell -NoProfile -Command "for($i=0;$i -lt 24;$i++){ try { if((Invoke-WebRequest -UseBasicParsing http://localhost:3000/health -TimeoutSec 1).StatusCode -eq 200){ break } } catch {}; Start-Sleep -Milliseconds 500 }"

set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"

:: http://localhost is a secure context (camera, mic and screen share work) and needs no certificate,
:: so no --ignore-certificate-errors flag and no "unsupported command-line flag" banner.
if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://localhost:3000
) else if exist "%CHROME%" (
  start "" "%CHROME%" --app=http://localhost:3000
) else (
  start "" "http://localhost:3000"
)
