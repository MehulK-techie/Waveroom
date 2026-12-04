@echo off
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force; Write-Host 'WaveRoom stopped.' } else { Write-Host 'WaveRoom is not running.' }"
timeout /t 2 /nobreak >nul
