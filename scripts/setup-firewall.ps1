$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Start-Process powershell.exe -Verb RunAs -ArgumentList "-ExecutionPolicy Bypass -File `"$PSCommandPath`""
  exit
}

$rules = @(
  @{ Name = "WaveRoom HTTPS (3443)"; Port = 3443 },
  @{ Name = "WaveRoom HTTP (3000)"; Port = 3000 }
)

foreach ($r in $rules) {
  $existing = Get-NetFirewallRule -DisplayName $r.Name -ErrorAction SilentlyContinue
  if (-not $existing) {
    New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Protocol TCP -LocalPort $r.Port -Action Allow -Profile Any | Out-Null
    Write-Host "Added: $($r.Name)" -ForegroundColor Green
  } else {
    Set-NetFirewallRule -DisplayName $r.Name -Profile Any -Enabled True | Out-Null
    Write-Host "Verified: $($r.Name)" -ForegroundColor DarkGray
  }
}

$nodePath = (Get-Command node -ErrorAction SilentlyContinue).Source
if ($nodePath) {
  $nodeRule = Get-NetFirewallRule -DisplayName "WaveRoom Node Runtime" -ErrorAction SilentlyContinue
  if (-not $nodeRule) {
    New-NetFirewallRule -DisplayName "WaveRoom Node Runtime" -Direction Inbound -Program $nodePath -Action Allow -Profile Any | Out-Null
    Write-Host "Added: WaveRoom Node Runtime" -ForegroundColor Green
  }
}

Write-Host "Windows Firewall is ready for WaveRoom." -ForegroundColor Cyan
Start-Sleep -Seconds 2
