# The coordinator stamps the expected hash of the synthetic Rust test binary.
param()
# __RETE_VERIFIED_DLLS__

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Test-ReteInstallerResult([string]$Text) {
    if ([string]::IsNullOrEmpty($Text) -or $Text.Length -gt 4096) { return $false }
    $header = '\A(?:\r?\n)?running 1 test\r?\n'
    $test = 'test update::install::windows_process_tests::observes_self_child \.\.\. ok\r?\n'
    $result = '(?:\r?\n)?test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; (?:0|[1-9][0-9]*) filtered out; finished in (?:0|[1-9][0-9]*)\.[0-9]{2}s(?:\r?\n){0,2}\z'
    return $Text -cmatch ($header + $test + $result)
}

function Assert-LocalPath([string]$Path, [bool]$WindowsHost) {
    if (-not $WindowsHost) {
        if ($Path -notmatch '^/[^/]' -or $Path -match '[:\\\x00-\x1f]') { throw 'Invalid package path.' }
        return
    }
    if ($Path -cnotmatch '^[A-Za-z]:[\\/][^:\x00-\x1f]+$') { throw 'Invalid package path.' }
    $device = '^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\.|$)'
    foreach ($part in ($Path.Substring(3) -split '[\\/]')) {
        if (!$part -or $part -match '[. ]$' -or $part -match $device) { throw 'Invalid package path.' }
    }
    if ([IO.DriveInfo]::new($Path.Substring(0, 3)).DriveType -notin 'Fixed','Removable','Ram') {
        throw 'Invalid package drive.'
    }
}

function Get-RegularItem([string]$Path, [bool]$WindowsHost) {
    $item = Get-Item -LiteralPath $Path -Force
    $excluded = [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band $excluded) -or $item.LinkType) {
        throw 'Invalid package file.'
    }
    if (-not $WindowsHost -and $item.PSObject.Properties['UnixMode'] -and
        -not ([string]$item.UnixMode).StartsWith('-', [StringComparison]::Ordinal)) {
        throw 'Invalid package file.'
    }
    return $item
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
            $reader.ReadUInt16() -ne 0x20b) {
            throw 'Expected PE32+ optional header.'
        }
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

function Wait-WithinDeadline([Threading.Tasks.Task]$Task, [Diagnostics.Stopwatch]$Clock) {
    $remaining = 30000 - [int]$Clock.ElapsedMilliseconds
    if ($remaining -le 0 -or -not $Task.Wait($remaining)) { throw 'Observation timed out.' }
}

