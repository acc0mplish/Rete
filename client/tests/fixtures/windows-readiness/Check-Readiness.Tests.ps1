#Requires -Version 7.4
$ErrorActionPreference = 'Stop'

$tokens = $null
$parseErrors = $null
$source = Join-Path $PSScriptRoot 'Check-Readiness.ps1'
try {
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        $source, [ref]$tokens, [ref]$parseErrors)
} catch {
    throw 'Cannot parse the readiness script.'
}
if ($parseErrors.Count -ne 0) {
    throw 'Readiness script has syntax errors.'
}

$definitions = @($ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        ($node.Name -split ':')[-1] -ieq 'Read-ReteReadiness'
}, $true))
if ($definitions.Count -ne 1 -or $definitions[0].Name -cne 'Read-ReteReadiness' -or
    $definitions[0].Parent.Parent -ne $ast -or $definitions[0].IsFilter -or
    $definitions[0].IsWorkflow) {
    throw 'Expected one top-level Read-ReteReadiness function.'
}

# Compile only the selected definition in a child scope, preserving inline parameters.
try {
    $validator = [scriptblock]::Create(
        $definitions[0].Extent.Text + "`nRead-ReteReadiness @args")
} catch {
    throw 'Cannot compile the readiness function.'
}

$version = '0.5.7'
$startedAt = [long]1700000000000
$finishedAt = $startedAt + 45000
$sampledAt = $startedAt + 1
$json = '{"schemaVersion":1,"id":"local-check","generation":1,"os":"windows","profile":"full","version":"0.5.7","sampledAt":' +
    $sampledAt + ',"checks":{"install":"system","service":"running","tray":"unknown","session":"unknown"}}'
$line = $json + "`n"
$checks = 0

function Assert-Readiness {
    param([string]$Case, [string]$InputText, [string]$Expected,
        [string]$ExpectedVersion = $version)
    $records = [System.Collections.Generic.List[object]]::new()
    $rejected = $false
    $ErrorActionPreference = 'Continue'
    $VerbosePreference = 'Continue'
    $DebugPreference = 'Continue'
    $InformationPreference = 'Continue'
    try {
        & $validator $InputText $ExpectedVersion $startedAt $finishedAt *>&1 |
            ForEach-Object { $records.Add($_) }
    } catch {
        $rejected = $true
    }
    if ($PSBoundParameters.ContainsKey('Expected')) {
        if ($rejected -or $records.Count -ne 1 -or $records[0] -isnot [string] -or
            $records[0] -cne $Expected) {
            throw "Readiness acceptance failed ($Case)."
        }
    } elseif (-not $rejected -or $records.Count -ne 0) {
        throw "Readiness rejection failed ($Case)."
    }
    $script:checks++
}

foreach ($pair in @('system running', 'system stopped', 'system unknown',
        'user not-applicable', 'unknown unknown')) {
    $install, $service = $pair.Split(' ')
    $body = $json.Replace('"system"', '"' + $install + '"').Replace('"running"', '"' + $service + '"')
    $expected = "install=$install service=$service tray=unknown session=unknown"
    Assert-Readiness "$pair LF" ($body + "`n") -Expected $expected
    Assert-Readiness "$pair CRLF" ($body + "`r`n") -Expected $expected
}
$systemResult = 'install=system service=running tray=unknown session=unknown'
Assert-Readiness 'inclusive start and maximum age' ($line.Replace("$sampledAt", "$startedAt")) -Expected $systemResult
Assert-Readiness 'inclusive finish' ($line.Replace("$sampledAt", "$finishedAt")) -Expected $systemResult
Assert-Readiness 'different expected version' ($line.Replace($version, '0.5.8')) -Expected $systemResult -ExpectedVersion '0.5.8'

