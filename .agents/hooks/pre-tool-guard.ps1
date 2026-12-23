#Requires -Version 5.1
param(
    [string]$SettingsPath
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Write-Allow {
    [Console]::Out.WriteLine('{}')
    exit 0
}

function Write-Deny {
    param([Parameter(Mandatory)][string]$Reason)
    $json = [ordered]@{
        decision = 'deny'
        reason   = $Reason
    } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($json)
    exit 0
}

function ConvertTo-GlobRegex {
    param(
        [Parameter(Mandatory)][string]$Pattern,
        [switch]$AllowAnyDepth
    )
    $p = $Pattern.Replace('\', '/')
    if ($p.StartsWith('./')) { $p = $p.Substring(2) }

    if ($p.StartsWith('**/')) {
        $prefix = '^(?:.*/)?'
        $body = $p.Substring(3)
    }
    elseif ($p.StartsWith('/')) {
        $prefix = '^'
        $body = $p.Substring(1)
    }
    elseif ($AllowAnyDepth) {
        $prefix = '^(?:.*/)?'
        $body = $p
    }
    else {
        $prefix = '^'
        $body = $p
    }

    $regex = $prefix
    $i = 0
    while ($i -lt $body.Length) {
        $ch = $body[$i]
        if ($ch -eq '*' -and ($i + 1) -lt $body.Length -and $body[$i + 1] -eq '*') {
            $regex += '.*'
            $i += 2
        }
        elseif ($ch -eq '*') {
            $regex += '[^/]*'
            $i += 1
        }
        elseif ($ch -eq '?') {
            $regex += '[^/]'
            $i += 1
        }
        else {
            $regex += [regex]::Escape([string]$ch)
            $i += 1
        }
    }
    return ($regex + '$')
}

function Get-DenyRules {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return @()
    }
    $doc = [IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding($false))) | ConvertFrom-Json
    if ($null -eq $doc -or -not $doc.PSObject.Properties['permissions'] -or $null -eq $doc.permissions) {
        return @()
    }
    if (-not $doc.permissions.PSObject.Properties['deny'] -or $null -eq $doc.permissions.deny) {
        return @()
    }
    return @($doc.permissions.deny | ForEach-Object { [string]$_ })
}

$raw = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($raw)) {
    Write-Allow
}

try {
    $payload = $raw | ConvertFrom-Json
}
catch {
    Write-Allow
}

if ($null -eq $payload -or -not $payload.PSObject.Properties['toolCall'] -or $null -eq $payload.toolCall) {
    Write-Allow
}

$toolCall = $payload.toolCall
if (-not $toolCall.PSObject.Properties['name'] -or -not $toolCall.PSObject.Properties['args'] -or $null -eq $toolCall.args) {
    Write-Allow
}

$effectiveSettings = if (-not [string]::IsNullOrWhiteSpace($SettingsPath)) {
    $SettingsPath
}
else {
    Join-Path (Split-Path -Parent $PSScriptRoot) 'settings.json'
}

try {
    $denyRules = @(Get-DenyRules -Path $effectiveSettings)
}
catch {
    Write-Allow
}

if ($denyRules.Count -eq 0) {
    Write-Allow
}

$toolName = [string]$toolCall.name
$argsObj = $toolCall.args

