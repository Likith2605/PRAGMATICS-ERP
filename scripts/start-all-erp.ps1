[CmdletBinding()]
param(
    [switch]$NoOpenBrowser
)

$ErrorActionPreference = 'Stop'
$lanAddress = '192.168.1.200'
$erpRoot = Split-Path -Parent $PSScriptRoot
$legacyRoot = 'E:\mern-complaint-system\mern-complaint-system'
$qualityServer = @('D:\QualityApp\server', 'E:\QualityApp\server') |
    Where-Object { Test-Path (Join-Path $_ 'package.json') } |
    Select-Object -First 1
$stateDirectory = Join-Path $env:LOCALAPPDATA 'Pragmatics1\ERP-startup'
$stateFile = Join-Path $stateDirectory 'started-processes.json'
$logDirectory = Join-Path $stateDirectory 'logs'

function Test-LanConfiguration {
    $addresses = @(Get-NetIPAddress -IPAddress $lanAddress -ErrorAction SilentlyContinue)
    if ($addresses.Count -eq 0) {
        throw "The server does not currently have $lanAddress assigned. Configure the Wi-Fi or Ethernet adapter before starting LAN services."
    }

    foreach ($address in $addresses) {
        if ($address.PrefixOrigin -ne 'Manual') {
            Write-Warning "$lanAddress is not manually configured on $($address.InterfaceAlias). Confirm the router or network configuration keeps this address reserved."
        }
        $profile = Get-NetConnectionProfile -InterfaceIndex $address.InterfaceIndex -ErrorAction SilentlyContinue
        if ($profile -and $profile.NetworkCategory -eq 'Public') {
            throw "The $($address.InterfaceAlias) network profile is Public. Set it to Private or Domain before allowing LAN access."
        }
    }
}

function Test-PortListening {
    param([int]$Port)

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne(1200)) {
            return $false
        }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Test-ServiceHealth {
    param($Service)

    try {
        $response = Invoke-WebRequest -Uri $Service.HealthUrl -UseBasicParsing -TimeoutSec 5
        if ($response.StatusCode -lt 200 -or $response.StatusCode -ge 300) {
            return $false
        }
        if ($Service.Kind -eq 'frontend') {
            return $response.Content -match '<div id="root">'
        }

        $body = $response.Content | ConvertFrom-Json
        switch ($Service.Kind) {
            'legacy-backend' { return $body.status -eq 'healthy' }
            'pragmatics-backend' { return $body.status -eq 'ok' -and $body.database.connected -eq $true }
            'quality-backend' { return $body.ok -eq $true -and $body.database.ok -eq $true }
        }
    } catch {
        return $false
    }
    return $false
}

function Test-LanFirewallRule {
    param([int]$Port, [string[]]$DisplayNames)

    foreach ($displayName in $DisplayNames) {
        $rules = @(Get-NetFirewallRule -DisplayName $displayName -ErrorAction SilentlyContinue |
            Where-Object { $_.Direction -eq 'Inbound' -and $_.Enabled -eq 'True' -and $_.Action -eq 'Allow' })
        foreach ($rule in $rules) {
            $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
            $addressFilter = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
            $profileText = [string]$rule.Profile
            if ($portFilter.Protocol -eq 'TCP' -and
                @($portFilter.LocalPort) -contains [string]$Port -and
                $profileText -match 'Domain' -and $profileText -match 'Private' -and
                @($addressFilter.RemoteAddress) -contains 'LocalSubnet') {
                return $true
            }
        }
    }
    return $false
}

