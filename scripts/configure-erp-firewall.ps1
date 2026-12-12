[CmdletBinding()]
param([switch]$Elevated)

$ErrorActionPreference = 'Stop'
$applicationPorts = @(3000, 3001, 3002, 4000)

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Elevated'
    $process = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') `
        -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    exit $process.ExitCode
}

function Get-RulePorts {
    param($Rule)
    $filter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $Rule
    if ([string]$filter.Protocol -notin @('TCP', '6', 'Any', '256')) {
        return @()
    }
    $ports = @()
    foreach ($value in @($filter.LocalPort)) {
        foreach ($item in ([string]$value -split ',')) {
            $item = $item.Trim()
            if ($item -match '^\d+$') {
                $ports += [int]$item
            }
        }
    }
    return $ports
}

function Set-RuleToLanOnly {
    param($Rule)
    Set-NetFirewallRule -Name $Rule.Name -Enabled True -Action Allow -Profile Domain,Private | Out-Null
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $Rule
    if ([string]$portFilter.Protocol -in @('Any', '256')) {
        $portFilter | Set-NetFirewallPortFilter -Protocol TCP
    }
    Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $Rule |
        Set-NetFirewallAddressFilter -RemoteAddress LocalSubnet
}

$rules = @(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow)
$ruleRecords = @()
foreach ($rule in $rules) {
    $rulePorts = @(Get-RulePorts -Rule $rule)
    if ($rulePorts.Count -eq 1 -and $applicationPorts -contains $rulePorts[0]) {
        Set-RuleToLanOnly -Rule $rule
        $rule = Get-NetFirewallRule -Name $rule.Name
    } elseif (@($rulePorts | Where-Object { $applicationPorts -contains $_ }).Count -gt 0) {
        Write-Warning "Skipped composite firewall rule '$($rule.DisplayName)' because it also covers unrelated ports."
    }
    $ruleRecords += [pscustomobject]@{ Rule = $rule; Ports = $rulePorts }
}

foreach ($port in $applicationPorts) {
    $matchingRules = @($ruleRecords |
        Where-Object { $_.Ports.Count -eq 1 -and $_.Ports[0] -eq $port } |
        ForEach-Object { $_.Rule })
    $isRestricted = $false
    foreach ($rule in $matchingRules) {
        $addressFilter = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule
        $profileText = [string]$rule.Profile
        if ($profileText -match 'Domain' -and $profileText -match 'Private' -and
            @($addressFilter.RemoteAddress) -contains 'LocalSubnet') {
            $isRestricted = $true
            break
        }
    }
    if (-not $isRestricted) {
        $newRule = New-NetFirewallRule `
            -Name "PRAGMATICS_ERP_LAN_TCP_$port" `
            -DisplayName "PRAGMATICS ERP LAN TCP $port" `
            -Direction Inbound -Enabled True -Action Allow -Protocol TCP `
            -LocalPort $port -RemoteAddress LocalSubnet -Profile Domain,Private
        $ruleRecords += [pscustomobject]@{ Rule = $newRule; Ports = @($port) }
    }
}

$postgresRuleName = 'PRAGMATICS_Block_Remote_PostgreSQL_5432'
$postgresRule = Get-NetFirewallRule -Name $postgresRuleName -ErrorAction SilentlyContinue
if (-not $postgresRule) {
    New-NetFirewallRule `
        -Name $postgresRuleName `
        -DisplayName 'Block remote PostgreSQL access (TCP 5432)' `
        -Direction Inbound -Enabled True -Action Block -Protocol TCP `
        -LocalPort 5432 -RemoteAddress Any -Profile Any | Out-Null
} else {
    Set-NetFirewallRule -Name $postgresRuleName -Enabled True -Action Block -Profile Any | Out-Null
    Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $postgresRule |
        Set-NetFirewallAddressFilter -RemoteAddress Any
}

Write-Host 'Firewall rules configured: inbound TCP 3000, 3001, 3002, and 4000 are limited to LocalSubnet on Domain/Private profiles.'
Write-Host 'Inbound TCP 5432 is explicitly blocked from remote clients. PostgreSQL configuration and databases were not changed.'
