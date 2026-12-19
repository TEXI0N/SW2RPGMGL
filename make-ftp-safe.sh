#!/usr/bin/env bash
# Makes a Switch-safe copy of a game whose file or folder names use Japanese (or other
# non-ASCII) characters: the Switch can't show, copy or delete such files reliably.
#
# Usage: ./make-ftp-safe.sh [--all] "/path/to/GameFolder" [...]
#
# Output: "<parent>/switch-safe/<GameFolder>/", a full copy of the game where every
# non-ASCII file is renamed to _jp_0001.png, _jp_0002.ogg, ... and listed in _jp_map.txt
# (and www/_jp_map.txt for MV / MZ). Every engine reads the map at start, so the game
# sees the original names. The original folder is not changed.
#
# The browser runtime MV / MZ games bring along for Windows (nw.dll and the files that belong to it,
# 100-250 MB) is left out of the copy, unless --all is given. Such a copy does not start on a PC.
# Files and folders whose names start with "." (.git, .gitignore, .DS_Store, ...) are always left out:
# they are no game data, and the Switch has trouble with them too.
# Needs bash, coreutils, findutils and iconv (all standard on Linux).

export LC_ALL=C

is_ascii() {
    case "$1" in
        *[!\ -~]*) return 1 ;;
        *) return 0 ;;
    esac
}

is_utf8() {
    printf '%s' "$1" | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1
}

