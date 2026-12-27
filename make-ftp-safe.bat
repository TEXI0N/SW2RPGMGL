<# : Windows batch part (PowerShell reads everything up to the closing mark as a comment)
@echo off
setlocal
if "%~1"=="" (
    echo Drag and drop one or more game folders onto make-ftp-safe.bat
    echo or run: make-ftp-safe.bat "C:\path\to\GameFolder"
    echo.
    echo It makes a Switch-safe copy in a "switch-safe" folder next to each game.
    echo make-ftp-safe-pack.bat packs that copy into one .sw2zip file per game: much faster over FTP,
    echo the launcher plays the game straight from it.
    echo The files only Windows needs are left out; to keep them: %~nx0 /all "C:\path\to\GameFolder"
    pause
    exit /b 1
)
set "SW2_PS=%TEMP%\make-ftp-safe-%RANDOM%%RANDOM%.ps1"
copy /y "%~f0" "%SW2_PS%" >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%SW2_PS%" "%~n0" %*
set "SW2_RC=%ERRORLEVEL%"
del "%SW2_PS%" >nul 2>&1
echo.
pause
exit /b %SW2_RC%
#>

# Makes a Switch-safe copy of a game whose file or folder names use Japanese (or other
# non-ASCII) characters: the Switch can't show, copy or delete such files reliably.
#
# Output: "<parent>\switch-safe\<GameFolder>\", a full copy of the game where every
# non-ASCII file is renamed to _jp_0001.png, _jp_0002.ogg, ... and listed in _jp_map.txt
# (and www/_jp_map.txt for MV / MZ). Every engine reads the map at start, so the game
# sees the original names. The original folder is not changed.
#
# make-ftp-safe-pack.bat is the same file under another name: it then packs each copy into <Game>.sw2zip
# (uncompressed zip, with Windows' tar.exe; games over 3.5 GB as <Game>.part1.sw2zip, .part2...). One big file moves
# over FTP far faster than thousands of small ones; the launcher plays it from the archive (which needs "stored" files: shared/sw2_zipfs.h) or unpacks it.
#
# The browser runtime MV / MZ games bring along for Windows (nw.dll and the files that belong to it,
# 100-250 MB) is left out of the copy, unless /all is given. Such a copy does not start on a PC.
# Files and folders whose names start with "." (.git, .gitignore, .DS_Store, ...) are always left out:
# they are no game data, and the Switch has trouble with them too.

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

function Test-Ascii([string]$s) {
    foreach ($c in $s.ToCharArray()) {
        $o = [int]$c
        if ($o -lt 0x20 -or $o -ge 0x80) { return $false }
    }
    return $true
}

