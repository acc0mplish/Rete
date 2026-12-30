# CHECKSUMS ARE INTEGRITY NOT AUTHENTICITY.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$windowsHost = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT

function Assert-LocalPath([string]$Path) {
    if (-not $windowsHost) {
        if ($Path -notmatch '^/[^/]' -or $Path -match '[:\\\x00-\x1f]') { throw 'Expected local path.' }
        return
    }
    if ($Path -cnotmatch '^[A-Za-z]:[\\/][^:\x00-\x1f]+$') { throw 'Expected local drive path.' }
    $device = '^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\.|$)'
    foreach ($part in $Path.Substring(3) -split '[\\/]') {
        if (!$part -or $part -match '[. ]$' -or $part -match $device) { throw 'Invalid path component.' }
    }
    if ([IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -notin 'Fixed','Removable','Ram') { throw 'Expected local Windows drive.' }
}

function Get-RegularItem([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    $excluded = [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band $excluded) -or $item.LinkType) { throw 'Expected a regular bundle file.' }
    if (-not $windowsHost -and
        $item.PSObject.Properties['UnixMode'] -and
        -not ([string]$item.UnixMode).StartsWith('-', [StringComparison]::Ordinal)) {
        throw 'Expected a regular bundle file.'
    }
    return $item
}

function Open-BundleFile([IO.FileInfo]$Item, [long]$MaxBytes) {
    if ($Item.Length -lt 1 -or $Item.Length -gt $MaxBytes) { throw 'Invalid bundle file size.' }
    $stream = [IO.File]::Open($Item.FullName, 'Open', 'Read', 'Read')
    if ($stream.Length -lt 1 -or $stream.Length -gt $MaxBytes) {
        $stream.Dispose()
        throw 'Invalid bundle file size.'
    }
    return $stream
}

function Read-BundleText([IO.FileInfo]$Item, [int]$MaxBytes) {
    $stream = Open-BundleFile $Item $MaxBytes
    $reader = [IO.BinaryReader]::new($stream)
    try {
        # Latin-1 is a one-to-one byte mapping, so comparison also rejects BOMs.
        $bytes = $reader.ReadBytes($MaxBytes + 1)
        return [Text.Encoding]::GetEncoding(28591).GetString($bytes)
    } finally { $reader.Dispose() }
}

function Assert-Amd64Pe([IO.Stream]$Exe) {
    $reader = [IO.BinaryReader]::new($Exe, [Text.Encoding]::ASCII, $true)
    try {
        if ($Exe.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5a4d) { throw 'Invalid DOS header.' }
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

function Wait-WithinDeadline($Task, [Diagnostics.Stopwatch]$Clock) {
    $remaining = 10000 - [int]$Clock.ElapsedMilliseconds
    if ($remaining -le 0 -or -not $Task.Wait($remaining)) { throw 'Synthetic execution timed out.' }
}

function Invoke-Synthetic([string]$Directory, [string]$ExePath, [byte[]]$Trace) {
    $start = [Diagnostics.ProcessStartInfo]::new($ExePath, '--synthetic')
    $start.WorkingDirectory = $Directory
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    if ($start.PSObject.Properties['StandardInputEncoding']) {
        $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    } elseif ([Console]::InputEncoding.GetPreamble().Length -ne 0) {
        throw 'This host cannot provide BOM-free binary stdin.'
    }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $started = $false
    try {
        $started = $process.Start()
        if (-not $started) { throw 'Could not start synthetic probe.' }
        $marker = 'RETE_INK_V1 contacts=64 released=1'
        $buffer = [byte[]]::new($marker.Length + 3)
        $stdout = $process.StandardOutput.BaseStream
        $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $count = 0
        $read = $stdout.ReadAsync($buffer, 0, $buffer.Length)
        $stdin = $process.StandardInput.BaseStream
        $write = $stdin.WriteAsync($Trace, 0, $Trace.Length)
        Wait-WithinDeadline $write $clock
        $stdin.Dispose()
        while ($count -lt $buffer.Length) {
            Wait-WithinDeadline $read $clock
            if ($read.Result -eq 0) { break }
            $count += $read.Result
            if ($count -lt $buffer.Length) {
                $read = $stdout.ReadAsync($buffer, $count, $buffer.Length - $count)
            }
        }
        $receipt = [Text.Encoding]::GetEncoding(28591).GetString($buffer, 0, $count)
        if (-not [string]::Equals($receipt, "$marker`n", 'Ordinal') -and
            -not [string]::Equals($receipt, "$marker`r`n", 'Ordinal')) {
            throw 'Invalid synthetic receipt.'
        }
        Wait-WithinDeadline $stderr $clock
        $remaining = 10000 - [int]$clock.ElapsedMilliseconds
        if ($remaining -le 0 -or -not $process.WaitForExit($remaining)) { throw 'Synthetic execution timed out.' }
        if ($process.ExitCode -ne 0) { throw 'Synthetic probe failed.' }
    } finally {
        if ($started -and -not $process.HasExited) {
            try { $process.Kill() } catch {
                if (-not $process.HasExited) { throw 'Could not stop synthetic probe.' }
            } finally { $process.Dispose() }
        } else { $process.Dispose() }
    }
    [Console]::Out.WriteLine($marker)
}
try {
    if ($args.Count -gt 1 -or ($args.Count -eq 1 -and
        -not [string]::Equals($args[0], '-RunSynthetic', 'Ordinal'))) {
        throw 'Expected zero arguments or -RunSynthetic.'
    }
    $runSynthetic = $args.Count -eq 1
    if ($runSynthetic -and -not $windowsHost) { throw 'Synthetic execution requires Windows.' }
    Assert-LocalPath $PSCommandPath
    Assert-LocalPath $PSScriptRoot
    $names = @('rete-pen-ink.exe', 'trace.txt', 'verify-package.ps1', 'SHA256SUMS.txt')
    $directory = [IO.DirectoryInfo]::new($PSScriptRoot)
    $ancestors = [Collections.Stack]::new()
    for ($ancestor = $directory; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
        $ancestors.Push($ancestor)
    }
    foreach ($ancestor in $ancestors) {
        if ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Bundle path contains a link or reparse point.' }
    }
    $entries = @(Get-ChildItem -LiteralPath $directory.FullName -Force)
    if ($entries.Count -ne $names.Count) { throw 'Invalid bundle file set.' }
    $files = @{}
    foreach ($entry in $entries) {
        if ([Array]::IndexOf($names, $entry.Name) -lt 0) { throw 'Unexpected bundle entry.' }
        $files[$entry.Name] = Get-RegularItem $entry.FullName
    }
    $trace = Read-BundleText $files['trace.txt'] 2048
    $expectedTrace = "rete-pen-v1`n"
    for ($index = 0; $index -lt 64; $index++) {
        $expectedTrace += "16 32 $($index + 1) $($index - 32) $(32 - $index) 1`n"
    }
    $expectedTrace += "16 32 0 31 -31 0`n"
    if (-not [string]::Equals($trace, $expectedTrace, 'Ordinal')) { throw 'Noncanonical synthetic trace.' }
    $manifest = Read-BundleText $files['SHA256SUMS.txt'] 512
    $exe = Open-BundleFile $files['rete-pen-ink.exe'] 32MB
    try {
        Assert-Amd64Pe $exe
        $exeHash = (Get-FileHash -InputStream $exe -Algorithm SHA256).Hash.ToLowerInvariant()
        $traceBytes = [Text.Encoding]::ASCII.GetBytes($trace)
        $stream = [IO.MemoryStream]::new($traceBytes)
        try { $traceHash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash.ToLowerInvariant() }
        finally { $stream.Dispose() }
        $scriptHash = (Get-FileHash -LiteralPath $files['verify-package.ps1'].FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $expectedManifest = "${exeHash}  rete-pen-ink.exe`n${traceHash}  trace.txt`n${scriptHash}  verify-package.ps1`n"
        if (-not [string]::Equals($manifest, $expectedManifest, 'Ordinal')) { throw 'Invalid checksum manifest or checksum mismatch.' }
        if ($runSynthetic) {
            Invoke-Synthetic $directory.FullName $files['rete-pen-ink.exe'].FullName $traceBytes
        } else {
            [Console]::Out.WriteLine('RETE_INK_PACKAGE_V1 verified=3')
        }
    } finally { $exe.Dispose() }
} catch {
    [Console]::Error.WriteLine("RETE_INK_PACKAGE_V1 failed: $($_.Exception.Message)")
    exit 1
}
