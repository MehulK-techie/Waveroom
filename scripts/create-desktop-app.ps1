$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $RepoDir "Start-WaveRoom.bat"
$WshShell = New-Object -ComObject WScript.Shell

$DesktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "WaveRoom.lnk"
$sc1 = $WshShell.CreateShortcut($DesktopLnk)
$sc1.TargetPath = $Launcher
$sc1.WorkingDirectory = $RepoDir
$sc1.Description = "WaveRoom"
$sc1.IconLocation = "$env:SystemRoot\System32\imageres.dll,109"
$sc1.WindowStyle = 7
$sc1.Save()

$StartMenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "WaveRoom"
if (-not (Test-Path $StartMenuDir)) { New-Item -ItemType Directory -Path $StartMenuDir | Out-Null }
$StartLnk = Join-Path $StartMenuDir "WaveRoom.lnk"
$sc2 = $WshShell.CreateShortcut($StartLnk)
$sc2.TargetPath = $Launcher
$sc2.WorkingDirectory = $RepoDir
$sc2.Description = "WaveRoom"
$sc2.IconLocation = "$env:SystemRoot\System32\imageres.dll,109"
$sc2.WindowStyle = 7
$sc2.Save()

Write-Host "Pinned WaveRoom to Desktop and Start Menu." -ForegroundColor Green
Start-Sleep -Seconds 2