# A Japanese Shift-JIS zip extracted on a German / English Windows gives garbled names:
# recover the original Japanese name as an extra map key.
function Get-RecoveredNames([string]$s) {
    $found = New-Object System.Collections.Generic.List[string]
    $sjis = [Text.Encoding]::GetEncoding(932, [Text.EncoderFallback]::ExceptionFallback, [Text.DecoderFallback]::ExceptionFallback)
    foreach ($cp in 850, 437, 1252, 28591) {
        try {
            $enc = [Text.Encoding]::GetEncoding($cp, [Text.EncoderFallback]::ExceptionFallback, [Text.DecoderFallback]::ExceptionFallback)
            $raw = New-Object System.Collections.Generic.List[byte]
            foreach ($ch in $s.ToCharArray()) {
                $o = [int]$ch
                if ($o -le 0x9F) { $raw.Add([byte]$o) } else { $raw.AddRange($enc.GetBytes([string]$ch)) }
            }
            $b = $raw.ToArray()
            # Shift-JIS trail byte 0x5C ('\') may have become a folder separator
            $i = 0
            while ($i -lt $b.Length) {
                $x = $b[$i]
                if ((($x -ge 0x81 -and $x -le 0x9F) -or ($x -ge 0xE0 -and $x -le 0xFC)) -and ($i + 1 -lt $b.Length)) {
                    if ($b[$i + 1] -eq 0x2F) { $b[$i + 1] = 0x5C }
                    $i += 2
                } else {
                    $i += 1
                }
            }
            $u = $sjis.GetString($b).Replace('\', '/')
            if ($u -cne $s -and -not $found.Contains($u)) { $found.Add($u) }
        } catch { }
    }
    return ,$found.ToArray()
}

# The folder / archive name that goes over FTP: letters, digits, spaces and - _ . ( ) [ ] + , only. Anything else
# (non-ASCII, and ASCII marks like ' & ! # that some FTP clients and servers mishandle) is left out:
# "Ayako's Endeavors" -> "Ayakos Endeavors".
function Get-AsciiFolderName([string]$name) {
    $sb = New-Object System.Text.StringBuilder
    foreach ($c in $name.ToCharArray()) {
        if ('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 _.()[]+,-'.IndexOf($c) -ge 0) {
            [void]$sb.Append($c)
        }
    }
    $clean = ($sb.ToString() -replace '\s+', ' ').Trim(' ', '.', '_', '-')
    if ($clean) { return $clean }
    return 'Game'
}

# WOLF games show their folder name in the launcher (RPG Maker games show their own title)
function Test-WolfGame([string]$dir) {
    foreach ($n in 'www', 'js', 'Game.ini') {
        if (Test-Path -LiteralPath (Join-Path $dir $n)) { return $false }
    }
    if ([IO.File]::Exists((Join-Path $dir 'Data.wolf')) -or [IO.File]::Exists((Join-Path $dir 'Data.dxa'))) { return $true }
    $data = Join-Path $dir 'Data'
    if ([IO.Directory]::Exists((Join-Path $data 'BasicData'))) { return $true }
    if ([IO.Directory]::Exists($data) -and @([IO.Directory]::GetFiles($data, '*.wolf')).Count -gt 0) { return $true }
    return $false
}

function Read-MapLines([string]$path, $lines) {
    $max = 0
    if ([IO.File]::Exists($path)) {
        foreach ($line in [IO.File]::ReadAllLines($path, [Text.Encoding]::UTF8)) {
            if (-not $line -or $line.StartsWith('#')) { continue }
            $lines.Add($line)
            foreach ($m in [regex]::Matches($line, '_jp_(\d+)')) { $max = [Math]::Max($max, [int]$m.Groups[1].Value) }
        }
    }
    return $max
}

# Renames every non-ASCII file inside $root and writes the maps. Returns the number renamed.
function Convert-Folder([string]$root) {
    $mapLines = New-Object System.Collections.Generic.List[string]
    $wwwLines = New-Object System.Collections.Generic.List[string]
    $mapLines.Add('# Universal Switch 2 Loader FTP-Safe Unicode Filename Map')
    $wwwLines.Add('# Universal Switch 2 Loader FTP-Safe Unicode Filename Map (www)')
    $hasWww = [IO.Directory]::Exists((Join-Path $root 'www'))

    # Keep the maps and numbers of a game that was converted before
    $counter = Read-MapLines (Join-Path $root '_jp_map.txt') $mapLines
    if ($hasWww) { $counter = [Math]::Max($counter, (Read-MapLines (Join-Path $root 'www\_jp_map.txt') $wwwLines)) }
    foreach ($p in [IO.Directory]::GetFileSystemEntries($root, '_jp_*', [IO.SearchOption]::AllDirectories)) {
        $m = [regex]::Match([IO.Path]::GetFileName($p), '^_jp_(\d+)')
        if ($m.Success) { $counter = [Math]::Max($counter, [int]$m.Groups[1].Value) }
    }

    $converted = 0
    $files = @([IO.Directory]::GetFiles($root, '*', [IO.SearchOption]::AllDirectories) | Sort-Object)
    $checked = [long]0
    $activity = "Renaming non-ASCII file names in '$([IO.Path]::GetFileName($root))'"
    foreach ($file in $files) {
        $checked += 1
        Show-Progress $activity $checked $files.Count 0 0
        $rel = $file.Substring($root.Length + 1).Replace('\', '/')
        if ($rel.EndsWith('_jp_map.txt') -or ('/' + $rel).Contains('/_jp_files/')) { continue }
        if (Test-Ascii $rel) { continue }

        $counter += 1
        $converted += 1
        $ext = [IO.Path]::GetExtension($file)
        if (-not (Test-Ascii $ext)) { $ext = '' }
        $parts = $rel.Split('/')

        # Keep the leading ASCII folders, so files stay in their normal folder
        $dirs = New-Object System.Collections.Generic.List[string]
        for ($k = 0; $k -lt $parts.Length - 1; $k++) {
            if (Test-Ascii $parts[$k]) { $dirs.Add($parts[$k]) } else { $dirs.Add('_jp_dir'); break }
        }
        $dirs.Add(('_jp_{0:D4}{1}' -f $counter, $ext))
        $asciiRel = $dirs -join '/'

        $target = Join-Path $root ($asciiRel.Replace('/', '\'))
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Move($file, $target)

        $keys = @($rel) + (Get-RecoveredNames $rel)
        foreach ($key in $keys) {
            $clean = $key.Replace("`t", '').Replace("`r", '').Replace("`n", '')
            if (-not $clean) { continue }
            $mapLines.Add("$clean`t$asciiRel")
            if ($hasWww -and $clean.ToLower().StartsWith('www/') -and $asciiRel.ToLower().StartsWith('www/')) {
                $wwwLines.Add($clean.Substring(4) + "`t" + $asciiRel.Substring(4))
            }
        }
    }
    Show-Progress $activity $checked $files.Count 0 0 -Force
    if ($env:SW2_PROGRESS_ECHO) { Write-Host "[progress] $script:LastStatus" }
    Write-Progress -Activity $activity -Completed

    if ($converted -gt 0) {
        [IO.File]::WriteAllText((Join-Path $root '_jp_map.txt'), (($mapLines -join "`n") + "`n"), $Utf8NoBom)
        if ($hasWww) {
            [IO.File]::WriteAllText((Join-Path $root 'www\_jp_map.txt'), (($wwwLines -join "`n") + "`n"), $Utf8NoBom)
        }
    }

    # Anything still non-ASCII (empty Japanese folders and what was in them)
    $dirsLeft = [IO.Directory]::GetDirectories($root, '*', [IO.SearchOption]::AllDirectories) |
        Sort-Object { $_.Length } -Descending
    foreach ($d in $dirsLeft) {
        if ([IO.Directory]::Exists($d) -and -not (Test-Ascii ($d.Substring($root.Length + 1)))) {
            [IO.Directory]::Delete($d, $true)
        }
    }
    foreach ($f in [IO.Directory]::GetFiles($root, '*', [IO.SearchOption]::AllDirectories)) {
        if (-not (Test-Ascii ($f.Substring($root.Length + 1)))) { [IO.File]::Delete($f) }
    }
    return $converted
}

# The Windows runtime of MV / MZ games (NW.js, Electron). Only these names, and only in the folder the runtime is in.
$RuntimeFiles = @(
    'nw.dll', 'nw_elf.dll', 'node.dll', 'ffmpeg.dll', 'ffmpegsumo.dll', 'pdf.dll', 'libegl.dll',
    'libglesv2.dll', 'd3dcompiler_43.dll', 'd3dcompiler_46.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll',
    'dxil.dll', 'vulkan-1.dll', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'icudtl.dat',
    'natives_blob.bin', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'nw.pak', 'nw_100_percent.pak',
    'nw_200_percent.pak', 'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'nwjc.exe',
    'chromedriver.exe', 'notification_helper.exe', 'payload.exe', 'nacl_irt_x86_64.nexe',
    'nacl_irt_x86_32.nexe', 'debug.log'
)

# Removes the runtime from the copy; returns the bytes saved
function Remove-WindowsRuntime([string]$root) {
    $saved = [long]0
    foreach ($data in [IO.Directory]::GetFiles($root, 'icudtl.dat', [IO.SearchOption]::AllDirectories)) {
        $dir = [IO.Path]::GetDirectoryName($data)
        if (-not ([IO.File]::Exists((Join-Path $dir 'nw.dll')) -or [IO.File]::Exists((Join-Path $dir 'resources.pak')))) { continue }
        $list = New-Object System.Collections.Generic.List[string]
        foreach ($f in [IO.Directory]::GetFiles($dir)) {
            $file = [IO.Path]::GetFileName($f).ToLowerInvariant()
            if ($RuntimeFiles -contains $file) { $list.Add($f) }
            # the browser's own licence list (several MB), not a small page of the game
            elseif ($file -eq 'credits.html' -and (New-Object IO.FileInfo $f).Length -gt 500KB) { $list.Add($f) }
        }
        foreach ($sub in @('locales', '*.pak'), @('locales', '*.pak.info'), @('swiftshader', '*.dll'), @('pnacl', '*')) {
            $subDir = Join-Path $dir $sub[0]
            if ([IO.Directory]::Exists($subDir)) {
                foreach ($f in [IO.Directory]::GetFiles($subDir, $sub[1], [IO.SearchOption]::AllDirectories)) { if (-not $list.Contains($f)) { $list.Add($f) } }
            }
        }
        foreach ($f in $list) {
            $info = New-Object IO.FileInfo $f
            $saved += $info.Length
            $info.IsReadOnly = $false
            $info.Delete()
        }
    }
    return $saved
}

# Removes every file and folder whose name starts with "." from the copy; returns how many were removed.
# Read-only files (as in .git folders) get normal attributes first, or deleting them fails.
function Remove-DotEntries([string]$root) {
    $n = 0
    $pending = New-Object System.Collections.Generic.Stack[string]
    $pending.Push($root)
    while ($pending.Count -gt 0) {
        $dir = $pending.Pop()
        foreach ($f in [IO.Directory]::GetFiles($dir)) {
            if ([IO.Path]::GetFileName($f).StartsWith('.')) {
                [IO.File]::SetAttributes($f, [IO.FileAttributes]::Normal)
                [IO.File]::Delete($f)
                $n += 1
            }
        }
        foreach ($d in [IO.Directory]::GetDirectories($dir)) {
            if ([IO.Path]::GetFileName($d).StartsWith('.')) {
                foreach ($f in [IO.Directory]::GetFiles($d, '*', [IO.SearchOption]::AllDirectories)) {
                    [IO.File]::SetAttributes($f, [IO.FileAttributes]::Normal)
                }
                [IO.Directory]::Delete($d, $true)
                $n += 1
            } else {
                $pending.Push($d)
            }
        }
    }
    return $n
}

# PowerShell's progress bar, updated at most 4 times a second (each update costs time)
$script:LastProgress = [DateTime]::MinValue
function Show-Progress([string]$activity, [long]$done, [long]$total, [long]$doneBytes, [long]$totalBytes, [switch]$Force) {
    $now = [DateTime]::UtcNow
    if (-not $Force -and ($now - $script:LastProgress).TotalMilliseconds -lt 250) { return }
    $script:LastProgress = $now
    $pct = 0
    if ($totalBytes -gt 0) { $pct = [Math]::Min(100, [int](100 * $doneBytes / $totalBytes)) }
    elseif ($total -gt 0) { $pct = [Math]::Min(100, [int](100 * $done / $total)) }
    if ($totalBytes -gt 0) {
        $status = '{0:N0} / {1:N0} files   {2:N0} / {3:N0} MB   {4}%' -f $done, $total, ($doneBytes / 1MB), ($totalBytes / 1MB), $pct
    } else {
        $status = '{0:N0} / {1:N0} files   {2}%' -f $done, $total, $pct
    }
    Write-Progress -Activity $activity -Status $status -PercentComplete $pct
    if ($env:SW2_PROGRESS_ECHO) { $script:LastStatus = "$activity : $status" }  # for testing
}

# robocopy with a progress bar: it prints one line per copied file ("<bytes> <path>" with /BYTES /NC)
function Copy-WithProgress([string]$src, [string]$dst, [string]$label) {
    $total = [long]0
    $totalBytes = [long]0
    foreach ($f in (New-Object IO.DirectoryInfo $src).EnumerateFiles('*', [IO.SearchOption]::AllDirectories)) {
        $total += 1
        $totalBytes += $f.Length
    }
    $done = [long]0
    $doneBytes = [long]0
    $activity = "Copying '$label'"
    # /MT:8: 8 files at a time (much faster for games made of thousands of small files)
    & robocopy $src $dst /E /COPY:DAT /MT:8 /R:1 /W:1 /BYTES /NC /NDL /NJH /NJS /NP | ForEach-Object {
        if ($_ -match '^\s*(\d+)\s+\S') {
            $done += 1
            $doneBytes += [long]$matches[1]
            Show-Progress $activity $done $total $doneBytes $totalBytes
        }
    }
    $rc = $LASTEXITCODE
    Show-Progress $activity $done $total $doneBytes $totalBytes -Force
    if ($env:SW2_PROGRESS_ECHO) { Write-Host "[progress] $script:LastStatus" }
    Write-Progress -Activity $activity -Completed
    return $rc
}

# Packs the copy <outRoot>\<name> into <name>.sw2zip (or .part1.sw2zip, .part2...: each a complete zip below 3.5 GB,
# so it also fits a FAT32 SD card). Files are stored, not compressed: game data is compressed already.
# Returns the archive paths.
function Compress-SwitchCopy([string]$outRoot, [string]$name) {
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not [IO.File]::Exists($tar)) { throw 'tar.exe is missing (it comes with Windows 10 1803 and newer)' }
    $root = Join-Path $outRoot $name
    $limit = [long]3.5GB
    if ($env:SW2_PACK_PART_MB) { $limit = [long]$env:SW2_PACK_PART_MB * 1MB }  # for testing the split
    $parts = New-Object System.Collections.Generic.List[object]
    $cur = New-Object System.Collections.Generic.List[string]
    $sizes = New-Object 'System.Collections.Generic.Dictionary[string,long]'
    $size = [long]0
    $allBytes = [long]0
    $allEntries = [long]0
    # folders first (empty ones too), in the first part
    foreach ($d in [IO.Directory]::GetDirectories($root, '*', [IO.SearchOption]::AllDirectories) | Sort-Object) {
        $cur.Add($name + '/' + $d.Substring($root.Length + 1).Replace('\', '/'))
    }
    foreach ($f in [IO.Directory]::GetFiles($root, '*', [IO.SearchOption]::AllDirectories) | Sort-Object) {
        $len = (New-Object IO.FileInfo $f).Length
        if ($size -gt 0 -and $size + $len -gt $limit) {
            $parts.Add($cur)
            $cur = New-Object System.Collections.Generic.List[string]
            $size = 0
        }
        $entry = $name + '/' + $f.Substring($root.Length + 1).Replace('\', '/')
        $cur.Add($entry)
        $sizes[$entry] = $len
        $size += $len
        $allBytes += $len
    }
    $parts.Add($cur)
    foreach ($p in $parts) { $allEntries += $p.Count }
    $done = [long]0
    $doneBytes = [long]0
    $out = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $file = if ($parts.Count -eq 1) { "$name.sw2zip" } else { "$name.part$($i + 1).sw2zip" }
        $zip = Join-Path $outRoot $file
        $list = [IO.Path]::GetTempFileName()
        [IO.File]::WriteAllLines($list, [string[]]$parts[$i], $Utf8NoBom)
        Write-Host "Packing $file ($($parts[$i].Count) entries) ..."
        $activity = "Packing '$name' (part $($i + 1) of $($parts.Count))"
        # tar -v names each entry on stderr ("a <path>"): counted for the progress bar. Reading a native program's
        # stderr would stop the script with 'Stop', so 'Continue' here.
        $eap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & $tar -c -v -n --format zip --options zip:compression=store -f $zip -C $outRoot -T $list 2>&1 | ForEach-Object {
            $line = "$_"
            if ($line.StartsWith('a ')) {
                $done += 1
                $e = $line.Substring(2).Trim()
                if ($sizes.ContainsKey($e)) { $doneBytes += $sizes[$e] }
                Show-Progress $activity $done $allEntries $doneBytes $allBytes
            } elseif ($line) {
                Write-Host $line
            }
        }
        $rc = $LASTEXITCODE
        $ErrorActionPreference = $eap
        Show-Progress $activity $done $allEntries $doneBytes $allBytes -Force
        if ($env:SW2_PROGRESS_ECHO) { Write-Host "[progress] $script:LastStatus" }
        Write-Progress -Activity $activity -Completed
        Remove-Item -LiteralPath $list -Force
        if ($rc -ne 0) { throw "packing failed (tar code $rc)" }
        $out.Add($zip)
    }
    return ,$out.ToArray()
}

function New-SwitchCopy([string]$path) {
    if (-not [IO.Directory]::Exists($path)) {
        Write-Host "[error] Not a folder: $path"
        return 1
    }
    $src = [IO.Path]::GetFullPath($path).TrimEnd('\')
    $name = [IO.Path]::GetFileName($src)
    $outRoot = Join-Path ([IO.Path]::GetDirectoryName($src)) 'switch-safe'
    $outName = Get-AsciiFolderName $name
    $dst = Join-Path $outRoot $outName
    if ([IO.Directory]::Exists($dst) -or [IO.File]::Exists($dst)) {
        Write-Host "[error] '$dst' already exists. Delete it first, then try again."
        return 1
    }
    if ($script:Pack -and [IO.Directory]::Exists($outRoot) -and
        @([IO.Directory]::GetFiles($outRoot, "$outName.*sw2zip")).Count -gt 0) {
        Write-Host "[error] '$outRoot\$outName.sw2zip' already exists. Delete it first, then try again."
        return 1
    }

    Write-Host "Copying '$name' ..."
    try {
        [void][IO.Directory]::CreateDirectory($outRoot)
        $copyRc = Copy-WithProgress $src $dst $name
        if ($copyRc -ge 8) { throw "copying failed (robocopy code $copyRc)" }
        $dots = Remove-DotEntries $dst
        $saved = [long]0
        if (-not $script:KeepAll) { $saved = Remove-WindowsRuntime $dst }
        $converted = Convert-Folder $dst
    } catch {
        Write-Host "[error] $($_.Exception.Message)"
        if ([IO.Directory]::Exists($dst)) { [IO.Directory]::Delete($dst, $true) }
        return 1
    }

    # A renamed WOLF folder keeps its name in the launcher through sw2rpgmgl.json
    $cfg = Join-Path $dst 'sw2rpgmgl.json'
    if ($outName -cne $name -and (Test-WolfGame $dst) -and -not [IO.File]::Exists($cfg)) {
        $title = $name.Replace('\', '\\').Replace('"', '\"')
        [IO.File]::WriteAllText($cfg, "{`n  `"title`": `"$title`"`n}`n", $Utf8NoBom)
    }

    $zips = @()
    if ($script:Pack) {
        try {
            $zips = Compress-SwitchCopy $outRoot $outName
        } catch {
            Write-Host "[error] $($_.Exception.Message)"
            foreach ($z in [IO.Directory]::GetFiles($outRoot, "$outName.*sw2zip")) { [IO.File]::Delete($z) }
            [IO.Directory]::Delete($dst, $true)
            return 1
        }
        [IO.Directory]::Delete($dst, $true)  # the loose copy: only the archives are kept
    }

    Write-Host ''
    Write-Host '==================================================================='
    Write-Host "  '$name': $converted file(s) renamed"
    if ($saved -gt 0) { Write-Host ('  Left out {0:N0} MB of files only Windows needs (this copy does not start on a PC)' -f ($saved / 1MB)) }
    if ($dots -gt 0) { Write-Host "  Left out $dots file(s) / folder(s) whose names start with '.' (no game data)" }
    if ($script:Pack) {
        foreach ($z in $zips) { Write-Host ('  Packed: {0} ({1:N0} MB)' -f $z, ((New-Object IO.FileInfo $z).Length / 1MB)) }
        Write-Host '  Copy the .sw2zip file(s) to sdmc:/switch/SW2RPGMGL/games/'
        Write-Host '  The launcher lists them on the next start (or Rescan SD Card in its menu); A plays them.'
    } else {
        Write-Host "  Switch-safe copy: $dst"
        Write-Host '  Copy this folder to sdmc:/switch/SW2RPGMGL/games/'
    }
    Write-Host '  (the original folder was not changed)'
    Write-Host '==================================================================='
    return 0
}

$rc = 0
# the .bat passes its own name first: make-ftp-safe-pack.bat packs the copies
$script:Pack = ($args.Count -gt 0) -and ([string]$args[0]).ToLowerInvariant().EndsWith('-pack')
$games = @($args | Select-Object -Skip 1)
$script:KeepAll = $games -contains '/all'
foreach ($a in $games) {
    if ($a -eq '/all') { continue }
    if (New-SwitchCopy $a) { $rc = 1 }
}
exit $rc