function Test-PostgreSqlFirewallBlock {
    $rule = Get-NetFirewallRule -Name 'PRAGMATICS_Block_Remote_PostgreSQL_5432' `
        -ErrorAction SilentlyContinue
    if (-not $rule -or $rule.Action -ne 'Block') {
        return $false
    }
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
    $addressFilter = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
    return $portFilter.Protocol -eq 'TCP' -and
        @($portFilter.LocalPort) -contains '5432' -and
        @($addressFilter.RemoteAddress) -contains 'Any'
}

function Wait-ServiceHealth {
    param($Service, [int]$ProcessId)

    for ($attempt = 0; $attempt -lt 90; $attempt++) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
            throw "$($Service.Name) launcher process exited before its health check passed. See $($Service.StdoutLog) and $($Service.StderrLog)."
        }
        if (Test-ServiceHealth -Service $Service) {
            return
        }
        Start-Sleep -Seconds 2
    }
    throw "$($Service.Name) did not become healthy within 180 seconds. See $($Service.StdoutLog) and $($Service.StderrLog)."
}

function Get-ProcessTree {
    param([int]$RootProcessId)

    $processes = @(Get-CimInstance -ClassName Win32_Process)
    $childrenByParent = @{}
    foreach ($process in $processes) {
        $parentId = [string]$process.ParentProcessId
        if (-not $childrenByParent.ContainsKey($parentId)) {
            $childrenByParent[$parentId] = @()
        }
        $childrenByParent[$parentId] += [int]$process.ProcessId
    }

    $queue = New-Object 'System.Collections.Generic.Queue[object]'
    $queue.Enqueue([pscustomobject]@{ ProcessId = $RootProcessId; Depth = 0 })
    $seen = @{}
    $result = @()
    while ($queue.Count -gt 0) {
        $entry = $queue.Dequeue()
        if ($seen.ContainsKey([string]$entry.ProcessId)) {
            continue
        }
        $seen[[string]$entry.ProcessId] = $true
        try {
            $process = Get-Process -Id $entry.ProcessId -ErrorAction Stop
            $result += [pscustomobject]@{
                ProcessId = [int]$entry.ProcessId
                StartTimeUtcTicks = $process.StartTime.ToUniversalTime().Ticks
                Depth = [int]$entry.Depth
            }
        } catch {
            continue
        }
        $key = [string]$entry.ProcessId
        if ($childrenByParent.ContainsKey($key)) {
            foreach ($childId in $childrenByParent[$key]) {
                $queue.Enqueue([pscustomobject]@{ ProcessId = [int]$childId; Depth = [int]$entry.Depth + 1 })
            }
        }
    }
    return $result
}

function Save-StartedServices {
    param($Services)

    if (-not (Test-Path $stateDirectory)) {
        New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
    }
    [pscustomobject]@{ Services = @($Services) } |
        ConvertTo-Json -Depth 8 |
        Set-Content -Path $stateFile -Encoding UTF8
}

function Invoke-ProductionBuild {
    Push-Location $erpRoot
    try {
        Write-Host 'Building PRAGMATICS1 production frontend...'
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            throw "PRAGMATICS1 production build failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }
}

Test-LanConfiguration
foreach ($requiredPath in @(
    (Join-Path $legacyRoot 'server\package.json'),
    (Join-Path $legacyRoot 'client\package.json'),
    (Join-Path $erpRoot 'package.json'),
    (Join-Path $erpRoot 'dist'),
    (Join-Path $qualityServer 'package.json')
)) {
    if (-not $requiredPath -or -not (Test-Path $requiredPath)) {
        throw "Required application path is missing: $requiredPath"
    }
}

Invoke-ProductionBuild
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null

$services = @(
    [pscustomobject]@{
        Name = 'Old Vyavastha backend'; Kind = 'legacy-backend'; Port = 3002
        Directory = $legacyRoot; Command = 'npm run server'
        HealthUrl = 'http://127.0.0.1:3002/api/health'
        Environment = @{ PORT = '3002' }
    },
    [pscustomobject]@{
        Name = 'Old Vyavastha frontend'; Kind = 'frontend'; Port = 3000
        Directory = $legacyRoot
        Command = 'set "HOST=0.0.0.0" && set "PORT=3000" && npm run client'
        HealthUrl = 'http://127.0.0.1:3000/'
        Environment = @{
            BROWSER = 'none'
            REACT_APP_API_URL = "http://${lanAddress}:3002/api"
            REACT_APP_SERVER_URL = "http://${lanAddress}:3002"
        }
    },
    [pscustomobject]@{
        Name = 'PRAGMATICS1 production server'; Kind = 'pragmatics-backend'; Port = 3001
        Directory = $erpRoot; Command = 'npm run server'
        HealthUrl = 'http://127.0.0.1:3001/api/health'
        Environment = @{ ERP_SKIP_STARTUP_MIGRATIONS = '1' }
    },
    [pscustomobject]@{
        Name = 'QualityApp sync server'; Kind = 'quality-backend'; Port = 4000
        Directory = $qualityServer; Command = 'npm start'
        HealthUrl = 'http://127.0.0.1:4000/api/health'
        Environment = @{
            PORT = '4000'
            QC_SKIP_DATABASE_INITIALIZATION = '1'
        }
    }
)

$trackedServices = @()
if (Test-Path $stateFile) {
    try {
        $priorState = Get-Content -Path $stateFile -Raw | ConvertFrom-Json
        foreach ($tracked in @($priorState.Services)) {
            if (-not $tracked) { continue }
            $alive = $false
            foreach ($owned in @($tracked.OwnedProcesses)) {
                try {
                    $running = Get-Process -Id ([int]$owned.ProcessId) -ErrorAction Stop
                    if ($running.StartTime.ToUniversalTime().Ticks -eq [long]$owned.StartTimeUtcTicks) {
                        $alive = $true
                        break
                    }
                } catch { }
            }
            if ($alive) {
                $trackedServices += $tracked
            }
        }
    } catch {
        throw "Cannot safely read the process ownership file $stateFile. Do not delete it unless you have verified its recorded processes."
    }
}

foreach ($service in $services) {
    Write-Host "Checking $($service.Name) on port $($service.Port)..."
    if (Test-PortListening -Port $service.Port) {
        if (-not (Test-ServiceHealth -Service $service)) {
            throw "Port $($service.Port) is already occupied but does not pass the $($service.Name) health check. No duplicate process was started."
        }
        Write-Host "  Healthy service already running; leaving it untouched."
        continue
    }

    $stdoutLog = Join-Path $logDirectory (($service.Name -replace '[^A-Za-z0-9]+', '-') + '.out.log')
    $stderrLog = Join-Path $logDirectory (($service.Name -replace '[^A-Za-z0-9]+', '-') + '.err.log')
    $service | Add-Member -NotePropertyName StdoutLog -NotePropertyValue $stdoutLog -Force
    $service | Add-Member -NotePropertyName StderrLog -NotePropertyValue $stderrLog -Force

    $previousEnvironment = @{}
    try {
        foreach ($key in $service.Environment.Keys) {
            $previousEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            [Environment]::SetEnvironmentVariable($key, [string]$service.Environment[$key], 'Process')
        }
        $process = Start-Process -FilePath $env:ComSpec `
            -ArgumentList @('/d', '/c', $service.Command) `
            -WorkingDirectory $service.Directory `
            -WindowStyle Hidden `
            -RedirectStandardOutput $stdoutLog `
            -RedirectStandardError $stderrLog `
            -PassThru
    } finally {
        foreach ($key in $previousEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($key, $previousEnvironment[$key], 'Process')
        }
    }

    $ownedProcesses = @(Get-ProcessTree -RootProcessId $process.Id)
    $trackedServices += [pscustomobject]@{
        Name = $service.Name
        RootProcessId = [int]$process.Id
        OwnedProcesses = $ownedProcesses
    }
    Save-StartedServices -Services $trackedServices
    Wait-ServiceHealth -Service $service -ProcessId $process.Id
    $ownedProcesses = @(Get-ProcessTree -RootProcessId $process.Id)
    $trackedServices[-1].OwnedProcesses = $ownedProcesses
    Save-StartedServices -Services $trackedServices
    Write-Host "  Started and healthy."
}

$urlStatus = @(
    [pscustomobject]@{ Name = 'Old Vyavastha'; Url = "http://${lanAddress}:3000" },
    [pscustomobject]@{ Name = 'PRAGMATICS1'; Url = "http://${lanAddress}:3001" },
    [pscustomobject]@{ Name = 'QualityApp sync'; Url = "http://${lanAddress}:4000/api/health" }
)
Write-Host ''
Write-Host 'ERP service status:'
foreach ($item in $urlStatus) {
    Write-Host ("  {0}: {1}" -f $item.Name, $item.Url)
}
Write-Host '  Old Vyavastha backend: http://192.168.1.200:3002'
$firewallConfigured =
    (Test-LanFirewallRule -Port 3000 -DisplayNames @('PRAGMATICS ERP LAN TCP 3000')) -and
    (Test-LanFirewallRule -Port 3001 -DisplayNames @(
        'Pragmatics ERP - Production Web & API (Port 3001)',
        'PRAGMATICS ERP LAN TCP 3001'
    )) -and
    (Test-LanFirewallRule -Port 3002 -DisplayNames @('PRAGMATICS ERP LAN TCP 3002')) -and
    (Test-LanFirewallRule -Port 4000 -DisplayNames @(
        'PRAGMATICS ERP LAN TCP 4000',
        'QualityApp Node Server 4000',
        'QualityCheck Sync Server 4000',
        'QualityApp Mobile Sync Server (Port 4000)'
    )) -and
    (Test-PostgreSqlFirewallBlock)
if ($firewallConfigured) {
    Write-Host 'LAN firewall: application ports are scoped to LocalSubnet; PostgreSQL remote access is blocked.'
} else {
    Write-Warning 'Firewall rules are missing or too broad. Run CONFIGURE_ERP_FIREWALL.bat as administrator.'
}

if (-not $NoOpenBrowser) {
    Start-Process -FilePath "http://${lanAddress}:3001"
}
