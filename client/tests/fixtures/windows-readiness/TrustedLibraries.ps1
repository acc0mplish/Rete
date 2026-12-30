function Assert-ReteKitEntries([string]$Directory) {
    try {
        if ($IsWindows) {
            if ($Directory -cnotmatch '\A[A-Za-z]:[\\/][^:\x00-\x1f]*\z') { throw 'Invalid package.' }
            $device = '^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\.|$)'
            foreach ($part in $Directory.Substring(3) -split '[\\/]') {
                if ($part -match '[. ]$' -or $part -match $device) { throw 'Invalid package.' }
            }
            $drive = [IO.DriveInfo]::new($Directory.Substring(0, 3))
            if ($drive.DriveType -notin 'Fixed', 'Removable', 'Ram') { throw 'Invalid package.' }
        } elseif ($Directory -cnotmatch '\A/(?!/)' -or $Directory -match '[:\\\x00-\x1f]') {
            throw 'Invalid package.'
        }

        $excluded = [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device
        $directoryItem = [IO.DirectoryInfo]::new($Directory)
        if (-not $directoryItem.Exists -or $null -ne $directoryItem.LinkTarget -or
            ($directoryItem.Attributes -band $excluded)) { throw 'Invalid package.' }

        $names = @(
            'WebView2Loader.dll', 'libgcc_s_seh-1.dll', 'libstdc++-6.dll', 'libwinpthread-1.dll',
            'Rete-InstallerTest.exe', 'Rete-Readiness.exe',
            'Check-InstallerResult.ps1', 'Check-Readiness.ps1', 'README.ko.txt', 'SHA256SUMS.txt'
        )
        $remaining = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($name in $names) { [void]$remaining.Add($name) }
        $options = [IO.EnumerationOptions]::new()
        $options.AttributesToSkip = 0
        $options.IgnoreInaccessible = $false
        foreach ($entry in $directoryItem.EnumerateFileSystemInfos('*', $options)) {
            if (-not $remaining.Remove($entry.Name) -or $entry -isnot [IO.FileInfo] -or
                $null -ne $entry.LinkTarget -or ($entry.Attributes -band $excluded)) {
                throw 'Invalid package.'
            }
        }
        if ($remaining.Count -ne 0) { throw 'Invalid package.' }

        foreach ($name in $names) {
            $path = [IO.Path]::Combine($directoryItem.FullName, $name)
            $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $path -Force -ErrorAction Stop
            if ($item -isnot [IO.FileInfo] -or $item.LinkType -or $null -ne $item.LinkTarget -or
                ($item.Attributes -band $excluded)) { throw 'Invalid package.' }
            if (-not $IsWindows) {
                $statProperty = $item.PSObject.Properties['UnixStat']
                if ($null -eq $statProperty -or $null -eq $statProperty.Value -or
                    $statProperty.Value.ItemType -ne 'File' -or $statProperty.Value.HardlinkCount -ne 1) {
                    throw 'Invalid package.'
                }
            }
            if ($item.Extension -ceq '.dll' -and ($item.Length -lt 1KB -or $item.Length -gt 40MB)) {
                throw 'Invalid package.'
            }
        }

    } catch {
        throw 'Invalid package.'
    }
}

function Open-ReteLibraries([string]$Directory, [Collections.Generic.List[IO.FileStream]]$Handles) {
    try {
        if ($null -eq $Handles) { throw 'Invalid package.' }
        $guard = Microsoft.PowerShell.Core\Get-Command Assert-ReteKitEntries -CommandType Alias,Function -ListImported -ErrorAction SilentlyContinue
        if ($guard -isnot [Management.Automation.FunctionInfo] -or $guard.ScriptBlock.File -cne $PSCommandPath) {
            throw 'Invalid package.'
        }
        Assert-ReteKitEntries -Directory $Directory
        $directoryItem = [IO.DirectoryInfo]::new($Directory)
        $pins = [ordered]@{
            'WebView2Loader.dll'    = '86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5'
            'libgcc_s_seh-1.dll'    = 'f3688cffb26fce98ca103b8acaf04ea8e64eb5252de862c81cd775a47ba00e62'
            'libstdc++-6.dll'       = '7ff2793c687035229ae82abb24ed09f548a61aa022d9e6b891b290175914c1ed'
            'libwinpthread-1.dll'   = '6ef3153e566f57d4db37635323b1e11eca606e9ac38a841096499e6b2961fef3'
        }
        foreach ($name in $pins.Keys) {
            $path = [IO.Path]::Combine($directoryItem.FullName, $name)
            $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
            $Handles.Add($stream)
            if ($stream.Length -lt 1KB -or $stream.Length -gt 40MB) { throw 'Invalid package.' }
            $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant()
            if ($hash -cne $pins[$name]) { throw 'Invalid package.' }
            $stream.Position = 0
        }
    } catch {
        throw 'Invalid package.'
    }
}
