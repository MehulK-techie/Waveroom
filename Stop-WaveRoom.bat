@echo off
powershell -NoProfile -Command "$n=0; foreach($p in 3443,3000){ $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; $n++ } }; if ($n) { Write-Host 'WaveRoom stopped.' } else { Write-Host 'WaveRoom is not running.' }"
timeout /t 2 /nobreak >nul