if ($toolName -eq 'read_file') {
    if (-not $argsObj.PSObject.Properties['Path'] -or $null -eq $argsObj.Path) {
        Write-Allow
    }
    $path = ([string]$argsObj.Path).Replace('\', '/')
    if ($path.StartsWith('./')) { $path = $path.Substring(2) }
    $slashIdx = $path.LastIndexOf('/')
    $leaf = if ($slashIdx -ge 0) { $path.Substring($slashIdx + 1) } else { $path }

    $readPatterns = @($denyRules | ForEach-Object {
        if ($_ -cmatch '^read_file\((.+)\)$') { $Matches[1] }
    })

    $explicitlyDeniesExample = @($readPatterns | Where-Object { $_ -ilike '*.env.example*' }).Count -gt 0
    if ($leaf -ieq '.env.example' -and -not $explicitlyDeniesExample) {
        Write-Allow
    }

    foreach ($pat in $readPatterns) {
        if ($path -imatch (ConvertTo-GlobRegex -Pattern $pat)) {
            Write-Deny -Reason "Reading '$leaf' is blocked by workspace PreToolUse guard (rule: read_file($pat))."
        }
    }

    $hasEnvVariantRule = @($readPatterns | Where-Object { $_ -imatch '\.env\.' }).Count -gt 0
    if ($hasEnvVariantRule -and $leaf -ilike '.env.*') {
        Write-Deny -Reason "Reading '$leaf' is blocked by workspace PreToolUse guard (never read .env files)."
    }

    Write-Allow
}

if ($toolName -eq 'edit_file' -or $toolName -eq 'write_file') {
    if (-not $argsObj.PSObject.Properties['Path'] -or $null -eq $argsObj.Path) {
        Write-Allow
    }
    $path = ([string]$argsObj.Path).Replace('\', '/')
    if ($path.StartsWith('./')) { $path = $path.Substring(2) }

    $prefix = "^$([regex]::Escape($toolName))\((.+)\)$"
    foreach ($rule in $denyRules) {
        if ($rule -cmatch $prefix) {
            $pat = $Matches[1]
            if ($path -imatch (ConvertTo-GlobRegex -Pattern $pat -AllowAnyDepth)) {
                Write-Deny -Reason "Modifying '$path' is blocked by workspace PreToolUse guard (rule: $rule)."
            }
        }
    }

    Write-Allow
}

if ($toolName -eq 'run_command') {
    if (-not $argsObj.PSObject.Properties['CommandLine'] -or $null -eq $argsObj.CommandLine) {
        Write-Allow
    }
    $cmd = [string]$argsObj.CommandLine

    $prefixRegexes = New-Object System.Collections.Generic.List[string]
    $globRegexes = New-Object System.Collections.Generic.List[string]
    $hasEnvCmdRule = $false

    foreach ($rule in $denyRules) {
        if ($rule -cnotmatch '^command\((.+)\)$') { continue }
        $pat = $Matches[1]
        if ($pat -imatch '^\*\s+(?:\./|\*/)?\.env(?:\s+\*)?$') {
            $hasEnvCmdRule = $true
            continue
        }
        if ($pat.EndsWith(' *') -and -not $pat.StartsWith('* ')) {
            $body = $pat.Substring(0, $pat.Length - 2).Trim()
            $tokens = @($body -split '\s+' | ForEach-Object { [regex]::Escape($_) })
            if ($tokens.Count -gt 0) {
                $prefixRegexes.Add('(?i)^' + ($tokens -join '\s+') + '(?:\s|$)')
            }
        }
        else {
            $g = [regex]::Escape($pat).Replace('\*', '.*').Replace('\?', '.')
            $globRegexes.Add('(?i)^' + $g + '$')
        }
    }

    $envTokenRegex = '(?i)(?:^|[\s"''=<>])(?:[^\s"''=<>]*[\\/])?\.env(?:\.(?!example(?:$|[\s"''&|;<>]))[^\s"''&|;<>]*)?(?=$|[\s"''&|;<>])'
    $segments = $cmd -split '(?:\|\||&&|[;|\r\n])'

    foreach ($rawSeg in $segments) {
        $seg = $rawSeg.Trim()
        if ([string]::IsNullOrEmpty($seg)) {
            continue
        }
        foreach ($rx in $prefixRegexes) {
            if ($seg -match $rx) {
                Write-Deny -Reason "Command blocked by workspace PreToolUse guard."
            }
        }
        foreach ($rx in $globRegexes) {
            if ($seg -match $rx) {
                Write-Deny -Reason "Command blocked by workspace PreToolUse guard."
            }
        }
        if ($hasEnvCmdRule -and $seg -match $envTokenRegex) {
            Write-Deny -Reason "Command referencing .env file is blocked by workspace PreToolUse guard."
        }
    }

    Write-Allow
}

Write-Allow
