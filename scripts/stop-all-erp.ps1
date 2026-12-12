$ErrorActionPreference = 'Stop'
$stateFile = Join-Path $env:LOCALAPPDATA 'Pragmatics1\ERP-startup\started-processes.json'

if (-not (Test-Path $stateFile)) {
    Write-Host 'No processes started by START_ALL_ERP.bat are recorded. No processes were stopped.'
    exit 0
}

try {
    $state = Get-Content -Path $stateFile -Raw | ConvertFrom-Json
} catch {
    throw "Cannot safely read $stateFile. No processes were stopped."
}

$remainingServices = @()
foreach ($service in @($state.Services)) {
    $aliveOwnedProcesses = @()
    foreach ($owned in @($service.OwnedProcesses)) {
        try {
            $process = Get-Process -Id ([int]$owned.ProcessId) -ErrorAction Stop
            if ($process.StartTime.ToUniversalTime().Ticks -eq [long]$owned.StartTimeUtcTicks) {
                $aliveOwnedProcesses += [pscustomobject]@{
                    ProcessId = [int]$owned.ProcessId
                    StartTimeUtcTicks = [long]$owned.StartTimeUtcTicks
                    Depth = [int]$owned.Depth
                }
            }
        } catch { }
    }

    foreach ($owned in ($aliveOwnedProcesses | Sort-Object Depth -Descending)) {
        try {
            $process = Get-Process -Id $owned.ProcessId -ErrorAction Stop
            if ($process.StartTime.ToUniversalTime().Ticks -eq $owned.StartTimeUtcTicks) {
                Stop-Process -InputObject $process -Force -ErrorAction Stop
                Write-Host ("Stopped {0} process {1}." -f $service.Name, $owned.ProcessId)
            }
        } catch {
            if ($_.Exception.Message -notmatch 'Cannot find a process|not found') {
                Write-Warning ("Could not stop recorded process {0}: {1}" -f $owned.ProcessId, $_.Exception.Message)
                $remainingServices += $service
                break
            }
        }
    }
}

if ($remainingServices.Count -gt 0) {
    [pscustomobject]@{ Services = $remainingServices } |
        ConvertTo-Json -Depth 8 |
        Set-Content -Path $stateFile -Encoding UTF8
    Write-Warning 'Some recorded processes could not be stopped; their ownership records were retained.'
} else {
    Remove-Item -LiteralPath $stateFile -Force
    Write-Host 'Only processes recorded as started by START_ALL_ERP.bat were targeted. Pre-existing services were left untouched.'
}