# Map keys for a non-ASCII path: the engines look names up as UTF-8.
#  - valid UTF-8: the name itself, plus the Japanese name recovered from a Shift-JIS
#    zip that was unpacked with a Western code page (garbled characters)
#  - not UTF-8 (a Shift-JIS zip unpacked as raw bytes): the name decoded as Shift-JIS
map_keys() {
    local rel="$1" cp raw dec
    if is_utf8 "$rel"; then
        printf '%s\n' "$rel"
        for cp in CP850 CP437 CP1252 ISO-8859-1; do
            raw=$(printf '%s' "$rel" | iconv -f UTF-8 -t "$cp" 2>/dev/null) || continue
            dec=$(printf '%s' "$raw" | iconv -f CP932 -t UTF-8 2>/dev/null) || continue
            dec=${dec//\\//}
            [ -n "$dec" ] && [ "$dec" != "$rel" ] && printf '%s\n' "$dec"
        done
    else
        dec=$(printf '%s' "$rel" | iconv -f CP932 -t UTF-8 2>/dev/null) && [ -n "$dec" ] && printf '%s\n' "${dec//\\//}"
    fi
}

# The folder name that goes over FTP: letters, digits, spaces and - _ . ( ) [ ] + , only. Anything else
# (non-ASCII, and ASCII marks like ' & ! # that some FTP clients and servers mishandle) is left out.
ascii_folder_name() {
    local name="$1" clean
    clean=$(printf '%s' "$name" | LC_ALL=C tr -cd 'A-Za-z0-9 _.()[]+,-' | tr -s ' ')
    clean=$(printf '%s' "$clean" | sed -e 's/^[ ._-]*//' -e 's/[ ._-]*$//')
    printf '%s' "${clean:-Game}"
}

has_entry() { # case-insensitive: is there an entry called $2 in folder $1?
    [ -n "$(find "$1" -mindepth 1 -maxdepth 1 -iname "$2" -print -quit 2>/dev/null)" ]
}

# WOLF games show their folder name in the launcher (RPG Maker games show their own title)
is_wolf_game() {
    local dir="$1" data
    if has_entry "$dir" www || has_entry "$dir" js || has_entry "$dir" Game.ini; then return 1; fi
    if has_entry "$dir" Data.wolf || has_entry "$dir" Data.dxa; then return 0; fi
    data=$(find "$dir" -mindepth 1 -maxdepth 1 -type d -iname Data -print -quit)
    [ -n "$data" ] || return 1
    has_entry "$data" BasicData && return 0
    [ -n "$(find "$data" -maxdepth 1 -type f -iname '*.wolf' -print -quit)" ]
}

# Highest _jp_NNNN number in a map file or among file names (a game converted before)
max_jp_number() {
    grep -o '_jp_[0-9][0-9]*' | sed 's/_jp_0*//' | sed 's/^$/0/' | sort -n | tail -n 1
}

# Renames every non-ASCII file inside $1, writes the maps; prints the number renamed on fd 3
convert_folder() {
    local root="$1" counter=0 converted=0 has_www=0 n file rel ext dirs part asciirel target key
    local map="$root/_jp_map.txt" wwwmap="$root/www/_jp_map.txt"
    local maptmp wwwtmp
    maptmp=$(mktemp) && wwwtmp=$(mktemp) || return 1
    [ -d "$root/www" ] && has_www=1

    printf '%s\n' '# Universal Switch 2 Loader FTP-Safe Unicode Filename Map' > "$maptmp"
    printf '%s\n' '# Universal Switch 2 Loader FTP-Safe Unicode Filename Map (www)' > "$wwwtmp"
    # Keep the maps and numbers of a game that was converted before
    if [ -f "$map" ]; then
        grep -v -e '^#' -e '^$' "$map" >> "$maptmp"
        n=$(max_jp_number < "$map"); [ -n "$n" ] && [ "$n" -gt "$counter" ] && counter=$n
    fi
    if [ "$has_www" = 1 ] && [ -f "$wwwmap" ]; then
        grep -v -e '^#' -e '^$' "$wwwmap" >> "$wwwtmp"
        n=$(max_jp_number < "$wwwmap"); [ -n "$n" ] && [ "$n" -gt "$counter" ] && counter=$n
    fi
    n=$(find "$root" -name '_jp_[0-9]*' -printf '%f\n' | max_jp_number)
    [ -n "$n" ] && [ "$n" -gt "$counter" ] && counter=$n

    while IFS= read -r -d '' file; do
        rel=${file#"$root"/}
        case "$rel" in *_jp_map.txt) continue ;; esac
        case "/$rel" in */_jp_files/*) continue ;; esac
        is_ascii "$rel" && continue

        counter=$((counter + 1))
        converted=$((converted + 1))
        ext=""
        case "${file##*/}" in *.*) ext=".${file##*.}" ;; esac
        is_ascii "$ext" || ext=""

        # Keep the leading ASCII folders, so files stay in their normal folder
        dirs=""
        IFS='/' read -r -a parts <<< "$rel"
        for ((i = 0; i < ${#parts[@]} - 1; i++)); do
            part=${parts[$i]}
            if is_ascii "$part"; then dirs+="$part/"; else dirs+="_jp_dir/"; break; fi
        done
        asciirel=$(printf '%s_jp_%04d%s' "$dirs" "$counter" "$ext")

        target="$root/$asciirel"
        mkdir -p "$(dirname "$target")"
        mv -- "$file" "$target" || return 1

        while IFS= read -r key; do
            key=$(printf '%s' "$key" | tr -d '\t\r')
            [ -n "$key" ] || continue
            printf '%s\t%s\n' "$key" "$asciirel" >> "$maptmp"
            if [ "$has_www" = 1 ]; then
                case "$key" in [Ww][Ww][Ww]/*)
                    case "$asciirel" in [Ww][Ww][Ww]/*)
                        printf '%s\t%s\n' "${key:4}" "${asciirel:4}" >> "$wwwtmp" ;;
                    esac ;;
                esac
            fi
        done < <(map_keys "$rel")
        printf '  [%04d] %s -> %s\n' "$counter" "$rel" "$asciirel"
    done < <(find "$root" -type f -print0 | sort -z)

    if [ "$converted" -gt 0 ]; then
        cp "$maptmp" "$map"
        [ "$has_www" = 1 ] && cp "$wwwtmp" "$wwwmap"
    fi
    rm -f "$maptmp" "$wwwtmp"

    # Anything still non-ASCII (empty Japanese folders and what was in them)
    while IFS= read -r -d '' file; do
        rel=${file#"$root"/}
        is_ascii "$rel" || rm -rf -- "$file"
    done < <(find "$root" -mindepth 1 -depth -print0)

    printf '%s\n' "$converted" >&3
}

# The Windows runtime of MV / MZ games (NW.js, Electron). Only these names, and only in the folder the runtime is in.
RUNTIME_FILES="
    nw.dll nw_elf.dll node.dll ffmpeg.dll ffmpegsumo.dll pdf.dll libegl.dll libglesv2.dll
    d3dcompiler_43.dll d3dcompiler_46.dll d3dcompiler_47.dll dxcompiler.dll dxil.dll vulkan-1.dll
    vk_swiftshader.dll vk_swiftshader_icd.json icudtl.dat natives_blob.bin snapshot_blob.bin
    v8_context_snapshot.bin nw.pak nw_100_percent.pak nw_200_percent.pak resources.pak
    chrome_100_percent.pak chrome_200_percent.pak nwjc.exe chromedriver.exe notification_helper.exe
    payload.exe nacl_irt_x86_64.nexe nacl_irt_x86_32.nexe debug.log
"
KEEP_ALL=0

# Removes the runtime from the copy; prints the bytes saved
remove_windows_runtime() {
    local root="$1" saved=0 data dir file name low size
    while IFS= read -r -d '' data; do
        dir=$(dirname -- "$data")
        has_entry "$dir" nw.dll || has_entry "$dir" resources.pak || continue
        while IFS= read -r -d '' file; do
            name=${file##*/}
            low=$(printf '%s' "$name" | tr 'A-Z' 'a-z')
            size=$(stat -c %s -- "$file")
            case "${file#"$dir"/}" in
                */*) ;; # found in one of the runtime's folders below
                *)
                    if [ "$low" = credits.html ]; then
                        # the browser's own licence list (several MB), not a small page of the game
                        [ "$size" -gt 512000 ] || continue
                    else
                        case " $(echo $RUNTIME_FILES) " in *" $low "*) ;; *) continue ;; esac
                    fi ;;
            esac
            rm -f -- "$file" && saved=$((saved + size))
        done < <(find "$dir" -maxdepth 1 -type f -print0
                 find "$dir" -mindepth 2 -type f \( -ipath "$dir/locales/*.pak" -o -ipath "$dir/locales/*.pak.info" \
                     -o -ipath "$dir/swiftshader/*.dll" -o -ipath "$dir/pnacl/*" \) -print0)
    done < <(find "$root" -type f -iname icudtl.dat -print0)
    printf '%s' "$saved"
}

# Removes every file and folder whose name starts with "." from the copy; prints how many were removed
remove_dot_entries() {
    local root="$1" n=0 entry
    while IFS= read -r -d '' entry; do
        rm -rf -- "$entry" && n=$((n + 1))
    done < <(find "$root" -mindepth 1 -name '.*' -prune -print0)
    printf '%s' "$n"
}

make_switch_copy() {
    local src name outroot outname dst converted title saved=0 dots=0
    if [ ! -d "$1" ]; then
        printf '[error] Not a folder: %s\n' "$1"
        return 1
    fi
    src=$(cd -- "$1" && pwd -P) || return 1
    name=${src##*/}
    outroot="$(dirname -- "$src")/switch-safe"
    outname=$(ascii_folder_name "$name")
    dst="$outroot/$outname"
    if [ -e "$dst" ]; then
        printf "[error] '%s' already exists. Delete it first, then try again.\n" "$dst"
        return 1
    fi

    printf "Copying '%s' ...\n" "$name"
    mkdir -p -- "$outroot" || return 1
    if ! cp -a -- "$src" "$dst"; then
        printf '[error] copying failed\n'
        rm -rf -- "$dst"
        return 1
    fi
    dots=$(remove_dot_entries "$dst")
    [ "$KEEP_ALL" = 1 ] || saved=$(remove_windows_runtime "$dst")
    if ! converted=$( { convert_folder "$dst" >&4; } 3>&1 ) || [ -z "$converted" ]; then
        printf '[error] renaming failed\n'
        rm -rf -- "$dst"
        return 1
    fi

    # A renamed WOLF folder keeps its name in the launcher through sw2rpgmgl.json
    if [ "$outname" != "$name" ] && [ ! -e "$dst/sw2rpgmgl.json" ] && is_wolf_game "$dst"; then
        title=${name//\\/\\\\}
        title=${title//\"/\\\"}
        printf '{\n  "title": "%s"\n}\n' "$title" > "$dst/sw2rpgmgl.json"
    fi

    echo ""
    echo "==================================================================="
    printf "  '%s': %s file(s) renamed\n" "$name" "$converted"
    [ "$saved" -gt 0 ] && printf '  Left out %s MB of files only Windows needs (this copy does not start on a PC)\n' "$((saved / 1048576))"
    [ "$dots" -gt 0 ] && printf '  Left out %s file(s) / folder(s) whose names start with "." (no game data)\n' "$dots"
    printf '  Switch-safe copy: %s\n' "$dst"
    echo "  Copy this folder to sdmc:/switch/SW2RPGMGL/games/"
    echo "  (the original folder was not changed)"
    echo "==================================================================="
}

if [ "${1:-}" = --all ]; then KEEP_ALL=1; shift; fi
if [ $# -eq 0 ]; then
    echo "Usage: $0 [--all] /path/to/GameFolder [...]"
    echo "Makes a Switch-safe copy in a \"switch-safe\" folder next to each game."
    echo "The files only Windows needs are left out; --all keeps them."
    exit 1
fi
command -v iconv >/dev/null 2>&1 || { echo "[error] iconv is missing"; exit 1; }

rc=0
for game in "$@"; do
    make_switch_copy "$game" 4>&1 || rc=1
done
exit $rc
