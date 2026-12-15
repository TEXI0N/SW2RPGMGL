<# : Windows batch part (PowerShell reads everything up to the closing mark as a comment)
@echo off
setlocal
if "%~1"=="" (
    echo Drag and drop one or more game folders onto make-ftp-safe.bat
    echo or run: make-ftp-safe.bat "C:\path\to\GameFolder"
    echo.
    echo It makes a Switch-safe copy in a "switch-safe" folder next to each game.
    echo The files only Windows needs are left out; to keep them: make-ftp-safe.bat /all "C:\path\to\GameFolder"
    pause
    exit /b 1
)
set "SW2_PS=%TEMP%\make-ftp-safe-%RANDOM%%RANDOM%.ps1"
copy /y "%~f0" "%SW2_PS%" >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%SW2_PS%" %*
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
# The browser runtime MV / MZ games bring along for Windows (nw.dll and the files that belong to it,
# 100-250 MB) is left out of the copy, unless /all is given. Such a copy does not start on a PC.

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

function Get-AsciiFolderName([string]$name) {
    if (Test-Ascii $name) { return $name }
    $sb = New-Object System.Text.StringBuilder
    foreach ($c in $name.ToCharArray()) {
        $o = [int]$c
        if ($o -ge 0x20 -and $o -lt 0x80 -and '<>:"/\|?*'.IndexOf($c) -lt 0) { [void]$sb.Append($c) }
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
    $files = [IO.Directory]::GetFiles($root, '*', [IO.SearchOption]::AllDirectories) | Sort-Object
    foreach ($file in $files) {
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
        Write-Host ('  [{0:D4}] {1} -> {2}' -f $counter, $rel, $asciiRel)
    }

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

    Write-Host "Copying '$name' ..."
    try {
        [void][IO.Directory]::CreateDirectory($outRoot)
        & robocopy $src $dst /E /COPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "copying failed (robocopy code $LASTEXITCODE)" }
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

    Write-Host ''
    Write-Host '==================================================================='
    Write-Host "  '$name': $converted file(s) renamed"
    if ($saved -gt 0) { Write-Host ('  Left out {0:N0} MB of files only Windows needs (this copy does not start on a PC)' -f ($saved / 1MB)) }
    Write-Host "  Switch-safe copy: $dst"
    Write-Host '  Copy this folder to sdmc:/switch/SW2RPGMGL/games/'
    Write-Host '  (the original folder was not changed)'
    Write-Host '==================================================================='
    return 0
}

$rc = 0
$script:KeepAll = $args -contains '/all'
foreach ($a in $args) {
    if ($a -eq '/all') { continue }
    if (New-SwitchCopy $a) { $rc = 1 }
}
exit $rc
