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

:: Stop any stale WaveRoom server on port 3443
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

:: Start WaveRoom server minimized
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Minimized"

:: Wait until server responds on 3443
powershell -NoProfile -Command "for($i=0;$i -lt 16;$i++){ if(Get-NetTCPConnection -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue){ break }; Start-Sleep -Milliseconds 500 }"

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
