$ErrorActionPreference = "SilentlyContinue"

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

  function Invoke-Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(1500) | Out-Null
    return $netTask.Result
  }

  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
  $mgr = Invoke-Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  if (-not $mgr) { exit 0 }

  $session = $mgr.GetCurrentSession()
  if (-not $session) { exit 0 }

  $props = Invoke-Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $pb = $session.GetPlaybackInfo()

  if ($props -and $props.Title) {
    $status = if ($pb) { "$($pb.PlaybackStatus)" } else { "Playing" }
    $title  = ($props.Title -replace "`r|`n|\|\|\|", " ").Trim()
    $artist = ($props.Artist -replace "`r|`n|\|\|\|", " ").Trim()
    $appId  = ($session.SourceAppUserModelId -replace "`r|`n|\|\|\|", " ").Trim()
    Write-Output "$status|||$title|||$artist|||$appId"
  }
} catch {
  exit 0
}
