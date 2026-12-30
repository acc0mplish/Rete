param()
# __RETE_VERIFIED_DLLS__

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$expectedHash = '__RETE_SHA256__'
$expectedVersion = '__RETE_VERSION__'
function Read-ReteReadiness([string]$Text,[string]$ExpectedVersion,[long]$StartedAt,[long]$FinishedAt) {
    $invalid = 'Invalid readiness report.'
    try {
        if ($Text.Length -gt 4096 -or $Text -cnotmatch '\A[^\r\n]+\r?\n\z' -or
            [Text.UTF8Encoding]::new($false, $true).GetByteCount($Text) -gt 4096) { throw $invalid }
        $options = [System.Text.Json.JsonDocumentOptions]::new()
        $options.MaxDepth = 2
        $document = [System.Text.Json.JsonDocument]::Parse($Text, $options)
        try {
            $root = $document.RootElement
            $fields = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
            foreach ($name in 'schemaVersion','id','generation','os','profile','version','sampledAt','checks') {
                [void]$fields.Add($name)
            }
            foreach ($property in $root.EnumerateObject()) {
                if (-not $fields.Remove($property.Name)) { throw $invalid }
            }
            if ($fields.Count -ne 0) { throw $invalid }
            if ($root.GetProperty('schemaVersion').GetInt32() -ne 1 -or
                $root.GetProperty('generation').GetInt32() -ne 1 -or
                -not [string]::Equals($root.GetProperty('id').GetString(), 'local-check', 'Ordinal') -or
                -not [string]::Equals($root.GetProperty('os').GetString(), 'windows', 'Ordinal') -or
                -not [string]::Equals($root.GetProperty('profile').GetString(), 'full', 'Ordinal') -or
                -not [string]::Equals($root.GetProperty('version').GetString(), $ExpectedVersion, 'Ordinal')) {
                throw $invalid
            }
            $sample = $root.GetProperty('sampledAt').GetInt64()
            if ($sample -le 0 -or $sample -lt $StartedAt -or $sample -gt $FinishedAt -or
                ($FinishedAt - $sample) -gt 45000) { throw $invalid }
            $checks = $root.GetProperty('checks')
            foreach ($name in 'install','service','tray','session') { [void]$fields.Add($name) }
            foreach ($property in $checks.EnumerateObject()) {
                if (-not $fields.Remove($property.Name)) { throw $invalid }
            }
            if ($fields.Count -ne 0 -or
                -not [string]::Equals($checks.GetProperty('tray').GetString(), 'unknown', 'Ordinal') -or
                -not [string]::Equals($checks.GetProperty('session').GetString(), 'unknown', 'Ordinal')) {
                throw $invalid
            }
            $install = $checks.GetProperty('install').GetString()
            $service = $checks.GetProperty('service').GetString()
            if ("$install/$service" -cnotmatch '\A(?:system/(?:running|stopped|unknown)|user/not-applicable|unknown/unknown)\z') {
                throw $invalid
            }
            return "install=$install service=$service tray=unknown session=unknown"
        } finally { $document.Dispose() }
    } catch { throw $invalid }
}
function Assert-LocalDirectory([string]$Path) {
    if ($IsWindows) {
        if ($Path -cnotmatch '^[A-Za-z]:[\\/][^:\x00-\x1f]*\z') { throw 'Expected local drive path.' }
        $device = '^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\.|$)'
        foreach ($part in $Path.Substring(3) -split '[\\/]') {
            if ($part -match '[. ]$' -or $part -match $device) { throw 'Invalid path component.' }
        }
        if ([IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -notin 'Fixed','Removable','Ram') {
            throw 'Expected local Windows drive.'
        }
    } elseif ($Path -notmatch '\A/(?!/)' -or $Path -match '[:\\\x00-\x1f]') {
        throw 'Expected local path.'
    }
    $ancestors = [Collections.Stack]::new()
    for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
        $ancestors.Push($item)
    }
    foreach ($item in $ancestors) {
        if (-not $item.Exists -or $null -ne $item.LinkTarget -or
            ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid bundle parent.' }
    }
}
function Assert-Amd64Pe([IO.Stream]$Exe) {
    $reader = [IO.BinaryReader]::new($Exe, [Text.Encoding]::ASCII, $true)
    try {
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'Invalid DOS header.' }
        $Exe.Position = 60
        $offset = $reader.ReadUInt32()
        if ($offset -lt 64 -or $offset -gt ($Exe.Length - 24)) { throw 'Invalid PE header offset.' }
        $Exe.Position = $offset
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Expected AMD64 PE.' }
        $sections = $reader.ReadUInt16()
        $Exe.Position = $offset + 20
        $optionalSize = $reader.ReadUInt16()
        $Exe.Position = $offset + 24
        if ($optionalSize -lt 112 -or $optionalSize -gt ($Exe.Length - $Exe.Position) -or
            $reader.ReadUInt16() -ne 0x20b) { throw 'Expected PE32+ optional header.' }
        $table = $offset + 24 + $optionalSize
        $end = $table + 40 * $sections
        if (!$sections -or $sections -gt 96 -or $end -gt $Exe.Length) { throw 'Invalid PE section table.' }
        for ($entry = $table; $entry -lt $end; $entry += 40) {
            $Exe.Position = $entry + 16
            $length = $reader.ReadUInt32()
            $start = $reader.ReadUInt32()
            if ($start -gt $Exe.Length -or ($length -and ($start -lt $end -or $length -gt ($Exe.Length - $start)))) {
                throw 'Invalid PE section data.'
            }
        }
    } finally {
        $reader.Dispose()
        $Exe.Position = 0
    }
}
function Get-RemainingMilliseconds([Diagnostics.Stopwatch]$Clock) {
    $remaining = 10000 - [int]$Clock.ElapsedMilliseconds
    if ($remaining -le 0) { throw 'Observation timed out.' }
    return $remaining
}
function Invoke-ReadinessObservation([string]$Path, [string]$Version) {
    $start = [Diagnostics.ProcessStartInfo]::new($Path)
    $start.WorkingDirectory = $PSScriptRoot
    $start.UseShellExecute = $false
    $windowsDirectory = [IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
    $start.Environment.Clear()
    $start.Environment['SystemRoot'] = $windowsDirectory
    $start.Environment['WINDIR'] = $windowsDirectory
    foreach ($argument in '--print-windows-readiness','local-check','1') { $start.ArgumentList.Add($argument) }
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.RedirectStandardInput = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $started = $false
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        Assert-ReteKitEntries -Directory $PSScriptRoot
        $started = $process.Start()
        if (-not $started) { throw 'Observation could not start.' }
        $process.StandardInput.Close()
        $errorByte = [byte[]]::new(1)
        $errorRead = $process.StandardError.BaseStream.ReadAsync($errorByte, 0, 1)
        $buffer = [byte[]]::new(4097)
        $stdout = $process.StandardOutput.BaseStream
        $count = 0
        while ($count -lt $buffer.Length) {
            if ($errorRead.IsCompleted -and $errorRead.GetAwaiter().GetResult() -ne 0) { throw 'Unexpected stderr.' }
            $read = $stdout.ReadAsync($buffer, $count, $buffer.Length - $count)
            if (-not $read.Wait((Get-RemainingMilliseconds $clock))) { throw 'Observation timed out.' }
            if ($read.Result -eq 0) { break }
            $count += $read.Result
        }
        if ($count -ge $buffer.Length -or -not $errorRead.Wait((Get-RemainingMilliseconds $clock)) -or
            $errorRead.Result -ne 0 -or -not $process.WaitForExit((Get-RemainingMilliseconds $clock)) -or
            $process.ExitCode -ne 0) { throw 'Observation failed.' }
        $finishedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $line = [Text.UTF8Encoding]::new($false, $true).GetString($buffer, 0, $count)
        return Read-ReteReadiness $line $Version $startedAt $finishedAt
    } finally {
        try {
            if ($started -and -not $process.HasExited) {
                try { $process.Kill() } catch { if (-not $process.HasExited) { throw } }
                if (-not $process.WaitForExit(2000)) { throw 'Observation could not stop.' }
            }
        } finally { $process.Dispose() }
    }
}
try {
    $Observe = $args.Count -eq 1 -and $args[0] -is [string] -and [string]::Equals($args[0], '-Observe', 'Ordinal')
    if (($args.Count -ne 0 -and -not $Observe) -or $PSVersionTable.PSVersion -lt [version]'7.4' -or
        $expectedHash -cnotmatch '\A[0-9a-f]{64}\z' -or $expectedVersion -cnotmatch '\A(?:0|[1-9][0-9]{0,19})(?:\.(?:0|[1-9][0-9]{0,19})){2}\z') {
        throw 'Invalid invocation or package stamp.'
    }
    $guard = Microsoft.PowerShell.Core\Get-Command Open-ReteLibraries -CommandType Alias,Function -ListImported -ErrorAction SilentlyContinue
    if ($guard -isnot [Management.Automation.FunctionInfo] -or $guard.ScriptBlock.File -cne $PSCommandPath) {
        throw 'Invalid invocation or package stamp.'
    }
    Assert-LocalDirectory $PSScriptRoot
    $sidecars = [Collections.Generic.List[IO.FileStream]]::new()
    try {
        Open-ReteLibraries -Directory $PSScriptRoot -Handles $sidecars
        if ($Observe -and (-not $IsWindows -or
            [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64')) { throw 'Expected Windows x64.' }
        $path = [IO.Path]::Combine($PSScriptRoot, 'Rete-Readiness.exe')
        $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $path -Force
        $excluded = [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device
        if ($item -isnot [IO.FileInfo] -or $item.LinkType -or ($item.Attributes -band $excluded) -or
            (-not $IsWindows -and -not ([string]$item.UnixMode).StartsWith('-', [StringComparison]::Ordinal)) -or
            $item.Length -lt 1KB -or $item.Length -gt 300MB) { throw 'Invalid package executable.' }
        $exe = [IO.File]::Open($path, 'Open', 'Read', 'Read')
        try {
            if ($exe.Length -lt 1KB -or $exe.Length -gt 300MB) { throw 'Invalid executable size.' }
            Assert-Amd64Pe $exe
            $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($exe)).ToLowerInvariant()
            if ($hash -cne $expectedHash) { throw 'Invalid executable digest.' }
            Assert-ReteKitEntries -Directory $PSScriptRoot
            if ($Observe) { [Console]::Out.WriteLine((Invoke-ReadinessObservation $path $expectedVersion)) }
            else { [Console]::Out.WriteLine('READINESS_PACKAGE_OK') }
        } finally { $exe.Dispose() }
    } finally { foreach ($sidecar in $sidecars) { $sidecar.Dispose() } }
} catch {
    [Console]::Error.WriteLine('READINESS_PACKAGE_FAILED')
    exit 1
}
