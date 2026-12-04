param(
  [Parameter(Mandatory=$true)]
  [ValidateSet("play-pause", "play", "pause", "next", "previous")]
  [string]$Action
)

$vkMap = @{
  "play-pause" = 0xB3
  "play"       = 0xB3
  "pause"      = 0xB3
  "next"       = 0xB0
  "previous"   = 0xB1
}

$vk = [byte]$vkMap[$Action]

$signature = @"
[DllImport("user32.dll", SetLastError = true)]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
"@

$win32 = Add-Type -MemberDefinition $signature -Name "WaveRoomWin32Media" -Namespace "WaveRoom" -PassThru
$win32::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 25
$win32::keybd_event($vk, 0, 2, [UIntPtr]::Zero)
