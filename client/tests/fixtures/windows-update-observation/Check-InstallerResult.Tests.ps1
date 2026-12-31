#Requires -Version 7.4
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$checks = 0

function Get-InstallerResultBody([string]$Source) {
    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput(
        $Source, [ref]$tokens, [ref]$parseErrors
    )
    if ($parseErrors.Count -ne 0) {
        throw [System.IO.InvalidDataException]::new('Invalid PowerShell syntax.')
    }

    $definitions = @($ast.FindAll({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            ($node.Name -split ':')[-1] -ieq 'Test-ReteInstallerResult'
    }, $true))
    if ($definitions.Count -ne 1 -or
        $definitions[0].Name -cne 'Test-ReteInstallerResult' -or
        $definitions[0].Parent -ne $ast.EndBlock) {
        throw [System.IO.InvalidDataException]::new('Expected one top-level Test-ReteInstallerResult.')
    }
    return $definitions[0].Body.GetScriptBlock()
}

function Assert-SourceRejected([string]$Label, [string]$Source, [string]$Reason) {
    $rejected = $false
    try {
        $null = Get-InstallerResultBody $Source
    }
    catch [System.IO.InvalidDataException] {
        if ($_.Exception.Message -cne $Reason) {
            throw "FAIL [$Label]: unexpected rejection."
        }
        $rejected = $true
    }
    if (-not $rejected) {
        throw "FAIL [$Label]: source was accepted."
    }
}

function Assert-InstallerResult(
    [string]$Label, [scriptblock]$Body, [AllowNull()][string]$Text, [bool]$Expected
) {
    # Bind Text in this scope for an inline function parameter. Passing it also
    # supports an equivalent definition with a param block inside the body.
    try {
        $results = @(& $Body $Text *>&1)
    }
    catch {
        throw "FAIL [$Label]: function invocation threw."
    }
    if ($results.Count -ne 1 -or $results[0] -isnot [bool] -or $results[0] -ne $Expected) {
        throw [System.IO.InvalidDataException]::new(
            "FAIL [$Label]: expected one Boolean result equal to $Expected."
        )
    }
}

$definition = 'function Test-ReteInstallerResult([string]$Text) { return ($Text -ceq "probe") }'
$missingFunction = 'Expected one top-level Test-ReteInstallerResult.'
$sourceCases = @(
    @{ Label = 'syntax error outside function'; Source = "$definition`nif ("; Reason = 'Invalid PowerShell syntax.' }
    @{ Label = 'syntax error inside function'; Source = 'function Test-ReteInstallerResult { if ( }'; Reason = 'Invalid PowerShell syntax.' }
    @{ Label = 'missing function'; Source = 'function Other { return $true }'; Reason = $missingFunction }
    @{ Label = 'wrong function name'; Source = $definition.Replace('InstallerResult', 'InstallerStatus'); Reason = $missingFunction }
    @{ Label = 'duplicate function name'; Source = "$definition`n$definition"; Reason = $missingFunction }
    @{ Label = 'case-insensitive shadow'; Source = "$definition`n$($definition.ToLowerInvariant())"; Reason = $missingFunction }
    @{ Label = 'nested duplicate'; Source = "$definition`nfunction Other { $definition }"; Reason = $missingFunction }
    @{ Label = 'nested function only'; Source = "function Other { $definition }"; Reason = $missingFunction }
)
foreach ($case in $sourceCases) {
    Assert-SourceRejected @case
    $checks++
}

$probe = Get-InstallerResultBody ('throw "Top-level sentinel"' + "`n" + $definition)
Assert-InstallerResult 'only extracted body executes' $probe 'probe' $true
$checks++

$outputCases = [ordered]@{
    'no result' = { return }
    'wrong result type' = { return 'True' }
    'duplicate results' = { $true; $true }
    'extra success-stream output' = { 'extra'; $true }
    'warning merged by redirection' = { Write-Warning 'extra'; $true }
    'information merged by redirection' = { Write-Host 'extra'; $true }
}
foreach ($case in $outputCases.GetEnumerator()) {
    $rejected = $false
    try {
        Assert-InstallerResult $case.Key $case.Value '' $true
    }
    catch [System.IO.InvalidDataException] {
        if ($_.Exception.Message -cne "FAIL [$($case.Key)]: expected one Boolean result equal to True.") {
            throw "FAIL [$($case.Key)]: unexpected rejection."
        }
        $rejected = $true
    }
    if (-not $rejected) {
        throw "FAIL [$($case.Key)]: output was accepted."
    }
    $checks++
}

$scriptPath = Join-Path $PSScriptRoot 'Check-InstallerResult.ps1'
try {
    $source = [System.IO.File]::ReadAllText($scriptPath)
    $body = Get-InstallerResultBody $source
}
catch {
    throw 'FAIL [production source]: expected readable, valid PowerShell with one top-level Test-ReteInstallerResult.'
}