$invalid = [ordered]@{
    'empty output' = ''
    'empty line' = "`n"
    'missing LF' = $json
    'lone CR' = $json + "`r"
    'extra line' = $line + "`n"
    'extra stdout before JSON' = "diagnostic`n" + $line
    'extra stdout after JSON' = $line + "diagnostic`n"
    'redirected diagnostic merged into stdout' = $json + " warning`n"
    'second document on another line' = $line + $line
    'second document on same line' = $json + ' {}' + "`n"
    'embedded newline' = "{`n" + $line.Substring(1)
    'embedded CR' = "{`r" + $line.Substring(1)
    'malformed JSON' = $json.Substring(0, $json.Length - 1) + "`n"
    'oversized JSON' = '{' + (' ' * 1048576) + $line.Substring(1)
    'trailing comma' = $json.Insert($json.Length - 1, ',') + "`n"
    'JSON comment' = '/* diagnostic */' + $line
    'empty object' = "{}`n"
    'array root' = '[' + $json + "]`n"
    'null root' = "null`n"
    'schema mismatch' = $line.Replace('"schemaVersion":1', '"schemaVersion":2')
    'schema string' = $line.Replace('"schemaVersion":1', '"schemaVersion":"1"')
    'wrong generation' = $line.Replace('"generation":1', '"generation":2')
    'boolean generation' = $line.Replace('"generation":1', '"generation":true')
    'wrong id' = $line.Replace('"local-check"', '"other-check"')
    'id case mismatch' = $line.Replace('"local-check"', '"Local-Check"')
    'wrong os' = $line.Replace('"windows"', '"linux"')
    'os case mismatch' = $line.Replace('"windows"', '"Windows"')
    'wrong profile' = $line.Replace('"full"', '"basic"')
    'wrong version' = $line.Replace($version, '0.5.8')
    'empty version' = $line.Replace($version, '')
    'string sample' = $line.Replace("$sampledAt", '"' + $sampledAt + '"')
    'fractional sample' = $line.Replace("$sampledAt", "$sampledAt.5")
    'overflowing sample' = $line.Replace("$sampledAt", '9223372036854775808')
    'zero sample' = $line.Replace("$sampledAt", '0')
    'future sample' = $line.Replace("$sampledAt", "$($finishedAt + 1)")
    'duplicate top field' = '{"schemaVersion":1,' + $line.Substring(1)
    'escaped duplicate top field' = '{"schema\u0056ersion":1,' + $line.Substring(1)
    'unknown top field' = '{"extra":0,' + $line.Substring(1)
    'wrong top field case' = $line.Replace('"schemaVersion"', '"SchemaVersion"')
    'null checks' = $line.Substring(0, $line.IndexOf('"checks":') + 9) + "null}`n"
    'array checks' = $line.Substring(0, $line.IndexOf('"checks":') + 9) + "[]}`n"
    'empty checks' = $line.Substring(0, $line.IndexOf('"checks":') + 9) + "{}}`n"
    'unknown nested field' = $line.Replace('"checks":{', '"checks":{"extra":0,')
    'duplicate nested field' = $line.Replace('"checks":{', '"checks":{"install":"system",')
    'wrong nested field case' = $line.Replace('"install"', '"Install"')
    'empty install' = $line.Replace('"system"', '""')
    'unknown install value' = $line.Replace('"system"', '"portable"')
    'null service' = $line.Replace('"running"', 'null')
    'wrong system service' = $line.Replace('"running"', '"not-applicable"')
    'wrong user service' = $line.Replace('"system"', '"user"')
    'wrong unknown service' = $line.Replace('"system"', '"unknown"')
    'wrong tray' = $line.Replace('"tray":"unknown"', '"tray":"running"')
    'wrong session' = $line.Replace('"session":"unknown"', '"session":"active"')
}
foreach ($case in $invalid.Keys) {
    Assert-Readiness $case $invalid[$case]
}

foreach ($field in @('schemaVersion', 'id', 'generation', 'os', 'profile', 'version',
        'sampledAt', 'install', 'service', 'tray', 'session')) {
    $property = '"' + $field + '":(?:"[^"]*"|[0-9]+)'
    Assert-Readiness "missing $field" ($line -creplace ($property + ',|,' + $property), '')
}
Assert-Readiness 'missing checks' ($line.Substring(0, $line.IndexOf(',"checks":')) + "}`n")

# Vary the clock window independently of the sample to isolate both rejection rules.
& {
    $startedAt--
    Assert-Readiness 'age exceeds limit inside window' ($line.Replace("$sampledAt", "$startedAt"))
}
& {
    $finishedAt--
    Assert-Readiness 'sample is fresh but precedes launch' ($line.Replace("$sampledAt", "$($startedAt - 1)"))
}
Assert-Readiness 'valid after rejections' $line -Expected $systemResult

"Readiness regression passed ($checks checks)."