function Invoke-InstallerObservation([IO.FileInfo]$Item) {
    $start = [Diagnostics.ProcessStartInfo]::new($Item.FullName)
    $start.WorkingDirectory = $Item.DirectoryName
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $start.ArgumentList.Add('--ignored')
    $start.ArgumentList.Add('--exact')
    $start.ArgumentList.Add('update::install::windows_process_tests::observes_self_child')
    $start.Environment.Clear()
    $systemRoot = [IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
    $start.Environment['SystemRoot'] = $systemRoot
    $start.Environment['WINDIR'] = $systemRoot
    $start.Environment['RETE_PRD857_WINDOWS_PROCESS_TEST'] = '1'

    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $started = $false
    try {
        Assert-ReteKitEntries -Directory $PSScriptRoot
        $started = $process.Start()
        if (-not $started) { throw 'Observation failed to start.' }
        $process.StandardInput.Close()
        $stderr = $process.StandardError.BaseStream.ReadAsync([byte[]]::new(1), 0, 1)
        $stdout = $process.StandardOutput.BaseStream
        $buffer = [byte[]]::new(4097)
        $count = 0
        while ($count -lt $buffer.Length) {
            $read = $stdout.ReadAsync($buffer, $count, $buffer.Length - $count)
            Wait-WithinDeadline $read $clock
            if ($read.Result -eq 0) { break }
            $count += $read.Result
        }
        if ($count -eq $buffer.Length) { throw 'Observation output exceeded limit.' }
        Wait-WithinDeadline $stderr $clock
        if ($stderr.Result -ne 0) { throw 'Unexpected observation stderr.' }
        $remaining = 30000 - [int]$clock.ElapsedMilliseconds
        if ($remaining -le 0 -or -not $process.WaitForExit($remaining)) { throw 'Observation timed out.' }
        # Latin-1 preserves every byte, including any BOM or non-ASCII byte.
        $receipt = [Text.Encoding]::Latin1.GetString($buffer, 0, $count)
        if ($process.ExitCode -ne 0 -or -not (Test-ReteInstallerResult $receipt)) {
            throw 'Invalid observation result.'
        }
    } finally {
        try {
            if ($started -and -not $process.HasExited) {
                try { $process.Kill($true) } catch {
                    if (-not $process.HasExited) { throw }
                }
                if (-not $process.WaitForExit(5000)) { throw 'Observation cleanup timed out.' }
            }
        } finally { $process.Dispose() }
    }
}

$sidecars = $null
try {
    # Parse the sole switch literally so PowerShell parameter abbreviations cannot select it.
    if ($args.Count -gt 1 -or ($args.Count -eq 1 -and
        -not [string]::Equals($args[0], '-Observe', 'Ordinal'))) {
        throw 'Expected zero arguments or -Observe.'
    }
    [switch]$Observe = $args.Count -eq 1
    $windowsHost = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
    $expectedHash = '__RETE_SHA256__'
    if ($expectedHash -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Invalid package stamp.' }
    Assert-LocalPath $PSCommandPath $windowsHost
    $directory = [IO.DirectoryInfo]::new($PSScriptRoot)
    $ancestors = [Collections.Stack]::new()
    for ($ancestor = $directory; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
        $ancestors.Push($ancestor)
    }
    foreach ($ancestor in $ancestors) {
        if (-not $ancestor.Exists -or ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Invalid package directory.'
        }
    }

    $guard = Get-Command -Name Open-ReteLibraries -ListImported -ErrorAction SilentlyContinue
    if ($guard -isnot [System.Management.Automation.FunctionInfo] -or $guard.ScriptBlock.File -cne $PSCommandPath) {
        throw 'Invalid package stamp.'
    }
    $sidecars = [Collections.Generic.List[IO.FileStream]]::new()
    Open-ReteLibraries -Directory $PSScriptRoot -Handles $sidecars
    if ($Observe -and (-not $windowsHost -or
        [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [Runtime.InteropServices.Architecture]::X64)) {
        throw 'Observation requires Windows x64.'
    }

    $null = Get-RegularItem $PSCommandPath $windowsHost
    $item = Get-RegularItem ([IO.Path]::Combine($directory.FullName, 'Rete-InstallerTest.exe')) $windowsHost
    if ($item.Length -lt 1KB -or $item.Length -gt 300MB) { throw 'Invalid package size.' }
    $exe = [IO.File]::Open($item.FullName, 'Open', 'Read', 'Read')
    try {
        if ($exe.Length -lt 1KB -or $exe.Length -gt 300MB) { throw 'Invalid package size.' }
        Assert-Amd64Pe $exe
        $actualHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($exe)).ToLowerInvariant()
        if ($actualHash -cne $expectedHash) { throw 'Package hash mismatch.' }
        Assert-ReteKitEntries -Directory $PSScriptRoot
        if ($Observe) {
            Invoke-InstallerObservation $item
            [Console]::Out.WriteLine('INSTALLER_OBSERVATION_OK')
        } else {
            [Console]::Out.WriteLine('INSTALLER_PACKAGE_OK')
        }
    } finally { $exe.Dispose() }
} catch {
    [Console]::Error.WriteLine('INSTALLER_CHECK_FAILED')
    exit 1
} finally {
    foreach ($sidecar in $sidecars) { $sidecar.Dispose() }
}