$name = 'update::install::windows_process_tests::observes_self_child'
$header = 'running 1 test'
$testLine = "test $name ... ok"
$terminal = 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 42 filtered out; finished in 0.01s'
$stdout = "`n$header`n$testLine`n`n$terminal`n`n"
$zeroSelection = "`nrunning 0 tests`n`n$($terminal.Replace('1 passed', '0 passed'))`n`n"

$valid = [ordered]@{
    'standard LF' = $stdout
    'standard CRLF' = $stdout.Replace("`n", "`r`n")
    'zero filtered and zero seconds' = $stdout.Replace('42 filtered out', '0 filtered out').Replace('0.01s', '0.00s')
    'variable filtered count and duration' = $stdout.Replace('42 filtered out', '913 filtered out').Replace('0.01s', '12.34s')
}
foreach ($case in $valid.GetEnumerator()) {
    Assert-InstallerResult $case.Key $body $case.Value $true
    $checks++
}

# Stdout uses libtest's human-readable format. Even valid JSON is invalid here.
$json = ConvertTo-Json -Compress -InputObject ([ordered]@{
    type = 'test'
    event = 'ok'
    name = $name
})
$invalid = [ordered]@{
    'empty stdout' = ''
    'blank stdout' = "`n`r`n"
    'zero selection with successful terminal' = $zeroSelection
    'missing header' = $stdout.Replace("$header`n", '')
    'missing parent result' = $stdout.Replace("$testLine`n", '')
    'missing terminal' = $stdout.Replace($terminal, '')
    'duplicate header' = $stdout.Replace($header, "$header`n$header")
    'duplicate parent result' = $stdout.Replace($testLine, "$testLine`n$testLine")
    'duplicate terminal' = $stdout.Replace($terminal, "$terminal`n$terminal")
    'wrong test name' = $stdout.Replace('observes_self_child', 'self_child')
    'wrong case in name' = $stdout.Replace('observes_self_child', 'Observes_self_child')
    'wrong name prefix' = $stdout.Replace($name, "extra::$name")
    'wrong name suffix' = $stdout.Replace($name, "$name-extra")
    'wrong selection count' = $stdout.Replace($header, 'running 2 tests')
    'failed parent line' = $stdout.Replace(' ... ok', ' ... FAILED')
    'ignored parent line' = $stdout.Replace(' ... ok', ' ... ignored')
    'failed terminal' = $stdout.Replace('result: ok.', 'result: FAILED.')
    'wrong passed count' = $stdout.Replace('1 passed', '2 passed')
    'nonzero failed count' = $stdout.Replace('0 failed', '1 failed')
    'nonzero ignored count' = $stdout.Replace('0 ignored', '1 ignored')
    'nonzero measured count' = $stdout.Replace('0 measured', '1 measured')
    'wrong filtered count type' = $stdout.Replace('42 filtered', 'true filtered')
    'negative filtered count' = $stdout.Replace('42 filtered', '-1 filtered')
    'wrong duration type' = $stdout.Replace('0.01s', 'NaNs')
    'wrong duration unit' = $stdout.Replace('0.01s', '0.01ms')
    'malformed terminal punctuation' = $stdout.Replace('0 measured;', '0 measured,')
    'terminal before parent' = "`n$header`n$terminal`n$testLine`n"
    'leading prose' = "unexpected`n$stdout"
    'embedded prose' = $stdout.Replace($testLine, "$testLine`nunexpected")
    'trailing prose' = $stdout + "unexpected`n"
    'trailing text on terminal line' = $stdout.Replace($terminal, "$terminal unexpected")
    'redirected output marker' = $stdout.Replace($testLine, "$testLine > result.txt")
    'ANSI escape' = $stdout.Replace(' ... ok', " ... `e[32mok`e[0m")
    'oversized blank padding' = $stdout + ("`n" * (1024 * 1024))
    'malformed JSON' = '{"type":"test"'
    'JSON instead of terminal' = $json
    'JSON output alongside terminal' = $stdout + $json + "`n"
    'JSON missing name' = '{"type":"test","event":"ok"}'
    'JSON wrong types' = '{"type":true,"event":1,"name":[]}'
    'JSON wrong name' = $json.Replace('observes_self_child', 'self_child')
    'JSON wrong schema' = '{"schema":99,"passed":true}'
    'JSON empty object' = '{}'
    'JSON empty array' = '[]'
    'JSON duplicate records' = "$json`n$json`n"
    'JSON duplicate name' = '{"type":"test","event":"ok","name":"first","name":"second"}'
    'JSON nested terminal string' = ConvertTo-Json -Compress -InputObject $stdout
}
foreach ($case in $invalid.GetEnumerator()) {
    Assert-InstallerResult $case.Key $body $case.Value $false
    $checks++
}

Write-Output "PASS ($checks checks)"
