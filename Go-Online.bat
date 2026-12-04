@echo off
title WaveRoom - Public Internet Link
cd /d "%~dp0"

powershell -NoProfile -Command "if (-not (Get-NetTCPConnection -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue)) { Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Minimized }"
timeout /t 2 /nobreak >nul

where cloudflared >nul 2>nul
if %errorlevel% neq 0 (
  echo Installing Cloudflare Tunnel tool ^(one-time^)...
  winget install -e --id Cloudflare.cloudflared --accept-source-agreements --accept-package-agreements
)

echo Copy the https://....trycloudflare.com link below and share it with friends anywhere:
echo.
cloudflared tunnel --url https://localhost:3443 --no-tls-verify
pause
