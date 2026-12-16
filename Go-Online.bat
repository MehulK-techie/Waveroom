@echo off
title WaveRoom - Go Online
cd /d "%~dp0"

:: Optional .env: PUBLIC_URL / TUNNEL_TOKEN for a Cloudflare Named Tunnel, otherwise a free Quick Tunnel is used.
where cloudflared >nul 2>nul
if %errorlevel% neq 0 (
  echo Installing Cloudflare Tunnel tool ^(one-time^)...
  winget install -e --id Cloudflare.cloudflared --accept-source-agreements --accept-package-agreements
  echo Close this window and run Go-Online.bat again so the new tool is found.
  pause
  exit /b 1
)

:: Restart the server with the tunnel switched on. It starts cloudflared itself and captures the public https URL.
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }"
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
if not exist logs mkdir logs
if not defined TUNNEL_TOKEN set "WAVEROOM_TUNNEL=quick"
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden -RedirectStandardOutput '%~dp0logs\server.log' -RedirectStandardError '%~dp0logs\server-error.log'"

echo Starting the tunnel...
powershell -NoProfile -Command "$u=''; for($i=0;$i -lt 40 -and -not $u;$i++){ Start-Sleep -Milliseconds 750; try { $u=(Invoke-RestMethod http://localhost:3000/api/tunnel).url } catch {} }; if($u){ Write-Host ''; Write-Host 'Tunnel online. Friends anywhere can join with:'; Write-Host ('  ' + $u); Set-Clipboard $u; Write-Host '(copied to your clipboard; the room Invite button adds ?room=CODE for you)' } else { Write-Host 'Could not detect a tunnel URL. Set PUBLIC_URL in .env, or check that cloudflared works.' }"

echo.
echo Open WaveRoom with Start-WaveRoom.bat, create a room, and press Copy invite. Leave this window open.
pause
