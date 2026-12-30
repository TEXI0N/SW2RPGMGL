#!/usr/bin/env python3
"""
Apply Switch 2 (libounce + OunceVK) & Unified Game Select patches to mkxp-zSwitchPort.
"""
from pathlib import Path
import os
import sys

ROOT = Path(sys.argv[1]).resolve()


def patch_file(rel: str, marker: str, replacements: list[tuple[str, str]]) -> None:
    p = ROOT / rel
    text = p.read_text(encoding="utf-8").replace("\r\n", "\n")
    if marker in text:
        print(f"[ok] {rel} already patched ({marker})")
        return
    for old, new in replacements:
        if old not in text:
            raise RuntimeError(f"Pattern not found in {rel}:\n{old[:200]}")
        text = text.replace(old, new, 1)
    p.write_text(text, encoding="utf-8", newline="\n")
    print(f"[patched] {rel} ({marker})")


def patch_switch_main() -> None:
    patch_file(
        "switch/switch_main.cpp",
        "// [switch2-mkxpz-compat]",
        [
            (
                '#define BOOT_LOG_FILE "sdmc:/mkxpz_boot.log"',
                '// [switch2-mkxpz-compat]\n'
                '#define BOOT_LOG_FILE "sdmc:/switch/SW2RPGMGL/log/mkxpz_boot.log"',
            ),
            (
                "static void boost_cpu() {",
                "static void boost_cpu() {\n"
                "#if defined(__SWITCH2__)\n"
                "    boot_log(\"cpu: Switch 2 Cortex-A78C (skipping Switch 1 clkrst boost)\\n\");\n"
                "    return;\n"
                "#endif",
            ),
            (
                "static void restore_cpu() {",
                "static void restore_cpu() {\n"
                "#if defined(__SWITCH2__)\n"
                "    return;\n"
                "#endif",
            ),
            (
                '    int fd = open_log_fd("sdmc:/mkxpz_log.txt", O_WRONLY | O_CREAT | O_TRUNC);',
                '    mkdir("sdmc:/switch/SW2RPGMGL", 0777);\n'
                '    mkdir("sdmc:/switch/SW2RPGMGL/log", 0777);\n'
                '    int fd = open_log_fd("sdmc:/switch/SW2RPGMGL/log/mkxpz.log", O_WRONLY | O_CREAT | O_TRUNC);\n'
                '    if (fd < 0)\n'
                '        fd = open_log_fd("sdmc:/mkxpz_log.txt", O_WRONLY | O_CREAT | O_TRUNC);',
            ),
        ],
    )

    p = ROOT / "switch/switch_main.cpp"
    text = p.read_text(encoding="utf-8")
    updated = (
        text.replace("sdmc:/switch/Switch2-URPGM-Launcher/mkxpz.log", "sdmc:/switch/SW2RPGMGL/log/mkxpz.log")
            .replace("sdmc:/switch/SW2RPGMGL/mkxpz.log", "sdmc:/switch/SW2RPGMGL/log/mkxpz.log")
            .replace('mkdir("sdmc:/switch/Switch2-URPGM-Launcher"', 'mkdir("sdmc:/switch/SW2RPGMGL"')
            .replace("sdmc:/switch/switch2-MV-loader/mkxpz_boot.log", "sdmc:/switch/SW2RPGMGL/log/mkxpz_boot.log")
            .replace("sdmc:/switch/SW2RPGMGL/mkxpz_boot.log", "sdmc:/switch/SW2RPGMGL/log/mkxpz_boot.log")
    )
    if 'mkdir("sdmc:/switch/SW2RPGMGL/log", 0777);' not in updated:
        updated = updated.replace(
            '    mkdir("sdmc:/switch/SW2RPGMGL", 0777);\n',
            '    mkdir("sdmc:/switch/SW2RPGMGL", 0777);\n'
            '    mkdir("sdmc:/switch/SW2RPGMGL/log", 0777);\n',
            1,
        )
    if updated != text:
        p.write_text(updated, encoding="utf-8", newline="\n")
        print("[patched] switch/switch_main.cpp (SW2RPGMGL log/ paths)")


def patch_gamepicker() -> None:
    patch_file(
        "switch/switch_gamepicker.cpp",
        "// [switch2-external-handoff]",
        [
            (
                "    consoleExit(NULL);\n\n    if (!picked)",
                "    consoleExit(NULL);\n"
                "#if defined(__SWITCH2__)\n"
                "    nwindowReleaseVi2Layer(nwindowGetDefault());\n"
                "#endif\n\n"
                "    if (!picked)",
            ),
            (
                'extern "C" void switch_return_to_picker(const char *argv0) {',
                '// [switch2-external-handoff]\n'
                '#include <cstdlib>\n'
                'static std::string externalReturnNro;\n\n'
                'extern "C" void switch_set_return_nro(const char *path) {\n'
                '    if (path && path[0])\n'
                '        externalReturnNro = path;\n'
                '}\n\n'
                'extern "C" void switch_return_to_picker(const char *argv0) {\n'
                '    // [switch2-exit-hbmenu]\n'
                '    if (const char *hb = std::getenv("SW2RPGMGL_EXIT_HBMENU"); hb && hb[0] == \'1\') {\n'
                '        printf("mkxp-z: exiting directly to hbmenu (kaiHEN)\\n");\n'
                '        return;\n'
                '    }\n'
                '    if (!externalReturnNro.empty()) {\n'
                '        if (envHasNextLoad()) {\n'
                '            std::string args = std::string("\\"") + externalReturnNro + "\\"";\n'
                '            Result rc = envSetNextLoad(externalReturnNro.c_str(), args.c_str());\n'
                '            printf("mkxp-z: return to loader %s: 0x%x\\n", externalReturnNro.c_str(), rc);\n'
                '        }\n'
                '        return;\n'
                '    }',
            ),
        ],
    )

    p = ROOT / "switch/switch_gamepicker.cpp"
    text = p.read_text(encoding="utf-8")
    if "// [switch2-exit-hbmenu]" not in text:
        updated = text.replace(
            'static std::string externalReturnNro;\n',
            '#include <cstdlib>\nstatic std::string externalReturnNro;\n',
            1,
        ).replace(
            'extern "C" void switch_return_to_picker(const char *argv0) {\n',
            'extern "C" void switch_return_to_picker(const char *argv0) {\n'
            '    // [switch2-exit-hbmenu]\n'
            '    if (const char *hb = std::getenv("SW2RPGMGL_EXIT_HBMENU"); hb && hb[0] == \'1\') {\n'
            '        printf("mkxp-z: exiting directly to hbmenu (kaiHEN)\\n");\n'
            '        return;\n'
            '    }\n',
            1,
        )
        if updated != text:
            p.write_text(updated, encoding="utf-8", newline="\n")
            print("[patched] switch/switch_gamepicker.cpp (// [switch2-exit-hbmenu])")

    patch_file(
        "switch/switch_pickerui.cpp",
        "// [switch2-vi2-release]",
        [
            (
                "        framebufferClose(&fb);\n    }",
                "        framebufferClose(&fb);\n"
                "        // [switch2-vi2-release]\n"
                "#if defined(__SWITCH2__)\n"
                "        nwindowReleaseVi2Layer(nwindowGetDefault());\n"
                "#endif\n"
                "    }",
            ),
        ],
    )


def patch_src_main() -> None:
    patch_file(
        "src/main.cpp",
        "// [switch2-direct-game-argv]",
        [
            (
                'extern "C" void switch_return_to_picker(const char *argv0);',
                '#include <sys/stat.h>\n'
                'extern "C" void switch_return_to_picker(const char *argv0);\n'
                'extern "C" void switch_set_return_nro(const char *path);',
            ),
            (
                "    // Pick the game before SDL takes over the display\n"
                "    char switchGameDir[512]{};\n"
                "    if (!switch_pick_game(switchGameDir, sizeof(switchGameDir)))\n"
                "        return 0;",
                "    // [switch2-direct-game-argv]\n"
                "    // When launched by Switch 2 MV Loader with argv[1]=gameDir [argv[2]=returnNro],\n"
                "    // skip the internal picker completely so OunceVK gets a pristine GSV root.\n"
                "    char switchGameDir[512]{};\n"
                "    if (argc >= 2 && argv[1] && argv[1][0] && argv[1][0] != '-') {\n"
                "        std::strncpy(switchGameDir, argv[1], sizeof(switchGameDir) - 1);\n"
                "        if (argc >= 3 && argv[2] && argv[2][0])\n"
                "            switch_set_return_nro(argv[2]);\n"
                "        argc = 1;\n"
                "    } else if (!switch_pick_game(switchGameDir, sizeof(switchGameDir))) {\n"
                "        return 0;\n"
                "    }",
            ),
            (
                "    Config conf;\n    conf.read(argc, argv);",
                "    Config conf;\n    conf.read(argc, argv);\n"
                "#ifdef __SWITCH__\n"
                "    // Auto-mount shared RTP folders placed beside SW2RPGMGL.nro if present\n"
                "    {\n"
                "        const char *sharedRtps[] = {\n"
                "            \"sdmc:/switch/SW2RPGMGL/RPGVXAce\",\n"
                "            \"sdmc:/switch/SW2RPGMGL/rtp-vxace\",\n"
                "            \"sdmc:/switch/SW2RPGMGL/rtp-vx\",\n"
                "            \"sdmc:/switch/SW2RPGMGL/rtp-xp\",\n"
                "        };\n"
                "        for (const char *rtp : sharedRtps) {\n"
                "            struct stat st{};\n"
                "            if (stat(rtp, &st) == 0 && S_ISDIR(st.st_mode))\n"
                "                conf.rtps.push_back(rtp);\n"
                "        }\n"
                "    }\n"
                "#endif",
            ),
        ],
    )


def patch_rgssad_cp932() -> None:
    helper = """// [switch2-rgssad-cp932]
#include <iconv.h>

static bool isValidUtf8Bytes(const char *s, size_t len) {
	size_t i = 0;
	while (i < len) {
		unsigned char c = (unsigned char)s[i];
		if (c < 0x80) {
			i++;
		} else if ((c & 0xE0) == 0xC0) {
			if (i + 1 >= len || ((unsigned char)s[i + 1] & 0xC0) != 0x80 || c < 0xC2)
				return false;
			i += 2;
		} else if ((c & 0xF0) == 0xE0) {
			if (i + 2 >= len || ((unsigned char)s[i + 1] & 0xC0) != 0x80 || ((unsigned char)s[i + 2] & 0xC0) != 0x80)
				return false;
			unsigned char c1 = (unsigned char)s[i + 1];
			if ((c == 0xE0 && c1 < 0xA0) || (c == 0xED && c1 >= 0xA0))
				return false;
			i += 3;
		} else if ((c & 0xF8) == 0xF0) {
			if (i + 3 >= len || ((unsigned char)s[i + 1] & 0xC0) != 0x80 || ((unsigned char)s[i + 2] & 0xC0) != 0x80 || ((unsigned char)s[i + 3] & 0xC0) != 0x80)
				return false;
			unsigned char c1 = (unsigned char)s[i + 1];
			if (c > 0xF4 || (c == 0xF0 && c1 < 0x90) || (c == 0xF4 && c1 >= 0x90))
				return false;
			i += 4;
		} else {
			return false;
		}
	}
	return true;
}

static void normalizeRgssEntryName(char *nameBuf, uint32_t &nameLen, size_t bufCap) {
	if (bufCap == 0)
		return;
	if (nameLen >= bufCap)
		nameLen = (uint32_t)(bufCap - 1);
	bool hasHigh = false;
	for (uint32_t i = 0; i < nameLen; ++i) {
		if ((unsigned char)nameBuf[i] >= 0x80) {
			hasHigh = true;
			break;
		}
	}
	if (!hasHigh || isValidUtf8Bytes(nameBuf, nameLen)) {
		for (uint32_t i = 0; i < nameLen; ++i)
			if (nameBuf[i] == '\\\\')
				nameBuf[i] = '/';
		nameBuf[nameLen] = '\\0';
		return;
	}
	// CP932 (Shift-JIS) filename inside RGSS archive: skip 2-byte character trail bytes
	// (which can be 0x5C '\\', e.g. katakana 'ソ' 0x83 0x5C) when replacing '\\' -> '/'
	for (uint32_t i = 0; i < nameLen; ++i) {
		unsigned char b = (unsigned char)nameBuf[i];
		if (((b >= 0x81 && b <= 0x9F) || (b >= 0xE0 && b <= 0xFC)) && (i + 1 < nameLen)) {
			++i;
			continue;
		}
		if (nameBuf[i] == '\\\\')
			nameBuf[i] = '/';
	}
	nameBuf[nameLen] = '\\0';
	static iconv_t cd = iconv_open("UTF-8", "CP932");
	if (cd == (iconv_t)-1)
		return;
	iconv(cd, nullptr, nullptr, nullptr, nullptr);
	char outBuf[512];
	char *inPtr = nameBuf;
	size_t inLeft = nameLen;
	char *outPtr = outBuf;
	size_t outLeft = sizeof(outBuf) - 1;
	size_t res = iconv(cd, &inPtr, &inLeft, &outPtr, &outLeft);
	if (res != (size_t)-1 && inLeft == 0) {
		size_t outLen = (sizeof(outBuf) - 1) - outLeft;
		if (outLen < bufCap) {
			memcpy(nameBuf, outBuf, outLen);
			nameBuf[outLen] = '\\0';
			nameLen = (uint32_t)outLen;
		}
	}
}
"""
    patch_file(
        "src/crypto/rgssad.cpp",
        "// [switch2-rgssad-cp932]",
        [
            (
                "#include <string>\n",
                "#include <string>\n" + helper,
            ),
            (
                "		static char nameBuf[512];\n"
                "		for (uint32_t i = 0; i < nameLen; ++i)\n"
                "		{\n"
                "			char c;\n"
                "			io->read(io, &c, 1);\n"
                "			nameBuf[i] = c ^ (advanceMagic(magic) & 0xFF);\n"
                "			if (nameBuf[i] == '\\\\')\n"
                "				nameBuf[i] = '/';\n"
                "		}\n"
                "\n"
                "		nameBuf[nameLen] = '\\0';",
                "		static char nameBuf[512];\n"
                "		for (uint32_t i = 0; i < nameLen; ++i)\n"
                "		{\n"
                "			char c;\n"
                "			io->read(io, &c, 1);\n"
                "			nameBuf[i] = c ^ (advanceMagic(magic) & 0xFF);\n"
                "		}\n"
                "		normalizeRgssEntryName(nameBuf, nameLen, sizeof(nameBuf));",
            ),
            (
                "		for (uint32_t i = 0; i < nameLen; ++i)\n"
                "		{\n"
                "			nameBuf[i] ^= ((baseMagic >> 8*(i%4)) & 0xFF);\n"
                "\n"
                "			if (nameBuf[i] == '\\\\')\n"
                "				nameBuf[i] = '/';\n"
                "		}\n"
                "\n"
                "		nameBuf[nameLen] = '\\0';",
                "		for (uint32_t i = 0; i < nameLen; ++i)\n"
                "		{\n"
                "			nameBuf[i] ^= ((baseMagic >> 8*(i%4)) & 0xFF);\n"
                "		}\n"
                "\n"
                "		normalizeRgssEntryName(nameBuf, nameLen, sizeof(nameBuf));",
            ),
        ],
    )


def patch_fs_rtp_for_self_contained_games() -> None:
    # The shared VX Ace RTP folder was only mounted when the game lacks Graphics/System/IconSet.png.
    # Games that ship their own IconSet but still use RTP tilesets, sounds and the RTP font
    # (VL Gothic -> Japanese text drawn as boxes otherwise, e.g. N.P.C. Dreams) never got it.
    # Also mount it whenever Game.ini declares RTP=RPGVXAce. The RTP is mounted with lower priority
    # and its scan never overrides files the game ships itself.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-fs-rtp-gameini]",
        [
            (
                "struct CacheEnumData {",
                "// [switch2-fs-rtp-gameini]\n"
                "#ifdef __SWITCH__\n"
                "static bool gameIniWantsVxAceRtp() {\n"
                "  FILE *f = fopen(\"Game.ini\", \"rb\");\n"
                "  if (!f)\n"
                "    return false;\n"
                "  char line[512];\n"
                "  bool want = false;\n"
                "  while (!want && fgets(line, sizeof(line), f)) {\n"
                "    std::string s(line);\n"
                "    strTolower(s);\n"
                "    size_t k = s.find_first_not_of(\" \\t\\xef\\xbb\\xbf\");\n"
                "    if (k == std::string::npos || s.compare(k, 3, \"rtp\") != 0)\n"
                "      continue;\n"
                "    size_t eq = s.find('=', k + 3);\n"
                "    if (eq != std::string::npos && s.find(\"rpgvxace\", eq) != std::string::npos)\n"
                "      want = true;\n"
                "  }\n"
                "  fclose(f);\n"
                "  return want;\n"
                "}\n"
                "#endif\n\n"
                "struct CacheEnumData {",
            ),
            (
                "  if (!p->pathCache.contains(\"graphics/system/iconset.png\")) {\n"
                "    // 1. Fast path: check dedicated RTP folders",
                "  if (!p->pathCache.contains(\"graphics/system/iconset.png\") || gameIniWantsVxAceRtp()) {\n"
                "    // 1. Fast path: check dedicated RTP folders",
            ),
        ],
    )


def patch_filesystem_mojibake() -> None:
    mojibake_helpers = """// [switch2-fs-mojibake]
#include <iconv.h>

static bool convertCodepageToBytes(const std::string &utf8, const char *cpName, std::string &rawOut) {
  iconv_t cd = iconv_open(cpName, "UTF-8");
  if (cd == (iconv_t)-1)
    return false;
  rawOut.clear();
  rawOut.reserve(utf8.size());
  const unsigned char *s = (const unsigned char *)utf8.data();
  size_t n = utf8.size();
  size_t i = 0;
  while (i < n) {
    unsigned char c = s[i];
    if (c < 0x80) {
      rawOut.push_back((char)c);
      i++;
      continue;
    }
    size_t seqLen = 0;
    uint32_t cp = 0;
    if ((c & 0xE0) == 0xC0 && i + 1 < n) {
      seqLen = 2;
      cp = ((c & 0x1F) << 6) | (s[i + 1] & 0x3F);
    } else if ((c & 0xF0) == 0xE0 && i + 2 < n) {
      seqLen = 3;
      cp = ((c & 0x0F) << 12) | ((s[i + 1] & 0x3F) << 6) | (s[i + 2] & 0x3F);
    } else if ((c & 0xF8) == 0xF0 && i + 3 < n) {
      seqLen = 4;
      cp = ((c & 0x07) << 18) | ((s[i + 1] & 0x3F) << 12) | ((s[i + 2] & 0x3F) << 6) | (s[i + 3] & 0x3F);
    } else {
      iconv_close(cd);
      return false;
    }
    if (cp >= 0x80 && cp <= 0x9F) {
      rawOut.push_back((char)(unsigned char)cp);
      i += seqLen;
      continue;
    }
    char inBuf[4];
    memcpy(inBuf, s + i, seqLen);
    char outBuf[8];
    char *inPtr = inBuf;
    size_t inLeft = seqLen;
    char *outPtr = outBuf;
    size_t outLeft = sizeof(outBuf);
    iconv(cd, NULL, NULL, NULL, NULL);
    size_t res = iconv(cd, &inPtr, &inLeft, &outPtr, &outLeft);
    if (res == (size_t)-1 || inLeft != 0) {
      iconv_close(cd);
      return false;
    }
    rawOut.append(outBuf, sizeof(outBuf) - outLeft);
    i += seqLen;
  }
  iconv_close(cd);
  return true;
}

static bool convertCp932BytesToUtf8(std::string rawBytes, std::string &utf8Out) {
  for (size_t i = 0; i < rawBytes.size(); ++i) {
    unsigned char b = (unsigned char)rawBytes[i];
    if (((b >= 0x81 && b <= 0x9F) || (b >= 0xE0 && b <= 0xFC)) && (i + 1 < rawBytes.size())) {
      if (rawBytes[i + 1] == '/')
        rawBytes[i + 1] = '\\\\';
      ++i;
    }
  }
  iconv_t cd = iconv_open("UTF-8", "CP932");
  if (cd == (iconv_t)-1)
    return false;
  utf8Out.clear();
  char outBuf[1024];
  char *inPtr = &rawBytes[0];
  size_t inLeft = rawBytes.size();
  char *outPtr = outBuf;
  size_t outLeft = sizeof(outBuf) - 1;
  size_t res = iconv(cd, &inPtr, &inLeft, &outPtr, &outLeft);
  iconv_close(cd);
  if (res == (size_t)-1 || inLeft != 0)
    return false;
  utf8Out.assign(outBuf, (sizeof(outBuf) - 1) - outLeft);
  return true;
}

static int mojibakeLogCount = 0;

static void addRecoveredPathAlias(FileSystemPrivate *p, const std::string &recPath, const std::string &actualMixedCase) {
  if (recPath.empty() || recPath == actualMixedCase)
    return;
  std::string recLower = recPath;
  strTolower(recLower);
  if (p->pathCache.contains(recLower))
    return;
  p->pathCache.insert(recLower, actualMixedCase);
  size_t slash = recLower.rfind('/');
  std::string recDir = (slash != std::string::npos) ? recLower.substr(0, slash) : "";
  std::string recFile = (slash != std::string::npos) ? recLower.substr(slash + 1) : recLower;
  std::vector<std::string> &dirList = p->fileLists[recDir];
  if (std::find(dirList.begin(), dirList.end(), recFile) == dirList.end())
    dirList.push_back(recFile);
  if (mojibakeLogCount < 12) {
    Debug() << "[fs] Recovered Japanese filename alias:" << recPath << "->" << actualMixedCase;
    ++mojibakeLogCount;
  }
}

static bool isValidUtf8Str(const std::string &str) {
  const unsigned char *s = (const unsigned char *)str.data();
  size_t len = str.size();
  size_t i = 0;
  while (i < len) {
    unsigned char c = s[i];
    if (c < 0x80) {
      i++;
    } else if ((c & 0xE0) == 0xC0) {
      if (i + 1 >= len || (s[i + 1] & 0xC0) != 0x80 || c < 0xC2) return false;
      i += 2;
    } else if ((c & 0xF0) == 0xE0) {
      if (i + 2 >= len || (s[i + 1] & 0xC0) != 0x80 || (s[i + 2] & 0xC0) != 0x80) return false;
      i += 3;
    } else if ((c & 0xF8) == 0xF0) {
      if (i + 3 >= len || (s[i + 1] & 0xC0) != 0x80 || (s[i + 2] & 0xC0) != 0x80 || (s[i + 3] & 0xC0) != 0x80) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

static void registerMojibakeAliases(FileSystemPrivate *p, const std::string &mixedCase) {
  bool hasHigh = false;
  for (size_t i = 0; i < mixedCase.size(); ++i) {
    if ((unsigned char)mixedCase[i] >= 0x80) {
      hasHigh = true;
      break;
    }
  }
  if (!hasHigh)
    return;

  std::string utf8Rec;
  if (!isValidUtf8Str(mixedCase) && convertCp932BytesToUtf8(mixedCase, utf8Rec))
    addRecoveredPathAlias(p, utf8Rec, mixedCase);

  const char *codepages[] = {"CP850", "CP437", "CP1252", "ISO-8859-1"};
  std::string rawBytes;
  for (const char *cp : codepages) {
    if (convertCodepageToBytes(mixedCase, cp, rawBytes) && convertCp932BytesToUtf8(rawBytes, utf8Rec)) {
      addRecoveredPathAlias(p, utf8Rec, mixedCase);
    }
  }
}

static void loadJpMapAliases(FileSystemPrivate *p) {
  FILE *f = fopen("_jp_map.txt", "rb");
  if (!f)
    return;
  char lineBuf[1024];
  int mappedCount = 0;
  while (fgets(lineBuf, sizeof(lineBuf), f)) {
    size_t len = strlen(lineBuf);
    while (len > 0 && (lineBuf[len - 1] == '\\n' || lineBuf[len - 1] == '\\r'))
      lineBuf[--len] = '\\0';
    if (len == 0 || lineBuf[0] == '#')
      continue;
    char *tab = strchr(lineBuf, '\\t');
    if (!tab || tab == lineBuf)
      continue;
    *tab = '\\0';
    std::string origPath(lineBuf);
    std::string asciiPath(tab + 1);
    for (size_t i = 0; i < origPath.size(); ++i)
      if (origPath[i] == '\\\\') origPath[i] = '/';
    for (size_t i = 0; i < asciiPath.size(); ++i)
      if (asciiPath[i] == '\\\\') asciiPath[i] = '/';
    addRecoveredPathAlias(p, origPath, asciiPath);
    ++mappedCount;
  }
  fclose(f);
  if (mappedCount > 0)
    Debug() << "[fs] Loaded" << mappedCount << "FTP-safe Japanese filename aliases from _jp_map.txt";
}

static bool isSilentProbeFilename(const char *fn) {
  if (!fn) return false;
  size_t l = strlen(fn);
  auto endsWith = [&](const char *suf) -> bool {
    size_t sl = strlen(suf);
    return l >= sl && memcmp(fn + l - sl, suf, sl) == 0;
  };
  return strstr(fn, "-X-") != NULL || endsWith("-X") ||
         endsWith("_ja") || endsWith("_en") || endsWith("_zh") ||
         endsWith("_cn") || endsWith("_tw") || endsWith("_ko") ||
         endsWith("_zh-cn") || endsWith("_zh-tw");
}
"""
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-fs-mojibake-v4]",
        [
            (
                "#ifdef __APPLE__\n#include <iconv.h>\n#endif",
                "// [switch2-fs-mojibake-v4]\n#include <iconv.h>",
            ),
            (
                "  if (allowSymlinks)\n    PHYSFS_permitSymbolicLinks(1);",
                "#ifdef __SWITCH__\n"
                "  (void)allowSymlinks;\n"
                "  PHYSFS_permitSymbolicLinks(1);\n"
                "#else\n"
                "  if (allowSymlinks)\n"
                "    PHYSFS_permitSymbolicLinks(1);\n"
                "#endif",
            ),
            (
                "struct CacheEnumData {",
                mojibake_helpers + "\nstruct CacheEnumData {",
            ),
            (
                "    closedir(d);\n  }\n#endif",
                "    closedir(d);\n  }\n\n"
                "  void scanRealDirMounted(const std::string &fsBase, const std::string &virtDir) {\n"
                "    std::string fsDir = virtDir.empty() ? fsBase : (fsBase + \"/\" + virtDir);\n"
                "    DIR *d = opendir(fsDir.c_str());\n"
                "    if (!d)\n"
                "      return;\n"
                "    if (!virtDir.empty())\n"
                "      realDirs.insert(virtDir);\n"
                "    std::string lowerDir = virtDir;\n"
                "    strTolower(lowerDir);\n"
                "    std::vector<std::string> &dirList = p->fileLists[lowerDir];\n"
                "    while (struct dirent *e = readdir(d)) {\n"
                "      if (!strcmp(e->d_name, \".\") || !strcmp(e->d_name, \"..\"))\n"
                "        continue;\n"
                "      std::string vpath = virtDir.empty() ? e->d_name : (virtDir + \"/\" + e->d_name);\n"
                "      if (e->d_type == DT_DIR) {\n"
                "        realDirs.insert(vpath);\n"
                "        scanRealDirMounted(fsBase, vpath);\n"
                "      } else {\n"
                "        realFiles.insert(vpath);\n"
                "        std::string lowerCase = vpath;\n"
                "        strTolower(lowerCase);\n"
                "        if (!p->pathCache.contains(lowerCase)) {\n"
                "          std::string lowerFile(e->d_name);\n"
                "          strTolower(lowerFile);\n"
                "          dirList.push_back(lowerFile);\n"
                "          p->pathCache.insert(lowerCase, vpath);\n"
                "        }\n"
                "        registerMojibakeAliases(p, vpath);\n"
                "      }\n"
                "    }\n"
                "    closedir(d);\n"
                "  }\n#endif",
            ),
            (
                "    std::string lowerFilename(fname);\n"
                "    strTolower(lowerFilename);\n"
                "    list.push_back(lowerFilename);\n"
                "\n"
                "    /* Add the lower -> mixed mapping of the file's full path */\n"
                "    data.p->pathCache.insert(lowerCase, mixedCase);\n"
                "  }",
                "    std::string lowerFilename(fname);\n"
                "    strTolower(lowerFilename);\n"
                "    if (!data.p->pathCache.contains(lowerCase)) {\n"
                "      list.push_back(lowerFilename);\n"
                "      /* Add the lower -> mixed mapping of the file's full path */\n"
                "      data.p->pathCache.insert(lowerCase, mixedCase);\n"
                "    }\n"
                "    registerMojibakeAliases(data.p, mixedCase);\n"
                "  }",
            ),
            (
                "  PHYSFS_enumerate(\"\", cacheEnumCB, &data);\n\n  p->havePathCache = true;",
                "  PHYSFS_enumerate(\"\", cacheEnumCB, &data);\n"
                "  loadJpMapAliases(p);\n"
                "#ifdef __SWITCH__\n"
                "  if (!p->pathCache.contains(\"graphics/system/iconset.png\")) {\n"
                "    // 1. Fast path: check dedicated RTP folders (../RPGVXAce, ../../RPGVXAce, etc.)\n"
                "    //    and populate pathCache directly via scanRealDirMounted (0 PHYSFS_enumerate calls, <50ms!).\n"
                "    const char *rtpDirs[] = {\n"
                "      \"../RPGVXAce\", \"../../RPGVXAce\",\n"
                "      \"../rtp-vxace\", \"../../rtp-vxace\",\n"
                "      \"../RTP\", \"../../RTP\",\n"
                "      \"../rtp\", \"../../rtp\"\n"
                "    };\n"
                "    for (const char *rtpDir : rtpDirs) {\n"
                "      DIR *gDir = opendir((std::string(rtpDir) + \"/Graphics\").c_str());\n"
                "      DIR *aDir = opendir((std::string(rtpDir) + \"/Audio\").c_str());\n"
                "      if (gDir || aDir) {\n"
                "        if (gDir) { closedir(gDir); data.scanRealDirMounted(rtpDir, \"Graphics\"); }\n"
                "        if (aDir) { closedir(aDir); data.scanRealDirMounted(rtpDir, \"Audio\"); }\n"
                "        PHYSFS_mount(rtpDir, 0, 1);\n"
                "        Debug() << \"[fs] Mounted dedicated VX Ace RTP folder (fast direct scan):\" << rtpDir;\n"
                "        break;\n"
                "      }\n"
                "    }\n"
                "  }\n"
                "  // No RTP folder: other games' folders are not borrowed as a stand-in RTP any more (slow to scan, and\n"
                "  // their files could replace this game's). A missing RTP file is reported by the error screen.\n"
                "#endif\n\n"
                "  p->havePathCache = true;",
            ),
            (
                "  if (data.matchCount == 0)\n"
                "    throw Exception(Exception::NoFileError, \"%s\", filename);",
                "  if (data.matchCount == 0) {\n"
                "    if (p->havePathCache && !isSilentProbeFilename(filename)) {\n"
                "      const std::vector<std::string> &fl = p->fileLists[dir];\n"
                "      std::string sample;\n"
                "      for (size_t i = 0; i < fl.size() && i < 8; ++i) {\n"
                "        if (i > 0) sample += \", \";\n"
                "        sample += fl[i];\n"
                "      }\n"
                "      Debug() << \"[fs] NoFileError:\" << filename << \"(dir=\" << dir << \"count=\" << fl.size() << \"sample=[\" << sample << \"])\";\n"
                "    }\n"
                "    throw Exception(Exception::NoFileError, \"%s\", filename);\n"
                "  }",
            ),
            (
                "void FileSystem::openReadRaw(SDL_RWops &ops, const char *filename,\n"
                "                             bool freeOnClose) {\n"
                "\n"
                "  PHYSFS_File *handle = PHYSFS_openRead(normalize(filename, 0, 0).c_str());",
                "void FileSystem::openReadRaw(SDL_RWops &ops, const char *filename,\n"
                "                             bool freeOnClose) {\n"
                "  std::string norm = normalize(filename, 0, 0);\n"
                "  PHYSFS_File *handle = PHYSFS_openRead(desensitize(norm.c_str()));\n"
                "  if (!handle)\n"
                "    handle = PHYSFS_openRead(norm.c_str());",
            ),
            (
                "bool FileSystem::exists(const char *filename) {\n"
                "  return PHYSFS_exists(normalize(filename, false, false).c_str());\n"
                "}",
                "bool FileSystem::exists(const char *filename) {\n"
                "  std::string norm = normalize(filename, false, false);\n"
                "  if (PHYSFS_exists(desensitize(norm.c_str())))\n"
                "    return true;\n"
                "  return PHYSFS_exists(norm.c_str());\n"
                "}",
            ),
        ],
    )


def patch_audio_missing_graceful() -> None:
    patch_file(
        "src/audio/audiostream.cpp",
        "// [switch2-audio-graceful-v2]",
        [
            (
                '#include "exception.h"\n',
                '#include "exception.h"\n#include "debugwriter.h"\n#include <mutex>\n#include <unordered_set>\n// [switch2-audio-graceful-v2]\nstatic std::mutex missingAudioStreamsMut;\nstatic std::unordered_set<std::string> missingAudioStreams;\nstatic bool isMissingAudioStream(const std::string &f) { std::lock_guard<std::mutex> g(missingAudioStreamsMut); return missingAudioStreams.count(f) != 0; }\nstatic void markMissingAudioStream(const std::string &f) { std::lock_guard<std::mutex> g(missingAudioStreamsMut); missingAudioStreams.insert(f); }\n',
            ),
            (
                "                       double offset)\n{\n	finiFadeOutInt();\n\n	lockStream();\n",
                "                       double offset)\n{\n	finiFadeOutInt();\n\n	lockStream();\n"
                "	if (isMissingAudioStream(filename)) {\n"
                "		unlockStream();\n"
                "		return;\n"
                "	}\n",
            ),
            (
                "		catch (const Exception &e)\n"
                "		{\n"
                "			unlockStream();\n"
                "			throw e;\n"
                "		}",
                "		catch (const Exception &e)\n"
                "		{\n"
                "			if (e.type == Exception::NoFileError) {\n"
                "				markMissingAudioStream(filename);\n"
                "				unlockStream();\n"
                "				Debug() << \"[audio] Skipping missing audio stream:\" << filename;\n"
                "				return;\n"
                "			}\n"
                "			unlockStream();\n"
                "			throw e;\n"
                "		}",
            ),
        ],
    )

    patch_file(
        "src/audio/soundemitter.cpp",
        "// [switch2-se-graceful-v2]",
        [
            (
                '#include "exception.h"\n',
                '#include "exception.h"\n#include <unordered_set>\nstatic std::unordered_set<std::string> missingSoundEffects;\n',
            ),
            (
                "		/* Buffer not in cache, needs to be loaded */\n"
                "		SoundOpenHandler handler;\n"
                "		shState->fileSystem().openRead(handler, filename.c_str());",
                "		/* Buffer not in cache, needs to be loaded */\n"
                "		// [switch2-se-graceful-v2]\n"
                "		if (missingSoundEffects.count(filename))\n"
                "			return 0;\n"
                "		SoundOpenHandler handler;\n"
                "		try {\n"
                "			shState->fileSystem().openRead(handler, filename.c_str());\n"
                "		} catch (const Exception &e) {\n"
                "			if (e.type == Exception::NoFileError) {\n"
                "				missingSoundEffects.insert(filename);\n"
                "				Debug() << \"[audio] Skipping missing SE:\" << filename;\n"
                "				return 0;\n"
                "			}\n"
                "			throw e;\n"
                "		}",
            ),
        ],
    )


def patch_bitmap_missing_graceful() -> None:
    patch_file(
        "src/display/bitmap.cpp",
        "// [switch2-bitmap-graceful-v3]",
        [
            (
                "    } catch (const Exception &e) {\n"
                "        if (hiresBitmap)\n"
                "            delete hiresBitmap;\n"
                "        throw e;\n"
                "    }",
                "    } catch (const Exception &e) {\n"
                "        // [switch2-bitmap-graceful-v3]\n"
                "        // Let Langscore localization suffix probes (*_ja, *_en, *_zh, *_cn, *_tw, *_ko)\n"
                "        // and CanariAlternate diagonal character probes (*-X-*, *-X in KING EXIT Script #138)\n"
                "        // throw NoFileError (Errno::ENOENT) so the game script rescues it cleanly!\n"
                "        auto isProbeFilename = [](const char *fn) -> bool {\n"
                "            if (!fn) return false;\n"
                "            size_t l = strlen(fn);\n"
                "            auto endsWith = [&](const char *suf) -> bool {\n"
                "                size_t sl = strlen(suf);\n"
                "                return l >= sl && memcmp(fn + l - sl, suf, sl) == 0;\n"
                "            };\n"
                "            return strstr(fn, \"-X-\") != NULL || endsWith(\"-X\") ||\n"
                "                   endsWith(\"_ja\") || endsWith(\"_en\") || endsWith(\"_zh\") ||\n"
                "                   endsWith(\"_cn\") || endsWith(\"_tw\") || endsWith(\"_ko\") ||\n"
                "                   endsWith(\"_zh-cn\") || endsWith(\"_zh-tw\");\n"
                "        };\n"
                "        if (e.type == Exception::NoFileError && !isProbeFilename(filename)) {\n"
                "            int fbW = 128, fbH = 128;\n"
                "            if (strstr(filename, \"Titles\") || strstr(filename, \"titles\") || strstr(filename, \"Battlebacks\") || strstr(filename, \"battlebacks\")) {\n"
                "                fbW = 544; fbH = 416;\n"
                "            } else if (strstr(filename, \"Characters\") || strstr(filename, \"characters\")) {\n"
                "                fbW = 384; fbH = 256;\n"
                "            } else if (strstr(filename, \"Faces\") || strstr(filename, \"faces\")) {\n"
                "                fbW = 384; fbH = 192;\n"
                "            } else if (strstr(filename, \"IconSet\") || strstr(filename, \"iconset\")) {\n"
                "                fbW = 384; fbH = 512;\n"
                "            } else if (strstr(filename, \"Tilesets\") || strstr(filename, \"tilesets\")) {\n"
                "                fbW = 512; fbH = 512;\n"
                "            }\n"
                "            Debug() << \"[bitmap] Missing image file (creating\" << fbW << \"x\" << fbH << \"placeholder):\" << filename;\n"
                "            handler.surface = SDL_CreateRGBSurfaceWithFormat(0, fbW, fbH, 32, SDL_PIXELFORMAT_ABGR8888);\n"
                "            if (handler.surface) {\n"
                "                if (strstr(filename, \"System/Window\") || strstr(filename, \"system/window\")) {\n"
                "                    SDL_FillRect(handler.surface, NULL, SDL_MapRGBA(handler.surface->format, 24, 28, 44, 210));\n"
                "                } else {\n"
                "                    SDL_FillRect(handler.surface, NULL, 0);\n"
                "                }\n"
                "            } else {\n"
                "                if (hiresBitmap) delete hiresBitmap;\n"
                "                throw e;\n"
                "            }\n"
                "        } else {\n"
                "            if (hiresBitmap)\n"
                "                delete hiresBitmap;\n"
                "            throw e;\n"
                "        }\n"
                "    }",
            ),
        ],
    )


def patch_viewport_disposed_graceful() -> None:
    # Keep ViewportPrivate alive until ~Viewport() (only unlinking from the screen Scene on dispose())
    # and make disposed Viewport access non-fatal so scripts like KING EXIT's 174:テストプレー高速化
    # that touch a disposed Viewport during Graphics.transition never crash with RGSSError("disposed viewport").
    patch_file(
        "src/util/disposable.h",
        "// [switch2-disposed-viewport-graceful]",
        [
            (
                "#include <assert.h>\n",
                "#include <assert.h>\n#include <string.h>\n",
            ),
            (
                "	void guardDisposed() const\n"
                "	{\n"
                "		if (isDisposed())\n"
                "			throw Exception(Exception::RGSSError,\n"
                "		                    \"disposed %s\", klassName());\n"
                "	}",
                "	// [switch2-disposed-viewport-graceful]\n"
                "	void guardDisposed() const\n"
                "	{\n"
                "		if (isDisposed() && strcmp(klassName(), \"viewport\") != 0)\n"
                "			throw Exception(Exception::RGSSError,\n"
                "		                    \"disposed %s\", klassName());\n"
                "	}",
            ),
        ],
    )

    patch_file(
        "src/display/viewport.cpp",
        "// [switch2-viewport-keep-p-until-dtor]",
        [
            (
                "Viewport::~Viewport()\n"
                "{\n"
                "	dispose();\n"
                "}",
                "// [switch2-viewport-keep-p-until-dtor]\n"
                "Viewport::~Viewport()\n"
                "{\n"
                "	dispose();\n"
                "	delete p;\n"
                "	p = 0;\n"
                "}",
            ),
            (
                "void Viewport::releaseResources()\n"
                "{\n"
                "	unlink();\n"
                "\n"
                "	delete p;\n"
                "}",
                "void Viewport::releaseResources()\n"
                "{\n"
                "	unlink();\n"
                "}",
            ),
        ],
    )

    patch_file(
        "binding/disposable-binding.h",
        "// [switch2-checkdisposed-viewport-graceful]",
        [
            (
                "template<class C>\n"
                "inline void\n"
                "checkDisposed(VALUE self)\n"
                "{\n"
                "	if (disposableIsDisposed<C>(0, 0, self) == Qtrue)\n"
                "		raiseDisposedAccess(self);\n"
                "}",
                "// [switch2-checkdisposed-viewport-graceful]\n"
                "class Viewport;\n"
                "template<class C>\n"
                "inline void\n"
                "checkDisposed(VALUE self)\n"
                "{\n"
                "	if (disposableIsDisposed<C>(0, 0, self) == Qtrue)\n"
                "		raiseDisposedAccess(self);\n"
                "}\n"
                "template<>\n"
                "inline void\n"
                "checkDisposed<Viewport>(VALUE)\n"
                "{\n"
                "}",
            ),
        ],
    )


def patch_switch_controls_raw_keys() -> None:
    patch_file(
        "switch/switch_controls.cpp",
        "// [switch2-always-update-keystates-v2]",
        [
            (
                "    p.keys[In_A] = {SDL_SCANCODE_RETURN};",
                "    p.keys[In_A] = {SDL_SCANCODE_RETURN, SDL_SCANCODE_Z};",
            ),
            (
                'extern "C" void switch_controls_update(const bool *buttons, const int *axes, uint8_t *keyStates) {\n'
                '    if (activeProfile)\n'
                '        SwitchControls::applyKeys(*activeProfile, buttons, axes, keyStates);\n'
                '}',
                '// [switch2-always-update-keystates-v2]\n'
                'extern "C" void switch_controls_update(const bool *buttons, const int *axes, uint8_t *keyStates) {\n'
                '    const SwitchControls::Profile &prof = activeProfile ? *activeProfile : SwitchControls::defaultProfile();\n'
                '    SwitchControls::applyKeys(prof, buttons, axes, keyStates);\n'
                '}',
            ),
        ],
    )
    # v3: include PageUp/PageDown on L/R shoulders for Win32 GetAsyncKeyState scripts (e.g. WASD MODULE)
    # and keep Minus (-) dedicated to the SW2RPGMGL Quick Menu instead of pulsing In_X (Shift+D).
    patch_file(
        "switch/switch_controls.cpp",
        "// [switch2-shoulder-pagekeys-and-minus-v3]",
        [
            (
                "    p.keys[In_Minus] = p.keys[In_X];\n"
                "    p.keys[In_Plus] = p.keys[In_Y];\n"
                "    p.keys[In_L] = {SDL_SCANCODE_Q};\n"
                "    p.keys[In_R] = {SDL_SCANCODE_D};",
                "    // [switch2-shoulder-pagekeys-and-minus-v3]\n"
                "    p.keys[In_Minus] = {};\n"
                "    p.keys[In_Plus] = p.keys[In_Y];\n"
                "    p.keys[In_L] = {SDL_SCANCODE_Q, SDL_SCANCODE_PAGEUP};\n"
                "    p.keys[In_R] = {SDL_SCANCODE_D, SDL_SCANCODE_PAGEDOWN};",
            ),
        ],
    )


def patch_ruby_preloads() -> None:
    win32api_stub = ROOT / "switch" / "romfs-root" / "preload" / "win32api_stub.rb"
    win32api_stub.write_text(
        """# win32api_stub.rb
# [switch2-dl-and-win32-compat]
# Provides Win32API base stub, Ruby 1.9 DL / DL::CPtr / Fiddle memory buffer
# emulation (used by Cidiomar Input and other RGSS3 Win32 scripts), and classic
# Ruby 1.8/1.9 compatibility helpers.

class Hash
	alias_method :index, :key unless method_defined?(:index)
end

class Object
	TRUE = true unless const_defined?("TRUE")
	FALSE = false unless const_defined?("FALSE")
	NIL = nil unless const_defined?("NIL")

	alias_method :id, :object_id unless method_defined?(:id)
	alias_method :type, :class unless method_defined?(:type)
end

if defined?(BasicObject) && BasicObject.instance_method(:initialize).arity == 0
	class BasicObject
		def initialize(*args)
		end
	end
end

module MKXP
	class << self
		def data_directory(*args)
			System::data_directory(*args)
		end
		def puts(*args)
			System::puts(*args)
		end
		def raw_key_states(*args)
			states = Input.__mkxp_raw_key_states(*args)
			class << states
				def getbyte(byte)
					self[byte] ? 1 : 0
				end
				def setbyte(byte, val)
					self[byte] = val == 0 ? false : true
				end
			end
			states
		end
		def mouse_in_window(*args)
			Input::mouse_in_window(*args)
		end
	end
end

# Preserve native C++ Input methods and constants before any game script (e.g.
# Cidiomar Input) overwrites the Input module methods or constants.
# Track $mkxp_raw_input_updated_this_frame so Win32API polling (e.g. KING EXIT's
# HZM_VXA::ScreenShot GetKeyState inside Scene_Base#update_basic) NEVER calls
# native Input.update a second time in the same frame and wipes out Input.trigger?!
$mkxp_raw_input_updated_this_frame = false
# The other order: a mouse script (To the Moon, Finding Paradise) polls Win32API first and calls the original
# Input.update after it, in the same frame. The poll has read the buttons already, so that update is skipped:
# a second one cleared every Input.trigger? (message boxes and the load screen ignored the buttons).
$sw2_input_polled_ahead = false

module Input
	class << self
		alias_method :__mkxp_raw_press?, :press? unless method_defined?(:__mkxp_raw_press?)
		alias_method :__mkxp_raw_trigger?, :trigger? unless method_defined?(:__mkxp_raw_trigger?)
		alias_method :__mkxp_raw_repeat?, :repeat? unless method_defined?(:__mkxp_raw_repeat?)
		alias_method :__mkxp_raw_release?, :release? unless method_defined?(:__mkxp_raw_release?)
		alias_method :__mkxp_raw_dir4, :dir4 unless method_defined?(:__mkxp_raw_dir4)
		alias_method :__mkxp_raw_dir8, :dir8 unless method_defined?(:__mkxp_raw_dir8)
		alias_method :__mkxp_c_update, :update unless method_defined?(:__mkxp_c_update)
		alias_method :__mkxp_raw_key_states, :raw_key_states unless method_defined?(:__mkxp_raw_key_states)

		def __mkxp_raw_update(*args)
			$mkxp_raw_input_updated_this_frame = true
			if $sw2_input_polled_ahead
				$sw2_input_polled_ahead = false
				return
			end
			__mkxp_c_update(*args)
		end
		alias_method :update, :__mkxp_raw_update
	end
	MKXP_MOUSELEFT = MOUSELEFT unless const_defined?(:MKXP_MOUSELEFT)
	MKXP_MOUSERIGHT = MOUSERIGHT unless const_defined?(:MKXP_MOUSERIGHT)
	MKXP_MOUSEMIDDLE = MOUSEMIDDLE unless const_defined?(:MKXP_MOUSEMIDDLE)
end

# Ruby 1.9 DL & CPtr emulation backed by Virtual Address -> Byte String table
$mkxp_dl_buffers = {}
$mkxp_dl_next_addr = 0x10000000

module DL
	SIZEOF_VOIDP = 4
	SIZEOF_CHAR = 1
	SIZEOF_SHORT = 2
	SIZEOF_INT = 4
	SIZEOF_LONG = 4
	SIZEOF_LONG_LONG = 8
	SIZEOF_FLOAT = 4
	SIZEOF_DOUBLE = 8

	def self.malloc(size)
		sz = [size.to_i, 1].max
		addr = $mkxp_dl_next_addr
		$mkxp_dl_next_addr += ((sz + 16) & ~15)
		$mkxp_dl_buffers[addr] = ("\\x00".b * sz)
		addr
	end

	def self.realloc(addr, size)
		sz = [size.to_i, 1].max
		old = $mkxp_dl_buffers[addr.to_i] || "".b
		if old.bytesize < sz
			$mkxp_dl_buffers[addr.to_i] = old + ("\\x00".b * (sz - old.bytesize))
		else
			$mkxp_dl_buffers[addr.to_i] = old.byteslice(0, sz)
		end
		addr.to_i
	end

	def self.free(addr)
		$mkxp_dl_buffers.delete(addr.to_i)
		nil
	end

	class CPtr
		attr_accessor :size

		def self.malloc(size, free = nil)
			addr = DL.malloc(size)
			new(addr, size, free)
		end

		def self.to_ptr(val)
			new(val)
		end

		def self.[](val)
			new(val)
		end

		def initialize(addr_or_val, size = nil, free = nil)
			@offset = 0
			if addr_or_val.is_a?(String)
				@buf = addr_or_val
				@size = size ? size.to_i : @buf.bytesize
				@addr = $mkxp_dl_next_addr
				$mkxp_dl_next_addr += (([@size, 16].max + 16) & ~15)
				$mkxp_dl_buffers[@addr] = @buf
			elsif addr_or_val.is_a?(CPtr)
				@addr = addr_or_val.to_i
				@buf = $mkxp_dl_buffers[@addr] ||= ("\\x00".b * (size || addr_or_val.size || 256).to_i)
				@size = size ? size.to_i : @buf.bytesize
			else
				n = addr_or_val.to_i
				if n == 0 && size.nil?
					@addr = 0
					@size = 0
					@buf = "".b
				elsif $mkxp_dl_buffers.key?(n)
					@addr = n
					@buf = $mkxp_dl_buffers[@addr]
					@size = size ? size.to_i : @buf.bytesize
				elsif size.nil? && n > 0 && n <= 0x100000
					# Called as DL::CPtr.new(256) where 256 is buffer size
					@size = n
					@addr = DL.malloc(@size)
					@buf = $mkxp_dl_buffers[@addr]
				else
					@size = (size || 256).to_i
					@addr = n >= 0x10000000 ? n : DL.malloc(@size)
					@buf = $mkxp_dl_buffers[@addr] ||= ("\\x00".b * @size)
				end
			end
		end

		def to_i
			@addr + @offset
		end
		alias_method :to_int, :to_i

		def to_s(len = nil)
			if len
				@buf.byteslice(@offset, len.to_i) || "".b
			elsif @offset == 0
				@buf
			else
				@buf.byteslice(@offset, @buf.bytesize - @offset) || "".b
			end
		end
		alias_method :to_str, :to_s
		alias_method :to_value, :to_s

		def null?
			to_i == 0
		end

		def ptr
			self
		end
		alias_method :+@, :ptr

		def ref
			self
		end
		alias_method :-@, :ref

		def +(delta)
			copy = self.dup
			copy.instance_variable_set(:@offset, @offset + delta.to_i)
			copy
		end

		def -(delta)
			self + (-delta.to_i)
		end

		def [](idx, len = nil)
			pos = @offset + idx.to_i
			if len.nil?
				@buf.getbyte(pos) || 0
			else
				@buf.byteslice(pos, len.to_i) || "".b
			end
		end

		def []=(idx, len_or_val, val = nil)
			pos = @offset + idx.to_i
			if val.nil?
				if len_or_val.is_a?(String)
					len_or_val.each_byte.with_index { |b, i| @buf.setbyte(pos + i, b) }
				else
					@buf.setbyte(pos, len_or_val.to_i & 0xFF)
				end
			else
				str = val.to_s
				(0...len_or_val.to_i).each do |i|
					@buf.setbyte(pos + i, str.getbyte(i) || 0)
				end
			end
		end
	end

	Pointer = CPtr
	NULL = CPtr.new(0)

	class Handle
		def initialize(*args); end
		def [](sym); 0; end
		def sym(s); 0; end
	end

	class Function
		def initialize(*args); end
		def call(*args); 0; end
	end

	class CFunc
		def initialize(*args); end
		def call(*args); 0; end
	end

	module Importer
		def dlload(*libs); end
		def extern(*args); end
		def typealias(*args); end
	end

	def self.dlopen(*args)
		Handle.new(*args)
	end
end

Object.const_set(:Fiddle, DL) unless Object.const_defined?(:Fiddle)

# Filter already-disposed RGSS objects (Viewport, Sprite, Window, Plane, Tilemap)
# out of ObjectSpace.each_object so scripts iterating over live viewports/sprites
# before Ruby 3.1's incremental GC sweeps them do not touch disposed objects.
if defined?(ObjectSpace) && ObjectSpace.respond_to?(:each_object)
	module ObjectSpace
		class << self
			alias_method :__mkxp_orig_each_object, :each_object unless method_defined?(:__mkxp_orig_each_object)
			def each_object(*args, &block)
				return __mkxp_orig_each_object(*args) unless block_given?
				count = 0
				__mkxp_orig_each_object(*args) do |obj|
					next if (obj.respond_to?(:disposed?) && obj.disposed? rescue false)
					block.call(obj)
					count += 1
				end
				count
			end
		end
	end
end

# Emulate Windows Ruby O_TEXT newline translation (\\r\\n -> \\n) on text-mode file reads.
# Many Windows RPG Maker VX Ace scripts (e.g. LonaRPG's 101_jsonEnDecoder.rb) rely on
# File.open(path, 'r') / File.read(path) stripping '\\r' from CRLF files (which Windows
# Ruby does automatically, while POSIX / Switch Ruby leaves '\\r' intact).
module Switch2TextModeCompat
	def self.strip_crlf(str)
		return str unless str.is_a?(String) && str.bytesize >= 2
		if str.valid_encoding?
			return str unless str.include?("\\r\\n")
			return str.gsub("\\r\\n", "\\n")
		else
			enc = str.encoding
			bin = str.dup.force_encoding(Encoding::BINARY)
			return str unless bin.include?("\\r\\n".b)
			return bin.gsub!("\\r\\n".b, "\\n".b).force_encoding(enc)
		end
	end

	def self.binary_opts?(args, kwargs)
		return true if kwargs && (kwargs[:binmode] || kwargs[:mode].to_s.include?('b'))
		args.each do |a|
			if a.is_a?(Hash)
				return true if a[:binmode] || a[:mode].to_s.include?('b')
			end
		end
		false
	end
end

class File
	unless method_defined?(:__sw2_orig_read)
		alias_method :__sw2_orig_read, :read
		def read(length = nil, outbuf = nil)
			res = outbuf.nil? ? __sw2_orig_read(length) : __sw2_orig_read(length, outbuf)
			if length.nil? && !binmode? && res.is_a?(String)
				cleaned = Switch2TextModeCompat.strip_crlf(res)
				if !cleaned.equal?(res)
					if outbuf.is_a?(String)
						outbuf.replace(cleaned)
						return outbuf
					end
					return cleaned
				end
			end
			res
		end
	end

	unless method_defined?(:__sw2_orig_gets)
		alias_method :__sw2_orig_gets, :gets
		def gets(*args, **kwargs)
			res = __sw2_orig_gets(*args, **kwargs)
			(!binmode? && res.is_a?(String)) ? Switch2TextModeCompat.strip_crlf(res) : res
		end
	end

	unless method_defined?(:__sw2_orig_readline)
		alias_method :__sw2_orig_readline, :readline
		def readline(*args, **kwargs)
			res = __sw2_orig_readline(*args, **kwargs)
			(!binmode? && res.is_a?(String)) ? Switch2TextModeCompat.strip_crlf(res) : res
		end
	end

	unless method_defined?(:__sw2_orig_readlines)
		alias_method :__sw2_orig_readlines, :readlines
		def readlines(*args, **kwargs)
			res = __sw2_orig_readlines(*args, **kwargs)
			if !binmode? && res.is_a?(Array)
				res.map! { |l| l.is_a?(String) ? Switch2TextModeCompat.strip_crlf(l) : l }
			end
			res
		end
	end

	unless method_defined?(:__sw2_orig_each_line)
		alias_method :__sw2_orig_each_line, :each_line
		def each_line(*args, **kwargs, &block)
			return __sw2_orig_each_line(*args, **kwargs) unless block_given?
			return __sw2_orig_each_line(*args, **kwargs, &block) if binmode?
			__sw2_orig_each_line(*args, **kwargs) do |line|
				block.call(line.is_a?(String) ? Switch2TextModeCompat.strip_crlf(line) : line)
			end
		end
		alias_method :each, :each_line
	end

	unless method_defined?(:__sw2_orig_write)
		alias_method :__sw2_orig_write, :write
		def write(*args)
			__sw2_orig_write(*args)
		rescue Encoding::UndefinedConversionError, Encoding::InvalidByteSequenceError
			fixed = args.map do |a|
				if a.is_a?(String) && a.encoding == Encoding::BINARY
					s = a.dup.force_encoding(Encoding::UTF_8)
					s.valid_encoding? ? s : a.encode(Encoding::UTF_8, Encoding::BINARY, invalid: :replace, undef: :replace)
				else
					a
				end
			end
			__sw2_orig_write(*fixed)
		end
	end
end

class << IO
	unless method_defined?(:__sw2_orig_s_read)
		alias_method :__sw2_orig_s_read, :read
		def read(name, *args, **kwargs)
			res = __sw2_orig_s_read(name, *args, **kwargs)
			if res.is_a?(String) && !(args[0].is_a?(Integer)) && !Switch2TextModeCompat.binary_opts?(args, kwargs)
				return Switch2TextModeCompat.strip_crlf(res)
			end
			res
		end
	end

	unless method_defined?(:__sw2_orig_s_readlines)
		alias_method :__sw2_orig_s_readlines, :readlines
		def readlines(name, *args, **kwargs)
			res = __sw2_orig_s_readlines(name, *args, **kwargs)
			if res.is_a?(Array) && !Switch2TextModeCompat.binary_opts?(args, kwargs)
				res.map! { |l| l.is_a?(String) ? Switch2TextModeCompat.strip_crlf(l) : l }
			end
			res
		end
	end

	unless method_defined?(:__sw2_orig_s_foreach)
		alias_method :__sw2_orig_s_foreach, :foreach
		def foreach(name, *args, **kwargs, &block)
			return __sw2_orig_s_foreach(name, *args, **kwargs) unless block_given?
			return __sw2_orig_s_foreach(name, *args, **kwargs, &block) if Switch2TextModeCompat.binary_opts?(args, kwargs)
			__sw2_orig_s_foreach(name, *args, **kwargs) do |line|
				block.call(line.is_a?(String) ? Switch2TextModeCompat.strip_crlf(line) : line)
			end
		end
	end
end

# Always mirror RGSS msgbox / msgbox_p output to stderr (mkxpz.log) so games that
# catch exceptions and show them via msgbox (e.g. LonaRPG's 102_ScriptImport.rb)
# still leave the full error message and backtrace in mkxpz.log on Switch.
module Kernel
	if method_defined?(:msgbox) || private_method_defined?(:msgbox)
		alias_method :__sw2_orig_msgbox, :msgbox unless method_defined?(:__sw2_orig_msgbox) || private_method_defined?(:__sw2_orig_msgbox)
		def msgbox(*args)
			begin
				$stderr.puts("[msgbox] " + args.map(&:to_s).join(" "))
				$stderr.flush
			rescue
			end
			__sw2_orig_msgbox(*args)
		end
		module_function :msgbox
	end
	if method_defined?(:msgbox_p) || private_method_defined?(:msgbox_p)
		alias_method :__sw2_orig_msgbox_p, :msgbox_p unless method_defined?(:__sw2_orig_msgbox_p) || private_method_defined?(:__sw2_orig_msgbox_p)
		def msgbox_p(*args)
			begin
				$stderr.puts("[msgbox_p] " + args.map(&:inspect).join(" "))
				$stderr.flush
			rescue
			end
			__sw2_orig_msgbox_p(*args)
		end
		module_function :msgbox_p
	end
end

class Win32API
	def initialize(dll, func, *args)
		raise RuntimeError, "Win32API is unavailable on Switch (#{dll}:#{func})"
	end

	def call(*args)
		return 0
	end

	def Call(*args)
		return call(*args)
	end
end
""",
        encoding="utf-8",
        newline="\n",
    )
    print(f"[wrote] {win32api_stub}")

    # Patch switch_controls.rb so poll_soft_reset uses saved __mkxp_raw_press? instead of game-overridden Input.press?,
    # and only apply the Pokemon Essentials B-to-run / Start-for-menu Input override when pbCanRun? exists.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-safe-soft-reset-v2]",
        [
            (
                "	def self.poll_soft_reset\n"
                "		down = Input.press?(SOFT_RESET)",
                "	# [switch2-safe-soft-reset-v2]\n"
                "	def self.poll_soft_reset\n"
                "		down = Input.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(:F5) : Input.press?(SOFT_RESET)",
            ),
            (
                "	def self.map_menu_check?\n"
                "		return false unless defined?(Scene_Map) && $scene.is_a?(Scene_Map)",
                "	def self.map_menu_check?\n"
                "		return false unless defined?(pbCanRun?) && defined?(Scene_Map) && $scene.is_a?(Scene_Map)",
            ),
            (
                "	def self.run_check?\n"
                "		loc = caller_locations(2, 1)[0]",
                "	def self.run_check?\n"
                "		return false unless defined?(pbCanRun?)\n"
                "		loc = caller_locations(2, 1)[0]",
            ),
        ],
    )

    # Patch scripts/preload/win32_wrap.rb to support DL::CPtr integer pointers,
    # saved native Input methods (including pumping Input.__mkxp_raw_update ONLY when
    # a script like Cidiomar Input overwrites Input.update and didn't call native update),
    # XInputGetState for Rachnera Mixed Input, GetPrivateProfileInt, and case-insensitive DLL/func matching.
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-win32wrap-dl-compat-v3]",
        [
            (
                "		def update\n"
                "			win32wrap_update\n"
                "			$win32KeyStates = nil\n"
                "		end",
                "		def update\n"
                "			win32wrap_update\n"
                "			$win32KeyStates = nil\n"
                "			$mkxp_raw_input_updated_this_frame = false\n"
                "			$sw2_input_polled_ahead = false\n"
                "		end",
            ),
            (
                "def get_raw_keystates\n"
                "	if $win32KeyStates == nil\n"
                "		$win32KeyStates = Input.raw_key_states\n"
                "	end\n"
                "\n"
                "	return $win32KeyStates\n"
                "end\n"
                "\n"
                "def common_keystate(vkey)\n"
                "	vkey_name = Scancodes::WIN32INV[vkey]\n"
                "\n"
                "	states = get_raw_keystates\n"
                "	pressed = false\n"
                "\n"
                "	if vkey_name == :LBUTTON\n"
                "		pressed = Input.press?(Input::MOUSELEFT)\n"
                "	elsif vkey_name == :RBUTTON\n"
                "		pressed = Input.press?(Input::MOUSERIGHT)\n"
                "	elsif vkey_name == :MBUTTON\n"
                "		pressed = Input.press?(Input::MOUSEMIDDLE)",
                "# [switch2-win32wrap-dl-compat-v3]\n"
                "def resolve_win32_buffer(dst)\n"
                "	return $mkxp_dl_buffers[dst] if dst.is_a?(Integer) && defined?($mkxp_dl_buffers) && $mkxp_dl_buffers[dst]\n"
                "	return dst.to_s if defined?(DL::CPtr) && dst.is_a?(DL::CPtr)\n"
                "	dst\n"
                "end\n"
                "\n"
                "def pump_mkxp_raw_input_once_per_frame\n"
                "	if $win32KeyStates == nil\n"
                "		if !$mkxp_raw_input_updated_this_frame && Input.respond_to?(:__mkxp_raw_update)\n"
                "			Input.__mkxp_raw_update\n"
                "			$sw2_input_polled_ahead = true\n"
                "		end\n"
                "		$win32KeyStates = Input.respond_to?(:__mkxp_raw_key_states) ? Input.__mkxp_raw_key_states : Input.raw_key_states\n"
                "	end\n"
                "end\n"
                "\n"
                "def get_raw_keystates\n"
                "	pump_mkxp_raw_input_once_per_frame\n"
                "	return $win32KeyStates\n"
                "end\n"
                "\n"
                "def common_keystate(vkey)\n"
                "	vkey_name = Scancodes::WIN32INV[vkey]\n"
                "\n"
                "	states = get_raw_keystates\n"
                "	pressed = false\n"
                "\n"
                "	if vkey_name == :LBUTTON\n"
                "		pressed = Input.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(Input::MKXP_MOUSELEFT) : Input.press?(Input::MOUSELEFT)\n"
                "	elsif vkey_name == :RBUTTON\n"
                "		pressed = Input.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(Input::MKXP_MOUSERIGHT) : Input.press?(Input::MOUSERIGHT)\n"
                "	elsif vkey_name == :MBUTTON\n"
                "		pressed = Input.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(Input::MKXP_MOUSEMIDDLE) : Input.press?(Input::MOUSEMIDDLE)",
            ),
            (
                "def memcpy_string(dst, src)\n"
                "	i = 0\n"
                "	src.each_byte do |b|\n"
                "		dst.setbyte(i, b)\n"
                "		i += 1\n"
                "	end\n"
                "end",
                "def memcpy_string(dst, src)\n"
                "	buf = resolve_win32_buffer(dst)\n"
                "	return unless buf.respond_to?(:setbyte)\n"
                "	i = 0\n"
                "	src.each_byte do |b|\n"
                "		buf.setbyte(i, b)\n"
                "		i += 1\n"
                "	end\n"
                "end",
            ),
            (
                "		class GetKeyboardState\n"
                "			PRESSED_BIT = 0x80\n"
                "			def call(args)\n"
                "				out_states = args[0]\n"
                "\n"
                "				Scancodes::WIN32.each do |name, val|\n"
                "					pressed = common_keystate(val) == 1\n"
                "\n"
                "					out_states.setbyte(val, pressed ? PRESSED_BIT : 0)\n"
                "				end\n"
                "				return 1\n"
                "			end\n"
                "		end",
                "		class GetKeyboardState\n"
                "			PRESSED_BIT = 0x80\n"
                "			def call(args)\n"
                "				out_states = resolve_win32_buffer(args[0])\n"
                "				return 0 unless out_states.respond_to?(:setbyte)\n"
                "\n"
                "				Scancodes::WIN32.each do |name, val|\n"
                "					pressed = common_keystate(val) == 1\n"
                "\n"
                "					out_states.setbyte(val, pressed ? PRESSED_BIT : 0)\n"
                "				end\n"
                "				return 1\n"
                "			end\n"
                "		end\n"
                "		class GetKeyboardLayout\n"
                "			def call(args)\n"
                "				return 0x04090409\n"
                "			end\n"
                "		end\n"
                "		class MapVirtualKeyEx\n"
                "			def call(args)\n"
                "				vk = args[0].to_i\n"
                "				map_type = args[1].to_i\n"
                "				if map_type == 2\n"
                "					return vk if (vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5A) || vk == 0x20\n"
                "				end\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "		class MapVirtualKey < MapVirtualKeyEx; end\n"
                "		class ToUnicodeEx\n"
                "			def call(args)\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "		class GetSystemMetrics\n"
                "			def call(args)\n"
                "				idx = args[0].to_i\n"
                "				return (Graphics.width rescue 640) if idx == 0\n"
                "				return (Graphics.height rescue 480) if idx == 1\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "		class SystemParametersInfoA\n"
                "			def call(args)\n"
                "				action = args[0].to_i\n"
                "				if action == 48\n"
                "					w = (Graphics.width rescue 640)\n"
                "					h = (Graphics.height rescue 480)\n"
                "					w = 640 if w <= 0\n"
                "					h = 480 if h <= 0\n"
                "					memcpy_string(args[2], [0, 0, w, h].pack('l4'))\n"
                "					return 1\n"
                "				end\n"
                "				return 1\n"
                "			end\n"
                "		end\n"
                "		class SystemParametersInfo < SystemParametersInfoA; end",
            ),
            (
                "		class FindWindowA\n"
                "			def call(args)\n"
                "				if args[0] == \"RGSS Player\"\n"
                "					return 42\n"
                "				else\n"
                "					return 0\n"
                "				end\n"
                "			end\n"
                "		end\n"
                "	end\n"
                "end",
                "		class GetWindowRect < GetClientRect; end\n"
                "		class FindWindowA\n"
                "			def call(args)\n"
                "				if args[0] == \"RGSS Player\"\n"
                "					return 42\n"
                "				else\n"
                "					return 0\n"
                "				end\n"
                "			end\n"
                "		end\n"
                "		class FindWindow < FindWindowA; end\n"
                "	end\n"
                "	module Kernel32\n"
                "		class GetPrivateProfileStringA\n"
                "			def call(args)\n"
                "				default_str = (args[2] || \"\").to_s\n"
                "				dst = resolve_win32_buffer(args[3])\n"
                "				max_len = (args[4] || 256).to_i\n"
                "				if dst.respond_to?(:setbyte) && max_len > 0\n"
                "					bytes = default_str.bytes[0, [max_len - 1, 0].max] || []\n"
                "					bytes.each_with_index { |b, i| dst.setbyte(i, b) }\n"
                "					dst.setbyte(bytes.length, 0) if dst.respond_to?(:bytesize) && bytes.length < dst.bytesize\n"
                "					return bytes.length\n"
                "				end\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "		class GetPrivateProfileString < GetPrivateProfileStringA; end\n"
                "		class GetPrivateProfileIntA\n"
                "			def call(args)\n"
                "				return (args[2] || 0).to_i\n"
                "			end\n"
                "		end\n"
                "		class GetPrivateProfileInt < GetPrivateProfileIntA; end\n"
                "		class GetCommandLineA\n"
                "			def call(args)\n"
                "				return \"Game.exe\"\n"
                "			end\n"
                "		end\n"
                "		class GetCommandLine < GetCommandLineA; end\n"
                "	end\n"
                "	module Xinput1_3\n"
                "		class XInputGetState\n"
                "			def initialize\n"
                "				@packet = 0\n"
                "			end\n"
                "			def call(args)\n"
                "				user_idx = args[0].to_i\n"
                "				return 1167 if user_idx != 0\n"
                "				pump_mkxp_raw_input_once_per_frame\n"
                "				btns = (Input::Controller.raw_button_states rescue [])\n"
                "				axes = (Input::Controller.raw_axes rescue [])\n"
                "				w_buttons = 0\n"
                "				w_buttons |= 0x0001 if btns[11] # DPAD_UP\n"
                "				w_buttons |= 0x0002 if btns[12] # DPAD_DOWN\n"
                "				w_buttons |= 0x0004 if btns[13] # DPAD_LEFT\n"
                "				w_buttons |= 0x0008 if btns[14] # DPAD_RIGHT\n"
                "				w_buttons |= 0x0010 if btns[6]  # START (+)\n"
                "				w_buttons |= 0x0020 if btns[4]  # BACK (-)\n"
                "				w_buttons |= 0x0040 if btns[7]  # L3\n"
                "				w_buttons |= 0x0080 if btns[8]  # R3\n"
                "				w_buttons |= 0x0100 if btns[9]  # L\n"
                "				w_buttons |= 0x0200 if btns[10] # R\n"
                "				w_buttons |= 0x1000 if btns[1]  # Switch A -> XInput A (Confirm)\n"
                "				w_buttons |= 0x2000 if btns[0]  # Switch B -> XInput B (Cancel)\n"
                "				w_buttons |= 0x4000 if btns[3]  # Switch X -> XInput X\n"
                "				w_buttons |= 0x8000 if btns[2]  # Switch Y -> XInput Y\n"
                "				lt = [[(axes[4].to_i / 128), 0].max, 255].min\n"
                "				rt = [[(axes[5].to_i / 128), 0].max, 255].min\n"
                "				lx = [[axes[0].to_i, -32768].max, 32767].min\n"
                "				ly = [[-(axes[1].to_i), -32767].max, 32767].min\n"
                "				rx = [[axes[2].to_i, -32768].max, 32767].min\n"
                "				ry = [[-(axes[3].to_i), -32767].max, 32767].min\n"
                "				@packet = (@packet + 1) & 0xFFFFFFFF\n"
                "				packed = [@packet, w_buttons, lt, rt, lx, ly, rx, ry].pack('LSCCs<s<s<s<')\n"
                "				memcpy_string(args[1], packed)\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "	end\n"
                "	Xinput1_4 = Xinput1_3\n"
                "	Xinput9_1_0 = Xinput1_3\n"
                "end",
            ),
            (
                "		dll = kappatalize(dll.chomp(\".dll\"))\n"
                "		func = kappatalize(func)\n"
                "\n"
                "		if !System.is_windows? or !NATIVE_ON_WINDOWS\n"
                "			if Win32API_Impl.const_defined?(dll)\n"
                "				dll_impl = Win32API_Impl.const_get(dll)\n"
                "				if dll_impl.const_defined?(func)\n"
                "					@mkxp_wrap_impl = dll_impl.const_get(func).new\n"
                "					return\n"
                "				end\n"
                "			end\n"
                "		end",
                "		dll_clean = @dll.to_s.sub(/\\.dll\\z/i, '')\n"
                "		func_clean = @func.to_s\n"
                "\n"
                "		if !System.is_windows? or !NATIVE_ON_WINDOWS\n"
                "			dll_sym = Win32API_Impl.constants.find { |c| c.to_s.casecmp(dll_clean) == 0 }\n"
                "			if dll_sym\n"
                "				dll_impl = Win32API_Impl.const_get(dll_sym)\n"
                "				func_sym = dll_impl.constants.find do |c|\n"
                "					cs = c.to_s\n"
                "					cs.casecmp(func_clean) == 0 || cs.casecmp(func_clean + 'A') == 0 || (func_clean =~ /A\\z/i && cs.casecmp(func_clean[0...-1]) == 0)\n"
                "				end\n"
                "				if func_sym\n"
                "					@mkxp_wrap_impl = dll_impl.const_get(func_sym).new\n"
                "					return\n"
                "				end\n"
                "			end\n"
                "		end",
            ),
        ],
    )

    for rel_w in ("scripts/preload/win32_wrap.rb", "switch/romfs-root/preload/win32_wrap.rb"):
        wp = ROOT / rel_w
        if not wp.exists():
            continue
        wtext = wp.read_text(encoding="utf-8")
        wupd = wtext
        if "class SystemParametersInfoA" not in wupd:
            wupd = wupd.replace(
                "		class GetSystemMetrics\n"
                "			def call(args)\n"
                "				idx = args[0].to_i\n"
                "				return (Graphics.width rescue 640) if idx == 0\n"
                "				return (Graphics.height rescue 480) if idx == 1\n"
                "				return 0\n"
                "			end\n"
                "		end\n",
                "		class GetSystemMetrics\n"
                "			def call(args)\n"
                "				idx = args[0].to_i\n"
                "				return (Graphics.width rescue 640) if idx == 0\n"
                "				return (Graphics.height rescue 480) if idx == 1\n"
                "				return 0\n"
                "			end\n"
                "		end\n"
                "		class SystemParametersInfoA\n"
                "			def call(args)\n"
                "				action = args[0].to_i\n"
                "				if action == 48\n"
                "					w = (Graphics.width rescue 640)\n"
                "					h = (Graphics.height rescue 480)\n"
                "					w = 640 if w <= 0\n"
                "					h = 480 if h <= 0\n"
                "					memcpy_string(args[2], [0, 0, w, h].pack('l4'))\n"
                "					return 1\n"
                "				end\n"
                "				return 1\n"
                "			end\n"
                "		end\n"
                "		class SystemParametersInfo < SystemParametersInfoA; end\n",
                1,
            )
        if "class GetCommandLineA" not in wupd:
            wupd = wupd.replace(
                "		class GetPrivateProfileInt < GetPrivateProfileIntA; end\n",
                "		class GetPrivateProfileInt < GetPrivateProfileIntA; end\n"
                "		class GetCommandLineA\n"
                "			def call(args)\n"
                "				return \"Game.exe\"\n"
                "			end\n"
                "		end\n"
                "		class GetCommandLine < GetCommandLineA; end\n",
                1,
            )
        if wupd != wtext:
            wp.write_text(wupd, encoding="utf-8", newline="\n")
            print(f"[patched] {rel_w} (SystemParametersInfo + GetCommandLine)")


def patch_binding_mri_syntax() -> None:
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-ruby-syntax-compat-v2]",
        [
            (
                "        rb_ary_store(script, 3, rb_utf8_str_new_cstr(decodeBuffer.c_str()));",
                "        // [switch2-ruby-syntax-compat-v2]\n"
                "        // 1. Normalize CR/CRLF line endings so lone '\\r' after comments never comments out the next line in Ruby 3.1.\n"
                "        // 2. Strip trailing commas before 'end'/'else'/'elsif'/'when' (e.g. 'return \"foo\",\\n end' in The Last Sovereign).\n"
                "        {\n"
                "            std::string norm;\n"
                "            norm.reserve(bufferLen);\n"
                "            for (unsigned long k = 0; k < bufferLen; ++k) {\n"
                "                char ch = decodeBuffer[k];\n"
                "                if (ch == '\\r') {\n"
                "                    norm.push_back('\\n');\n"
                "                    if (k + 1 < bufferLen && decodeBuffer[k + 1] == '\\n')\n"
                "                        ++k;\n"
                "                } else {\n"
                "                    norm.push_back(ch);\n"
                "                }\n"
                "            }\n"
                "            // Check for lines ending with ',' followed on the next non-blank line by 'end'/'else'/'elsif'/'when'\n"
                "            for (size_t pos = 0; pos < norm.size(); ) {\n"
                "                size_t nl = norm.find('\\n', pos);\n"
                "                if (nl == std::string::npos) break;\n"
                "                size_t lastNonWs = nl;\n"
                "                while (lastNonWs > pos && (norm[lastNonWs - 1] == ' ' || norm[lastNonWs - 1] == '\\t'))\n"
                "                    --lastNonWs;\n"
                "                if (lastNonWs > pos && norm[lastNonWs - 1] == ',') {\n"
                "                    // Check the first token on the following line\n"
                "                    size_t nextStart = nl + 1;\n"
                "                    while (nextStart < norm.size() && (norm[nextStart] == ' ' || norm[nextStart] == '\\t'))\n"
                "                        ++nextStart;\n"
                "                    auto matchKw = [&](const char *kw, size_t kwLen) -> bool {\n"
                "                        if (nextStart + kwLen > norm.size()) return false;\n"
                "                        if (memcmp(&norm[nextStart], kw, kwLen) != 0) return false;\n"
                "                        char after = (nextStart + kwLen < norm.size()) ? norm[nextStart + kwLen] : '\\n';\n"
                "                        return after == ' ' || after == '\\t' || after == '\\n' || after == ';' || after == '#';\n"
                "                    };\n"
                "                    if (matchKw(\"end\", 3) || matchKw(\"else\", 4) || matchKw(\"elsif\", 5) || matchKw(\"when\", 4)) {\n"
                "                        norm[lastNonWs - 1] = ' ';\n"
                "                    }\n"
                "                }\n"
                "                pos = nl + 1;\n"
                "            }\n"
                "            rb_ary_store(script, 3, rb_utf8_str_new(norm.c_str(), norm.size()));\n"
                "        }",
            ),
            (
                "            evalString(string, fname, &state);\n"
                "            if (state)\n"
                "                break;",
                "            evalString(string, fname, &state);\n"
                "            if (state) {\n"
                "                VALUE err = rb_errinfo();\n"
                "                if (!NIL_P(err) && rb_obj_is_kind_of(err, rb_eSyntaxError)) {\n"
                "                    VALUE emsg = rb_funcall2(err, rb_intern(\"message\"), 0, NULL);\n"
                "                    const char *mptr = RSTRING_PTR(emsg);\n"
                "                    long errLine = 0;\n"
                "                    const char *colon = strstr(mptr, buf);\n"
                "                    if (colon) {\n"
                "                        const char *p = colon + strlen(buf);\n"
                "                        if (*p == ':') errLine = strtol(p + 1, NULL, 10);\n"
                "                    }\n"
                "                    if (errLine > 0) {\n"
                "                        const char *src = RSTRING_PTR(string);\n"
                "                        long srclen = RSTRING_LEN(string);\n"
                "                        long startL = errLine > 35 ? errLine - 35 : 1;\n"
                "                        long endL = errLine + 15;\n"
                "                        Debug() << \"--- SyntaxError context in\" << buf << \"around line\" << errLine << \"---\";\n"
                "                        long curL = 1;\n"
                "                        long pos = 0;\n"
                "                        while (pos < srclen && curL <= endL) {\n"
                "                            long nl = pos;\n"
                "                            while (nl < srclen && src[nl] != '\\n') ++nl;\n"
                "                            if (curL >= startL) {\n"
                "                                std::string lineStr(src + pos, nl - pos);\n"
                "                                Debug() << curL << \":\" << lineStr;\n"
                "                            }\n"
                "                            pos = nl + 1;\n"
                "                            ++curL;\n"
                "                        }\n"
                "                        Debug() << \"--- End SyntaxError context ---\";\n"
                "                    }\n"
                "                }\n"
                "                break;\n"
                "            }",
            ),
        ],
    )


def patch_binding_rgss18_retry() -> None:
    # Ruby 1.8 (RPG Maker XP) syntax that Ruby 3.1 rejects, e.g. UMS's `{'\.', '\p[4]', ...}` hash literal
    # or `when 1: foo`. On SyntaxError, rewrite the section and evaluate it once more (a SyntaxError means
    # nothing in that section ran yet, so the retry is side-effect free).
    header_src = Path(__file__).resolve().parent / "mkxpz" / "switch2-rgss18-compat.h"
    write_if_changed(ROOT / "binding" / "switch2-rgss18-compat.h", header_src.read_text(encoding="utf-8"))
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss18-retry]",
        [
            (
                '#include "binding-util.h"\n',
                '#include "binding-util.h"\n'
                '#include "switch2-rgss18-compat.h" // [switch2-rgss18-retry]\n',
            ),
            (
                "            evalString(string, fname, &state);\n"
                "            if (state) {\n"
                "                VALUE err = rb_errinfo();",
                "            evalString(string, fname, &state);\n"
                "            if (state) {\n"
                "                VALUE err0 = rb_errinfo();\n"
                "                if (!NIL_P(err0) && rb_obj_is_kind_of(err0, rb_eSyntaxError)) {\n"
                "                    std::string src0(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                    int hashFixes = 0, whenFixes = 0;\n"
                "                    std::string fixed = switch2_rgss18::rewrite(src0, &hashFixes, &whenFixes);\n"
                "                    if (hashFixes + whenFixes > 0) {\n"
                "                        Debug() << \"[rgss18] Ruby 1.8 syntax in\" << buf << \"-> retrying with\"\n"
                "                                << hashFixes << \"hash literal(s) and\" << whenFixes << \"`when x:` rewrite(s)\";\n"
                "                        VALUE string2 = newStringUTF8(fixed.c_str(), fixed.size());\n"
                "                        rb_set_errinfo(Qnil);\n"
                "                        int state2 = 0;\n"
                "                        evalString(string2, fname, &state2);\n"
                "                        state = state2;\n"
                "                        string = string2;\n"
                "                        if (!state)\n"
                "                            rb_ary_store(script, 3, string2);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            if (state) {\n"
                "                VALUE err = rb_errinfo();",
            ),
        ],
    )
    # v2: also count byte-level UTF-8 regexp conversions (Pokemon Uranium's CJK Utilities word wrap)
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss18-retry-v2]",
        [
            (
                "                    int hashFixes = 0, whenFixes = 0;\n"
                "                    std::string fixed = switch2_rgss18::rewrite(src0, &hashFixes, &whenFixes);\n"
                "                    if (hashFixes + whenFixes > 0) {\n"
                "                        Debug() << \"[rgss18] Ruby 1.8 syntax in\" << buf << \"-> retrying with\"\n"
                "                                << hashFixes << \"hash literal(s) and\" << whenFixes << \"`when x:` rewrite(s)\";\n",
                "                    // [switch2-rgss18-retry-v2]\n"
                "                    int hashFixes = 0, whenFixes = 0, regexFixes = 0;\n"
                "                    std::string fixed = switch2_rgss18::rewrite(src0, &hashFixes, &whenFixes, &regexFixes);\n"
                "                    if (hashFixes + whenFixes + regexFixes > 0) {\n"
                "                        Debug() << \"[rgss18] Ruby 1.8 syntax in\" << buf << \"-> retrying with\"\n"
                "                                << hashFixes << \"hash literal(s),\" << whenFixes << \"`when x:` and\"\n"
                "                                << regexFixes << \"byte regexp rewrite(s)\";\n",
            ),
        ],
    )


def patch_binding_rgss18_retry_v3() -> None:
    # v3: also count Ruby 1.8 `obj.method (a, b)` spaced-paren call rewrites (To the Moon's Mouse /
    # paragraph formatter scripts), which alone must trigger the retry as well.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss18-retry-v3]",
        [
            (
                "                    int hashFixes = 0, whenFixes = 0, regexFixes = 0;\n"
                "                    std::string fixed = switch2_rgss18::rewrite(src0, &hashFixes, &whenFixes, &regexFixes);\n"
                "                    if (hashFixes + whenFixes + regexFixes > 0) {\n",
                "                    // [switch2-rgss18-retry-v3]\n"
                "                    int hashFixes = 0, whenFixes = 0, regexFixes = 0, callFixes = 0;\n"
                "                    std::string fixed = switch2_rgss18::rewrite(src0, &hashFixes, &whenFixes, &regexFixes, &callFixes);\n"
                "                    if (hashFixes + whenFixes + regexFixes + callFixes > 0) {\n"
                "                        if (callFixes > 0)\n"
                "                            Debug() << \"[rgss18]\" << buf << \":\" << callFixes << \"spaced-paren call rewrite(s)\";\n",
            ),
        ],
    )


def patch_binding_runtime_error_context() -> None:
    # When a script section dies with a runtime error (NoMethodError etc.), print the failing source lines
    # of the section named in the first backtrace frame, like the SyntaxError context dump does.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-runtime-error-context]",
        [
            (
                "                        Debug() << \"--- End SyntaxError context ---\";\n"
                "                    }\n"
                "                }\n"
                "                break;\n",
                "                        Debug() << \"--- End SyntaxError context ---\";\n"
                "                    }\n"
                "                } else if (!NIL_P(err) && !rb_obj_is_kind_of(err, rb_eSystemExit) &&\n"
                "                           !rb_obj_is_kind_of(err, getRbData()->exc[Reset])) {\n"
                "                    // [switch2-runtime-error-context]\n"
                "                    VALUE bt = rb_funcall2(err, rb_intern(\"backtrace\"), 0, NULL);\n"
                "                    if (RB_TYPE_P(bt, T_ARRAY) && RARRAY_LEN(bt) > 0 && RB_TYPE_P(rb_ary_entry(bt, 0), T_STRING)) {\n"
                "                        VALUE f0 = rb_ary_entry(bt, 0);\n"
                "                        std::string fr(RSTRING_PTR(f0), RSTRING_LEN(f0));\n"
                "                        size_t inPos = fr.rfind(\":in \");\n"
                "                        if (inPos == std::string::npos) inPos = fr.size();\n"
                "                        size_t lc = fr.rfind(':', inPos ? inPos - 1 : 0);\n"
                "                        char *endp = NULL;\n"
                "                        long secIdx = strtol(fr.c_str(), &endp, 10);\n"
                "                        long errLine = (lc != std::string::npos) ? strtol(fr.c_str() + lc + 1, NULL, 10) : 0;\n"
                "                        if (endp && *endp == ':' && endp != fr.c_str() && secIdx >= 0 && secIdx < scriptCount && errLine > 0) {\n"
                "                            VALUE sec = rb_ary_entry(scriptArray, secIdx);\n"
                "                            VALUE secSrc = rb_ary_entry(sec, 3);\n"
                "                            if (RB_TYPE_P(secSrc, T_STRING)) {\n"
                "                                const char *src = RSTRING_PTR(secSrc);\n"
                "                                long srclen = RSTRING_LEN(secSrc);\n"
                "                                long startL = errLine > 12 ? errLine - 12 : 1;\n"
                "                                long endL = errLine + 6;\n"
                "                                Debug() << \"--- Runtime error context in\" << fr.substr(0, inPos) << \"---\";\n"
                "                                long curL = 1, pos = 0;\n"
                "                                while (pos < srclen && curL <= endL) {\n"
                "                                    long nl = pos;\n"
                "                                    while (nl < srclen && src[nl] != '\\n') ++nl;\n"
                "                                    if (curL >= startL) {\n"
                "                                        std::string lineStr(src + pos, nl - pos);\n"
                "                                        Debug() << (curL == errLine ? \">>\" : \"  \") << curL << \":\" << lineStr;\n"
                "                                    }\n"
                "                                    pos = nl + 1;\n"
                "                                    ++curL;\n"
                "                                }\n"
                "                                Debug() << \"--- End runtime error context ---\";\n"
                "                            }\n"
                "                        }\n"
                "                    }\n"
                "                }\n"
                "                break;\n",
            ),
        ],
    )


def patch_preload_stdlib_env_shims() -> None:
    # 1. `require 'timeout'` (Pokemon Reborn & other Essentials forks): mkxp-z ships no Ruby stdlib, and a
    #    real Timeout needs a preemptive timer thread (unavailable here: "pipe creation failed for timer").
    #    Provide a run-to-completion Timeout and mark it loaded so `require` succeeds.
    # 2. Windows environment variables (APPDATA, USERPROFILE, ...) that XP/VX save & launcher scripts read
    #    with ENV[...]; on Switch they are nil, which crashes scripts calling e.g. `.rstrip` on them.
    stub_p = ROOT / "switch/romfs-root/preload/win32api_stub.rb"
    stext = stub_p.read_text(encoding="utf-8")
    marker = "# [switch2-stdlib-env-shims-v1]"
    if marker in stext:
        print(f"[ok] {stub_p} already patched ({marker})")
        return
    addition = r'''
# [switch2-stdlib-env-shims-v1]
unless defined?(Timeout) && Timeout.respond_to?(:timeout)
	module Timeout
		class Error < RuntimeError; end
		ExitException = Error unless const_defined?(:ExitException)
		# No preemptive timer thread on Switch: run the block to completion.
		def self.timeout(sec = nil, klass = nil, message = nil)
			yield(sec)
		end
	end
end
unless $LOADED_FEATURES.any? { |f| f == "timeout.rb" || f.end_with?("/timeout.rb") }
	$LOADED_FEATURES << "timeout.rb"
end

begin
	__sw2_home = File.join(Dir.pwd, "userdata")
	__sw2_env = {
		"USERPROFILE" => __sw2_home,
		"HOME" => __sw2_home,
		"HOMEDRIVE" => "",
		"HOMEPATH" => __sw2_home,
		"APPDATA" => File.join(__sw2_home, "AppData", "Roaming"),
		"LOCALAPPDATA" => File.join(__sw2_home, "AppData", "Local"),
		"TEMP" => File.join(__sw2_home, "Temp"),
		"TMP" => File.join(__sw2_home, "Temp"),
		"USERNAME" => "Player",
		"COMPUTERNAME" => "SWITCH2",
		"OS" => "Windows_NT",
	}
	__sw2_set = []
	__sw2_env.each do |k, v|
		cur = ENV[k]
		next if cur && !cur.empty?
		ENV[k] = v
		__sw2_set << k
	end
	["APPDATA", "LOCALAPPDATA", "TEMP"].each do |k|
		next unless __sw2_set.include?(k)
		path = ""
		ENV[k].split("/").each do |part|
			next if part.empty?
			path = path.empty? && ENV[k].start_with?("/") ? "/" + part : (path.empty? ? part : path + "/" + part)
			Dir.mkdir(path) unless File.directory?(path) rescue nil
		end
	end
rescue StandardError
end
'''
    stub_p.write_text(stext + addition, encoding="utf-8", newline="\n")
    print(f"[patched] {stub_p} ({marker})")


STDLIB_FILES = [
    # pure-Ruby, no C-extension dependencies in Ruby 3.1
    "set.rb", "ostruct.rb", "singleton.rb", "observer.rb", "forwardable.rb", "forwardable/impl.rb",
    "delegate.rb", "weakref.rb", "English.rb", "abbrev.rb", "base64.rb", "shellwords.rb", "fileutils.rb",
    "pp.rb", "prettyprint.rb", "tsort.rb", "find.rb", "benchmark.rb", "matrix.rb", "prime.rb",
    "uri.rb", "uri/",
]


def patch_preload_compat_v2() -> None:
    # Thread.critical, Windows '\' paths, To the Moon's Utils.dll AVSetEnv, rubygems stub, and a
    # romfs:/stdlib fallback for `require` (see scripts/mkxpz/preload-compat-v2.rb).
    src = (Path(__file__).resolve().parent / "mkxpz" / "preload-compat-v2.rb").read_text(encoding="utf-8")
    stub_p = ROOT / "switch/romfs-root/preload/win32api_stub.rb"
    stext = stub_p.read_text(encoding="utf-8")
    marker = "# [switch2-preload-compat-v2]"
    if marker in stext:
        head, _, _ = stext.partition("\n" + marker)
        stext = head
    stub_p.write_text(stext + src, encoding="utf-8", newline="\n")
    print(f"[patched] {stub_p} ({marker})")

    libs = sorted(ROOT.glob("subprojects/ruby-*/lib"))
    if not libs:
        raise RuntimeError("Ruby source not found (subprojects/ruby-*/lib): romfs:/stdlib would be empty")
    lib = libs[-1]
    out = ROOT / "switch/romfs-root/stdlib"
    copied = 0
    for rel in STDLIB_FILES:
        s = lib / rel
        files = sorted(s.rglob("*.rb")) if rel.endswith("/") and s.is_dir() else ([s] if s.is_file() else [])
        for f in files:
            dst = out / f.relative_to(lib)
            dst.parent.mkdir(parents=True, exist_ok=True)
            write_if_changed(dst, f.read_text(encoding="utf-8"))
            copied += 1
    # Ruby halves of C extensions compiled into mkxp-z (their .rb lives under ext/<name>/lib)
    for ext_rb in sorted(lib.parent.glob("ext/pathname/lib/*.rb")):
        write_if_changed(out / ext_rb.name, ext_rb.read_text(encoding="utf-8"))
        copied += 1
    print(f"[ok] {copied} stdlib file(s) staged in romfs:/stdlib")


def patch_skip_game_win32_wrap() -> None:
    # Games that shipped for desktop mkxp bring their own (older) preload/win32_wrap.rb, e.g. the GOG release of
    # To the Moon ("preloadScript=mkxp/preload/win32_wrap.rb" in mkxp.conf). Loading it after our RomFS copy
    # re-runs its `alias update` on top of the Switch controls hook and Graphics.update then recurses forever
    # (SystemStackError). Our RomFS win32_wrap.rb is a superset, so drop the game's copy.
    patch_file(
        "src/main.cpp",
        "// [switch2-skip-game-win32-wrap]",
        [
            (
                '        "romfs:/preload/perf_trace.rb",\n'
                "    });\n"
                "#endif\n",
                '        "romfs:/preload/perf_trace.rb",\n'
                "    });\n"
                "    // [switch2-skip-game-win32-wrap]\n"
                "    for (auto it = conf.preloadScripts.begin(); it != conf.preloadScripts.end();) {\n"
                "        const std::string &s = *it;\n"
                "        size_t sep = s.find_last_of(\"/\\\\\");\n"
                "        std::string base = sep == std::string::npos ? s : s.substr(sep + 1);\n"
                "        for (auto &ch : base) ch = (char)tolower((unsigned char)ch);\n"
                "        if (s.rfind(\"romfs:\", 0) != 0 && base == \"win32_wrap.rb\") {\n"
                "            Debug() << \"[preload] skipping game-provided\" << s << \"(built-in Switch win32_wrap.rb is used instead)\";\n"
                "            it = conf.preloadScripts.erase(it);\n"
                "        } else {\n"
                "            ++it;\n"
                "        }\n"
                "    }\n"
                "#endif\n",
            ),
        ],
    )


def patch_fs_uncached_dir_fallback() -> None:
    # Directories that only exist inside an archive RTP (To the Moon: RTP=lang.dat, a ZIP holding
    # lang/<code>/Graphics/...) can be missing from the Switch fast path cache. When the cache has no entry
    # at all for a directory, ask PhysFS directly (original case) before reporting NoFileError.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-fs-uncached-dir-fallback]",
        [
            (
                "  if (data.matchCount == 0) {\n"
                "    if (p->havePathCache && !isSilentProbeFilename(filename)) {\n",
                "  // [switch2-fs-uncached-dir-fallback]\n"
                "  if (data.matchCount == 0 && p->havePathCache && p->fileLists[dir].empty()) {\n"
                "    static std::vector<std::string> knownEmptyDirs;\n"
                "    const size_t sl = filename_nm.find_last_of('/');\n"
                "    const std::string odir = sl == std::string::npos ? std::string() : filename_nm.substr(0, sl);\n"
                "    const std::string ofile = sl == std::string::npos ? filename_nm : filename_nm.substr(sl + 1);\n"
                "    bool knownEmpty = false;\n"
                "    for (const auto &d : knownEmptyDirs) if (d == odir) { knownEmpty = true; break; }\n"
                "    if (!knownEmpty) {\n"
                "      OpenReadEnumData d2(handler, ofile.c_str(), ofile.size(), 0);\n"
                "      PHYSFS_enumerate(odir.c_str(), openReadEnumCB, &d2);\n"
                "      if (d2.physfsError)\n"
                "        throw Exception(Exception::PHYSFSError, \"PhysFS: %s\", d2.physfsError);\n"
                "      if (d2.matchCount > 0)\n"
                "        return;\n"
                "      char **lst = PHYSFS_enumerateFiles(odir.c_str());\n"
                "      const bool any = lst && lst[0];\n"
                "      if (lst) PHYSFS_freeList(lst);\n"
                "      if (!any && knownEmptyDirs.size() < 4096) knownEmptyDirs.push_back(odir);\n"
                "    }\n"
                "  }\n"
                "  if (data.matchCount == 0) {\n"
                "    if (p->havePathCache && !isSilentProbeFilename(filename)) {\n",
            ),
        ],
    )


def patch_switch_controls_guards() -> None:
    # The Quick Menu's "safe to return to title?" check assumed Pokemon Essentials' Game_Temp#in_menu;
    # plain RGSS1 games (To the Moon) don't have it -> NoMethodError when pressing "-".
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-gametemp-guards]",
        [
            (
                "\t\treturn false if $game_temp.in_battle || $game_temp.in_menu ||\n"
                "\t\t                $game_temp.message_window_showing\n",
                "\t\t# [switch2-quickmenu-gametemp-guards]\n"
                "\t\tt = $game_temp\n"
                "\t\treturn false if (t.respond_to?(:in_battle) && t.in_battle) ||\n"
                "\t\t                (t.respond_to?(:in_menu) && t.in_menu) ||\n"
                "\t\t                (t.respond_to?(:message_window_showing) && t.message_window_showing)\n",
            ),
        ],
    )


def patch_rgss1_source_fixups() -> None:
    # Deterministic Ruby 1.8 -> 3 fixups applied to RGSS1 script sections before they are evaluated.
    # Pokemon Essentials' StringInput#getc returns `@string[@pos]`, a byte (Integer) in Ruby 1.8 but a
    # 1-char String in Ruby 3, which breaks every binary reader built on it (fgetdw -> TypeError while
    # loading Data/items.dat in Pokemon Uranium). String#getbyte is the exact Ruby 1.8 equivalent.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss1-source-fixups]",
        [
            (
                "            int state;\n"
                "            \n"
                "            evalString(string, fname, &state);\n",
                "            int state;\n"
                "            \n"
                "            // [switch2-rgss1-source-fixups]\n"
                "            if (rgssVer == 1) {\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                const size_t cls = fx.find(\"class StringInput\");\n"
                "                if (cls != std::string::npos) {\n"
                "                    int n = 0;\n"
                "                    for (size_t at = fx.find(\"@string[@pos]\", cls); at != std::string::npos;\n"
                "                         at = fx.find(\"@string[@pos]\", at + 21)) {\n"
                "                        fx.replace(at, 13, \"@string.getbyte(@pos)\");\n"
                "                        ++n;\n"
                "                    }\n"
                "                    if (n > 0) {\n"
                "                        Debug() << \"[rgss18]\" << buf << \": StringInput byte read fix x\" << n;\n"
                "                        string = newStringUTF8(fx.c_str(), fx.size());\n"
                "                        rb_ary_store(script, 3, string);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            evalString(string, fname, &state);\n",
            ),
        ],
    )


def patch_rgss1_source_fixups_v2() -> None:
    # Essentials' FileInputMixin readers (fgetb/fgetw/fgetdw) assume each_byte yields Integers (Ruby 1.8).
    # Convert a String byte with .ord right where it's used, and log once which getc produced it.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss1-source-fixups-v2]",
        [
            (
                "            evalString(string, fname, &state);\n",
                "            // [switch2-rgss1-source-fixups-v2]\n"
                "            if (rgssVer == 1) {\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                if (fx.find(\"module FileInputMixin\") != std::string::npos) {\n"
                "                    int n = 0;\n"
                "                    const char *from[] = {\"ret|=(i<<x)\", \"ret=i || 0\"};\n"
                "                    const char *to[] = {\"ret|=(SW2Diag.byte(self, i)<<x)\", \"ret=SW2Diag.byte(self, i) || 0\"};\n"
                "                    for (int r = 0; r < 2; ++r) {\n"
                "                        const size_t fl = strlen(from[r]);\n"
                "                        for (size_t at = fx.find(from[r]); at != std::string::npos; at = fx.find(from[r], at + strlen(to[r]))) {\n"
                "                            fx.replace(at, fl, to[r]);\n"
                "                            ++n;\n"
                "                        }\n"
                "                    }\n"
                "                    if (n > 0) {\n"
                "                        Debug() << \"[rgss18]\" << buf << \": FileInputMixin byte read fix x\" << n;\n"
                "                        string = newStringUTF8(fx.c_str(), fx.size());\n"
                "                        rb_ary_store(script, 3, string);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            evalString(string, fname, &state);\n",
            ),
        ],
    )


def patch_rgss1_source_fixups_v3() -> None:
    # More Ruby 1.8 byte-indexing idioms (str[i] was the byte value in 1.8, a 1-char String in Ruby 3):
    #  * `x.read(1)[0]` - "read one byte" everywhere in XP-era code
    #  * Pokemon Essentials' AudioUtilities MP3 header parser (getPlayTime2): rstr[0] / rstr[1]
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss1-source-fixups-v3]",
        [
            (
                "            // [switch2-rgss1-source-fixups-v2]\n",
                "            // [switch2-rgss1-source-fixups-v3]\n"
                "            if (rgssVer == 1) {\n"
                "                struct Fix { const char *trigger; const char *from; const char *to; };\n"
                "                static const Fix fixes[] = {\n"
                "                    {nullptr, \".read(1)[0]\", \".read(1).getbyte(0)\"},\n"
                "                    {\"def getPlayTime2\", \"rstr[0]\", \"rstr.getbyte(0)\"},\n"
                "                    {\"def getPlayTime2\", \"rstr[1]\", \"rstr.getbyte(1)\"},\n"
                "                };\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                int n = 0;\n"
                "                for (const Fix &f : fixes) {\n"
                "                    if (f.trigger && fx.find(f.trigger) == std::string::npos) continue;\n"
                "                    const size_t fl = strlen(f.from), tl = strlen(f.to);\n"
                "                    for (size_t at = fx.find(f.from); at != std::string::npos; at = fx.find(f.from, at + tl)) {\n"
                "                        fx.replace(at, fl, f.to);\n"
                "                        ++n;\n"
                "                    }\n"
                "                }\n"
                "                if (n > 0) {\n"
                "                    Debug() << \"[rgss18]\" << buf << \": byte index fix x\" << n;\n"
                "                    string = newStringUTF8(fx.c_str(), fx.size());\n"
                "                    rb_ary_store(script, 3, string);\n"
                "                }\n"
                "            }\n"
                "            // [switch2-rgss1-source-fixups-v2]\n",
            ),
        ],
    )


def patch_font_win_metrics() -> None:
    # The Pokemon "Power ..." pixel fonts (pkmnem.ttf etc., used by Pokemon Essentials games) store a
    # POSITIVE hhea descender. FreeType/SDL_ttf derive the line height from hhea -> 14px at size 29, which
    # cuts every glyph in half. Windows GDI (and thus RGSS on PC) uses the OS/2 usWin metrics instead, so
    # do the same for fonts whose hhea metrics are clearly broken.
    patch_file(
        "src/display/font.cpp",
        "// [switch2-font-win-metrics]",
        [
            (
                "\t\tFT_Face face = TTF_FONT_TO_FT_FACE(font);\n",
                "\t\tFT_Face face = TTF_FONT_TO_FT_FACE(font);\n"
                "\t\t// [switch2-font-win-metrics]\n"
                "\t\tif (face && face->descender > 0) {\n"
                "\t\t\tTT_OS2 *os2 = (TT_OS2 *)FT_Get_Sfnt_Table(face, FT_SFNT_OS2);\n"
                "\t\t\tif (os2 && os2->usWinAscent > 0) {\n"
                "\t\t\t\tface->ascender = (FT_Short)os2->usWinAscent;\n"
                "\t\t\t\tface->descender = (FT_Short)-(int)os2->usWinDescent;\n"
                "\t\t\t\tface->height = (FT_Short)(face->ascender - face->descender);\n"
                "\t\t\t}\n"
                "\t\t}\n",
            ),
        ],
    )


def patch_resize_screen_recalc() -> None:
    # Graphics.resize_screen relies on the window-resize event to recompute the output scale and offset.
    # The Switch display never resizes, so the old ratio stayed (Pokemon Uranium: 512x384 drawn at the
    # 640x480 scale, off-centre in the top-left). Recompute immediately on Switch.
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-resize-screen-recalc]",
        [
            (
                "    glState.scissorBox.set(IntRect(0, 0, p->scRes.x, p->scRes.y));\n"
                "    \n"
                "    shState->eThread().requestWindowResize(width, height);\n",
                "    glState.scissorBox.set(IntRect(0, 0, p->scRes.x, p->scRes.y));\n"
                "    \n"
                "#ifdef __SWITCH__\n"
                "    // [switch2-resize-screen-recalc]\n"
                "    if (p->integerScaleActive && p->findHighestIntegerScale())\n"
                "        p->rebuildIntegerScaleBuffer();\n"
                "    glState.viewport.refresh();\n"
                "    p->recalculateScreenSize(shState->config().fixedAspectRatio);\n"
                "    p->updateScreenResoRatio(p->threadData);\n"
                "#endif\n"
                "    shState->eThread().requestWindowResize(width, height);\n",
            ),
        ],
    )


def patch_resize_screen_log() -> None:
    # Logs the output geometry whenever the game resolution changes, to diagnose games drawn
    # off-centre after Graphics.resize_screen (Pokemon Uranium, 512x384).
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-resize-screen-log]",
        [
            (
                "    p->checkResize();\n"
                "    p->redrawScreen();\n"
                "}\n",
                "    p->checkResize();\n"
                "    // [switch2-resize-screen-log]\n"
                "    {\n"
                "        static Vec2i loggedRes(-1, -1), loggedWin(-1, -1), loggedSize(-1, -1);\n"
                "        TEXFBO &fb = p->screen.getPP().frontBuffer();\n"
                "        if (!(loggedRes == p->scRes) || !(loggedWin == p->winSize) || !(loggedSize == p->scSize)) {\n"
                "            loggedRes = p->scRes; loggedWin = p->winSize; loggedSize = p->scSize;\n"
                "            Debug() << \"[screen] res\" << p->scRes.x << \"x\" << p->scRes.y\n"
                "                    << \"win\" << p->winSize.x << \"x\" << p->winSize.y\n"
                "                    << \"out\" << p->scSize.x << \"x\" << p->scSize.y\n"
                "                    << \"at\" << p->scOffset.x << \",\" << p->scOffset.y\n"
                "                    << \"fb\" << fb.width << \"x\" << fb.height\n"
                "                    << \"int\" << p->integerScaleActive << \"fixed\" << shState->config().fixedAspectRatio;\n"
                "        }\n"
                "    }\n"
                "    p->redrawScreen();\n"
                "}\n",
            ),
            (
                "void Graphics::resizeScreen(int width, int height) {\n",
                "void Graphics::resizeScreen(int width, int height) {\n"
                "    Debug() << \"[screen] resize_screen\" << width << height;\n",
            ),
        ],
    )
    # v2: the loading screen resizes to 1280x720 for every frame it draws; keep the log short.
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-resize-screen-log-v2]",
        [
            (
                "        static Vec2i loggedRes(-1, -1), loggedWin(-1, -1), loggedSize(-1, -1);\n"
                "        TEXFBO &fb = p->screen.getPP().frontBuffer();\n"
                "        if (!(loggedRes == p->scRes) || !(loggedWin == p->winSize) || !(loggedSize == p->scSize)) {\n",
                "        // [switch2-resize-screen-log-v2]\n"
                "        static Vec2i loggedRes(-1, -1), loggedWin(-1, -1), loggedSize(-1, -1);\n"
                "        static int loggedCount = 0;\n"
                "        TEXFBO &fb = p->screen.getPP().frontBuffer();\n"
                "        if (loggedCount < 8 && (!(loggedRes == p->scRes) || !(loggedWin == p->winSize) || !(loggedSize == p->scSize))) {\n"
                "            ++loggedCount;\n",
            ),
            (
                "    Debug() << \"[screen] resize_screen\" << width << height;\n",
                "",
            ),
        ],
    )


def patch_essentials_xp_resolution() -> None:
    # Pokemon Essentials XP games (Pokemon Uranium) declare DEFAULTSCREENWIDTH/HEIGHT (512x384) and relied on
    # a patched RGSS player for that window size; RGSS1 has no resize_screen. Right after the script that
    # declares the size, let SW2EssentialsResolution (win32_wrap.rb) resize the screen. Done from the script
    # loop because Switch preloads (fast_forward.rb) replace Graphics.update.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-essentials-resolution]",
        [
            (
                "            if (state) {\n"
                "                VALUE err = rb_errinfo();\n"
                "                if (!NIL_P(err) && rb_obj_is_kind_of(err, rb_eSyntaxError)) {\n"
                "                    VALUE emsg",
                "            // [switch2-essentials-resolution]\n"
                "            if (!state && rgssVer == 1) {\n"
                "                static bool sw2ResDone = false;\n"
                "                if (!sw2ResDone && rb_const_defined(rb_cObject, rb_intern(\"DEFAULTSCREENWIDTH\")) &&\n"
                "                    rb_const_defined(rb_cObject, rb_intern(\"DEFAULTSCREENHEIGHT\"))) {\n"
                "                    sw2ResDone = true;\n"
                "                    int resState = 0;\n"
                "                    rb_eval_string_protect(\"if defined?(SW2EssentialsResolution) then SW2EssentialsResolution.check \"\n"
                "                                           \"else System.puts('[screen] SW2EssentialsResolution missing') end\", &resState);\n"
                "                    if (resState) {\n"
                "                        Debug() << \"[screen] resolution check raised after\" << buf;\n"
                "                        rb_set_errinfo(Qnil);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            if (state) {\n"
                "                VALUE err = rb_errinfo();\n"
                "                if (!NIL_P(err) && rb_obj_is_kind_of(err, rb_eSyntaxError)) {\n"
                "                    VALUE emsg",
            ),
        ],
    )


def patch_error_screen() -> None:
    # The Switch has no message box: a script error ended the game without a word on screen. Show it with
    # the loading screen's look (SW2Loading.show_error in loading_screen.rb), with a note where to copy the RTP
    # when a Graphics/Audio/Fonts file is missing, and wait for A or B before returning to the game list.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-error-screen]",
        [
            (
                "    snprintf(&ms[0], ms.size(), \"Script '%s' line %s: %s occurred.\\n\\n%s\",\n"
                "             file.c_str(), line, RSTRING_PTR(name), RSTRING_PTR(msg));\n"
                "    \n"
                "    showMsg(ms);\n",
                "    snprintf(&ms[0], ms.size(), \"Script '%s' line %s: %s occurred.\\n\\n%s\",\n"
                "             file.c_str(), line, RSTRING_PTR(name), RSTRING_PTR(msg));\n"
                "    \n"
                "#ifdef __SWITCH__\n"
                "    // [switch2-error-screen]\n"
                "    {\n"
                "        VALUE info = rb_ary_new_from_args(5, name, msg, rb_str_new_cstr(file.c_str()), rb_str_new_cstr(line),\n"
                "                                          INT2FIX(rgssVer));\n"
                "        rb_gv_set(\"$sw2_fatal_error\", info);\n"
                "        rb_set_errinfo(Qnil);\n"
                "        int st = 0;\n"
                "        rb_eval_string_protect(\"SW2Loading.show_error(*$sw2_fatal_error) if defined?(SW2Loading) && \"\n"
                "                               \"SW2Loading.respond_to?(:show_error)\", &st);\n"
                "    }\n"
                "#endif\n"
                "    showMsg(ms);\n",
            ),
        ],
    )


def patch_loading_screen_progress() -> None:
    # MV/MZ-style loading screen for mkxp-z games: the preload draws it, and the script loader advances
    # its progress bar before each game script (throttled in Ruby to a few frames per second).
    src = (Path(__file__).resolve().parent / "mkxpz" / "loading-screen.rb").read_text(encoding="utf-8")
    write_if_changed(ROOT / "switch/romfs-root/preload/loading_screen.rb", src)
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-loading-progress]",
        [
            (
                "            int state;\n"
                "            \n"
                "            // [switch2-rgss1-source-fixups]\n",
                "            int state;\n"
                "            \n"
                "            // [switch2-loading-progress]\n"
                "            {\n"
                "                static bool sw2LoadDone = false;\n"
                "                if (!sw2LoadDone) {\n"
                "                    if (i >= scriptCount - 1)\n"
                "                        sw2LoadDone = true;\n"
                "                    rb_gv_set(\"$__sw2_script_name\", rb_str_new_cstr(scriptName));\n"
                "                    char call[192];\n"
                "                    snprintf(call, sizeof(call),\n"
                "                             \"SW2Loading.step(%ld, %ld, $__sw2_script_name, %d) if defined?(SW2Loading)\",\n"
                "                             i, scriptCount, rgssVer);\n"
                "                    int loadState = 0;\n"
                "                    rb_eval_string_protect(call, &loadState);\n"
                "                    if (loadState)\n"
                "                        rb_set_errinfo(Qnil);\n"
                "                    rb_gv_set(\"$__sw2_script_name\", Qnil);\n"
                "                }\n"
                "            }\n"
                "            // [switch2-rgss1-source-fixups]\n",
            ),
        ],
    )


def patch_loading_cancel() -> None:
    # + on the loading screen (SW2Loading.check_cancel sets $__sw2_cancel_load): the next game script is
    # replaced by `raise SystemExit`, which ends the script loop like the game quitting -> back to the game list.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-loading-cancel]",
        [
            (
                "                    rb_gv_set(\"$__sw2_script_name\", Qnil);\n"
                "                }\n"
                "            }\n",
                "                    rb_gv_set(\"$__sw2_script_name\", Qnil);\n"
                "                }\n"
                "            }\n"
                "            // [switch2-loading-cancel]\n"
                "            if (RTEST(rb_gv_get(\"$__sw2_cancel_load\"))) {\n"
                "                static const char kCancel[] = \"raise SystemExit.new(0)\";\n"
                "                string = newStringUTF8(kCancel, sizeof(kCancel) - 1);\n"
                "            }\n",
            ),
        ],
    )


def patch_rgss1_source_fixups_v4() -> None:
    # Drop the Ruby 1.8 /n flag from regexps without byte escapes in RGSS1 scripts: in Ruby 3 a /n regexp
    # that contains (or interpolates) non-ASCII characters raises RegexpError at runtime (Pokemon Uranium
    # DrawText: /(?:...#{CJKUtils::WordRegexp::WordRegexp}...)/n). For ASCII-only patterns /n is a no-op.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss1-source-fixups-v4]",
        [
            (
                "            // [switch2-rgss1-source-fixups-v3]\n",
                "            // [switch2-rgss1-source-fixups-v4]\n"
                "            if (rgssVer == 1) {\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                if (fx.find(\"/n\") != std::string::npos) {\n"
                "                    int nFixes = 0;\n"
                "                    std::string out = switch2_rgss18::stripRegexN(fx, &nFixes);\n"
                "                    if (nFixes > 0) {\n"
                "                        Debug() << \"[rgss18]\" << buf << \": dropped /n from\" << nFixes << \"regexp(s)\";\n"
                "                        string = newStringUTF8(out.c_str(), out.size());\n"
                "                        rb_ary_store(script, 3, string);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            // [switch2-rgss1-source-fixups-v3]\n",
            ),
        ],
    )


def patch_rgss18_proc_return() -> None:
    # Ruby 1.8 `proc { return }` (RGSS1 / RGSS2): see procReturns() in switch2-rgss18-compat.h.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-rgss18-proc-return]",
        [
            (
                "            // [switch2-rgss1-source-fixups-v4]\n",
                "            // [switch2-rgss18-proc-return]\n"
                "            if (rgssVer <= 2) {\n"
                "                static int sw2OldRuby = -1;\n"
                "                if (sw2OldRuby < 0) {\n"
                "                    sw2OldRuby = 1;\n"
                "                    for (long k = 0; k < scriptCount && sw2OldRuby; ++k) {\n"
                "                        VALUE src = rb_ary_entry(rb_ary_entry(scriptArray, k), 3);\n"
                "                        if (switch2_rgss18::writtenForNewRuby(std::string(RSTRING_PTR(src), RSTRING_LEN(src))))\n"
                "                            sw2OldRuby = 0;\n"
                "                    }\n"
                "                }\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                if (sw2OldRuby && fx.find(\"proc\") != std::string::npos) {\n"
                "                    int nFixes = 0;\n"
                "                    std::string out = switch2_rgss18::procReturns(fx, &nFixes);\n"
                "                    if (nFixes > 0) {\n"
                "                        Debug() << \"[rgss18]\" << buf << \": return ends only the block in\" << nFixes << \"proc(s)\";\n"
                "                        string = newStringUTF8(out.c_str(), out.size());\n"
                "                        rb_ary_store(script, 3, string);\n"
                "                    }\n"
                "                }\n"
                "            }\n"
                "            // [switch2-rgss1-source-fixups-v4]\n",
            ),
        ],
    )


def patch_texpool_stale_hires() -> None:
    # A texture given back to the pool kept its pointer to the high-resolution copy of its old bitmap (deleted by then).
    # The next bitmap of that size without such a copy (a picture from a file) was then drawn from whatever was there:
    # black battle background, wrong battler (Pokemon Uranium with Sharp Text).
    patch_file(
        "src/display/gl/texpool.cpp",
        "// [switch2-texpool-stale-hires]",
        [
            (
                "\t\treturn cnode.obj;\n",
                "\t\tcnode.obj.selfHires = nullptr; // [switch2-texpool-stale-hires]\n"
                "\t\treturn cnode.obj;\n",
            ),
        ],
    )


def patch_essentials_snap_to_bitmap() -> None:
    # Pokemon Essentials replaces Graphics.snap_to_bitmap with one that lets rubyscreen.dll write a file: always nil
    # here (Pokemon Uranium: error when a trainer battle starts). Its version gets another name, the engine's stays.
    # A later script (PSystem_Controls) puts in one that only returns nil when it finds no screen resizing: also renamed.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-essentials-snap]",
        [
            (
                "            // [switch2-rgss18-proc-return]\n",
                "            // [switch2-essentials-snap]\n"
                "            if (rgssVer == 1) {\n"
                "                std::string fx(RSTRING_PTR(string), RSTRING_LEN(string));\n"
                "                static const std::string kDef = \"def self.snap_to_bitmap\";\n"
                "                static const std::string kNone = \"def self.snap_to_bitmap; return nil; end\";\n"
                "                const size_t none = fx.find(kNone);\n"
                "                const size_t at = none == std::string::npos ? fx.find(kDef) : none;\n"
                "                const size_t dll = at == std::string::npos ? at : fx.find(\"\\\"rubyscreen.dll\\\",\\\"TakeScreenshot\\\"\", at);\n"
                "                if (none != std::string::npos || (dll != std::string::npos && dll - at < 1000)) {\n"
                "                    fx.replace(at, kDef.size(), \"def self.sw2_dll_snap_to_bitmap\");\n"
                "                    Debug() << \"[compat]\" << buf << \": Graphics.snap_to_bitmap stays the engine's own\";\n"
                "                    string = newStringUTF8(fx.c_str(), fx.size());\n"
                "                    rb_ary_store(script, 3, string);\n"
                "                }\n"
                "            }\n"
                "            // [switch2-rgss18-proc-return]\n",
            ),
        ],
    )


def patch_switch_controls_keyboard() -> None:
    # Quick Menu "Open Keyboard": the Switch software keyboard is shown when a game switches text input on;
    # if it's dismissed while the game still waits for text (Pokemon Reborn's name entry), there was no way
    # to bring it back. Shown only while text input is active.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-keyboard]",
        [
            (
                "\t\t\titems << [:launcher, \"Return to Game Select\"]\n",
                "\t\t\titems << [:keyboard, \"Open Keyboard\"] if SwitchControls.text_input_active? # [switch2-quickmenu-keyboard]\n"
                "\t\t\titems << [:launcher, \"Return to Game Select\"]\n",
            ),
            (
                "\t\telsif action == :launcher\n",
                "\t\telsif action == :keyboard\n"
                "\t\t\tSwitchControls.reopen_keyboard\n"
                "\t\telsif action == :launcher\n",
            ),
        ],
    )


def patch_win32_hooks() -> None:
    # Hooks for native DLLs whose names aren't valid Ruby constants (RGSS Linker / RGSS FmodEx) must be
    # installed after Win32API exists, so they go at the end of the wrapper preload.
    src = (Path(__file__).resolve().parent / "mkxpz" / "win32-hooks.rb").read_text(encoding="utf-8")
    wrap_p = ROOT / "scripts/preload/win32_wrap.rb"
    text = wrap_p.read_text(encoding="utf-8")
    marker = "# [switch2-win32-hooks-v1]"
    if marker in text:
        text = text.partition("\n" + marker)[0]
    write_if_changed(wrap_p, text.rstrip("\n") + "\n" + src)


def write_if_changed(p: Path, content: str, mode: int | None = None) -> None:
    if p.exists() and p.read_text(encoding="utf-8") == content:
        print(f"[ok] {p} unchanged")
        return
    p.write_text(content, encoding="utf-8", newline="\n")
    if mode is not None:
        os.chmod(p, mode)
    print(f"[wrote] {p}")


def write_switch2_cross_files() -> None:
    pkg_wrapper = ROOT / "switch" / "pkg-config-switch2.sh"
    write_if_changed(
        pkg_wrapper,
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        "export PKG_CONFIG_PATH=/opt/devkitpro/portlibs/switch2/lib/pkgconfig:/opt/devkitpro/portlibs/switch/lib/pkgconfig\n"
        "out=$(/opt/devkitpro/portlibs/switch/bin/aarch64-none-elf-pkg-config \"$@\")\n"
        "# Ensure Switch 2 OunceVK (portlibs/switch2/lib) and libounce come BEFORE Switch 1 portlibs/switch/lib\n"
        "# so Meson resolves -lEGL/-lGLESv2/-lglapi/-ldrm_nouveau to OunceVK (Zink+NVK) instead of Switch 1 nouveau!\n"
        "out=$(printf '%s' \"$out\" | sed "
        "'s|-L/opt/devkitpro/portlibs/switch/lib|-L/opt/devkitpro/portlibs/switch2/lib -L/opt/devkitpro/libounce/lib -L/opt/devkitpro/portlibs/switch/lib|g; "
        "s|-L/opt/devkitpro/libnx/lib|-L/opt/devkitpro/portlibs/switch2/lib -L/opt/devkitpro/libounce/lib|g; "
        "s|/opt/devkitpro/libnx/include|/opt/devkitpro/libounce/include|g')\n"
        "printf '%s\\n' \"$out\"\n",
        0o755,
    )

    cross = ROOT / "switch" / "switch2.ini"
    write_if_changed(
        cross,
        f"""# Meson cross file for Nintendo Switch 2 homebrew (devkitA64 + libounce + OunceVK)
[binaries]
c = '/opt/devkitpro/devkitA64/bin/aarch64-none-elf-gcc'
cpp = '/opt/devkitpro/devkitA64/bin/aarch64-none-elf-g++'
ar = '/opt/devkitpro/devkitA64/bin/aarch64-none-elf-gcc-ar'
strip = '/opt/devkitpro/devkitA64/bin/aarch64-none-elf-strip'
cmake = 'cmake'
pkg-config = '{pkg_wrapper}'
nacptool = '/opt/devkitpro/tools/bin/nacptool'
elf2nro = '/opt/devkitpro/tools/bin/elf2nro'

[properties]
needs_exe_wrapper = true

[built-in options]
c_args = ['-D__SWITCH__', '-D__SWITCH2__', '-mcpu=cortex-a78c+crypto', '-mtp=soft', '-fPIE', '-ftls-model=local-exec', '-I/opt/devkitpro/portlibs/switch2/include', '-I/opt/devkitpro/portlibs/switch/include', '-isystem', '/opt/devkitpro/libounce/include']
cpp_args = ['-D__SWITCH__', '-D__SWITCH2__', '-mcpu=cortex-a78c+crypto', '-mtp=soft', '-fPIE', '-ftls-model=local-exec', '-I/opt/devkitpro/portlibs/switch2/include', '-I/opt/devkitpro/portlibs/switch/include', '-isystem', '/opt/devkitpro/libounce/include', '-Wno-template-body']
c_link_args = ['-specs=/opt/devkitpro/libounce/switch.specs', '-mcpu=cortex-a78c+crypto', '-mtp=soft', '-fPIE', '-L/opt/devkitpro/portlibs/switch2/lib', '-L/opt/devkitpro/portlibs/switch/lib', '-L/opt/devkitpro/libounce/lib']
cpp_link_args = ['-specs=/opt/devkitpro/libounce/switch.specs', '-mcpu=cortex-a78c+crypto', '-mtp=soft', '-fPIE', '-L/opt/devkitpro/portlibs/switch2/lib', '-L/opt/devkitpro/portlibs/switch/lib', '-L/opt/devkitpro/libounce/lib']

[project options]
sdl_system = 'enabled'
openal_system = 'enabled'
gl_system = 'disabled'
use_miniffi = false
openssl = 'disabled'

[cmake]
CMAKE_SYSTEM_NAME = 'Generic'

[host_machine]
system = 'switch'
cpu_family = 'aarch64'
cpu = 'cortex-a78c'
endian = 'little'
""",
    )


def patch_minus_quick_menu() -> None:
    # 1. Bind Switch Minus (-) button (SDL_CONTROLLER_BUTTON_BACK) to dedicated Input::F8
    patch_file(
        "src/input/keybindings.cpp",
        "// [switch2-minus-quick-menu]",
        [
            (
                "\t{ SDL_CONTROLLER_BUTTON_BACK, Input::A  },  /* - : Select */\n"
                "\t{ SDL_CONTROLLER_BUTTON_BACK, Input::Z  },",
                "\t// [switch2-minus-quick-menu]\n"
                "\t{ SDL_CONTROLLER_BUTTON_BACK, Input::F8 },  /* - : SW2RPGMGL Quick Menu */",
            ),
        ],
    )

    # 2. Add SW2RPGMGL (-) Quick Menu & Performance HUD into preload/switch_controls.rb
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-minus-quick-menu-v1]",
        [
            (
                "\tdef update\n"
                "\t\t__switch_update\n"
                "\t\tSwitchControls.poll_soft_reset\n"
                "\tend",
                "\tdef update\n"
                "\t\t__switch_update\n"
                "\t\tSwitchControls.poll_soft_reset\n"
                "\t\tSwitchControls.poll_quick_menu\n"
                "\t\tSwitchControls.update_fps_hud\n"
                "\tend\n"
                "end\n\n"
                "# [switch2-minus-quick-menu-v1]\n"
                "module SwitchControls\n"
                "\tQUICK_MENU = Input::F8\n"
                "\t@menu_down = false\n"
                "\t@menu_open = false\n"
                "\t@show_hud = false\n"
                "\t@hud_frames = 0\n"
                "\t@hud_last_t = Time.now.to_f\n"
                "\t@hud_fps = 60\n"
                "\t@hud_vp = nil\n"
                "\t@hud_sprite = nil\n"
                "\t@hud_bmp = nil\n\n"
                "\tdef self.raw_down?(sym, fallback_const)\n"
                "\t\tInput.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(sym) : Input.press?(fallback_const)\n"
                "\tend\n\n"
                "\tdef self.raw_trigger?(sym, fallback_const)\n"
                "\t\tInput.respond_to?(:__mkxp_raw_trigger?) ? Input.__mkxp_raw_trigger?(sym) : Input.trigger?(fallback_const)\n"
                "\tend\n\n"
                "\tdef self.raw_repeat?(sym, fallback_const)\n"
                "\t\tInput.respond_to?(:__mkxp_raw_repeat?) ? Input.__mkxp_raw_repeat?(sym) : Input.repeat?(fallback_const)\n"
                "\tend\n\n"
                "\tdef self.raw_update\n"
                "\t\tInput.respond_to?(:__mkxp_raw_update) ? Input.__mkxp_raw_update : Input.update\n"
                "\tend\n\n"
                "\tdef self.update_fps_hud\n"
                "\t\t@hud_frames += 1\n"
                "\t\tnow = Time.now.to_f\n"
                "\t\tdt = now - @hud_last_t\n"
                "\t\tif dt >= 0.5\n"
                "\t\t\t@hud_fps = (@hud_frames / dt).round\n"
                "\t\t\t@hud_frames = 0\n"
                "\t\t\t@hud_last_t = now\n"
                "\t\t\tredraw_hud if @show_hud\n"
                "\t\tend\n"
                "\t\tif !@show_hud && @hud_sprite\n"
                "\t\t\tdispose_hud\n"
                "\t\tend\n"
                "\tend\n\n"
                "\tdef self.dispose_hud\n"
                "\t\t@hud_bmp.dispose if @hud_bmp && !@hud_bmp.disposed?\n"
                "\t\t@hud_sprite.dispose if @hud_sprite && !@hud_sprite.disposed?\n"
                "\t\t@hud_vp.dispose if @hud_vp && !@hud_vp.disposed?\n"
                "\t\t@hud_bmp = nil\n"
                "\t\t@hud_sprite = nil\n"
                "\t\t@hud_vp = nil\n"
                "\tend\n\n"
                "\tdef self.redraw_hud\n"
                "\t\tif !@hud_vp || @hud_vp.disposed?\n"
                "\t\t\t@hud_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)\n"
                "\t\t\t@hud_vp.z = 999_999\n"
                "\t\t\t@hud_sprite = Sprite.new(@hud_vp)\n"
                "\t\t\t@hud_bmp = Bitmap.new(250, 28)\n"
                "\t\t\t@hud_sprite.bitmap = @hud_bmp\n"
                "\t\t\t@hud_sprite.x = 8\n"
                "\t\t\t@hud_sprite.y = 8\n"
                "\t\tend\n"
                "\t\t@hud_bmp.clear\n"
                "\t\t@hud_bmp.fill_rect(0, 0, 250, 28, Color.new(0, 0, 0, 175))\n"
                "\t\t@hud_bmp.font.color = Color.new(240, 181, 255)\n"
                "\t\t@hud_bmp.font.size = 16\n"
                "\t\t@hud_bmp.draw_text(8, 2, 234, 24, \"SW2RPGMGL (VX) | #{@hud_fps} FPS\")\n"
                "\tend\n\n"
                "\tdef self.poll_quick_menu\n"
                "\t\tdown = raw_down?(:F8, QUICK_MENU)\n"
                "\t\tpressed = down && !@menu_down\n"
                "\t\t@menu_down = down\n"
                "\t\treturn unless pressed && !@menu_open && !@prompting\n"
                "\t\t@menu_open = true\n"
                "\t\taction = nil\n"
                "\t\tbegin\n"
                "\t\t\taction = run_quick_menu\n"
                "\t\tensure\n"
                "\t\t\t@menu_open = false\n"
                "\t\t\t@menu_down = raw_down?(:F8, QUICK_MENU)\n"
                "\t\tend\n"
                "\t\tif action == :reset\n"
                "\t\t\tif map_reset_possible?\n"
                "\t\t\t\t$game_temp.to_title = true\n"
                "\t\t\telse\n"
                "\t\t\t\tshow_resetting\n"
                "\t\t\t\traise reset_exception\n"
                "\t\t\tend\n"
                "\t\telsif action == :launcher\n"
                "\t\t\tdispose_hud\n"
                "\t\t\tKernel.exit(0)\n"
                "\t\telsif action == :hbmenu\n"
                "\t\t\tdispose_hud\n"
                "\t\t\tENV[\"SW2RPGMGL_EXIT_HBMENU\"] = \"1\"\n"
                "\t\t\tKernel.exit(0)\n"
                "\t\tend\n"
                "\tend\n\n"
                "\tdef self.run_quick_menu\n"
                "\t\tvp = Viewport.new(0, 0, Graphics.width, Graphics.height)\n"
                "\t\tvp.z = 1_000_000\n"
                "\t\tsprite = Sprite.new(vp)\n"
                "\t\tbmp = Bitmap.new(Graphics.width, Graphics.height)\n"
                "\t\tsprite.bitmap = bmp\n"
                "\t\tsupported_reset = map_reset_possible? || engine_reset_allowed?\n"
                "\t\tslot = 0\n"
                "\t\tprev_minus = true\n"
                "\t\tdraw_menu = lambda do\n"
                "\t\t\titems = [\n"
                "\t\t\t\t[:resume, \"Resume Game\"],\n"
                "\t\t\t\t[:hud, \"Performance HUD: #{@show_hud ? 'ON' : 'OFF'}\"],\n"
                "\t\t\t]\n"
                "\t\t\titems << [:reset, \"Soft Reset (Title Screen)\"] if supported_reset\n"
                "\t\t\titems << [:launcher, \"Return to Game Select\"]\n"
                "\t\t\titems << [:hbmenu, \"Exit to hbmenu (kaiHEN)\"]\n"
                "\t\t\tbmp.clear\n"
                "\t\t\tbmp.fill_rect(0, 0, bmp.width, bmp.height, Color.new(0, 0, 0, 175))\n"
                "\t\t\tw = [bmp.width - 48, 380].min\n"
                "\t\t\trow_h = 34\n"
                "\t\t\th = 84 + items.length * row_h + 24\n"
                "\t\t\tx = (bmp.width - w) / 2\n"
                "\t\t\ty = (bmp.height - h) / 2\n"
                "\t\t\tbmp.fill_rect(x, y, w, h, Color.new(20, 25, 38, 245))\n"
                "\t\t\tbmp.fill_rect(x, y, w, 3, Color.new(176, 108, 255))\n"
                "\t\t\tbmp.fill_rect(x, y + h - 2, w, 2, Color.new(176, 108, 255))\n"
                "\t\t\tbmp.font.color = Color.new(255, 255, 255)\n"
                "\t\t\tbmp.font.size = 22\n"
                "\t\t\tbmp.draw_text(x + 18, y + 12, w - 36, 28, \"SW2RPGMGL (VX Ace)\")\n"
                "\t\t\tbmp.font.color = Color.new(154, 168, 199)\n"
                "\t\t\tbmp.font.size = 14\n"
                "\t\t\tbmp.draw_text(x + 18, y + 42, w - 36, 20, \"A: Confirm   B / Minus: Resume\")\n"
                "\t\t\titems.each_with_index do |pair, idx|\n"
                "\t\t\t\try = y + 72 + idx * row_h\n"
                "\t\t\t\tif idx == slot\n"
                "\t\t\t\t\tbmp.fill_rect(x + 14, ry - 2, w - 28, 28, Color.new(130, 80, 210, 100))\n"
                "\t\t\t\t\tbmp.font.color = Color.new(255, 255, 255)\n"
                "\t\t\t\telse\n"
                "\t\t\t\t\tbmp.font.color = Color.new(199, 209, 232)\n"
                "\t\t\t\tend\n"
                "\t\t\t\tbmp.font.size = 18\n"
                "\t\t\t\tprefix = idx == slot ? \"> \" : \"  \"\n"
                "\t\t\t\tbmp.draw_text(x + 22, ry, w - 44, 24, \"#{prefix}#{pair[1]}\")\n"
                "\t\t\tend\n"
                "\t\t\titems\n"
                "\t\tend\n"
                "\t\titems = draw_menu.call\n"
                "\t\tloop do\n"
                "\t\t\tGraphics.__switch_update\n"
                "\t\t\traw_update\n"
                "\t\t\tm_down = raw_down?(:F8, QUICK_MENU)\n"
                "\t\t\tif (m_down && !prev_minus) || raw_trigger?(:B, Input::B)\n"
                "\t\t\t\treturn :resume\n"
                "\t\t\tend\n"
                "\t\t\tprev_minus = m_down\n"
                "\t\t\tif raw_repeat?(:UP, Input::UP)\n"
                "\t\t\t\tslot = (slot - 1) % items.length\n"
                "\t\t\t\titems = draw_menu.call\n"
                "\t\t\telsif raw_repeat?(:DOWN, Input::DOWN)\n"
                "\t\t\t\tslot = (slot + 1) % items.length\n"
                "\t\t\t\titems = draw_menu.call\n"
                "\t\t\telsif raw_trigger?(:C, Input::C)\n"
                "\t\t\t\tchosen = items[slot][0]\n"
                "\t\t\t\tif chosen == :hud\n"
                "\t\t\t\t\t@show_hud = !@show_hud\n"
                "\t\t\t\t\t@show_hud ? redraw_hud : dispose_hud\n"
                "\t\t\t\t\titems = draw_menu.call\n"
                "\t\t\t\telse\n"
                "\t\t\t\t\treturn chosen\n"
                "\t\t\t\tend\n"
                "\t\t\tend\n"
                "\t\tend\n"
                "\tensure\n"
                "\t\tbmp.dispose if bmp && !bmp.disposed?\n"
                "\t\tsprite.dispose if sprite && !sprite.disposed?\n"
                "\t\tvp.dispose if vp && !vp.disposed?\n"
                "\tend\n"
                "end\n\n"
                "class << Graphics",
            ),
        ],
    )

    p = ROOT / "switch/romfs-root/preload/switch_controls.rb"
    text = p.read_text(encoding="utf-8")
    if "SW2RPGMGL_EXIT_HBMENU" not in text:
        updated = text.replace(
            "\t\telsif action == :launcher\n"
            "\t\t\tdispose_hud\n"
            "\t\t\tKernel.exit(0)\n"
            "\t\tend\n",
            "\t\telsif action == :launcher\n"
            "\t\t\tdispose_hud\n"
            "\t\t\tKernel.exit(0)\n"
            "\t\telsif action == :hbmenu\n"
            "\t\t\tdispose_hud\n"
            "\t\t\tENV[\"SW2RPGMGL_EXIT_HBMENU\"] = \"1\"\n"
            "\t\t\tKernel.exit(0)\n"
            "\t\tend\n",
            1,
        ).replace(
            "\t\t\titems << [:launcher, \"Return to Game Select\"]\n",
            "\t\t\titems << [:launcher, \"Return to Game Select\"]\n"
            "\t\t\titems << [:hbmenu, \"Exit to hbmenu (kaiHEN)\"]\n",
            1,
        )
        if updated != text:
            p.write_text(updated, encoding="utf-8", newline="\n")
            print("[patched] switch/romfs-root/preload/switch_controls.rb (Exit to hbmenu)")

    # Ensure both confirm() and run_quick_menu() use mkxp-z's native __mkxp_raw_* Input methods
    # so games that overwrite Input (e.g. LonaRPG's 1000_Hime_AllKey.rb) never crash the overlay.
    text = p.read_text(encoding="utf-8")
    updated = text
    if "def self.raw_trigger?" not in updated:
        updated = updated.replace(
            "\tdef self.raw_down?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(sym) : Input.press?(fallback_const)\n"
            "\tend\n",
            "\tdef self.raw_down?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(sym) : Input.press?(fallback_const)\n"
            "\tend\n\n"
            "\tdef self.raw_trigger?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_trigger?) ? Input.__mkxp_raw_trigger?(sym) : Input.trigger?(fallback_const)\n"
            "\tend\n\n"
            "\tdef self.raw_repeat?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_repeat?) ? Input.__mkxp_raw_repeat?(sym) : Input.repeat?(fallback_const)\n"
            "\tend\n\n"
            "\tdef self.raw_update\n"
            "\t\tInput.respond_to?(:__mkxp_raw_update) ? Input.__mkxp_raw_update : Input.update\n"
            "\tend\n",
            1,
        )
    updated = (
        updated.replace(
            "\t\t\tGraphics.update\n"
            "\t\t\tInput.update\n"
            "\t\t\tif Input.trigger?(Input::C)\n"
            "\t\t\t\tanswer = true\n"
            "\t\t\telsif Input.trigger?(Input::B) || Input.trigger?(SOFT_RESET)\n"
            "\t\t\t\tanswer = false\n"
            "\t\t\tend",
            "\t\t\tGraphics.__switch_update\n"
            "\t\t\traw_update\n"
            "\t\t\tif raw_trigger?(:C, Input::C)\n"
            "\t\t\t\tanswer = true\n"
            "\t\t\telsif raw_trigger?(:B, Input::B) || raw_trigger?(:F5, SOFT_RESET)\n"
            "\t\t\t\tanswer = false\n"
            "\t\t\tend",
        )
        .replace(
            "\t\t\tGraphics.__switch_update\n"
            "\t\t\tInput.update\n"
            "\t\t\tm_down = raw_down?(:F8, QUICK_MENU)\n"
            "\t\t\tif (m_down && !prev_minus) || Input.trigger?(Input::B)",
            "\t\t\tGraphics.__switch_update\n"
            "\t\t\traw_update\n"
            "\t\t\tm_down = raw_down?(:F8, QUICK_MENU)\n"
            "\t\t\tif (m_down && !prev_minus) || raw_trigger?(:B, Input::B)",
        )
        .replace("\t\t\tif Input.repeat?(Input::UP)", "\t\t\tif raw_repeat?(:UP, Input::UP)")
        .replace("\t\t\telsif Input.repeat?(Input::DOWN)", "\t\t\telsif raw_repeat?(:DOWN, Input::DOWN)")
        .replace("\t\t\telsif Input.trigger?(Input::C)", "\t\t\telsif raw_trigger?(:C, Input::C)")
    )
    if updated != text:
        p.write_text(updated, encoding="utf-8", newline="\n")
        print("[patched] switch/romfs-root/preload/switch_controls.rb (raw Input for menus)")

    # Ensure raw Input button polling works on RGSS1 (XP) and RGSS2 (VX) as well as RGSS3 (VX Ace)!
    # In mkxp-z binding/input-binding.cpp, getButtonArg() only accepts Symbol arguments when rgssVer >= 3;
    # on RGSS1/RGSS2 Input::F8 / Input::F5 / Input::UP / etc. are Fixnum constants, so passing :F8 returned 0!
    # Capture the preload-time Input::* constants (Integer on XP/VX, Symbol on VX Ace) before any game script runs.
    text = p.read_text(encoding="utf-8")
    if "# [switch2-rgss12-raw-buttons-v1]" not in text:
        updated = text
        updated = updated.replace(
            "\tQUICK_MENU = Input::F8\n",
            "\t# [switch2-rgss12-raw-buttons-v1]\n"
            "\tQUICK_MENU = Input::F8\n"
            "\tRAW_KEYS = {\n"
            "\t\tF5: Input::F5,\n"
            "\t\tF8: Input::F8,\n"
            "\t\tUP: Input::UP,\n"
            "\t\tDOWN: Input::DOWN,\n"
            "\t\tC: Input::C,\n"
            "\t\tB: Input::B,\n"
            "\t}\n"
            "\tENGINE_LABEL = Object.const_defined?(:RGSSReset) ? (Input::C.is_a?(Symbol) ? \"VX Ace\" : \"VX\") : \"XP\"\n\n"
            "\tdef self.raw_btn(sym, fallback_const)\n"
            "\t\tRAW_KEYS[sym] || fallback_const\n"
            "\tend\n",
            1,
        )
        updated = updated.replace(
            "\t\tdown = Input.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(:F5) : Input.press?(SOFT_RESET)\n",
            "\t\tdown = raw_down?(:F5, SOFT_RESET)\n",
        )
        updated = updated.replace(
            "\tdef self.raw_down?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(sym) : Input.press?(fallback_const)\n"
            "\tend\n",
            "\tdef self.raw_down?(sym, fallback_const)\n"
            "\t\tbtn = raw_btn(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_press?) ? Input.__mkxp_raw_press?(btn) : Input.press?(btn)\n"
            "\tend\n",
        )
        updated = updated.replace(
            "\tdef self.raw_trigger?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_trigger?) ? Input.__mkxp_raw_trigger?(sym) : Input.trigger?(fallback_const)\n"
            "\tend\n",
            "\tdef self.raw_trigger?(sym, fallback_const)\n"
            "\t\tbtn = raw_btn(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_trigger?) ? Input.__mkxp_raw_trigger?(btn) : Input.trigger?(btn)\n"
            "\tend\n",
        )
        updated = updated.replace(
            "\tdef self.raw_repeat?(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_repeat?) ? Input.__mkxp_raw_repeat?(sym) : Input.repeat?(fallback_const)\n"
            "\tend\n",
            "\tdef self.raw_repeat?(sym, fallback_const)\n"
            "\t\tbtn = raw_btn(sym, fallback_const)\n"
            "\t\tInput.respond_to?(:__mkxp_raw_repeat?) ? Input.__mkxp_raw_repeat?(btn) : Input.repeat?(btn)\n"
            "\tend\n",
        )
        updated = updated.replace(
            '"SW2RPGMGL (VX) | #{@hud_fps} FPS"',
            '"SW2RPGMGL (#{ENGINE_LABEL}) | #{@hud_fps} FPS"',
        ).replace(
            '"SW2RPGMGL (VX Ace)"',
            '"SW2RPGMGL (#{ENGINE_LABEL})"',
        )
        if updated != text:
            p.write_text(updated, encoding="utf-8", newline="\n")
            print("[patched] switch/romfs-root/preload/switch_controls.rb (RGSS1/2/3 raw buttons + engine label)")


def patch_ruby_stdlib_and_discord() -> None:
    # 1. Automatically add game-local Ruby library directories (./stdlib, ./lib, ./gems, ./gems/*/lib)
    #    to Ruby's $LOAD_PATH ($:) so games shipping their own Ruby stdlib/gems (e.g. Pokemon Reborn's
    #    stdlib/timeout.rb and gems/zip.rb) resolve `require` / `gem` out of the box!
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-ruby-local-stdlib-v1]",
        [
            (
                "    RbData rbData;\n"
                "    shState->setBindingData(&rbData);",
                "    // [switch2-ruby-local-stdlib-v1]\n"
                "    {\n"
                "        std::string cwd = mkxp_fs::getCurrentDirectory();\n"
                "        auto pushIfDir = [&](const std::string &dirPath) {\n"
                "            struct stat st{};\n"
                "            if (stat(dirPath.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) {\n"
                "                rb_ary_push(lpaths, rb_utf8_str_new(dirPath.c_str(), dirPath.size()));\n"
                "            }\n"
                "        };\n"
                "        pushIfDir(cwd + \"/stdlib\");\n"
                "        pushIfDir(cwd + \"/lib\");\n"
                "        std::string gemsDir = cwd + \"/gems\";\n"
                "        struct stat gst{};\n"
                "        if (stat(gemsDir.c_str(), &gst) == 0 && S_ISDIR(gst.st_mode)) {\n"
                "            rb_ary_push(lpaths, rb_utf8_str_new(gemsDir.c_str(), gemsDir.size()));\n"
                "            DIR *gd = opendir(gemsDir.c_str());\n"
                "            if (gd) {\n"
                "                while (struct dirent *ent = readdir(gd)) {\n"
                "                    if (!strcmp(ent->d_name, \".\") || !strcmp(ent->d_name, \"..\"))\n"
                "                        continue;\n"
                "                    pushIfDir(gemsDir + \"/\" + ent->d_name + \"/lib\");\n"
                "                }\n"
                "                closedir(gd);\n"
                "            }\n"
                "        }\n"
                "    }\n\n"
                "    RbData rbData;\n"
                "    shState->setBindingData(&rbData);",
            ),
        ],
    )

    # 2. Ensure <dirent.h> and <sys/stat.h> are included in binding/binding-mri.cpp
    bp = ROOT / "binding/binding-mri.cpp"
    btext = bp.read_text(encoding="utf-8")
    if "#include <dirent.h>" not in btext:
        btext = "#include <dirent.h>\n#include <sys/stat.h>\n" + btext
        bp.write_text(btext, encoding="utf-8", newline="\n")
        print("[patched] binding/binding-mri.cpp (include dirent.h/sys/stat.h)")

    # 3. Pre-define safe offline Discord RPC stub + RGSS1 Ruby 1.8 helpers in win32api_stub.rb
    #    so games shipping Windows x86_64 gems/discord.so (e.g. Pokemon Reborn) don't crash on `require 'discord'`.
    stub_p = ROOT / "switch/romfs-root/preload/win32api_stub.rb"
    stext = stub_p.read_text(encoding="utf-8")
    if "# [switch2-discord-and-rgss1-compat-v1]" not in stext:
        addition = (
            "\n# [switch2-discord-and-rgss1-compat-v1]\n"
            "module Discord\n"
            "\tdef self.connected?; false; end\n"
            "\tdef self.connect(*); false; end\n"
            "\tdef self.disconnect(*); nil; end\n"
            "\tdef self.update(*); nil; end\n"
            "\tdef self.update_presence(*); nil; end\n"
            "\tdef self.set_activity(*); nil; end\n"
            "\tdef self.method_missing(*); nil; end\n"
            "\tdef self.respond_to_missing?(*); true; end\n"
            "end\n"
            "$LOADED_FEATURES << 'discord.rb' unless $LOADED_FEATURES.include?('discord.rb')\n"
            "$LOADED_FEATURES << 'discord.so' unless $LOADED_FEATURES.include?('discord.so')\n"
            "unless Hash.method_defined?(:index)\n"
            "\tclass Hash\n"
            "\t\tdef index(*args); key(*args); end\n"
            "\tend\n"
            "end\n"
        )
        stub_p.write_text(stext + addition, encoding="utf-8", newline="\n")
        print("[patched] switch/romfs-root/preload/win32api_stub.rb (Discord stub + RGSS1 Hash#index)")


def patch_legacy_conf_and_autodetect_ini() -> None:
    # 1. Support legacy mkxp.conf (e.g. To the Moon: execName=To the Moon, RTP=lang.dat, fontSub=...)
    #    when mkxp.json is absent.
    # 2. Auto-detect non-"Game" .rgssad/.rgss2a/.rgss3a archives and matching .ini files
    #    (e.g. Pokemon Uranium's Uranium.ini + Uranium.rgssad, To the Moon's To the Moon.rgssad)
    #    when Game.ini or Game.rgss* is absent, deprioritizing Launcher.rgssad when another archive exists.
    cp = ROOT / "src/config.cpp"
    ctext = cp.read_text(encoding="utf-8")
    if "#include <dirent.h>" not in ctext:
        ctext = "#include <dirent.h>\n#include <sys/stat.h>\n#include <algorithm>\n#include <fstream>\n" + ctext
        cp.write_text(ctext, encoding="utf-8", newline="\n")
        print("[patched] src/config.cpp (include dirent.h/sys/stat.h/algorithm/fstream)")

    patch_file(
        "src/config.cpp",
        "// [switch2-legacy-conf-and-autodetect-v1]",
        [
            (
                "    json::value baseConf = readConfFile(CONF_FILE);\n"
                "    copyObject(optsJ, baseConf);",
                "    json::value baseConf = readConfFile(CONF_FILE);\n"
                "    copyObject(optsJ, baseConf);\n"
                "    // [switch2-legacy-conf-and-autodetect-v1]\n"
                "    {\n"
                "        struct stat stJson{}, stConf{};\n"
                "        if (stat(CONF_FILE, &stJson) != 0 && stat(\"mkxp.conf\", &stConf) == 0 && S_ISREG(stConf.st_mode)) {\n"
                "            std::ifstream cf(\"mkxp.conf\");\n"
                "            std::string line;\n"
                "            auto &rootObj = optsJ.as_object();\n"
                "            auto trimStr = [](std::string s) {\n"
                "                while (!s.empty() && (s.back() == '\\r' || s.back() == '\\n' || s.back() == ' ' || s.back() == '\\t')) s.pop_back();\n"
                "                size_t i = 0;\n"
                "                while (i < s.size() && (s[i] == ' ' || s[i] == '\\t')) ++i;\n"
                "                return s.substr(i);\n"
                "            };\n"
                "            while (std::getline(cf, line)) {\n"
                "                line = trimStr(line);\n"
                "                if (line.empty() || line[0] == '#') continue;\n"
                "                size_t eq = line.find('=');\n"
                "                if (eq == std::string::npos) continue;\n"
                "                std::string k = trimStr(line.substr(0, eq));\n"
                "                std::string v = trimStr(line.substr(eq + 1));\n"
                "                if (k.empty()) continue;\n"
                "                if (k == \"RGSSVersion\") k = \"rgssVersion\";\n"
                "                if (k == \"RTP\" || k == \"fontSub\" || k == \"preloadScript\" || k == \"postloadScript\" || k == \"solidFonts\" || k == \"patches\" || k == \"rubyLoadpath\") {\n"
                "                    if (!rootObj[k].is_array()) rootObj[k] = json::array({});\n"
                "                    if (!v.empty()) rootObj[k].as_array().push_back(json::value(v));\n"
                "                } else if (k == \"rgssVersion\" || k == \"defScreenW\" || k == \"defScreenH\" || k == \"fixedFramerate\") {\n"
                "                    try { rootObj[k] = json::value(std::stoi(v)); } catch (...) {}\n"
                "                } else if (v == \"true\" || v == \"false\") {\n"
                "                    rootObj[k] = json::value(v == \"true\");\n"
                "                } else {\n"
                "                    rootObj[k] = json::value(v);\n"
                "                }\n"
                "            }\n"
                "            Debug() << \"[config] Loaded legacy mkxp.conf\";\n"
                "        }\n"
                "    }",
            ),
            (
                "    std::string iniFileName(execName + \".ini\");\n"
                "    SDLRWStream iniFile(iniFileName.c_str(), \"r\");",
                "    // Auto-detect non-Game .rgssad/.rgss2a/.rgss3a and .ini (e.g. Uranium.ini / Uranium.rgssad, To the Moon.rgssad)\n"
                "    {\n"
                "        auto fileExists = [](const std::string &path) -> bool {\n"
                "            struct stat st{};\n"
                "            return stat(path.c_str(), &st) == 0 && S_ISREG(st.st_mode);\n"
                "        };\n"
                "        auto hasLooseScripts = [&]() -> bool {\n"
                "            return fileExists(\"Data/Scripts.rxdata\") || fileExists(\"Data/Scripts.rvdata\") ||\n"
                "                   fileExists(\"Data/Scripts.rvdata2\") || fileExists(\"data/Scripts.rxdata\") ||\n"
                "                   fileExists(\"data/Scripts.rvdata\") || fileExists(\"data/Scripts.rvdata2\");\n"
                "        };\n"
                "        auto hasExecArchive = [&](const std::string &stem) -> bool {\n"
                "            return fileExists(stem + \".rgssad\") || fileExists(stem + \".rgss2a\") || fileExists(stem + \".rgss3a\");\n"
                "        };\n"
                "        bool curIniOk = fileExists(execName + \".ini\");\n"
                "        bool curDataOk = hasLooseScripts() || hasExecArchive(execName);\n"
                "        if (!curIniOk || !curDataOk) {\n"
                "            std::vector<std::string> archStems;\n"
                "            std::vector<std::string> iniStems;\n"
                "            DIR *d = opendir(\".\");\n"
                "            if (d) {\n"
                "                while (struct dirent *e = readdir(d)) {\n"
                "                    std::string name(e->d_name);\n"
                "                    std::string low = name;\n"
                "                    std::transform(low.begin(), low.end(), low.begin(), [](unsigned char c) { return std::tolower(c); });\n"
                "                    if (low.size() > 7 && (low.compare(low.size() - 7, 7, \".rgssad\") == 0 ||\n"
                "                                           low.compare(low.size() - 7, 7, \".rgss2a\") == 0 ||\n"
                "                                           low.compare(low.size() - 7, 7, \".rgss3a\") == 0)) {\n"
                "                        archStems.push_back(name.substr(0, name.size() - 7));\n"
                "                    } else if (low.size() > 4 && low.compare(low.size() - 4, 4, \".ini\") == 0) {\n"
                "                        iniStems.push_back(name.substr(0, name.size() - 4));\n"
                "                    }\n"
                "                }\n"
                "                closedir(d);\n"
                "            }\n"
                "            auto pickBest = [](std::vector<std::string> &v) -> std::string {\n"
                "                if (v.empty()) return \"\";\n"
                "                std::sort(v.begin(), v.end());\n"
                "                for (const auto &s : v) {\n"
                "                    std::string low = s;\n"
                "                    std::transform(low.begin(), low.end(), low.begin(), [](unsigned char c) { return std::tolower(c); });\n"
                "                    if (low != \"launcher\" && low != \"steam_emu\") return s;\n"
                "                }\n"
                "                return v.front();\n"
                "            };\n"
                "            std::string chosen = pickBest(archStems);\n"
                "            if (chosen.empty() && !curIniOk) chosen = pickBest(iniStems);\n"
                "            if (!chosen.empty() && chosen != execName) {\n"
                "                Debug() << \"[config] Auto-detected execName:\" << chosen << \"(was\" << execName << \")\";\n"
                "                execName = chosen;\n"
                "            }\n"
                "        }\n"
                "    }\n"
                "    std::string iniFileName(execName + \".ini\");\n"
                "    SDLRWStream iniFile(iniFileName.c_str(), \"r\");",
            ),
        ],
    )


def patch_rgss_bool_truthiness() -> None:
    # Match Windows RGSS1/2/3 truthiness for boolean setters (e.g. @sprite.visible = @sprite
    # in LonaRPG's 460_KHAS_LightLib.rb:1334): false/nil -> false, any other object -> true.
    patch_file(
        "binding/binding-util.h",
        "// [switch2-rgss-bool-truthiness]",
        [
            (
                "        default:\n"
                "            throw Exception(Exception::TypeError, \"Argument %d: Expected bool\", argPos);",
                "        // [switch2-rgss-bool-truthiness]\n"
                "        default:\n"
                "            (void)argPos;\n"
                "            *out = true;\n"
                "            break;",
            ),
        ],
    )


def patch_saved_bindings_switch_pad() -> None:
    # A game can ship its own keybindings.mkxp1/2/3 from mkxp-z on PC (Pokemon Infinite Fusion: Data/). It
    # replaced all defaults, so the Switch buttons got the PC controller layout and - lost the Quick Menu. Keep
    # its keyboard keys; the Switch buttons always get the Switch layout.
    patch_file(
        "src/input/keybindings.cpp",
        "// [switch2-saved-bindings-switch-pad]",
        [
            ('#include "config.h"\n', '#include "config.h"\n#include "debugwriter.h"\n'),
            (
                "\tif (readBindings(d, conf.customDataPath, conf.rgssVersion))\n"
                "\t\treturn d;\n",
                "\tif (readBindings(d, conf.customDataPath, conf.rgssVersion))\n"
                "\t{\n"
                "#ifdef __SWITCH__\n"
                "\t\t// [switch2-saved-bindings-switch-pad]\n"
                "\t\tBDescVec out;\n"
                "\t\tfor (size_t i = 0; i < d.size(); ++i)\n"
                "\t\t\tif (d[i].src.type == Key)\n"
                "\t\t\t\tout.push_back(d[i]);\n"
                "\t\tBDescVec def = genDefaultBindings(conf);\n"
                "\t\tfor (size_t i = 0; i < def.size(); ++i)\n"
                "\t\t\tif (def[i].src.type == CButton || def[i].src.type == CAxis)\n"
                "\t\t\t\tout.push_back(def[i]);\n"
                "\t\tDebug() << \"[bindings] saved key bindings found; the Switch buttons keep the Switch layout\";\n"
                "\t\treturn out;\n"
                "#else\n"
                "\t\treturn d;\n"
                "#endif\n"
                "\t}\n",
            ),
        ],
    )


def patch_button_map() -> None:
    # Per-game button map from the launcher's game settings: sw2rpgmgl.json "buttons": {"A": "B", "ZL": "None"}.
    # Applied where the pad state comes in, so key bindings, raw pad reads (XInput games) and the Quick Menu all
    # see the same buttons. - is never remapped.
    helpers = (
        "#ifdef __SWITCH__\n"
        "// [switch2-button-map]\n"
        "#include \"util/json5pp.hpp\"\n"
        "#include <cstring>\n"
        "#include <fstream>\n"
        "#include <sstream>\n"
        "namespace {\n"
        "struct Sw2Src { const char *name; bool axis; int idx; };\n"
        "const Sw2Src kSw2Srcs[] = {\n"
        "    {\"A\", false, SDL_CONTROLLER_BUTTON_B}, {\"B\", false, SDL_CONTROLLER_BUTTON_A},\n"
        "    {\"X\", false, SDL_CONTROLLER_BUTTON_Y}, {\"Y\", false, SDL_CONTROLLER_BUTTON_X},\n"
        "    {\"L\", false, SDL_CONTROLLER_BUTTON_LEFTSHOULDER}, {\"R\", false, SDL_CONTROLLER_BUTTON_RIGHTSHOULDER},\n"
        "    {\"ZL\", true, SDL_CONTROLLER_AXIS_TRIGGERLEFT}, {\"ZR\", true, SDL_CONTROLLER_AXIS_TRIGGERRIGHT},\n"
        "    {\"Plus\", false, SDL_CONTROLLER_BUTTON_START},\n"
        "    {\"LStick\", false, SDL_CONTROLLER_BUTTON_LEFTSTICK}, {\"RStick\", false, SDL_CONTROLLER_BUTTON_RIGHTSTICK},\n"
        "};\n"
        "const int kSw2N = sizeof(kSw2Srcs) / sizeof(kSw2Srcs[0]);\n"
        "int g_sw2Map[kSw2N];  // what each button does: index into kSw2Srcs, -1 = nothing\n"
        "bool g_sw2MapActive = false;\n"
        "bool g_sw2PhysB[SDL_CONTROLLER_BUTTON_MAX];\n"
        "int g_sw2PhysA[SDL_CONTROLLER_AXIS_MAX];\n"
        "\n"
        "int sw2Index(const std::string &n) {\n"
        "    for (int i = 0; i < kSw2N; i++)\n"
        "        if (n == kSw2Srcs[i].name) return i;\n"
        "    return -2;\n"
        "}\n"
        "\n"
        "void sw2LoadButtonMap() {\n"
        "    for (int i = 0; i < kSw2N; i++) g_sw2Map[i] = i;\n"
        "    std::string text;\n"
        "    for (const char *name : {\"sw2rpgmgl.json\", \"mv-loader.json\"}) {\n"
        "        std::ifstream in(name, std::ios::binary);\n"
        "        if (!in) continue;\n"
        "        std::stringstream ss;\n"
        "        ss << in.rdbuf();\n"
        "        text = ss.str();\n"
        "        break;\n"
        "    }\n"
        "    if (text.empty()) return;\n"
        "    try {\n"
        "        json5pp::value v = json5pp::parse5(text);\n"
        "        if (!v.is_object()) return;\n"
        "        auto &o = v.as_object();\n"
        "        auto it = o.find(\"buttons\");\n"
        "        if (it == o.end() || !it->second.is_object()) return;\n"
        "        for (auto &kv : it->second.as_object()) {\n"
        "            const int p = sw2Index(kv.first);\n"
        "            if (p < 0 || !kv.second.is_string()) continue;\n"
        "            const std::string t = kv.second.as_string();\n"
        "            const int l = (t == \"None\") ? -1 : sw2Index(t);\n"
        "            if (l == -2) continue;\n"
        "            g_sw2Map[p] = l;\n"
        "            if (l != p) g_sw2MapActive = true;\n"
        "        }\n"
        "    } catch (...) {\n"
        "        Debug() << \"[buttons] could not read sw2rpgmgl.json\";\n"
        "        return;\n"
        "    }\n"
        "    if (g_sw2MapActive) Debug() << \"[buttons] per-game button map active\";\n"
        "}\n"
        "\n"
        "void sw2ApplyButtonMap(bool *outB, int *outA) {\n"
        "    memcpy(outB, g_sw2PhysB, sizeof(g_sw2PhysB));\n"
        "    memcpy(outA, g_sw2PhysA, sizeof(g_sw2PhysA));\n"
        "    if (!g_sw2MapActive) return;\n"
        "    for (int i = 0; i < kSw2N; i++) {\n"
        "        if (kSw2Srcs[i].axis) outA[kSw2Srcs[i].idx] = 0;\n"
        "        else outB[kSw2Srcs[i].idx] = false;\n"
        "    }\n"
        "    for (int p = 0; p < kSw2N; p++) {\n"
        "        const int l = g_sw2Map[p];\n"
        "        if (l < 0) continue;\n"
        "        const Sw2Src &s = kSw2Srcs[p];\n"
        "        const Sw2Src &d = kSw2Srcs[l];\n"
        "        const int val = s.axis ? g_sw2PhysA[s.idx] : (g_sw2PhysB[s.idx] ? 32767 : 0);\n"
        "        if (d.axis) { if (val > outA[d.idx]) outA[d.idx] = val; }\n"
        "        else if (val > 0x4000) outB[d.idx] = true;\n"
        "    }\n"
        "}\n"
        "}  // namespace\n"
        "#endif\n"
    )
    patch_file(
        "src/eventthread.cpp",
        "// [switch2-button-map]",
        [
            ('#include "debugwriter.h"\n', '#include "debugwriter.h"\n' + helpers),
            (
                "    initALCFunctions(rtData.alcDev);\n",
                "    initALCFunctions(rtData.alcDev);\n"
                "#ifdef __SWITCH__\n"
                "    sw2LoadButtonMap();\n"
                "#endif\n",
            ),
            (
                "                controllerState.buttons[event.cbutton.button] = true;\n",
                "#ifdef __SWITCH__\n"
                "                if (event.cbutton.button < SDL_CONTROLLER_BUTTON_MAX) g_sw2PhysB[event.cbutton.button] = true;\n"
                "                sw2ApplyButtonMap(controllerState.buttons, controllerState.axes);\n"
                "#else\n"
                "                controllerState.buttons[event.cbutton.button] = true;\n"
                "#endif\n",
            ),
            (
                "                controllerState.buttons[event.cbutton.button] = false;\n",
                "#ifdef __SWITCH__\n"
                "                if (event.cbutton.button < SDL_CONTROLLER_BUTTON_MAX) g_sw2PhysB[event.cbutton.button] = false;\n"
                "                sw2ApplyButtonMap(controllerState.buttons, controllerState.axes);\n"
                "#else\n"
                "                controllerState.buttons[event.cbutton.button] = false;\n"
                "#endif\n",
            ),
            (
                "                controllerState.axes[event.caxis.axis] = event.caxis.value;\n",
                "#ifdef __SWITCH__\n"
                "                if (event.caxis.axis < SDL_CONTROLLER_AXIS_MAX) g_sw2PhysA[event.caxis.axis] = event.caxis.value;\n"
                "                sw2ApplyButtonMap(controllerState.buttons, controllerState.axes);\n"
                "#else\n"
                "                controllerState.axes[event.caxis.axis] = event.caxis.value;\n"
                "#endif\n",
            ),
            (
                "    memset(&controllerState, 0, sizeof(controllerState));\n",
                "    memset(&controllerState, 0, sizeof(controllerState));\n"
                "#ifdef __SWITCH__\n"
                "    memset(g_sw2PhysB, 0, sizeof(g_sw2PhysB));\n"
                "    memset(g_sw2PhysA, 0, sizeof(g_sw2PhysA));\n"
                "#endif\n",
            ),
        ],
    )


def _tabs(text: str) -> str:
    """Ruby blocks below are written with 4-space indents; the preload files use tabs."""
    out = []
    for line in text.split("\n"):
        n = len(line) - len(line.lstrip(" "))
        out.append("\t" * (n // 4) + line[n - n % 4:] if n else line)
    return "\n".join(out)


def patch_quickmenu_scale_controls() -> None:
    # 1. Button map API for the Quick Menu: what a button does, change it (saved to sw2rpgmgl.json), real state.
    api = (
        "#ifdef __SWITCH__\n"
        "// [switch2-button-map-api] used by the Quick Menu's Controls page (binding/input-binding.cpp)\n"
        "const char *sw2_button_target(const char *name) {\n"
        "    static std::string out;\n"
        "    out.clear();\n"
        "    const int p = sw2Index(name ? name : \"\");\n"
        "    if (p >= 0 && g_sw2Map[p] != p) out = g_sw2Map[p] < 0 ? \"None\" : kSw2Srcs[g_sw2Map[p]].name;\n"
        "    return out.c_str();\n"
        "}\n"
        "\n"
        "bool sw2_phys_button(const char *name) {\n"
        "    const int p = sw2Index(name ? name : \"\");\n"
        "    if (p < 0) return false;\n"
        "    const Sw2Src &s = kSw2Srcs[p];\n"
        "    return s.axis ? g_sw2PhysA[s.idx] > 0x4000 : g_sw2PhysB[s.idx];\n"
        "}\n"
        "\n"
        "bool sw2_set_button_target(const char *name, const char *target) {\n"
        "    const int p = sw2Index(name ? name : \"\");\n"
        "    if (p < 0) return false;\n"
        "    const std::string t = target ? target : \"\";\n"
        "    const int l = t.empty() ? p : (t == \"None\" ? -1 : sw2Index(t));\n"
        "    if (l == -2) return false;\n"
        "    std::string text, source;\n"
        "    for (const char *f : {\"sw2rpgmgl.json\", \"mv-loader.json\"}) {\n"
        "        std::ifstream in(f, std::ios::binary);\n"
        "        if (!in) continue;\n"
        "        std::stringstream ss;\n"
        "        ss << in.rdbuf();\n"
        "        text = ss.str();\n"
        "        source = f;\n"
        "        break;\n"
        "    }\n"
        "    json5pp::value root = json5pp::object({});\n"
        "    if (!text.empty()) {\n"
        "        try {\n"
        "            root = json5pp::parse5(text);\n"
        "        } catch (...) {\n"
        "            Debug() << \"[buttons] sw2rpgmgl.json is not valid JSON; not saved\";\n"
        "            return false;\n"
        "        }\n"
        "        if (!root.is_object()) return false;\n"
        "    }\n"
        "    g_sw2Map[p] = l;\n"
        "    g_sw2MapActive = false;\n"
        "    json5pp::value buttons = json5pp::object({});\n"
        "    for (int i = 0; i < kSw2N; i++) {\n"
        "        if (g_sw2Map[i] == i) continue;\n"
        "        g_sw2MapActive = true;\n"
        "        buttons.as_object()[kSw2Srcs[i].name] =\n"
        "            json5pp::value(std::string(g_sw2Map[i] < 0 ? \"None\" : kSw2Srcs[g_sw2Map[i]].name));\n"
        "    }\n"
        "    auto &o = root.as_object();\n"
        "    if (buttons.as_object().empty()) o.erase(\"buttons\");\n"
        "    else o[\"buttons\"] = buttons;\n"
        "    if (o.empty()) {\n"
        "        remove(\"sw2rpgmgl.json\");\n"
        "    } else {\n"
        "        {\n"
        "            std::ofstream out(\"sw2rpgmgl.json.tmp\", std::ios::binary | std::ios::trunc);\n"
        "            out << root.stringify() << \"\\n\";\n"
        "            if (!out) { Debug() << \"[buttons] could not write sw2rpgmgl.json\"; return false; }\n"
        "        }\n"
        "        remove(\"sw2rpgmgl.json\");\n"
        "        rename(\"sw2rpgmgl.json.tmp\", \"sw2rpgmgl.json\");\n"
        "    }\n"
        "    if (source == \"mv-loader.json\") remove(\"mv-loader.json\");\n"
        "    sw2ApplyButtonMap(EventThread::controllerState.buttons, EventThread::controllerState.axes);\n"
        "    Debug() << \"[buttons] saved:\" << name << \"->\" << (t.empty() ? std::string(\"default\") : t);\n"
        "    return true;\n"
        "}\n"
        "#endif\n"
    )
    patch_file(
        "src/eventthread.cpp",
        "// [switch2-button-map-api]",
        [("}  // namespace\n#endif\n", "}  // namespace\n#endif\n" + api)],
    )
    patch_file(
        "binding/input-binding.cpp",
        "// [switch2-button-map-ruby]",
        [
            (
                "RB_METHOD(inputRawKeyStates) {\n",
                "#ifdef __SWITCH__\n"
                "// [switch2-button-map-ruby] Quick Menu Controls page\n"
                "const char *sw2_button_target(const char *name);\n"
                "bool sw2_set_button_target(const char *name, const char *target);\n"
                "bool sw2_phys_button(const char *name);\n"
                "\n"
                "RB_METHOD(inputSw2ButtonTarget) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    char *name = 0;\n"
                "    rb_get_args(argc, argv, \"z\", &name RB_ARG_END);\n"
                "    return rb_str_new_cstr(sw2_button_target(name));\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2SetButton) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    char *name = 0, *target = 0;\n"
                "    rb_get_args(argc, argv, \"zz\", &name, &target RB_ARG_END);\n"
                "    return rb_bool_new(sw2_set_button_target(name, target));\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2PhysPress) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    char *name = 0;\n"
                "    rb_get_args(argc, argv, \"z\", &name RB_ARG_END);\n"
                "    return rb_bool_new(sw2_phys_button(name));\n"
                "}\n"
                "#endif\n"
                "\n"
                "RB_METHOD(inputRawKeyStates) {\n",
            ),
            (
                '    _rb_define_module_function(module, "raw_key_states", inputRawKeyStates);\n',
                '    _rb_define_module_function(module, "raw_key_states", inputRawKeyStates);\n'
                "#ifdef __SWITCH__\n"
                '    _rb_define_module_function(module, "sw2_button_target", inputSw2ButtonTarget);\n'
                '    _rb_define_module_function(module, "sw2_set_button", inputSw2SetButton);\n'
                '    _rb_define_module_function(module, "sw2_phys_press?", inputSw2PhysPress);\n'
                "#endif\n",
            ),
        ],
    )

    # 2. Ruby: the same size in every game (layout in 720p units scaled to the game's height) and a Controls page
    old_hint = _tabs("""    def self.draw_hold_hint(progress)
        if !@hold_vp || @hold_vp.disposed?
            @hold_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
            @hold_vp.z = 999_999
            @hold_sprite = Sprite.new(@hold_vp)
            @hold_bmp = Bitmap.new(240, 40)
            @hold_sprite.bitmap = @hold_bmp
            @hold_sprite.x = (Graphics.width - 240) / 2
            @hold_sprite.y = Graphics.height - 64
        end
        p = [[progress.to_f, 0.0].max, 1.0].min
        @hold_bmp.clear
        @hold_bmp.fill_rect(0, 0, 240, 40, Color.new(0, 0, 0, 185))
        @hold_bmp.font.size = 16
        @hold_bmp.font.color = Color.new(240, 240, 240)
        @hold_bmp.draw_text(0, 2, 240, 20, "Hold (-) for Quick Menu", 1)
        @hold_bmp.fill_rect(12, 26, 216, 8, Color.new(70, 70, 70, 255))
        @hold_bmp.fill_rect(12, 26, (216 * p).round, 8, Color.new(240, 181, 255, 255))
    end
""")
    new_hint = _tabs("""    # [switch2-quickmenu-scale-controls]
    # Quick Menu sizes are in 1280x720 units, scaled to the game's height: the same size on screen in every game.
    def self.ui_scale
        Graphics.height / 720.0
    end

    def self.ui_px(v)
        (v * ui_scale).round
    end

    def self.ui_font(v)
        [(v * ui_scale).round, 9].max
    end

    def self.draw_hold_hint(progress)
        bw = ui_px(300)
        bh = ui_px(46)
        if !@hold_vp || @hold_vp.disposed?
            @hold_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
            @hold_vp.z = 999_999
            @hold_sprite = Sprite.new(@hold_vp)
            @hold_bmp = Bitmap.new(bw, bh)
            @hold_sprite.bitmap = @hold_bmp
            @hold_sprite.x = (Graphics.width - bw) / 2
            @hold_sprite.y = Graphics.height - bh - ui_px(28)
        end
        p = [[progress.to_f, 0.0].max, 1.0].min
        @hold_bmp.clear
        @hold_bmp.fill_rect(0, 0, bw, bh, Color.new(0, 0, 0, 185))
        @hold_bmp.font.size = ui_font(18)
        @hold_bmp.font.color = Color.new(240, 240, 240)
        @hold_bmp.draw_text(0, ui_px(2), bw, ui_px(26), "Hold (-) for Quick Menu", 1)
        bx = ui_px(14)
        by = ui_px(31)
        bar_h = [ui_px(8), 3].max
        @hold_bmp.fill_rect(bx, by, bw - bx * 2, bar_h, Color.new(70, 70, 70, 255))
        @hold_bmp.fill_rect(bx, by, ((bw - bx * 2) * p).round, bar_h, Color.new(240, 181, 255, 255))
    end

    def self.draw_menu_panel(bmp, title, hint, rows, sel)
        bmp.clear
        bmp.fill_rect(0, 0, bmp.width, bmp.height, Color.new(0, 0, 0, 175))
        row_h = rows.length > 10 ? ui_px(32) : ui_px(42)
        w = [bmp.width - 16, ui_px(580)].min
        h = ui_px(112) + rows.length * row_h + ui_px(16)
        x = (bmp.width - w) / 2
        y = [(bmp.height - h) / 2, 4].max
        bmp.fill_rect(x, y, w, h, Color.new(20, 25, 38, 245))
        bmp.fill_rect(x, y, w, [ui_px(3), 2].max, Color.new(176, 108, 255))
        bmp.fill_rect(x, y + h - 2, w, 2, Color.new(176, 108, 255))
        bmp.font.color = Color.new(255, 255, 255)
        bmp.font.size = ui_font(23)
        bmp.draw_text(x + ui_px(28), y + ui_px(14), w - ui_px(56), ui_px(34), title)
        bmp.font.color = Color.new(154, 168, 199)
        bmp.font.size = ui_font(13)
        bmp.draw_text(x + ui_px(28), y + ui_px(52), w - ui_px(56), ui_px(22), hint)
        rows.each_with_index do |label, idx|
            ry = y + ui_px(93) + idx * row_h
            rh = row_h - ui_px(7)
            if idx == sel
                bmp.fill_rect(x + ui_px(20), ry, w - ui_px(40), rh, Color.new(130, 80, 210, 100))
                bmp.font.color = Color.new(255, 255, 255)
            else
                bmp.font.color = Color.new(199, 209, 232)
            end
            bmp.font.size = ui_font(18)
            bmp.draw_text(x + ui_px(32), ry, w - ui_px(64), rh, "#{idx == sel ? '> ' : '  '}#{label}")
        end
    end

    # Controls page: what each Switch button does in this game (saved in sw2rpgmgl.json by the engine)
    CONTROL_BUTTONS = [["A", "A"], ["B", "B"], ["X", "X"], ["Y", "Y"], ["L", "L"], ["R", "R"], ["ZL", "ZL"],
                       ["ZR", "ZR"], ["Plus", "+"], ["LStick", "L3"], ["RStick", "R3"]]

    def self.controls_available?
        Input.respond_to?(:sw2_button_target)
    end

    # A press of a real button (the menu works whatever the game's button map is)
    def self.phys_trigger?(name)
        @phys_prev ||= {}
        now = Input.sw2_phys_press?(name)
        was = @phys_prev[name]
        @phys_prev[name] = now
        now && !was
    end

    def self.menu_a?
        controls_available? ? phys_trigger?("A") : raw_trigger?(:C, Input::C)
    end

    def self.menu_b?
        controls_available? ? phys_trigger?("B") : raw_trigger?(:B, Input::B)
    end

    def self.prime_menu_buttons
        return unless controls_available?
        %w[A B X].each { |b| phys_trigger?(b) }
    end

    def self.control_value(name)
        t = Input.sw2_button_target(name)
        return "Default" if t.nil? || t.empty?
        return "Nothing" if t == "None"
        (CONTROL_BUTTONS.find { |n, _| n == t } || [t, t])[1]
    end

    def self.change_control(name, dir)
        opts = CONTROL_BUTTONS.map { |n, _| n } + ["None"]
        t = Input.sw2_button_target(name)
        cur = (t.nil? || t.empty?) ? name : t
        nxt = opts[((opts.index(cur) || 0) + dir) % opts.length]
        Input.sw2_set_button(name, nxt == name ? "" : nxt)
    end

    def self.run_controls_page(bmp)
        sel = 0
        n = CONTROL_BUTTONS.length + 2
        draw = lambda do
            rows = []
            CONTROL_BUTTONS.each_with_index do |(name, label), i|
                v = control_value(name)
                rows << "#{label}:   #{i == sel ? "<  #{v}  >" : v}"
            end
            rows << "Reset Controls to Default"
            rows << "Back"
            draw_menu_panel(bmp, "Controls", "(-) always opens this menu.   X: Default   B: Back", rows, sel)
        end
        draw.call
        prime_menu_buttons
        loop do
            Graphics.__switch_update
            raw_update
            a = phys_trigger?("A")
            b = phys_trigger?("B")
            x = phys_trigger?("X")
            return if b
            name = sel < CONTROL_BUTTONS.length ? CONTROL_BUTTONS[sel][0] : nil
            if raw_repeat?(:UP, Input::UP)
                sel = (sel - 1) % n
            elsif raw_repeat?(:DOWN, Input::DOWN)
                sel = (sel + 1) % n
            elsif name && raw_repeat?(:LEFT, Input::LEFT)
                change_control(name, -1)
            elsif name && raw_repeat?(:RIGHT, Input::RIGHT)
                change_control(name, 1)
            elsif name && x
                Input.sw2_set_button(name, "")
            elsif a
                return if sel == n - 1
                if sel == n - 2
                    CONTROL_BUTTONS.each { |nm, _| Input.sw2_set_button(nm, "") }
                else
                    change_control(name, 1)
                end
            else
                next
            end
            draw.call
        end
    end
""")
    old_lambda = _tabs("""        draw_menu = lambda do
            items = [
                [:resume, "Resume Game"],
                [:hud, "Performance HUD: #{@show_hud ? 'ON' : 'OFF'}"],
            ]
            items << [:reset, "Soft Reset (Title Screen)"] if supported_reset
            items << [:keyboard, "Open Keyboard"] if SwitchControls.text_input_active? # [switch2-quickmenu-keyboard]
            items << [:launcher, "Return to Game Select"]
            items << [:hbmenu, "Exit to hbmenu (kaiHEN)"]
            bmp.clear
            bmp.fill_rect(0, 0, bmp.width, bmp.height, Color.new(0, 0, 0, 175))
            w = [bmp.width - 48, 380].min
            row_h = 34
            h = 84 + items.length * row_h + 24
            x = (bmp.width - w) / 2
            y = (bmp.height - h) / 2
            bmp.fill_rect(x, y, w, h, Color.new(20, 25, 38, 245))
            bmp.fill_rect(x, y, w, 3, Color.new(176, 108, 255))
            bmp.fill_rect(x, y + h - 2, w, 2, Color.new(176, 108, 255))
            bmp.font.color = Color.new(255, 255, 255)
            bmp.font.size = 22
            bmp.draw_text(x + 18, y + 12, w - 36, 28, "SW2RPGMGL (#{ENGINE_LABEL})")
            bmp.font.color = Color.new(154, 168, 199)
            bmp.font.size = 14
            bmp.draw_text(x + 18, y + 42, w - 36, 20, "A: Confirm   B / Minus: Resume")
            items.each_with_index do |pair, idx|
                ry = y + 72 + idx * row_h
                if idx == slot
                    bmp.fill_rect(x + 14, ry - 2, w - 28, 28, Color.new(130, 80, 210, 100))
                    bmp.font.color = Color.new(255, 255, 255)
                else
                    bmp.font.color = Color.new(199, 209, 232)
                end
                bmp.font.size = 18
                prefix = idx == slot ? "> " : "  "
                bmp.draw_text(x + 22, ry, w - 44, 24, "#{prefix}#{pair[1]}")
            end
            items
        end
        items = draw_menu.call
        loop do
            Graphics.__switch_update
            raw_update
            m_down = raw_down?(:F8, QUICK_MENU)
            if (m_down && !prev_minus) || raw_trigger?(:B, Input::B)
                return :resume
            end
            prev_minus = m_down
            if raw_repeat?(:UP, Input::UP)
                slot = (slot - 1) % items.length
                items = draw_menu.call
            elsif raw_repeat?(:DOWN, Input::DOWN)
                slot = (slot + 1) % items.length
                items = draw_menu.call
            elsif raw_trigger?(:C, Input::C)
                chosen = items[slot][0]
                if chosen == :hud
""")
    new_lambda = _tabs("""        draw_menu = lambda do
            items = [
                [:resume, "Resume Game"],
                [:hud, "Performance HUD: #{@show_hud ? 'ON' : 'OFF'}"],
            ]
            items << [:controls, "Controls..."] if SwitchControls.controls_available?
            items << [:reset, "Soft Reset (Title Screen)"] if supported_reset
            items << [:keyboard, "Open Keyboard"] if SwitchControls.text_input_active? # [switch2-quickmenu-keyboard]
            items << [:launcher, "Return to Game Select"]
            items << [:hbmenu, "Exit to hbmenu (kaiHEN)"]
            SwitchControls.draw_menu_panel(bmp, "SW2RPGMGL (#{ENGINE_LABEL})", "A: Confirm   B / Minus: Resume",
                                           items.map { |it| it[1] }, slot)
            items
        end
        items = draw_menu.call
        prime_menu_buttons
        loop do
            Graphics.__switch_update
            raw_update
            m_down = raw_down?(:F8, QUICK_MENU)
            a_pressed = menu_a?
            b_pressed = menu_b?
            if (m_down && !prev_minus) || b_pressed
                return :resume
            end
            prev_minus = m_down
            if raw_repeat?(:UP, Input::UP)
                slot = (slot - 1) % items.length
                items = draw_menu.call
            elsif raw_repeat?(:DOWN, Input::DOWN)
                slot = (slot + 1) % items.length
                items = draw_menu.call
            elsif a_pressed
                chosen = items[slot][0]
                if chosen == :controls
                    run_controls_page(bmp)
                    prime_menu_buttons
                    items = draw_menu.call
                elsif chosen == :hud
""")
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-scale-controls]",
        [(old_hint, new_hint), (old_lambda, new_lambda)],
    )


def patch_quickmenu_screen_overlay() -> None:
    # The Quick Menu and the hold hint are drawn into a window-sized Bitmap that the engine draws over the final,
    # scaled picture: text at screen resolution instead of the game's (sharp in 640x480 games).
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-screen-overlay]",
        [
            (
                "#include <climits>\n",
                "#include <climits>\n"
                "\n"
                "#ifdef __SWITCH__\n"
                "// [switch2-screen-overlay] a Bitmap drawn over the whole window at window resolution (Quick Menu)\n"
                "Bitmap *sw2ScreenOverlay = nullptr;\n"
                "Vec2i sw2WindowSize(0, 0);\n"
                "\n"
                "static void sw2DrawScreenOverlay(const Vec2i &winSize) {\n"
                "    sw2WindowSize = winSize;\n"
                "    Bitmap *b = sw2ScreenOverlay;\n"
                "    if (!b || b->isDisposed()) return;\n"
                "    TEXFBO &t = b->getGLTypes();\n"
                "    glState.viewport.pushSet(IntRect(0, 0, winSize.x, winSize.y));\n"
                "    glState.scissorTest.pushSet(false);\n"
                "    glState.blend.pushSet(true);\n"
                "    glState.blendMode.pushSet(BlendNormal);\n"
                "    SimpleShader &shader = shState->shaders().simple;\n"
                "    shader.bind();\n"
                "    shader.applyViewportProj();\n"
                "    shader.setTranslation(Vec2i());\n"
                "    shader.setTexSize(Vec2i(t.width, t.height));\n"
                "    TEX::bind(t.tex);\n"
                "    TEX::setSmooth(true);\n"
                "    Quad &quad = shState->gpQuad();\n"
                "    quad.setTexPosRect(IntRect(0, 0, t.width, t.height), IntRect(0, winSize.y, winSize.x, -winSize.y));\n"
                "    quad.draw();\n"
                "    TEX::setSmooth(false);\n"
                "    glState.blendMode.pop();\n"
                "    glState.blend.pop();\n"
                "    glState.scissorTest.pop();\n"
                "    glState.viewport.pop();\n"
                "}\n"
                "#endif\n",
            ),
            (
                "            metaBlitBufferFlippedScaled(args...);\n"
                "            SDL_GL_SwapWindow(threadData->window);\n",
                "            metaBlitBufferFlippedScaled(args...);\n"
                "#ifdef __SWITCH__\n"
                "            sw2DrawScreenOverlay(screenSize);\n"
                "#endif\n"
                "            SDL_GL_SwapWindow(threadData->window);\n",
            ),
        ],
    )
    patch_file(
        "binding/graphics-binding.cpp",
        "// [switch2-screen-overlay-ruby]",
        [
            (
                "void graphicsBindingInit()\n{\n",
                "#ifdef __SWITCH__\n"
                "// [switch2-screen-overlay-ruby] Graphics.sw2_overlay = bitmap / nil, Graphics.sw2_screen_size\n"
                "#include \"bitmap.h\"\n"
                "#include \"etc-internal.h\"\n"
                "extern Bitmap *sw2ScreenOverlay;\n"
                "extern Vec2i sw2WindowSize;\n"
                "static VALUE sw2OverlayObj = Qnil;\n"
                "\n"
                "RB_METHOD(graphicsSw2SetOverlay) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    VALUE obj = Qnil;\n"
                "    rb_get_args(argc, argv, \"o\", &obj RB_ARG_END);\n"
                "    if (NIL_P(obj)) {\n"
                "        sw2ScreenOverlay = nullptr;\n"
                "        sw2OverlayObj = Qnil;\n"
                "        return Qnil;\n"
                "    }\n"
                "    Bitmap *b = getPrivateDataCheck<Bitmap>(obj, BitmapType);\n"
                "    sw2OverlayObj = obj;  // keeps the Bitmap alive while it is shown\n"
                "    sw2ScreenOverlay = b;\n"
                "    return obj;\n"
                "}\n"
                "\n"
                "RB_METHOD(graphicsSw2ScreenSize) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    const int w = sw2WindowSize.x > 0 ? sw2WindowSize.x : 1280;\n"
                "    const int h = sw2WindowSize.y > 0 ? sw2WindowSize.y : 720;\n"
                "    return rb_ary_new3(2, INT2NUM(w), INT2NUM(h));\n"
                "}\n"
                "#endif\n"
                "\n"
                "void graphicsBindingInit()\n{\n",
            ),
            (
                '    _rb_define_module_function(module, "width", graphicsWidth);\n',
                '    _rb_define_module_function(module, "width", graphicsWidth);\n'
                "#ifdef __SWITCH__\n"
                "    rb_gc_register_address(&sw2OverlayObj);\n"
                '    _rb_define_module_function(module, "sw2_overlay=", graphicsSw2SetOverlay);\n'
                '    _rb_define_module_function(module, "sw2_screen_size", graphicsSw2ScreenSize);\n'
                "#endif\n",
            ),
        ],
    )

    # Ruby: menu and hold hint into the window-sized overlay (falls back to the game-sized one without it)
    old_scale = _tabs("""    def self.ui_scale
        Graphics.height / 720.0
    end
""")
    new_scale = _tabs("""    # [switch2-quickmenu-screen-overlay]
    def self.ui_scale
        @ui_s || Graphics.height / 720.0
    end

    def self.screen_overlay?
        Graphics.respond_to?(:sw2_overlay=)
    end
""")
    old_hint = _tabs("""    def self.draw_hold_hint(progress)
        bw = ui_px(300)
        bh = ui_px(46)
        if !@hold_vp || @hold_vp.disposed?
            @hold_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
            @hold_vp.z = 999_999
            @hold_sprite = Sprite.new(@hold_vp)
            @hold_bmp = Bitmap.new(bw, bh)
            @hold_sprite.bitmap = @hold_bmp
            @hold_sprite.x = (Graphics.width - bw) / 2
            @hold_sprite.y = Graphics.height - bh - ui_px(28)
        end
        p = [[progress.to_f, 0.0].max, 1.0].min
        @hold_bmp.clear
        @hold_bmp.fill_rect(0, 0, bw, bh, Color.new(0, 0, 0, 185))
        @hold_bmp.font.size = ui_font(18)
        @hold_bmp.font.color = Color.new(240, 240, 240)
        @hold_bmp.draw_text(0, ui_px(2), bw, ui_px(26), "Hold (-) for Quick Menu", 1)
        bx = ui_px(14)
        by = ui_px(31)
        bar_h = [ui_px(8), 3].max
        @hold_bmp.fill_rect(bx, by, bw - bx * 2, bar_h, Color.new(70, 70, 70, 255))
        @hold_bmp.fill_rect(bx, by, ((bw - bx * 2) * p).round, bar_h, Color.new(240, 181, 255, 255))
    end
""")
    new_hint = _tabs("""    def self.draw_hold_hint(progress)
        if screen_overlay?
            # window-sized overlay, the box at the bottom
            if !@hold_bmp || @hold_bmp.disposed?
                sw, sh = Graphics.sw2_screen_size
                @hold_bmp = Bitmap.new(sw, sh)
                Graphics.sw2_overlay = @hold_bmp
            end
            @ui_s = @hold_bmp.height / 720.0
            bw = ui_px(300)
            bh = ui_px(46)
            ox = (@hold_bmp.width - bw) / 2
            oy = @hold_bmp.height - bh - ui_px(28)
        else
            bw = ui_px(300)
            bh = ui_px(46)
            if !@hold_vp || @hold_vp.disposed?
                @hold_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
                @hold_vp.z = 999_999
                @hold_sprite = Sprite.new(@hold_vp)
                @hold_bmp = Bitmap.new(bw, bh)
                @hold_sprite.bitmap = @hold_bmp
                @hold_sprite.x = (Graphics.width - bw) / 2
                @hold_sprite.y = Graphics.height - bh - ui_px(28)
            end
            ox = 0
            oy = 0
        end
        p = [[progress.to_f, 0.0].max, 1.0].min
        @hold_bmp.clear
        @hold_bmp.fill_rect(ox, oy, bw, bh, Color.new(0, 0, 0, 185))
        @hold_bmp.font.size = ui_font(18)
        @hold_bmp.font.color = Color.new(240, 240, 240)
        @hold_bmp.draw_text(ox, oy + ui_px(2), bw, ui_px(26), "Hold (-) for Quick Menu", 1)
        bx = ui_px(14)
        by = ui_px(31)
        bar_h = [ui_px(8), 3].max
        @hold_bmp.fill_rect(ox + bx, oy + by, bw - bx * 2, bar_h, Color.new(70, 70, 70, 255))
        @hold_bmp.fill_rect(ox + bx, oy + by, ((bw - bx * 2) * p).round, bar_h, Color.new(240, 181, 255, 255))
        @ui_s = nil
    end
""")
    old_hide = _tabs("""    def self.hide_hold_hint
        @hold_bmp.dispose if @hold_bmp && !@hold_bmp.disposed?
""")
    new_hide = _tabs("""    def self.hide_hold_hint
        Graphics.sw2_overlay = nil if screen_overlay? && @hold_bmp && !@hold_vp
        @hold_bmp.dispose if @hold_bmp && !@hold_bmp.disposed?
""")
    old_panel = _tabs("""    def self.draw_menu_panel(bmp, title, hint, rows, sel)
        bmp.clear
""")
    new_panel = _tabs("""    def self.draw_menu_panel(bmp, title, hint, rows, sel)
        @ui_s = bmp.height / 720.0
        draw_menu_panel_scaled(bmp, title, hint, rows, sel)
    ensure
        @ui_s = nil
    end

    def self.draw_menu_panel_scaled(bmp, title, hint, rows, sel)
        bmp.clear
""")
    old_open = _tabs("""    def self.run_quick_menu
        vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
        vp.z = 1_000_000
        sprite = Sprite.new(vp)
        bmp = Bitmap.new(Graphics.width, Graphics.height)
        sprite.bitmap = bmp
""")
    new_open = _tabs("""    def self.run_quick_menu
        if screen_overlay?
            sw, sh = Graphics.sw2_screen_size
            bmp = Bitmap.new(sw, sh)
            Graphics.sw2_overlay = bmp
        else
            vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
            vp.z = 1_000_000
            sprite = Sprite.new(vp)
            bmp = Bitmap.new(Graphics.width, Graphics.height)
            sprite.bitmap = bmp
        end
""")
    old_close = _tabs("""    ensure
        bmp.dispose if bmp && !bmp.disposed?
        sprite.dispose if sprite && !sprite.disposed?
        vp.dispose if vp && !vp.disposed?
    end
end
""")
    new_close = _tabs("""    ensure
        Graphics.sw2_overlay = nil if screen_overlay?
        bmp.dispose if bmp && !bmp.disposed?
        sprite.dispose if sprite && !sprite.disposed?
        vp.dispose if vp && !vp.disposed?
    end
end
""")
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-screen-overlay]",
        [(old_scale, new_scale), (old_hint, new_hint), (old_hide, new_hide), (old_panel, new_panel),
         (old_open, new_open), (old_close, new_close)],
    )


def patch_between(rel: str, marker: str, start: str, end: str, new: str) -> None:
    """Replaces the text from `start` up to and including `end` (both must be there)."""
    p = ROOT / rel
    text = p.read_text(encoding="utf-8").replace("\r\n", "\n")
    if marker in text:
        print(f"[ok] {rel} already patched ({marker})")
        return
    i = text.find(start)
    if i < 0:
        raise RuntimeError(f"Pattern not found in {rel}:\n{start[:200]}")
    j = text.find(end, i)
    if j < 0:
        raise RuntimeError(f"Pattern not found in {rel}:\n{end[:200]}")
    text = text[:i] + new + text[j + len(end):]
    p.write_text(text, encoding="utf-8", newline="\n")
    print(f"[patched] {rel} ({marker})")


def patch_quickmenu_look() -> None:
    # The engine sets the GL blend mode directly for its screen effects (flash, tone), behind glState's back:
    # pushSet() then skipped the change and the overlay was added onto the game. Apply it for real.
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-screen-overlay-blendfix]",
        [
            (
                "    glState.blend.pushSet(true);\n"
                "    glState.blendMode.pushSet(BlendNormal);\n",
                "    // [switch2-screen-overlay-blendfix] the screen effects set blending directly: apply it for real\n"
                "    glState.blend.pushSet(true);\n"
                "    glState.blend.refresh();\n"
                "    glState.blendMode.pushSet(BlendNormal);\n"
                "    glState.blendMode.refresh();\n",
            ),
            (
                "    glState.blendMode.pop();\n"
                "    glState.blend.pop();\n"
                "    glState.scissorTest.pop();\n",
                "    glState.blendMode.pop();\n"
                "    glState.blendMode.refresh();\n"
                "    glState.blend.pop();\n"
                "    glState.blend.refresh();\n"
                "    glState.scissorTest.pop();\n",
            ),
        ],
    )
    # The panel as in the MV / MZ / WOLF menus: border all around, the game's name, same rows and spacing.
    new_panel = _tabs("""    # [switch2-quickmenu-look]
    def self.draw_menu_panel(bmp, title, hint, rows, sel, footer = nil)
        @ui_s = bmp.height / 720.0
        draw_menu_panel_scaled(bmp, title, hint, rows, sel, footer)
    ensure
        @ui_s = nil
    end

    def self.menu_title
        t = (System.game_title rescue nil).to_s.strip
        t = "SW2RPGMGL" if t.empty?
        t = t[0, 34] + "..." if t.length > 37
        "#{t} \u2014 Switch 2 (#{ENGINE_LABEL})"
    end

    def self.draw_menu_panel_scaled(bmp, title, hint, rows, sel, footer)
        accent = Color.new(176, 108, 255)
        bmp.clear
        bmp.fill_rect(0, 0, bmp.width, bmp.height, Color.new(0, 0, 0, 184))
        row_h = rows.length > 10 ? ui_px(32) : ui_px(42)
        w = [bmp.width - 16, ui_px(580)].min
        h = ui_px(112) + rows.length * row_h + (footer ? ui_px(46) : ui_px(16))
        x = (bmp.width - w) / 2
        y = [(bmp.height - h) / 2, 4].max
        b = [ui_px(3), 2].max
        bmp.fill_rect(x, y, w, h, accent)
        bmp.fill_rect(x + b, y + b, w - b * 2, h - b * 2, Color.new(20, 25, 38, 255))
        bmp.font.color = Color.new(255, 255, 255)
        bmp.font.size = ui_font(23)
        bmp.draw_text(x + ui_px(28), y + ui_px(16), w - ui_px(56), ui_px(32), title)
        bmp.font.color = Color.new(154, 168, 199)
        bmp.font.size = ui_font(13)
        bmp.draw_text(x + ui_px(28), y + ui_px(52), w - ui_px(56), ui_px(22), hint)
        rows.each_with_index do |label, idx|
            ry = y + ui_px(93) + idx * row_h
            rh = row_h - ui_px(7)
            if idx == sel
                bmp.fill_rect(x + ui_px(20), ry, w - ui_px(40), rh, Color.new(76, 60, 120, 255))
                bmp.font.color = Color.new(255, 255, 255)
                bmp.font.size = ui_font(19)
            else
                bmp.font.color = Color.new(199, 209, 232)
                bmp.font.size = ui_font(18)
            end
            bmp.draw_text(x + ui_px(32), ry, w - ui_px(64), rh, "#{idx == sel ? '> ' : '  '}#{label}")
        end
        if footer
            bmp.font.color = Color.new(127, 140, 168)
            bmp.font.size = ui_font(13)
            bmp.draw_text(x + ui_px(28), y + h - ui_px(38), w - ui_px(56), ui_px(22), footer)
        end
    end
""")
    patch_between(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-look]",
        "\tdef self.draw_menu_panel(bmp, title, hint, rows, sel)\n",
        "#{idx == sel ? '> ' : '  '}#{label}\")\n\t\tend\n\tend\n",
        new_panel,
    )
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-title]",
        [
            (
                '\t\t\tSwitchControls.draw_menu_panel(bmp, "SW2RPGMGL (#{ENGINE_LABEL})", "A: Confirm   B / Minus: Resume",\n',
                "\t\t\t# [switch2-quickmenu-title]\n"
                '\t\t\tSwitchControls.draw_menu_panel(bmp, SwitchControls.menu_title, "A: Confirm  \u2022  B / Minus: Resume",\n',
            ),
            (
                '\t\t\titems << [:hbmenu, "Exit to hbmenu (kaiHEN)"]\n',
                '\t\t\titems << [:hbmenu, "Exit to hbmenu (kaiHEN)"]\n',
            ),
        ],
    )


def patch_quickmenu_order() -> None:
    # Same order in every engine's Quick Menu: Resume, display settings, Controls, Performance HUD, Keyboard,
    # Soft Reset, Return to Game Select, Exit.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-quickmenu-order]",
        [
            (
                "\t\t\titems = [\n"
                "\t\t\t\t[:resume, \"Resume Game\"],\n"
                "\t\t\t\t[:hud, \"Performance HUD: #{@show_hud ? 'ON' : 'OFF'}\"],\n"
                "\t\t\t]\n"
                "\t\t\titems << [:controls, \"Controls...\"] if SwitchControls.controls_available?\n"
                "\t\t\titems << [:reset, \"Soft Reset (Title Screen)\"] if supported_reset\n"
                "\t\t\titems << [:keyboard, \"Open Keyboard\"] if SwitchControls.text_input_active? # [switch2-quickmenu-keyboard]\n",
                "\t\t\t# [switch2-quickmenu-order]\n"
                "\t\t\titems = [[:resume, \"Resume Game\"]]\n"
                "\t\t\titems << [:controls, \"Controls...\"] if SwitchControls.controls_available?\n"
                "\t\t\titems << [:hud, \"Performance HUD: #{@show_hud ? 'ON' : 'OFF'}\"]\n"
                "\t\t\titems << [:keyboard, \"Open Keyboard\"] if SwitchControls.text_input_active? # [switch2-quickmenu-keyboard]\n"
                "\t\t\titems << [:reset, \"Soft Reset (Title Screen)\"] if supported_reset\n",
            ),
        ],
    )


def patch_ui_font_and_hud() -> None:
    # 1. Font family "SW2RPGMGL UI" = the Switch system font, so the Quick Menu looks the same in every game.
    patch_file(
        "switch/switch_pickerui.cpp",
        "// [switch2-ui-font]",
        [
            (
                '#include "switch_touch.h"\n',
                '#include "switch_touch.h"\n'
                "\n"
                "// [switch2-ui-font] the Switch system font for the Quick Menu and HUD (src/display/font.cpp)\n"
                "bool sw2_ui_font_data(const void **data, size_t *size) {\n"
                "    static PlFontData font;\n"
                "    static int state = 0;\n"
                "    if (state == 0) {\n"
                "        state = -1;\n"
                "        if (R_SUCCEEDED(plInitialize(PlServiceType_User)) &&\n"
                "            R_SUCCEEDED(plGetSharedFontByType(&font, PlSharedFontType_Standard)))\n"
                "            state = 1;\n"
                "    }\n"
                "    if (state != 1) return false;\n"
                "    *data = font.address;\n"
                "    *size = font.size;\n"
                "    return true;\n"
                "}\n",
            ),
        ],
    )
    patch_file(
        "src/display/font.cpp",
        "// [switch2-ui-font]",
        [
            (
                "static SDL_RWops *openBundledFont()\n",
                "#ifdef __SWITCH__\n"
                "// [switch2-ui-font] family \"SW2RPGMGL UI\": the Switch system font (switch/switch_pickerui.cpp)\n"
                "bool sw2_ui_font_data(const void **data, size_t *size);\n"
                "#endif\n"
                "\n"
                "static SDL_RWops *openBundledFont()\n",
            ),
            (
                "\tconst FontSet &req = p->sets[family];\n"
                "\n"
                "\tif (req->empty())\n",
                "\tconst FontSet &req = p->sets[family];\n"
                "#ifdef __SWITCH__\n"
                "\tconst void *sw2UiData = nullptr;\n"
                "\tsize_t sw2UiSize = 0;\n"
                "\tconst bool sw2Ui = family == \"sw2rpgmgl ui\" && sw2_ui_font_data(&sw2UiData, &sw2UiSize);\n"
                "#else\n"
                "\tconst bool sw2Ui = false;\n"
                "#endif\n"
                "\n"
                "\tif (req->empty() && !sw2Ui)\n",
            ),
            (
                "\tSDL_RWops *ops;\n"
                "\n"
                "\tif (family.empty())\n"
                "\t{\n"
                "\t\t/* Built-in font */\n",
                "\tSDL_RWops *ops;\n"
                "\n"
                "#ifdef __SWITCH__\n"
                "\tif (sw2Ui)\n"
                "\t{\n"
                "\t\tops = SDL_RWFromConstMem(sw2UiData, (int)sw2UiSize);\n"
                "\t}\n"
                "\telse\n"
                "#endif\n"
                "\tif (family.empty())\n"
                "\t{\n"
                "\t\t/* Built-in font */\n",
            ),
        ],
    )

    # 2. A second screen layer for the Performance HUD: drawn at its own size in the top-left corner.
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-screen-hud]",
        [
            (
                "static void sw2DrawScreenOverlay(const Vec2i &winSize) {\n"
                "    sw2WindowSize = winSize;\n"
                "    Bitmap *b = sw2ScreenOverlay;\n"
                "    if (!b || b->isDisposed()) return;\n"
                "    TEXFBO &t = b->getGLTypes();\n",
                "// [switch2-screen-hud] the Performance HUD, drawn at its own size in the top-left corner\n"
                "Bitmap *sw2ScreenHud = nullptr;\n"
                "\n"
                "static void sw2DrawBitmapOnScreen(Bitmap *b, const Vec2i &winSize, bool fullScreen);\n"
                "\n"
                "static void sw2DrawScreenOverlay(const Vec2i &winSize) {\n"
                "    sw2WindowSize = winSize;\n"
                "    if (sw2ScreenHud && !sw2ScreenHud->isDisposed()) sw2DrawBitmapOnScreen(sw2ScreenHud, winSize, false);\n"
                "    if (sw2ScreenOverlay && !sw2ScreenOverlay->isDisposed()) sw2DrawBitmapOnScreen(sw2ScreenOverlay, winSize, true);\n"
                "}\n"
                "\n"
                "static void sw2DrawBitmapOnScreen(Bitmap *b, const Vec2i &winSize, bool fullScreen) {\n"
                "    TEXFBO &t = b->getGLTypes();\n"
                "    const IntRect dst = fullScreen ? IntRect(0, winSize.y, winSize.x, -winSize.y)\n"
                "                                   : IntRect(0, winSize.y, t.width, -t.height);\n",
            ),
            (
                "    quad.setTexPosRect(IntRect(0, 0, t.width, t.height), IntRect(0, winSize.y, winSize.x, -winSize.y));\n",
                "    quad.setTexPosRect(IntRect(0, 0, t.width, t.height), dst);\n",
            ),
        ],
    )
    patch_file(
        "binding/graphics-binding.cpp",
        "// [switch2-screen-hud-ruby]",
        [
            (
                "RB_METHOD(graphicsSw2ScreenSize) {\n",
                "// [switch2-screen-hud-ruby] Graphics.sw2_hud = bitmap / nil\n"
                "extern Bitmap *sw2ScreenHud;\n"
                "static VALUE sw2HudObj = Qnil;\n"
                "\n"
                "RB_METHOD(graphicsSw2SetHud) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    VALUE obj = Qnil;\n"
                "    rb_get_args(argc, argv, \"o\", &obj RB_ARG_END);\n"
                "    if (NIL_P(obj)) {\n"
                "        sw2ScreenHud = nullptr;\n"
                "        sw2HudObj = Qnil;\n"
                "        return Qnil;\n"
                "    }\n"
                "    sw2ScreenHud = getPrivateDataCheck<Bitmap>(obj, BitmapType);\n"
                "    sw2HudObj = obj;\n"
                "    return obj;\n"
                "}\n"
                "\n"
                "RB_METHOD(graphicsSw2ScreenSize) {\n",
            ),
            (
                "    rb_gc_register_address(&sw2OverlayObj);\n",
                "    rb_gc_register_address(&sw2OverlayObj);\n"
                "    rb_gc_register_address(&sw2HudObj);\n"
                '    _rb_define_module_function(module, "sw2_hud=", graphicsSw2SetHud);\n',
            ),
        ],
    )

    # 3. Ruby: the HUD as in the MV / MZ engines (Off / Basic / Pro), the system font, "-" in the title
    old_hud_start = "\tdef self.update_fps_hud\n"
    old_hud_end = '"SW2RPGMGL (#{ENGINE_LABEL}) | #{@hud_fps} FPS")\n\tend\n'
    new_hud = _tabs("""    # [switch2-hud-v2] Performance HUD like the MV / MZ one: Off / Basic / Pro, at screen resolution
    UI_FONT = "SW2RPGMGL UI"
    HUD_MODES = [:off, :basic, :pro]
    @hud_mode = :off
    @hud_hist = Array.new(48, 0.0)
    @hud_head = 0
    @hud_prev_t = nil
    @hud_next_draw = 0.0

    def self.hud_label
        @hud_mode.to_s.upcase
    end

    def self.cycle_hud
        @hud_mode = HUD_MODES[(HUD_MODES.index(@hud_mode) + 1) % HUD_MODES.length]
        @show_hud = @hud_mode != :off
        @hud_next_draw = 0.0
        @show_hud ? redraw_hud : dispose_hud
    end

    def self.update_fps_hud
        now = Time.now.to_f
        if @hud_prev_t
            @hud_hist[@hud_head] = (now - @hud_prev_t) * 1000.0
            @hud_head = (@hud_head + 1) % @hud_hist.length
        end
        @hud_prev_t = now
        @hud_frames += 1
        dt = now - @hud_last_t
        if dt >= 0.5
            @hud_fps = @hud_frames / dt
            @hud_frames = 0
            @hud_last_t = now
        end
        if @hud_mode == :off
            dispose_hud if @hud_bmp
            return
        end
        return if now < @hud_next_draw
        @hud_next_draw = now + (@hud_mode == :pro ? 0.25 : 0.5)
        redraw_hud
    end

    def self.dispose_hud
        Graphics.sw2_hud = nil if Graphics.respond_to?(:sw2_hud=) && @hud_bmp && !@hud_vp
        @hud_bmp.dispose if @hud_bmp && !@hud_bmp.disposed?
        @hud_sprite.dispose if @hud_sprite && !@hud_sprite.disposed?
        @hud_vp.dispose if @hud_vp && !@hud_vp.disposed?
        @hud_bmp = nil
        @hud_sprite = nil
        @hud_vp = nil
    end

    def self.hud_scene_name
        sc = defined?(SceneManager) && SceneManager.respond_to?(:scene) ? SceneManager.scene : $scene
        sc ? sc.class.name : "none"
    rescue
        "none"
    end

    def self.hud_color(hex, a = 255)
        Color.new((hex >> 16) & 255, (hex >> 8) & 255, hex & 255, a)
    end

    def self.hud_fps_color(fps)
        hud_color(fps >= 55 ? 0x5ef29d : (fps >= 40 ? 0xffd166 : 0xff6b6b))
    end

    def self.redraw_hud
        if Graphics.respond_to?(:sw2_hud=)
            sw, sh = Graphics.sw2_screen_size
            @ui_s = sh / 720.0
            w = ui_px(432)
            h = ui_px(150)
            if @hud_vp || !@hud_bmp || @hud_bmp.disposed? || @hud_bmp.width != w
                dispose_hud
                @hud_bmp = Bitmap.new(w, h)
                Graphics.sw2_hud = @hud_bmp
            end
        else
            @ui_s = Graphics.height / 720.0
            if !@hud_vp || @hud_vp.disposed?
                @hud_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)
                @hud_vp.z = 999_999
                @hud_sprite = Sprite.new(@hud_vp)
                @hud_bmp = Bitmap.new(ui_px(432), ui_px(150))
                @hud_sprite.bitmap = @hud_bmp
            end
            sw = Graphics.width
            sh = Graphics.height
        end
        b = @hud_bmp
        b.clear
        b.font.name = UI_FONT
        b.font.bold = false
        b.font.italic = false
        if @hud_mode == :pro
            draw_hud_pro(b, sw, sh)
        else
            draw_hud_basic(b)
        end
    ensure
        @ui_s = nil
    end

    def self.hud_box(b, x, y, w, h, fill, edge, edge_w)
        b.fill_rect(ui_px(x), ui_px(y), ui_px(w), ui_px(h), fill)
        e = [ui_px(edge_w), 1].max
        b.fill_rect(ui_px(x), ui_px(y), ui_px(w), e, edge)
        b.fill_rect(ui_px(x), ui_px(y + h) - e, ui_px(w), e, edge)
        b.fill_rect(ui_px(x), ui_px(y), e, ui_px(h), edge)
        b.fill_rect(ui_px(x + w) - e, ui_px(y), e, ui_px(h), edge)
    end

    def self.hud_text(b, x, mid_y, w, size, color, text)
        b.font.size = ui_font(size)
        b.font.color = color
        b.draw_text(ui_px(x), ui_px(mid_y - size * 0.8), ui_px(w), ui_px(size * 1.6), text)
    end

    def self.draw_hud_basic(b)
        label = "SW2RPGMGL (#{ENGINE_LABEL}) | #{@hud_fps.round} FPS"
        w = [360, label.length * 10 + 28].max
        hud_box(b, 10, 10, w, 28, hud_color(0x0a0e18, 184), hud_color(0xb06cff, 140), 1)
        hud_text(b, 18, 24, w - 16, 16, hud_color(0xf0f4ff), label)
    end

    def self.draw_hud_pro(b, sw, sh)
        accent = hud_color(0xb06cff)
        bw = 412
        bh = 10 + 26 + 17 + 32 + 8
        hud_box(b, 10, 10, bw, bh, hud_color(0x0a0e18, 209), accent, 1.5)
        b.fill_rect(ui_px(10), ui_px(10), ui_px(4), ui_px(bh), accent)
        hud_text(b, 22, 28, 120, 18, hud_fps_color(@hud_fps), format("%.1f FPS", @hud_fps))
        ms = @hud_fps > 0 ? 1000.0 / @hud_fps : 16.7
        hud_text(b, 22 + 86, 28, 300, 13, hud_color(0xe6eeff), format("(%.1fms)  \u2022  %s OpenGL", ms, ENGINE_LABEL))
        b.fill_rect(ui_px(22), ui_px(40), ui_px(bw - 24), [ui_px(1), 1].max, hud_color(0xffffff, 31))
        vw = (Graphics.width * sh / Graphics.height.to_f).round
        hud_text(b, 22, 50, bw - 24, 12, hud_color(0xb7c6e6),
                 "#{hud_scene_name}  \u2022  #{Graphics.width}x#{Graphics.height} \u2192 #{vw}x#{sh}")
        gx = 22
        gy = 63
        gw = bw - 24
        gh = 32
        b.fill_rect(ui_px(gx), ui_px(gy), ui_px(gw), ui_px(gh), hud_color(0xffffff, 15))
        max_ms = 40.0
        b.fill_rect(ui_px(gx), ui_px(gy + gh - 16.67 / max_ms * gh), ui_px(gw), [ui_px(1), 1].max,
                    hud_color(0x5ef29d, 89))
        step = (gw - 2) / 48.0
        48.times do |i|
            v = @hud_hist[(@hud_head + i) % 48]
            next if v <= 0
            bar_h = [[v / max_ms * (gh - 2), 1].max, gh - 2].min
            col = v <= 18.5 ? 0x5ef29d : (v <= 28.0 ? 0xffd166 : 0xff6b6b)
            b.fill_rect(ui_px(gx + 1 + i * step), ui_px(gy + gh - 1 - bar_h), [ui_px(step) - 1, 1].max,
                        [ui_px(bar_h), 1].max, hud_color(col))
        end
        hud_text(b, gx + gw - 40, gy + 8, 40, 10, hud_color(0xc8d7f5, 184), "16.7ms")
    end
""")
    patch_between("switch/romfs-root/preload/switch_controls.rb", "# [switch2-hud-v2]",
                  old_hud_start, old_hud_end, new_hud)
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-ui-font-menu]",
        [
            (
                '"#{t} \u2014 Switch 2 (#{ENGINE_LABEL})"',
                '"#{t} - Switch 2 (#{ENGINE_LABEL})" # [switch2-ui-font-menu]',
            ),
            (
                "\t\taccent = Color.new(176, 108, 255)\n\t\tbmp.clear\n",
                "\t\taccent = Color.new(176, 108, 255)\n\t\tbmp.clear\n\t\tbmp.font.name = UI_FONT\n",
            ),
            (
                "\t\t@hold_bmp.clear\n",
                "\t\t@hold_bmp.clear\n\t\t@hold_bmp.font.name = UI_FONT\n",
            ),
            (
                "\t\t\titems << [:hud, \"Performance HUD: #{@show_hud ? 'ON' : 'OFF'}\"]\n",
                "\t\t\titems << [:hud, \"Performance HUD: #{SwitchControls.hud_label}\"]\n",
            ),
            (
                "\t\t\t\telsif chosen == :hud\n"
                "\t\t\t\t\t@show_hud = !@show_hud\n"
                "\t\t\t\t\t@show_hud ? redraw_hud : dispose_hud\n",
                "\t\t\t\telsif chosen == :hud\n"
                "\t\t\t\t\tcycle_hud\n",
            ),
        ],
    )


def patch_hud_basic_fps_only() -> None:
    # The Basic HUD shows only the FPS (as in the other engines)
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-hud-basic-fps]",
        [
            (
                "\t\tlabel = \"SW2RPGMGL (#{ENGINE_LABEL}) | #{@hud_fps.round} FPS\"\n"
                "\t\tw = [360, label.length * 10 + 28].max\n",
                "\t\tlabel = \"#{@hud_fps.round} FPS\" # [switch2-hud-basic-fps]\n"
                "\t\tw = label.length * 10 + 28\n",
            ),
        ],
    )


def patch_hud_frame_rate() -> None:
    # Pro HUD fixes:
    # - colours and the graph follow the game's frame rate (XP runs at 40: 40 FPS / 25 ms was shown as too slow)
    # - Bitmap#fill_rect replaces pixels instead of blending, so the see-through graph background, divider and
    #   target line cut holes into the box (the game showed through); their colours are mixed into the box colour
    # - the ms text follows the FPS text instead of a fixed position
    rel = "switch/romfs-root/preload/switch_controls.rb"
    patch_between(rel, "# [switch2-hud-rate]",
                  "\tdef self.hud_fps_color(fps)\n", "0xff6b6b))\n\tend\n", _tabs("""    # [switch2-hud-rate] the game's frame rate: 40 in XP, 60 in VX / VX Ace (Graphics.frame_rate= changes it)
    def self.hud_target_fps
        r = (Graphics.frame_rate rescue 60).to_f
        r > 0 ? r : 60.0
    end

    def self.hud_fps_color(fps)
        t = hud_target_fps
        hud_color(fps >= t * 0.92 ? 0x5ef29d : (fps >= t * 0.67 ? 0xffd166 : 0xff6b6b))
    end

    # fill_rect does not blend: a see-through colour over the box, mixed by hand (keeps the box's alpha)
    def self.hud_mix(base, base_a, hex, a)
        f = a / 255.0
        ch = lambda { |s| (((base >> s) & 255) * (1 - f) + ((hex >> s) & 255) * f).round }
        Color.new(ch.call(16), ch.call(8), ch.call(0), base_a)
    end
"""))
    patch_between(rel, "# [switch2-hud-pro-v3]",
                  "\tdef self.draw_hud_pro(b, sw, sh)\n", "\"16.7ms\")\n\tend\n", _tabs("""    def self.draw_hud_pro(b, sw, sh) # [switch2-hud-pro-v3]
        accent = hud_color(0xb06cff)
        bg = 0x0a0e18
        bg_a = 209
        bw = 412
        bh = 10 + 26 + 17 + 32 + 8
        hud_box(b, 10, 10, bw, bh, hud_color(bg, bg_a), accent, 1.5)
        b.fill_rect(ui_px(10), ui_px(10), ui_px(4), ui_px(bh), accent)
        fps_text = format("%.1f FPS", @hud_fps)
        hud_text(b, 22, 28, 160, 18, hud_fps_color(@hud_fps), fps_text)
        fps_w = b.text_size(fps_text).width / (@ui_s || ui_scale)
        ms = @hud_fps > 0 ? 1000.0 / @hud_fps : 16.7
        hud_text(b, 22 + fps_w + 10, 28, 300, 13, hud_color(0xe6eeff),
                 format("(%.1fms)  \\u2022  %s OpenGL", ms, ENGINE_LABEL))
        b.fill_rect(ui_px(22), ui_px(40), ui_px(bw - 24), [ui_px(1), 1].max, hud_mix(bg, bg_a, 0xffffff, 31))
        vw = (Graphics.width * sh / Graphics.height.to_f).round
        hud_text(b, 22, 50, bw - 24, 12, hud_color(0xb7c6e6),
                 "#{hud_scene_name}  \\u2022  #{Graphics.width}x#{Graphics.height} \\u2192 #{vw}x#{sh}")
        gx = 22
        gy = 63
        gw = bw - 24
        gh = 32
        graph_bg = 0x181c25 # 0xffffff at 15 over the box colour
        b.fill_rect(ui_px(gx), ui_px(gy), ui_px(gw), ui_px(gh), hud_mix(bg, bg_a, 0xffffff, 15))
        target_ms = 1000.0 / hud_target_fps
        max_ms = target_ms * 2.4
        b.fill_rect(ui_px(gx), ui_px(gy + gh - 1 - target_ms / max_ms * (gh - 2)), ui_px(gw), [ui_px(1), 1].max,
                    hud_mix(graph_bg, bg_a, 0x5ef29d, 89))
        step = (gw - 2) / 48.0
        48.times do |i|
            v = @hud_hist[(@hud_head + i) % 48]
            next if v <= 0
            bar_h = [[v / max_ms * (gh - 2), 1].max, gh - 2].min
            col = v <= target_ms * 1.11 ? 0x5ef29d : (v <= target_ms * 1.68 ? 0xffd166 : 0xff6b6b)
            b.fill_rect(ui_px(gx + 1 + i * step), ui_px(gy + gh - 1 - bar_h), [ui_px(step) - 1, 1].max,
                        [ui_px(bar_h), 1].max, hud_color(col))
        end
        hud_text(b, gx + gw - 44, gy + 8, 44, 10, hud_color(0xc8d7f5, 184), format("%.1fms", target_ms))
    end
"""))


def patch_path_cache_timing() -> None:
    # The loading screen comes from the Ruby preload, after the game folder scan: log how long the scan takes
    # and when it ends (from engine start), to see where the black screen before the loading screen goes.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-path-cache-timing]",
        [
            (
                "void FileSystem::createPathCache() {\n"
                "  Debug() << \"Loading path cache...\";\n",
                "// [switch2-path-cache-timing] engine start = static initialisation, just before main()\n"
                "#include <chrono>\n"
                "static const std::chrono::steady_clock::time_point sw2ProcStart = std::chrono::steady_clock::now();\n"
                "static long sw2MsSince(std::chrono::steady_clock::time_point t) {\n"
                "  return (long)std::chrono::duration_cast<std::chrono::milliseconds>(\n"
                "      std::chrono::steady_clock::now() - t).count();\n"
                "}\n"
                "\n"
                "void FileSystem::createPathCache() {\n"
                "  Debug() << \"Loading path cache...\";\n"
                "  const auto sw2ScanStart = std::chrono::steady_clock::now();\n",
            ),
            (
                "  p->havePathCache = true;\n"
                "\n"
                "  Debug() << \"Path cache completed.\";\n",
                "  p->havePathCache = true;\n"
                "\n"
                "  Debug() << \"Path cache completed.\";\n"
                "  fprintf(stderr, \"[boot] game folder scanned in %ld ms (%zu files), %ld ms after engine start\\n\",\n"
                "          sw2MsSince(sw2ScanStart), (size_t)std::distance(p->pathCache.cbegin(), p->pathCache.cend()),\n"
                "          sw2MsSince(sw2ProcStart));\n",
            ),
        ],
    )


def patch_path_cache_deferred() -> None:
    # The game folder scan (path cache) ran before anything was on screen: a black screen for seconds in
    # games with many files (~9 s for ~30000). Now:
    # - it runs after the loading screen's first frame (loading_screen.rb calls Graphics.sw2_scan_game_files;
    #   the script loader makes sure it ran before the game's own scripts). Until then files are found
    #   through PhysFS directly, as with "pathCache": false (only Scripts.rxdata and the preloads).
    # - the game folder is walked once when nothing else is mounted (no archive / patches / RTP): the file
    #   list comes from the readdir walk, which also gives each entry's type. PhysFS walked it a second
    #   time. Its callback order is the readdir order as well, so the lists keep their order.
    # - the scan can mount the VX Ace RTP: the font sets are read again then, for its fonts (VL Gothic).
    patch_file(
        "src/sharedstate.cpp",
        "// [switch2-path-cache-deferred]",
        [
            (
                "\t\tif (config.pathCache)\n"
                "\t\t\tfileSystem.createPathCache();\n",
                "\t\t// [switch2-path-cache-deferred] after the loading screen's first frame (sw2EnsurePathCache)\n"
                "\t\t// when only the game folder is mounted; games with an archive keep it here (archive names are\n"
                "\t\t// case-sensitive without the cache, and their folder scan is short anyway)\n"
                "#ifdef __SWITCH__\n"
                "\t\textern bool sw2PathCacheWanted;\n"
                "\t\tint sw2Mounts = 0;\n"
                "\t\t{\n"
                "\t\t\tchar **sp = PHYSFS_getSearchPath();\n"
                "\t\t\tfor (char **i = sp; i && *i; ++i)\n"
                "\t\t\t\t++sw2Mounts;\n"
                "\t\t\tPHYSFS_freeList(sp);\n"
                "\t\t}\n"
                "\t\tif (config.pathCache && sw2Mounts == 1)\n"
                "\t\t\tsw2PathCacheWanted = true;\n"
                "\t\telse if (config.pathCache)\n"
                "\t\t\tfileSystem.createPathCache();\n"
                "#else\n"
                "\t\tif (config.pathCache)\n"
                "\t\t\tfileSystem.createPathCache();\n"
                "#endif\n",
            ),
            (
                "#include \"sharedstate.h\"\n",
                "#include \"sharedstate.h\"\n"
                "#include <physfs.h>\n",
            ),
        ],
    )
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-path-cache-deferred]",
        [
            (
                "#ifdef __SWITCH__\n"
                "  /* The game folder is the working directory, mounted at the root */\n"
                "  data.scanRealDir(\"\");\n"
                "#endif\n"
                "  data.fileLists.push(&p->fileLists[\"\"]);\n"
                "  PHYSFS_enumerate(\"\", cacheEnumCB, &data);\n",
                "  bool sw2WalkedOnce = false;\n"
                "#ifdef __SWITCH__\n"
                "  {\n"
                "    // [switch2-path-cache-deferred] only the game folder mounted: one walk builds the file list\n"
                "    char **sp = PHYSFS_getSearchPath();\n"
                "    int mounts = 0;\n"
                "    for (char **i = sp; i && *i; ++i)\n"
                "      ++mounts;\n"
                "    PHYSFS_freeList(sp);\n"
                "    if (mounts == 1) {\n"
                "      data.scanRealDirMounted(\".\", \"\");\n"
                "      sw2WalkedOnce = true;\n"
                "    } else {\n"
                "      /* The game folder is the working directory, mounted at the root */\n"
                "      data.scanRealDir(\"\");\n"
                "    }\n"
                "  }\n"
                "#endif\n"
                "  if (!sw2WalkedOnce) {\n"
                "    data.fileLists.push(&p->fileLists[\"\"]);\n"
                "    PHYSFS_enumerate(\"\", cacheEnumCB, &data);\n"
                "  }\n",
            ),
            (
                "void FileSystem::reloadPathCache() {\n",
                "#ifdef __SWITCH__\n"
                "// Set by SharedState::init; the scan runs on the first call (Graphics.sw2_scan_game_files or the\n"
                "// script loader). It can mount the VX Ace RTP: the font sets are read again then, for its fonts.\n"
                "bool sw2PathCacheWanted = false;\n"
                "\n"
                "void sw2EnsurePathCache() {\n"
                "  if (!sw2PathCacheWanted || !shState)\n"
                "    return;\n"
                "  sw2PathCacheWanted = false;\n"
                "  auto countMounts = []() {\n"
                "    char **sp = PHYSFS_getSearchPath();\n"
                "    int n = 0;\n"
                "    for (char **i = sp; i && *i; ++i)\n"
                "      ++n;\n"
                "    PHYSFS_freeList(sp);\n"
                "    return n;\n"
                "  };\n"
                "  const int before = countMounts();\n"
                "  shState->fileSystem().createPathCache();\n"
                "  if (countMounts() > before)\n"
                "    shState->fileSystem().initFontSets(shState->fontState());\n"
                "}\n"
                "#endif\n"
                "\n"
                "void FileSystem::reloadPathCache() {\n",
            ),
        ],
    )
    patch_file(
        "binding/graphics-binding.cpp",
        "// [switch2-path-cache-deferred]",
        [
            (
                "RB_METHOD(graphicsSw2SetHud) {\n",
                "// [switch2-path-cache-deferred] Graphics.sw2_scan_game_files: the game folder scan, once\n"
                "void sw2EnsurePathCache();\n"
                "\n"
                "RB_METHOD(graphicsSw2ScanGameFiles) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    try {\n"
                "        sw2EnsurePathCache();\n"
                "    } catch (Exception &e) {\n"
                "        raiseRbExc(&e);\n"
                "    }\n"
                "    return Qnil;\n"
                "}\n"
                "\n"
                "RB_METHOD(graphicsSw2SetHud) {\n",
            ),
            (
                '    _rb_define_module_function(module, "sw2_hud=", graphicsSw2SetHud);\n',
                '    _rb_define_module_function(module, "sw2_hud=", graphicsSw2SetHud);\n'
                '    _rb_define_module_function(module, "sw2_scan_game_files", graphicsSw2ScanGameFiles);\n',
            ),
        ],
    )
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-path-cache-deferred]",
        [
            (
                "    VALUE exc = rb_gv_get(\"$!\");\n"
                "    if (exc != Qnil)\n"
                "        return;\n",
                "    // [switch2-path-cache-deferred] the game folder scan, if the loading screen did not start it\n"
                "    try {\n"
                "        sw2EnsurePathCache();\n"
                "    } catch (const Exception &e) {\n"
                "        return; // the game is closing\n"
                "    }\n"
                "    \n"
                "    VALUE exc = rb_gv_get(\"$!\");\n"
                "    if (exc != Qnil)\n"
                "        return;\n",
            ),
            (
                "static void runRMXPScripts(BacktraceData &btData) {\n",
                "void sw2EnsurePathCache();\n"
                "\n"
                "static void runRMXPScripts(BacktraceData &btData) {\n",
            ),
        ],
    )


def patch_gc_exists_rtp() -> None:
    # 1. Ruby GC limits for the Switch's memory: big games (Pokemon Essentials) hit the default malloc /
    #    oldmalloc limits again and again while loading and ran full (major) collections over 1-2 million
    #    objects. Set before ruby_options(), which reads them. An env var already set is kept.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-ruby-gc-params]",
        [
            (
                "    ruby_sysinit(&argc, &argv);\n",
                "    // [switch2-ruby-gc-params] fewer full GCs in big games (read by ruby_options below)\n"
                "#ifdef __SWITCH__\n"
                "    setenv(\"RUBY_GC_HEAP_INIT_SLOTS\", \"600000\", 0);\n"
                "    setenv(\"RUBY_GC_HEAP_FREE_SLOTS\", \"100000\", 0);\n"
                "    setenv(\"RUBY_GC_MALLOC_LIMIT\", \"67108864\", 0);\n"
                "    setenv(\"RUBY_GC_MALLOC_LIMIT_MAX\", \"134217728\", 0);\n"
                "    setenv(\"RUBY_GC_OLDMALLOC_LIMIT\", \"134217728\", 0);\n"
                "    setenv(\"RUBY_GC_OLDMALLOC_LIMIT_MAX\", \"268435456\", 0);\n"
                "    setenv(\"RUBY_GC_OLDMALLOC_LIMIT_GROWTH_FACTOR\", \"1.5\", 0);\n"
                "#endif\n"
                "    ruby_sysinit(&argc, &argv);\n",
            ),
        ],
    )
    # 2. File checks (System.file_exist?, Bitmap loads, load_data) asked the SD card every time, even for
    #    files the game folder scan already lists: answer those from the path cache. Files it does not list
    #    (a save written since, a missing picture) still go to the SD card.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-exists-cache]",
        [
            (
                "bool FileSystem::exists(const char *filename) {\n"
                "  std::string norm = normalize(filename, false, false);\n",
                "bool FileSystem::exists(const char *filename) {\n"
                "  std::string norm = normalize(filename, false, false);\n"
                "  // [switch2-exists-cache] listed by the folder scan: no SD card check\n"
                "  if (p->havePathCache) {\n"
                "    std::string low = norm;\n"
                "    for (char &c : low)\n"
                "      c = (char)tolower((unsigned char)c);\n"
                "    if (p->pathCache.contains(low))\n"
                "      return true;\n"
                "  }\n",
            ),
        ],
    )
    # 3. The VX Ace RTP was mounted (and scanned) for every XP / VX game: they have no
    #    Graphics/System/IconSet.png, the test for a missing RTP. Only VX Ace games (or a Game.ini that
    #    names the VX Ace RTP) get it now; VX Ace graphics no longer fill gaps in XP / VX games.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-rtp-vxace-only]",
        [
            (
                "  if (!p->pathCache.contains(\"graphics/system/iconset.png\") || gameIniWantsVxAceRtp()) {\n",
                "  // [switch2-rtp-vxace-only] the VX Ace RTP is for VX Ace games\n"
                "  if ((rgssVer >= 3 && !p->pathCache.contains(\"graphics/system/iconset.png\")) || gameIniWantsVxAceRtp()) {\n",
            ),
        ],
    )


def patch_folder_lists_without_path_cache() -> None:
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-folder-lists]",
        [
            (
                "void FileSystem::openRead(OpenHandler &handler, const char *filename) {\n",
                "// [switch2-folder-lists] \"pathCache\": false (Pokemon Rejuvenation): every picture or sound load listed its whole\n"
                "// folder on the SD card (35 ms for 4900 files). The list of a folder is kept after its first load. A name that\n"
                "// is not in the list, or a file that is gone, reads the folder again.\n"
                "#include <mutex>\n"
                "#include <unordered_map>\n"
                "extern bool sw2PathCacheWanted;  // the scan comes later (below)\n"
                "namespace {\n"
                "typedef std::unordered_map<std::string, std::vector<std::string>> Sw2FolderList;  // name up to a dot -> files\n"
                "std::mutex sw2FolderMutex;\n"
                "std::unordered_map<std::string, Sw2FolderList> sw2FolderLists;\n"
                "\n"
                "PHYSFS_EnumerateCallbackResult sw2CollectNames(void *d, const char *, const char *name) {\n"
                "  static_cast<std::vector<std::string> *>(d)->push_back(name);\n"
                "  return PHYSFS_ENUM_OK;\n"
                "}\n"
                "\n"
                "std::vector<std::string> sw2FolderFiles(const char *dir, const char *file, bool refresh, bool *wasRead) {\n"
                "  std::lock_guard<std::mutex> lock(sw2FolderMutex);\n"
                "  auto it = sw2FolderLists.find(dir);\n"
                "  *wasRead = refresh || it == sw2FolderLists.end();\n"
                "  if (*wasRead) {\n"
                "    static bool logged = false;\n"
                "    if (!logged && !sw2PathCacheWanted) {\n"
                "      logged = true;\n"
                "      Debug() << \"[fs] no path cache in this game: folder lists are kept after the first load\";\n"
                "    }\n"
                "    std::vector<std::string> names;\n"
                "    PHYSFS_enumerate(dir, sw2CollectNames, &names);\n"
                "    Sw2FolderList &list = sw2FolderLists[dir];\n"
                "    list.clear();\n"
                "    for (const std::string &n : names) {\n"
                "      list[n].push_back(n);\n"
                "      for (size_t dot = n.find('.'); dot != std::string::npos; dot = n.find('.', dot + 1))\n"
                "        list[n.substr(0, dot)].push_back(n);\n"
                "    }\n"
                "    it = sw2FolderLists.find(dir);\n"
                "  }\n"
                "  auto hit = it->second.find(file);\n"
                "  return hit == it->second.end() ? std::vector<std::string>() : hit->second;\n"
                "}\n"
                "} // namespace\n"
                "\n"
                "void FileSystem::openRead(OpenHandler &handler, const char *filename) {\n",
            ),
            (
                "  } else {\n"
                "    PHYSFS_enumerate(dir, openReadEnumCB, &data);\n"
                "  }\n",
                "  } else {\n"
                "    bool sw2Read = false;\n"
                "    for (int pass = 0; pass < 2; ++pass) {\n"
                "      const std::vector<std::string> names = sw2FolderFiles(dir, file, pass == 1, &sw2Read);\n"
                "      data.physfsError = 0;\n"
                "      data.stopSearching = false;\n"
                "      data.matchCount = 0;\n"
                "      for (const std::string &n : names)\n"
                "        openReadEnumCB(&data, dir, n.c_str());\n"
                "      if (sw2Read || (data.matchCount > 0 && !data.physfsError))\n"
                "        break;\n"
                "    }\n"
                "  }\n",
            ),
        ],
    )


def patch_folder_exists_without_path_cache() -> None:
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-folder-exists]",
        [
            (
                "bool FileSystem::exists(const char *filename) {\n",
                "// [switch2-folder-exists] \"pathCache\": false: System.file_exist? looked every name up on the SD card (~5 ms in a\n"
                "// folder of 4900 files; Pokemon Rejuvenation's pbResolveBitmap tries 4 names, twice a frame and ~50 times per map\n"
                "// change). The names of a folder are read once; the folder is read again when its time changed.\n"
                "#include <unordered_set>\n"
                "namespace {\n"
                "struct Sw2FolderNames {\n"
                "  std::unordered_set<std::string> lower;\n"
                "  PHYSFS_sint64 mtime = -1;\n"
                "};\n"
                "std::unordered_map<std::string, Sw2FolderNames> sw2FolderNames;\n"
                "\n"
                "std::string sw2Lower(std::string s) {\n"
                "  for (char &c : s) c = (char)tolower((unsigned char)c);\n"
                "  return s;\n"
                "}\n"
                "\n"
                "bool sw2FolderHas(const std::string &dir, const std::string &name) {\n"
                "  std::lock_guard<std::mutex> lock(sw2FolderMutex);\n"
                "  const std::string low = sw2Lower(name);\n"
                "  auto it = sw2FolderNames.find(dir);\n"
                "  bool read = it == sw2FolderNames.end();\n"
                "  if (!read) {  // added or deleted files change the folder's time (saves)\n"
                "    PHYSFS_Stat st;\n"
                "    if (PHYSFS_stat(dir.c_str(), &st) && st.modtime != it->second.mtime) read = true;\n"
                "  }\n"
                "  if (read) {\n"
                "    std::vector<std::string> names;\n"
                "    PHYSFS_enumerate(dir.c_str(), sw2CollectNames, &names);\n"
                "    Sw2FolderNames &e = sw2FolderNames[dir];\n"
                "    e.lower.clear();\n"
                "    for (const std::string &n : names) e.lower.insert(sw2Lower(n));\n"
                "    PHYSFS_Stat st;\n"
                "    e.mtime = PHYSFS_stat(dir.c_str(), &st) ? st.modtime : -1;\n"
                "    it = sw2FolderNames.find(dir);\n"
                "  }\n"
                "  return it->second.lower.count(low) != 0;\n"
                "}\n"
                "} // namespace\n"
                "\n"
                "bool FileSystem::exists(const char *filename) {\n",
            ),
            (
                "bool FileSystem::exists(const char *filename) {\n"
                "  std::string norm = normalize(filename, false, false);\n",
                "bool FileSystem::exists(const char *filename) {\n"
                "  std::string norm = normalize(filename, false, false);\n"
                "  // [switch2-folder-exists]\n"
                "  if (!p->havePathCache && !norm.empty() && norm[0] != '/' && norm.find(':') == std::string::npos) {\n"
                "    const size_t sl = norm.find_last_of('/');\n"
                "    const std::string name = sl == std::string::npos ? norm : norm.substr(sl + 1);\n"
                "    if (!name.empty() && name != \".\" && name != \"..\")\n"
                "      return sw2FolderHas(sl == std::string::npos ? std::string() : norm.substr(0, sl), name);\n"
                "  }\n",
            ),
        ],
    )


def patch_cache_gc_keep_tilesets() -> None:
    # Pokemon Essentials clears RPG::Cache on every map transfer, so the next map decoded its tilesets again
    # (~100 ms each for an outdoor tileset on the Switch, often the same one as before). Tilesets and autotiles
    # are now kept through the clear (at most KEEP of them); everything else is dropped as before.
    src = r'''# cache_gc.rb  [switch2-cache-keep-tilesets] [switch2-cache-gc-batched]
# The engine's RPG Maker XP RPG::Cache.clear empties the image cache and runs
# a full garbage collection so the dropped images get freed. Pokemon
# Essentials calls it on every map transfer and battle start, and on the
# Switch that collection stops the game for about 0.3 s. An incremental
# collection does not help: the heap is nearly full right after it starts, so
# Ruby finishes it in one go a few frames later, after the screen has faded
# back in ([switch2-cache-gc-batched]). The collection now runs at once,
# inside the transfer, and only once enough images were dropped (GC_DROPPED)
# or after GC_CLEARS clears; Ruby's own collections free the rest in between.
# Tilesets and autotiles stay cached (decoding one again took about 0.1 s on
# every transfer, mostly for the same tileset). Games that define their own
# clear replace this one.

if defined?(RPG::Cache)
	module RPG
		module Cache
			KEEP_TILESETS = 12
			KEEP_AUTOTILES = 64
			TILESET_RE = %r{(?:\A|/)tilesets/}i
			AUTOTILE_RE = %r{(?:\A|/)autotiles/}i
			GC_DROPPED = 48
			GC_CLEARS = 6
			@dropped = 0
			@clears = 0

			def self.clear
				kept = {}
				kept_tilesets = 0
				kept_autotiles = 0
				old = @cache || {}
				old.to_a.reverse_each do |key, bmp| # newest first
					next if bmp.nil? || (bmp.respond_to?(:disposed?) && bmp.disposed?)
					if bmp.respond_to?(:never_dispose) && bmp.never_dispose
						kept[key] = bmp
						next
					end
					path = key.is_a?(Array) ? key[0] : key
					next unless path.is_a?(String)
					if TILESET_RE.match?(path)
						next if kept_tilesets >= KEEP_TILESETS
						kept[key] = bmp
						kept_tilesets += 1
					elsif AUTOTILE_RE.match?(path)
						next if kept_autotiles >= KEEP_AUTOTILES
						kept[key] = bmp
						kept_autotiles += 1
					end
				end
				@cache = kept
				@dropped += old.size - kept.size
				@clears += 1
				return if @dropped < GC_DROPPED && @clears < GC_CLEARS
				@dropped = 0
				@clears = 0
				# Minor generational GC avoids 350-560 ms stop-the-world major pauses during battles/transfers.
				GC.start(full_mark: false, immediate_sweep: false)
			end
		end
	end
end
'''
    write_if_changed(ROOT / "switch/romfs-root/preload/cache_gc.rb", src)


def patch_audio_async_open() -> None:
    # Audio.bgm_play / bgs_play of a new Ogg file took 30-40 ms on the game thread (Vorbis header parse and
    # length search on the SD card, stopping the old stream). The game thread now only finds the file; a worker
    # thread builds the decoder and swaps the stream. Same-file calls, offsets (fade-in) and MIDI files stay
    # synchronous; stop / fade-out cancel a pending start, seek / pos wait for it.
    patch_file(
        "src/audio/alstream.h",
        "// [switch2-audio-async-open]",
        [
            (
                "\tvoid open(const std::string &filename);\n",
                "\tvoid open(const std::string &filename);\n"
                "\t// [switch2-audio-async-open] takes an already built decoder (0: nothing to play)\n"
                "\tvoid openPrepared(struct ALDataSource *src);\n",
            ),
        ],
    )
    patch_file(
        "src/audio/alstream.cpp",
        "// [switch2-audio-async-open]",
        [
            (
                "void ALStream::open(const std::string &filename)\n{\n\topenSource(filename);\n\n\tstate = Stopped;\n}\n",
                "void ALStream::open(const std::string &filename)\n{\n\topenSource(filename);\n\n\tstate = Stopped;\n}\n"
                "\n"
                "// [switch2-audio-async-open]\n"
                "void ALStream::openPrepared(ALDataSource *src)\n"
                "{\n"
                "\tclose();\n"
                "\tsource = src;\n"
                "\tneedsRewind.clear();\n"
                "\tstate = Stopped;\n"
                "}\n",
            ),
        ],
    )
    patch_file(
        "src/audio/audiostream.h",
        "// [switch2-audio-async-open]",
        [
            ("#include <string>\n", "#include <string>\n#include <vector>\n"),
            (
                "private:\n\tfloat volumes[VolumeTypeCount];\n",
                """	// [switch2-audio-async-open] new files are opened on a worker thread (BGM / BGS)
	void enableAsyncOpen() { asyncEnabled = true; }

private:
	struct AsyncReq
	{
		bool has = false;
		std::string filename;
		int volume = 100;
		int pitch = 100;
		double offset = 0;
		SDL_RWops ops;
		bool ogg = true;
		std::string ext;
	};
	bool asyncEnabled = false;
	bool asyncQuit = false;
	bool asyncInflight = false;
	uint32_t asyncGen = 0;
	uint32_t asyncInflightGen = 0;
	AsyncReq asyncReq;
	std::string asyncTarget;
	float asyncTargetVol = 0, asyncTargetPitch = 0;
	SDL_Thread *asyncThread = 0;
	SDL_cond *asyncCond = 0;
	SDL_cond *asyncDoneCond = 0;
	void playSync(const std::string &filename, int volume, int pitch, double offset);
	bool asyncPendingLocked() const;
	bool asyncMutedOld = false;
	std::vector<SDL_Thread *> asyncZombies;
	void cancelAsyncLocked(bool keepMute = false);
	void stopMutedOldLocked();
	void flushAsyncLocked();
	void asyncThreadFun();

	float volumes[VolumeTypeCount];
""",
            ),
        ],
    )
    patch_file(
        "src/audio/audiostream.cpp",
        "// [switch2-audio-async-open]",
        [
            (
                "#include <SDL_timer.h>\n",
                """#include <SDL_timer.h>

// [switch2-audio-async-open]
#include "sharedstate.h"
#include "filesystem.h"
#include "aldatasource.h"
#include <cstring>

/* Finds the file on the game thread (the file system lookup is not thread safe) and keeps its handle
 * open for the worker; MIDI files are closed and played the normal way. */
struct SW2AsyncOpenHandler : FileSystem::OpenHandler
{
	SDL_RWops ops;
	bool haveOps = false;
	bool ogg = false;
	std::string ext;

	bool tryRead(SDL_RWops &o, const char *e)
	{
		char sig[5] = { 0 };
		SDL_RWread(&o, sig, 1, 4);
		SDL_RWseek(&o, 0, RW_SEEK_SET);
		if (!strcmp(sig, "MThd"))
		{
			SDL_RWclose(&o);
			return true;
		}
		ops = o;
		haveOps = true;
		ogg = !strcmp(sig, "OggS");
		ext = e ? e : "";
		return true;
	}
};
""",
            ),
            (
                "\tstreamMut = SDL_CreateMutex();\n}\n",
                "\tstreamMut = SDL_CreateMutex();\n"
                "\tasyncCond = SDL_CreateCond();\n"
                "\tasyncDoneCond = SDL_CreateCond();\n"
                "}\n",
            ),
            (
                "AudioStream::~AudioStream()\n{\n",
                """AudioStream::~AudioStream()
{
	if (asyncThread)
	{
		lockStream();
		asyncQuit = true;
		cancelAsyncLocked();
		SDL_CondSignal(asyncCond);
		unlockStream();
		SDL_WaitThread(asyncThread, 0);
		asyncThread = 0;
	}
	for (SDL_Thread *t : asyncZombies)
		SDL_WaitThread(t, 0);
	asyncZombies.clear();

""",
            ),
            (
                "\tSDL_DestroyMutex(streamMut);\n}\n",
                "\tSDL_DestroyMutex(streamMut);\n"
                "\tSDL_DestroyCond(asyncCond);\n"
                "\tSDL_DestroyCond(asyncDoneCond);\n"
                "}\n",
            ),
            (
                "void AudioStream::play(const std::string &filename,\n"
                "                       int volume,\n"
                "                       int pitch,\n"
                "                       double offset)\n"
                "{\n"
                "\tfiniFadeOutInt();\n"
                "\n"
                "\tlockStream();\n"
                "\tif (isMissingAudioStream(filename)) {\n"
                "\t\tunlockStream();\n"
                "\t\treturn;\n"
                "\t}\n",
                """bool AudioStream::asyncPendingLocked() const
{
	return asyncReq.has || (asyncInflight && asyncInflightGen == asyncGen);
}

/* Drops a start that has not happened yet (a decoder being built is thrown away when it is done).
 * An old track muted by play() is stopped, as its ended fade-out would have done, unless keepMute
 * (a new start that replaces the dropped one will switch it off). */
void AudioStream::cancelAsyncLocked(bool keepMute)
{
	++asyncGen;
	if (asyncReq.has)
	{
		SDL_RWclose(&asyncReq.ops);
		asyncReq.has = false;
	}
	if (asyncMutedOld && !keepMute)
	{
		stream.stop();
		setVolume(FadeOut, 1.0f);
		asyncMutedOld = false;
	}
}

/* A play() that found nothing to start: the muted old track is stopped as its fade-out would have done
 * (unless a pending start will switch it off) */
void AudioStream::stopMutedOldLocked()
{
	if (!asyncMutedOld || asyncPendingLocked())
		return;
	stream.stop();
	setVolume(FadeOut, 1.0f);
	asyncMutedOld = false;
}

void AudioStream::flushAsyncLocked()
{
	while (asyncThread && asyncPendingLocked())
		SDL_CondWait(asyncDoneCond, streamMut);
}

void AudioStream::play(const std::string &filename,
                       int volume,
                       int pitch,
                       double offset)
{
	if (!asyncEnabled || offset > 0)
	{
		playSync(filename, volume, pitch, offset);
		return;
	}

	/* [switch2-audio-async-fade] A running fade-out is ended without waiting for its thread (it sleeps
	 * between steps and then stops the old stream: 10-20 ms). The old track is muted at once; the worker
	 * joins the thread and switches the stream. */
	lockStream();
	if (fade.thread)
	{
		fade.reqTerm.set();
		asyncZombies.push_back(fade.thread);
		fade.thread = 0;
		setVolume(FadeOut, 0);
		asyncMutedOld = true;
	}
	unlockStream();
	if (fadeIn.thread)
	{
		fadeIn.rqFini.set();
		SDL_WaitThread(fadeIn.thread, 0);
		fadeIn.thread = 0;
	}

	float _volume = clamp<int>(volume, 0, 100) / 100.0f;
	float _pitch  = clamp<int>(pitch, 50, 150) / 100.0f;

	lockStream();
	if (isMissingAudioStream(filename)) {
		stopMutedOldLocked();
		unlockStream();
		return;
	}
	if (asyncPendingLocked())
	{
		if (filename == asyncTarget && _volume == asyncTargetVol && _pitch == asyncTargetPitch)
		{
			unlockStream();
			return;
		}
	}
	else if (filename == current.filename && stream.queryState() != ALStream::Closed)
	{
		/* Same file: volume / pitch change or restart, no file to open */
		unlockStream();
		playSync(filename, volume, pitch, offset);
		return;
	}
	unlockStream();

	SW2AsyncOpenHandler handler;
	try
	{
		shState->fileSystem().openRead(handler, filename.c_str());
	}
	catch (const Exception &e)
	{
		if (e.type == Exception::NoFileError) {
			markMissingAudioStream(filename);
			lockStream();
			stopMutedOldLocked();
			unlockStream();
			Debug() << "[audio] Skipping missing audio stream:" << filename;
			return;
		}
		throw e;
	}

	if (!handler.haveOps)
	{
		playSync(filename, volume, pitch, offset);
		return;
	}

	lockStream();
	cancelAsyncLocked(true);
	asyncReq.has = true;
	asyncReq.filename = filename;
	asyncReq.volume = volume;
	asyncReq.pitch = pitch;
	asyncReq.offset = offset;
	asyncReq.ops = handler.ops;
	asyncReq.ogg = handler.ogg;
	asyncReq.ext = handler.ext;
	asyncTarget = filename;
	asyncTargetVol = _volume;
	asyncTargetPitch = _pitch;
	if (!asyncThread)
		asyncThread = createSDLThread
			<AudioStream, &AudioStream::asyncThreadFun>(this, fade.threadName + " open");
	SDL_CondSignal(asyncCond);
	unlockStream();
}

void AudioStream::asyncThreadFun()
{
	lockStream();
	while (true)
	{
		while (!asyncQuit && !asyncReq.has)
			SDL_CondWait(asyncCond, streamMut);
		if (asyncQuit)
			break;

		AsyncReq r = asyncReq;
		asyncReq.has = false;
		const uint32_t gen = asyncGen;
		asyncInflight = true;
		asyncInflightGen = gen;
		std::vector<SDL_Thread *> zombies;
		zombies.swap(asyncZombies);
		unlockStream();

		/* Ended fade-out threads (they take the stream lock, so not while holding it) */
		for (SDL_Thread *t : zombies)
			SDL_WaitThread(t, 0);

		ALDataSource *src = 0;
		try
		{
			/* Closes the handle itself when it throws */
			if (r.ogg)
				src = createVorbisSource(r.ops, stream.looped);
			else
				src = createSDLSource(r.ops, r.ext.c_str(), STREAM_BUF_SIZE, stream.looped);
		}
		catch (const Exception &e)
		{
			Debug() << "[audio] Unable to decode audio stream:" << r.filename << e.msg;
		}
		lockStream();
		asyncInflight = false;
		if (gen != asyncGen || asyncQuit)
		{
			delete src;
			SDL_CondBroadcast(asyncDoneCond);
			continue;
		}

		float _volume = clamp<int>(r.volume, 0, 100) / 100.0f;
		float _pitch  = clamp<int>(r.pitch, 50, 150) / 100.0f;

		stream.openPrepared(src);
		if (asyncMutedOld)
		{
			setVolume(FadeOut, 1.0f);
			asyncMutedOld = false;
		}
		setVolume(Base, _volume);
		stream.setPitch(_pitch);

		current.filename = r.filename;
		current.volume = _volume;
		current.pitch = _pitch;

		if (!extPaused)
			stream.play(r.offset);
		else
			noResumeStop = false;
		SDL_CondBroadcast(asyncDoneCond);
	}
	unlockStream();
}

void AudioStream::playSync(const std::string &filename,
                           int volume,
                           int pitch,
                           double offset)
{
	finiFadeOutInt();

	lockStream();
	if (missingAudioStreams.count(filename)) {
		unlockStream();
		return;
	}
	if (asyncEnabled)
		cancelAsyncLocked();
""",
            ),
            (
                "\tlockStream();\n\n\tnoResumeStop = true;\n\n\tstream.stop();",
                "\tlockStream();\n\tcancelAsyncLocked();\n\n\tnoResumeStop = true;\n\n\tstream.stop();",
            ),
            (
                "void AudioStream::fadeOut(int duration)\n{\n\tlockStream();\n",
                "void AudioStream::fadeOut(int duration)\n{\n\tlockStream();\n\tcancelAsyncLocked();\n",
            ),
            (
                "\tlockStream();\n\tstream.play(offset);\n",
                "\tlockStream();\n\tflushAsyncLocked();\n\tstream.play(offset);\n",
            ),
            (
                "double AudioStream::playingOffset()\n{\n\treturn stream.queryOffset();\n",
                "double AudioStream::playingOffset()\n{\n"
                "\tif (asyncThread)\n\t{\n\t\tlockStream();\n\t\tflushAsyncLocked();\n\t\tunlockStream();\n\t}\n"
                "\treturn stream.queryOffset();\n",
            ),
        ],
    )
    patch_file(
        "src/audio/audio.cpp",
        "// [switch2-audio-async-open]",
        [
            (
                "            bgmTracks.push_back(new AudioStream(ALStream::Looped, id.c_str()));\n",
                "            bgmTracks.push_back(new AudioStream(ALStream::Looped, id.c_str()));\n"
                "            bgmTracks.back()->enableAsyncOpen(); // [switch2-audio-async-open]\n",
            ),
            (
                "\t\tmeWatch.state = MeNotPlaying;\n",
                "\t\tbgs.enableAsyncOpen();\n\t\tmeWatch.state = MeNotPlaying;\n",
            ),
        ],
    )


def patch_all(rel: str, marker: str, old: str, new: str) -> None:
    """Replaces every occurrence of `old` (there must be one at least)."""
    p = ROOT / rel
    text = p.read_text(encoding="utf-8").replace("\r\n", "\n")
    if marker in text:
        print(f"[ok] {rel} already patched ({marker})")
        return
    if old not in text:
        raise RuntimeError(f"Pattern not found in {rel}:\n{old[:200]}")
    text = text.replace(old, new)
    p.write_text(text, encoding="utf-8", newline="\n")
    print(f"[patched] {rel} ({marker})")


def patch_controls_keys_minus() -> None:
    # Per-game controls, part 2: the short tap of Minus can be mapped ("buttons": {"Minus": "X"}), and buttons can
    # press keyboard keys instead ("keys": {"L": "Q", "Minus": "F5"}). Holding Minus always opens the Quick Menu.
    core = (
        "// [switch2-controls-keys]\n"
        "int g_sw2MinusMap = -2;           // the Minus tap: -2 the game's own, -1 nothing, else a button\n"
        "std::string g_sw2KeyName[kSw2N + 1];  // key a source presses instead (index kSw2N: the Minus tap)\n"
        "bool g_sw2MinusPulse = false;\n"
        "std::set<int> g_sw2HeldKeys;      // scancodes pressed for a button\n"
        "\n"
        "const char *const kSw2KeyNames[] = {\n"
        "    \"Enter\", \"Escape\", \"Space\", \"Shift\", \"Ctrl\", \"Alt\", \"Tab\", \"Backspace\", \"Up\", \"Down\", \"Left\", \"Right\",\n"
        "    \"PageUp\", \"PageDown\", \"Home\", \"End\", \"Insert\", \"Delete\",\n"
        "    \"A\", \"B\", \"C\", \"D\", \"E\", \"F\", \"G\", \"H\", \"I\", \"J\", \"K\", \"L\", \"M\", \"N\", \"O\", \"P\", \"Q\", \"R\", \"S\", \"T\", \"U\",\n"
        "    \"V\", \"W\", \"X\", \"Y\", \"Z\", \"0\", \"1\", \"2\", \"3\", \"4\", \"5\", \"6\", \"7\", \"8\", \"9\",\n"
        "    \"F1\", \"F2\", \"F3\", \"F4\", \"F5\", \"F6\", \"F7\", \"F8\", \"F9\", \"F10\", \"F11\", \"F12\",\n"
        "};\n"
        "\n"
        "// SDL scancode of a key name of the list above (0 = not one of them)\n"
        "int sw2KeyScancode(const std::string &n) {\n"
        "    bool known = false;\n"
        "    for (const char *k : kSw2KeyNames) known = known || n == k;\n"
        "    if (!known) return 0;\n"
        "    const char *sdl = n == \"Enter\" ? \"Return\" : n == \"Shift\" ? \"Left Shift\" : n == \"Ctrl\" ? \"Left Ctrl\"\n"
        "                    : n == \"Alt\" ? \"Left Alt\" : n.c_str();\n"
        "    const SDL_Scancode sc = SDL_GetScancodeFromName(sdl);\n"
        "    return sc == SDL_SCANCODE_UNKNOWN ? 0 : (int)sc;\n"
        "}\n"
        "\n"
        "int sw2SourceIndex(const std::string &n) { return n == \"Minus\" ? kSw2N : sw2Index(n); }\n"
        "\n"
        "void sw2RecomputeActive() {\n"
        "    g_sw2MapActive = g_sw2MinusMap != -2;\n"
        "    for (int i = 0; i < kSw2N; i++) g_sw2MapActive = g_sw2MapActive || g_sw2Map[i] != i;\n"
        "    for (int i = 0; i <= kSw2N; i++) g_sw2MapActive = g_sw2MapActive || !g_sw2KeyName[i].empty();\n"
        "}\n"
        "\n"
        "void sw2LoadButtonMap() {\n"
        "    for (int i = 0; i < kSw2N; i++) g_sw2Map[i] = i;\n"
        "    g_sw2MinusMap = -2;\n"
        "    for (auto &k : g_sw2KeyName) k.clear();\n"
        "    std::string text;\n"
        "    for (const char *name : {\"sw2rpgmgl.json\", \"mv-loader.json\"}) {\n"
        "        std::ifstream in(name, std::ios::binary);\n"
        "        if (!in) continue;\n"
        "        std::stringstream ss;\n"
        "        ss << in.rdbuf();\n"
        "        text = ss.str();\n"
        "        break;\n"
        "    }\n"
        "    if (text.empty()) return;\n"
        "    try {\n"
        "        json5pp::value v = json5pp::parse5(text);\n"
        "        if (!v.is_object()) return;\n"
        "        auto &o = v.as_object();\n"
        "        auto it = o.find(\"buttons\");\n"
        "        if (it != o.end() && it->second.is_object()) {\n"
        "            for (auto &kv : it->second.as_object()) {\n"
        "                const int p = sw2SourceIndex(kv.first);\n"
        "                if (p < 0 || !kv.second.is_string()) continue;\n"
        "                const std::string t = kv.second.as_string();\n"
        "                const int l = (t == \"None\") ? -1 : sw2Index(t);\n"
        "                if (l == -2) continue;\n"
        "                if (p == kSw2N) g_sw2MinusMap = l;\n"
        "                else g_sw2Map[p] = l;\n"
        "            }\n"
        "        }\n"
        "        auto kit = o.find(\"keys\");\n"
        "        if (kit != o.end() && kit->second.is_object()) {\n"
        "            for (auto &kv : kit->second.as_object()) {\n"
        "                const int p = sw2SourceIndex(kv.first);\n"
        "                if (p < 0 || !kv.second.is_string() || !sw2KeyScancode(kv.second.as_string())) continue;\n"
        "                g_sw2KeyName[p] = kv.second.as_string();\n"
        "            }\n"
        "        }\n"
        "    } catch (...) {\n"
        "        Debug() << \"[buttons] could not read sw2rpgmgl.json\";\n"
        "        return;\n"
        "    }\n"
        "    sw2RecomputeActive();\n"
        "    if (g_sw2MapActive) Debug() << \"[buttons] per-game controls active\";\n"
        "}\n"
        "\n"
        "void sw2ApplyButtonMap(bool *outB, int *outA) {\n"
        "    memcpy(outB, g_sw2PhysB, sizeof(g_sw2PhysB));\n"
        "    memcpy(outA, g_sw2PhysA, sizeof(g_sw2PhysA));\n"
        "    if (!g_sw2MapActive) return;\n"
        "    for (int i = 0; i < kSw2N; i++) {\n"
        "        if (kSw2Srcs[i].axis) outA[kSw2Srcs[i].idx] = 0;\n"
        "        else outB[kSw2Srcs[i].idx] = false;\n"
        "    }\n"
        "    auto press = [&](int l, int val) {\n"
        "        const Sw2Src &d = kSw2Srcs[l];\n"
        "        if (d.axis) { if (val > outA[d.idx]) outA[d.idx] = val; }\n"
        "        else if (val > 0x4000) outB[d.idx] = true;\n"
        "    };\n"
        "    for (int p = 0; p < kSw2N; p++) {\n"
        "        const int l = g_sw2Map[p];\n"
        "        if (l < 0 || !g_sw2KeyName[p].empty()) continue;  // a button with a key is no button\n"
        "        const Sw2Src &s = kSw2Srcs[p];\n"
        "        press(l, s.axis ? g_sw2PhysA[s.idx] : (g_sw2PhysB[s.idx] ? 32767 : 0));\n"
        "    }\n"
        "    if (g_sw2MinusPulse && g_sw2MinusMap >= 0 && g_sw2KeyName[kSw2N].empty()) press(g_sw2MinusMap, 32767);\n"
        "}\n"
        "\n"
        "// Presses / releases the keyboard keys of the buttons that have one\n"
        "void sw2ApplyKeys(uint8_t *keyStates) {\n"
        "    std::set<int> want;\n"
        "    for (int p = 0; p <= kSw2N; p++) {\n"
        "        if (g_sw2KeyName[p].empty()) continue;\n"
        "        bool down;\n"
        "        if (p == kSw2N) down = g_sw2MinusPulse;\n"
        "        else down = kSw2Srcs[p].axis ? g_sw2PhysA[kSw2Srcs[p].idx] > 0x4000 : g_sw2PhysB[kSw2Srcs[p].idx];\n"
        "        const int sc = sw2KeyScancode(g_sw2KeyName[p]);\n"
        "        if (down && sc) want.insert(sc);\n"
        "    }\n"
        "    for (int sc : g_sw2HeldKeys) if (!want.count(sc)) keyStates[sc] = 0;\n"
        "    for (int sc : want) keyStates[sc] = 1;\n"
        "    g_sw2HeldKeys = want;\n"
        "}\n"
    )
    patch_between(
        "src/eventthread.cpp",
        "// [switch2-controls-keys]",
        "void sw2LoadButtonMap() {\n",
        "        else if (val > 0x4000) outB[d.idx] = true;\n    }\n}\n",
        core,
    )
    patch_file(
        "src/eventthread.cpp",
        "// [switch2-controls-keys-set]",
        [("#include <sstream>\nnamespace {\n", "#include <sstream>\n#include <set>\n// [switch2-controls-keys-set]\nnamespace {\n")],
    )
    patch_all(
        "src/eventthread.cpp",
        "sw2ApplyKeys(keyStates);",
        "                switch_controls_update(controllerState.buttons, controllerState.axes, keyStates);\n",
        "                switch_controls_update(controllerState.buttons, controllerState.axes, keyStates);\n"
        "                sw2ApplyKeys(keyStates);\n",
    )
    api = (
        "// [switch2-controls-keys-api] the Quick Menu's Controls page (binding/input-binding.cpp)\n"
        "static void sw2SaveControls() {\n"
        "    std::string text, source;\n"
        "    for (const char *f : {\"sw2rpgmgl.json\", \"mv-loader.json\"}) {\n"
        "        std::ifstream in(f, std::ios::binary);\n"
        "        if (!in) continue;\n"
        "        std::stringstream ss;\n"
        "        ss << in.rdbuf();\n"
        "        text = ss.str();\n"
        "        source = f;\n"
        "        break;\n"
        "    }\n"
        "    json5pp::value root = json5pp::object({});\n"
        "    if (!text.empty()) {\n"
        "        try {\n"
        "            root = json5pp::parse5(text);\n"
        "        } catch (...) {\n"
        "            Debug() << \"[buttons] sw2rpgmgl.json is not valid JSON; not saved\";\n"
        "            return;\n"
        "        }\n"
        "        if (!root.is_object()) return;\n"
        "    }\n"
        "    json5pp::value buttons = json5pp::object({});\n"
        "    json5pp::value keys = json5pp::object({});\n"
        "    for (int i = 0; i < kSw2N; i++) {\n"
        "        if (g_sw2Map[i] == i) continue;\n"
        "        buttons.as_object()[kSw2Srcs[i].name] =\n"
        "            json5pp::value(std::string(g_sw2Map[i] < 0 ? \"None\" : kSw2Srcs[g_sw2Map[i]].name));\n"
        "    }\n"
        "    if (g_sw2MinusMap != -2)\n"
        "        buttons.as_object()[\"Minus\"] =\n"
        "            json5pp::value(std::string(g_sw2MinusMap < 0 ? \"None\" : kSw2Srcs[g_sw2MinusMap].name));\n"
        "    for (int i = 0; i <= kSw2N; i++) {\n"
        "        if (!g_sw2KeyName[i].empty())\n"
        "            keys.as_object()[i == kSw2N ? \"Minus\" : kSw2Srcs[i].name] = json5pp::value(g_sw2KeyName[i]);\n"
        "    }\n"
        "    auto &o = root.as_object();\n"
        "    if (buttons.as_object().empty()) o.erase(\"buttons\");\n"
        "    else o[\"buttons\"] = buttons;\n"
        "    if (keys.as_object().empty()) o.erase(\"keys\");\n"
        "    else o[\"keys\"] = keys;\n"
        "    if (o.empty()) {\n"
        "        remove(\"sw2rpgmgl.json\");\n"
        "    } else {\n"
        "        {\n"
        "            std::ofstream out(\"sw2rpgmgl.json.tmp\", std::ios::binary | std::ios::trunc);\n"
        "            out << root.stringify() << \"\\n\";\n"
        "            if (!out) { Debug() << \"[buttons] could not write sw2rpgmgl.json\"; return; }\n"
        "        }\n"
        "        remove(\"sw2rpgmgl.json\");\n"
        "        rename(\"sw2rpgmgl.json.tmp\", \"sw2rpgmgl.json\");\n"
        "    }\n"
        "    if (source == \"mv-loader.json\") remove(\"mv-loader.json\");\n"
        "    Debug() << \"[buttons] saved the controls\";\n"
        "}\n"
        "\n"
        "static void sw2Reapply() {\n"
        "    sw2RecomputeActive();\n"
        "    sw2ApplyButtonMap(EventThread::controllerState.buttons, EventThread::controllerState.axes);\n"
        "    sw2ApplyKeys(EventThread::keyStates);\n"
        "}\n"
        "\n"
        "const char *sw2_button_target(const char *name) {\n"
        "    static std::string out;\n"
        "    out.clear();\n"
        "    const int p = sw2SourceIndex(name ? name : \"\");\n"
        "    if (p == kSw2N) {\n"
        "        if (g_sw2MinusMap != -2) out = g_sw2MinusMap < 0 ? \"None\" : kSw2Srcs[g_sw2MinusMap].name;\n"
        "    } else if (p >= 0 && g_sw2Map[p] != p) {\n"
        "        out = g_sw2Map[p] < 0 ? \"None\" : kSw2Srcs[g_sw2Map[p]].name;\n"
        "    }\n"
        "    return out.c_str();\n"
        "}\n"
        "\n"
        "const char *sw2_key_target(const char *name) {\n"
        "    const int p = sw2SourceIndex(name ? name : \"\");\n"
        "    return p >= 0 ? g_sw2KeyName[p].c_str() : \"\";\n"
        "}\n"
        "\n"
        "bool sw2_phys_button(const char *name) {\n"
        "    const int p = sw2Index(name ? name : \"\");\n"
        "    if (p < 0) return false;\n"
        "    const Sw2Src &s = kSw2Srcs[p];\n"
        "    return s.axis ? g_sw2PhysA[s.idx] > 0x4000 : g_sw2PhysB[s.idx];\n"
        "}\n"
        "\n"
        "bool sw2_set_button_target(const char *name, const char *target) {\n"
        "    const int p = sw2SourceIndex(name ? name : \"\");\n"
        "    if (p < 0) return false;\n"
        "    const std::string t = target ? target : \"\";\n"
        "    const int l = t.empty() ? -2 : (t == \"None\" ? -1 : sw2Index(t));\n"
        "    if (!t.empty() && l == -2) return false;\n"
        "    if (p == kSw2N) g_sw2MinusMap = l;\n"
        "    else g_sw2Map[p] = l == -2 ? p : l;\n"
        "    sw2Reapply();\n"
        "    sw2SaveControls();\n"
        "    return true;\n"
        "}\n"
        "\n"
        "bool sw2_set_key(const char *name, const char *key) {\n"
        "    const int p = sw2SourceIndex(name ? name : \"\");\n"
        "    if (p < 0) return false;\n"
        "    const std::string k = key ? key : \"\";\n"
        "    if (!k.empty() && !sw2KeyScancode(k)) return false;\n"
        "    g_sw2KeyName[p] = k;\n"
        "    sw2Reapply();\n"
        "    sw2SaveControls();\n"
        "    return true;\n"
        "}\n"
        "\n"
        "bool sw2_minus_mapped() { return g_sw2MinusMap != -2 || !g_sw2KeyName[kSw2N].empty(); }\n"
        "\n"
        "void sw2_set_minus_pulse(bool on) {\n"
        "    if (g_sw2MinusPulse == on) return;\n"
        "    g_sw2MinusPulse = on;\n"
        "    sw2ApplyButtonMap(EventThread::controllerState.buttons, EventThread::controllerState.axes);\n"
        "    sw2ApplyKeys(EventThread::keyStates);\n"
        "}\n"
    )
    patch_between(
        "src/eventthread.cpp",
        "// [switch2-controls-keys-api]",
        "const char *sw2_button_target(const char *name) {\n",
        "    Debug() << \"[buttons] saved:\" << name << \"->\" << (t.empty() ? std::string(\"default\") : t);\n"
        "    return true;\n}\n",
        api,
    )
    patch_file(
        "binding/input-binding.cpp",
        "// [switch2-controls-keys-ruby]",
        [
            (
                "RB_METHOD(inputSw2PhysPress) {\n",
                "// [switch2-controls-keys-ruby]\n"
                "const char *sw2_key_target(const char *name);\n"
                "bool sw2_set_key(const char *name, const char *key);\n"
                "bool sw2_minus_mapped();\n"
                "void sw2_set_minus_pulse(bool on);\n"
                "\n"
                "RB_METHOD(inputSw2KeyTarget) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    char *name = 0;\n"
                "    rb_get_args(argc, argv, \"z\", &name RB_ARG_END);\n"
                "    return rb_str_new_cstr(sw2_key_target(name));\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2SetKey) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    char *name = 0, *key = 0;\n"
                "    rb_get_args(argc, argv, \"zz\", &name, &key RB_ARG_END);\n"
                "    return rb_bool_new(sw2_set_key(name, key));\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2MinusMapped) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    return rb_bool_new(sw2_minus_mapped());\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2MinusPulse) {\n"
                "    RB_UNUSED_PARAM;\n"
                "    bool on = false;\n"
                "    rb_get_args(argc, argv, \"b\", &on RB_ARG_END);\n"
                "    sw2_set_minus_pulse(on);\n"
                "    return Qnil;\n"
                "}\n"
                "\n"
                "RB_METHOD(inputSw2PhysPress) {\n",
            ),
            (
                '    _rb_define_module_function(module, "sw2_phys_press?", inputSw2PhysPress);\n',
                '    _rb_define_module_function(module, "sw2_phys_press?", inputSw2PhysPress);\n'
                '    _rb_define_module_function(module, "sw2_key_target", inputSw2KeyTarget);\n'
                '    _rb_define_module_function(module, "sw2_set_key", inputSw2SetKey);\n'
                '    _rb_define_module_function(module, "sw2_minus_mapped?", inputSw2MinusMapped);\n'
                '    _rb_define_module_function(module, "sw2_minus_pulse", inputSw2MinusPulse);\n',
            ),
        ],
    )

    # Ruby: the tap pulse and the Controls page with two views
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-minus-tap-map]",
        [
            (
                "\t\t$__sw2_minus_tap_frames = $__sw2_minus_tap_frames.to_i - 1 if $__sw2_minus_tap_frames.to_i > 0\n",
                "\t\t$__sw2_minus_tap_frames = $__sw2_minus_tap_frames.to_i - 1 if $__sw2_minus_tap_frames.to_i > 0\n"
                "\t\t# [switch2-minus-tap-map] the tap, mapped to a button or key in Controls: pressed for a few frames\n"
                "\t\tif Input.respond_to?(:sw2_minus_pulse)\n"
                "\t\t\tpulse = @minus_pulse.to_i > 0\n"
                "\t\t\tInput.sw2_minus_pulse(pulse) if pulse || @minus_pulsing\n"
                "\t\t\t@minus_pulsing = pulse\n"
                "\t\t\t@minus_pulse -= 1 if pulse\n"
                "\t\tend\n",
            ),
            (
                "\t\t\t$__sw2_minus_tap_frames = 3 if @menu_hold_t0 && !@menu_hold_fired\n",
                "\t\t\tif @menu_hold_t0 && !@menu_hold_fired\n"
                "\t\t\t\tif Input.respond_to?(:sw2_minus_mapped?) && Input.sw2_minus_mapped?\n"
                "\t\t\t\t\t@minus_pulse = 4\n"
                "\t\t\t\telse\n"
                "\t\t\t\t\t$__sw2_minus_tap_frames = 3\n"
                "\t\t\t\tend\n"
                "\t\t\tend\n",
            ),
        ],
    )
    new_page = _tabs("""    # [switch2-controls-views] Controls page: Buttons and Keyboard views (L / R or the first row)
    CONTROL_BUTTONS = [["A", "A"], ["B", "B"], ["X", "X"], ["Y", "Y"], ["L", "L"], ["R", "R"], ["ZL", "ZL"],
                       ["ZR", "ZR"], ["Plus", "+"], ["LStick", "L3"], ["RStick", "R3"], ["Minus", "- (tap)"]]
    BUTTON_TARGETS = CONTROL_BUTTONS[0...-1].map { |n, _| n }
    KEY_NAMES = %w[Enter Escape Space Shift Ctrl Alt Tab Backspace Up Down Left Right PageUp PageDown Home End
                   Insert Delete] + ("A".."Z").to_a + ("0".."9").to_a + (1..12).map { |i| "F#{i}" }

    def self.controls_available?
        Input.respond_to?(:sw2_button_target)
    end

    # A press of a real button (the menu works whatever the game's button map is)
    def self.phys_trigger?(name)
        @phys_prev ||= {}
        now = Input.sw2_phys_press?(name)
        was = @phys_prev[name]
        @phys_prev[name] = now
        now && !was
    end

    def self.menu_a?
        controls_available? ? phys_trigger?("A") : raw_trigger?(:C, Input::C)
    end

    def self.menu_b?
        controls_available? ? phys_trigger?("B") : raw_trigger?(:B, Input::B)
    end

    def self.prime_menu_buttons
        return unless controls_available?
        %w[A B X L R].each { |b| phys_trigger?(b) }
    end

    def self.key_of(name)
        Input.respond_to?(:sw2_key_target) ? Input.sw2_key_target(name).to_s : ""
    end

    def self.control_value(name, view)
        k = key_of(name)
        return(k.empty? ? "Default (button)" : k) if view == :keys
        return "Key #{k}" unless k.empty?
        t = Input.sw2_button_target(name)
        return(name == "Minus" ? "Default (game)" : "Default") if t.nil? || t.empty?
        return "Nothing" if t == "None"
        (CONTROL_BUTTONS.find { |n, _| n == t } || [t, t])[1]
    end

    def self.change_control(name, dir, view)
        if view == :keys
            opts = [""] + KEY_NAMES
            Input.sw2_set_key(name, opts[((opts.index(key_of(name)) || 0) + dir) % opts.length])
        else
            opts = name == "Minus" ? [""] + BUTTON_TARGETS + ["None"] : BUTTON_TARGETS + ["None"]
            t = Input.sw2_button_target(name)
            cur = (t.nil? || t.empty?) ? (name == "Minus" ? "" : name) : t
            nxt = opts[((opts.index(cur) || 0) + dir) % opts.length]
            Input.sw2_set_key(name, "") if Input.respond_to?(:sw2_set_key)  # a button takes the key away
            Input.sw2_set_button(name, nxt == name ? "" : nxt)
        end
    end

    def self.clear_control(name, view)
        view == :keys ? Input.sw2_set_key(name, "") : Input.sw2_set_button(name, "")
    end

    def self.run_controls_page(bmp)
        sel = 0
        view = :buttons
        keys_ok = Input.respond_to?(:sw2_set_key)
        n = CONTROL_BUTTONS.length + 3
        draw = lambda do
            rows = ["View:   #{sel == 0 ? '<  ' : ''}#{view == :buttons ? 'Buttons' : 'Keyboard'}#{sel == 0 ? '  >' : ''}"]
            CONTROL_BUTTONS.each_with_index do |(name, label), i|
                v = control_value(name, view)
                rows << "#{label}:   #{sel == i + 1 ? "<  #{v}  >" : v}"
            end
            rows << (view == :buttons ? "Reset Buttons to Default" : "Reset Keys to Default")
            rows << "Back"
            title = view == :buttons ? "Controls - Buttons" : "Controls - Keyboard"
            hint = view == :buttons ? "What each button does. Hold (-): this menu.  L/R: Keyboard  X: Default  B: Back" :
                                      "A key a button presses instead.  L/R: Buttons  X: Default  B: Back"
            draw_menu_panel(bmp, title, hint, rows, sel)
        end
        draw.call
        prime_menu_buttons
        loop do
            Graphics.__switch_update
            raw_update
            a = phys_trigger?("A")
            b = phys_trigger?("B")
            x = phys_trigger?("X")
            lr = phys_trigger?("L") | phys_trigger?("R")
            return if b
            left = raw_repeat?(:LEFT, Input::LEFT)
            right = raw_repeat?(:RIGHT, Input::RIGHT)
            name = sel >= 1 && sel <= CONTROL_BUTTONS.length ? CONTROL_BUTTONS[sel - 1][0] : nil
            if keys_ok && (lr || (sel == 0 && (a || left || right)))
                view = view == :buttons ? :keys : :buttons
            elsif raw_repeat?(:UP, Input::UP)
                sel = (sel - 1) % n
            elsif raw_repeat?(:DOWN, Input::DOWN)
                sel = (sel + 1) % n
            elsif name && left
                change_control(name, -1, view)
            elsif name && right
                change_control(name, 1, view)
            elsif name && x
                clear_control(name, view)
            elsif a
                return if sel == n - 1
                if sel == n - 2
                    CONTROL_BUTTONS.each { |nm, _| clear_control(nm, view) }
                elsif name
                    change_control(name, 1, view)
                end
            else
                next
            end
            draw.call
        end
    end
""")
    patch_between(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-controls-views]",
        "\tCONTROL_BUTTONS = [[",
        "\t\t\telse\n\t\t\t\tnext\n\t\t\tend\n\t\t\tdraw.call\n\t\tend\n\tend\n",
        new_page,
    )


def patch_controls_controller_view() -> None:
    # The "Buttons" view is called "Controller"; X / Reset there also take a button's key away.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-controls-controller-view]",
        [
            (
                "\t\tview == :keys ? Input.sw2_set_key(name, \"\") : Input.sw2_set_button(name, \"\")\n",
                "\t\t# [switch2-controls-controller-view] Controller view: plain default (no other button, no key)\n"
                "\t\tInput.sw2_set_key(name, \"\") if Input.respond_to?(:sw2_set_key)\n"
                "\t\tInput.sw2_set_button(name, \"\") unless view == :keys\n",
            ),
            ("view == :buttons ? 'Buttons' : 'Keyboard'", "view == :buttons ? 'Controller' : 'Keyboard'"),
            ("\"Reset Buttons to Default\"", "\"Reset All to Default\""),
            ("\"Controls - Buttons\"", "\"Controls - Controller\""),
            ("presses instead.  L/R: Buttons  X: Default", "presses instead.  L/R: Controller  X: Default"),
        ],
    )


def patch_missing_font_system_font() -> None:
    # A font the game names but doesn't ship (VL Gothic came with the VX Ace RTP): the built-in fallback is
    # Liberation Sans, which has no Japanese, so Japanese text was drawn as empty boxes. Use the Switch system
    # font instead (Latin and Japanese). Arial requests still go to Liberation Sans (same widths, pickFontName).
    patch_file(
        "src/display/font.cpp",
        "// [switch2-missing-font-system]",
        [
            (
                "\tconst bool sw2Ui = family == \"sw2rpgmgl ui\" && sw2_ui_font_data(&sw2UiData, &sw2UiSize);\n",
                "\tbool sw2Ui = family == \"sw2rpgmgl ui\" && sw2_ui_font_data(&sw2UiData, &sw2UiSize);\n",
            ),
            (
                "\tif (req->empty() && !sw2Ui)\n"
                "\t{\n",
                "\tif (req->empty() && !sw2Ui)\n"
                "\t{\n"
                "#ifdef __SWITCH__\n"
                "\t\t// [switch2-missing-font-system] the Switch system font (has Japanese) instead of the built-in one\n"
                "\t\tif (sw2_ui_font_data(&sw2UiData, &sw2UiSize))\n"
                "\t\t{\n"
                "\t\t\tsw2Ui = true;\n"
                "\t\t\tfamily = \"sw2rpgmgl ui\";\n"
                "\t\t}\n"
                "\t\telse\n"
                "#endif\n",
            ),
        ],
    )


def patch_ui_font_present() -> None:
    # Font.name = "SW2RPGMGL UI" must count as an existing font; otherwise mkxp falls back to the
    # built-in font and logs "Primary font not found" every time the Quick Menu / HUD sets the name.
    patch_file(
        "src/display/font.cpp",
        "// [switch2-ui-font-present]",
        [
            (
                "\tconst FontSet &set = p->sets[family];\n"
                "\n"
                "\treturn !set->empty();\n",
                "#ifdef __SWITCH__\n"
                "\t// [switch2-ui-font-present] the Switch system font (switch/switch_pickerui.cpp)\n"
                "\tif (family == \"sw2rpgmgl ui\")\n"
                "\t{\n"
                "\t\tconst void *data = nullptr;\n"
                "\t\tsize_t size = 0;\n"
                "\t\tif (sw2_ui_font_data(&data, &size))\n"
                "\t\t\treturn true;\n"
                "\t}\n"
                "#endif\n"
                "\n"
                "\tconst FontSet &set = p->sets[family];\n"
                "\n"
                "\treturn !set->empty();\n",
            ),
        ],
    )


def patch_perf_trace_stutter() -> None:
    # The slow-frame tracer: also on with sdmc:/switch/SW2RPGMGL/debug.txt, and it logs short
    # stutters too (a frame over 1.6x the game's frame time, e.g. 40 ms at 40 FPS) instead of 80 ms+.
    patch_file(
        "switch/romfs-root/preload/perf_trace.rb",
        "# [switch2-perf-stutter]",
        [
            (
                'if File.exist?("sdmc:/switch/mkxp-z/debug.txt")\n',
                '# [switch2-perf-stutter] also sdmc:/switch/SW2RPGMGL/debug.txt; short stutters are logged too\n'
                'if File.exist?("sdmc:/switch/SW2RPGMGL/debug.txt") || File.exist?("sdmc:/switch/mkxp-z/debug.txt")\n',
            ),
            (
                "\t\tSLOW = 0.08\n",
                "\t\tSLOW = 0.08\n"
                "\n"
                "\t\tdef self.slow_limit\n"
                "\t\t\trate = (Graphics.frame_rate rescue 60).to_f\n"
                "\t\t\trate = 60.0 if rate <= 0\n"
                "\t\t\t[1.6 / rate, 0.03].max\n"
                "\t\tend\n",
            ),
            (
                "\t\t\tif @last && t - @last > SLOW\n",
                "\t\t\tif @last && t - @last > slow_limit\n",
            ),
        ],
    )


def patch_perf_trace_prepend() -> None:
    # win32api_stub.rb prepends path fixes to File / Dir / FileTest / IO. Aliasing a prepended method and
    # redefining it below the prepend makes its `super` loop back forever (SystemStackError at boot with
    # debug.txt on). Time those through a prepended module as well.
    patch_file(
        "switch/romfs-root/preload/perf_trace.rb",
        "# [switch2-perf-prepend]",
        [
            (
                "\t\tdef self.wrap(owner, names, label)\n"
                "\t\t\tnames.each do |name|\n",
                "\t\tdef self.wrap(owner, names, label)\n"
                "\t\t\t# [switch2-perf-prepend] a class with a prepended module (the path fixes) is timed\n"
                "\t\t\t# through another prepended module; aliasing there makes super loop forever\n"
                "\t\t\tif owner.ancestors.first != owner\n"
                "\t\t\t\tmod = Module.new\n"
                "\t\t\t\tnames.each do |name|\n"
                "\t\t\t\t\tnext unless owner.method_defined?(name) || owner.private_method_defined?(name)\n"
                "\t\t\t\t\tkey = \"#{label}#{name}\"\n"
                "\t\t\t\t\tmod.send(:define_method, name) do |*args, **kw, &blk|\n"
                "\t\t\t\t\t\tSwitchPerf.time(key, args[0]) { super(*args, **kw, &blk) }\n"
                "\t\t\t\t\tend\n"
                "\t\t\t\tend\n"
                "\t\t\t\towner.prepend(mod)\n"
                "\t\t\t\treturn\n"
                "\t\t\tend\n"
                "\t\t\tnames.each do |name|\n",
            ),
        ],
    )


def patch_perf_trace_game_probes() -> None:
    # Slow frames whose time is the game's own Ruby code: once the map scene runs, time a list of common
    # RPG Maker / Pokemon Essentials methods (map, events, sprites, windows, text) and log the slowest.
    probes = (
        "\t# [switch2-perf-probes] the game's own methods, timed once the map scene runs (inclusive times)\n"
        "\tmodule SwitchPerf\n"
        "\t\tPROBES = {\n"
        "\t\t\t\"Scene_Map\" => %i[updateSpritesets updateMaps showLocationWindow transfer_player createSpritesets],\n"
        "\t\t\t\"Spriteset_Map\" => %i[initialize update dispose],\n"
        "\t\t\t\"Spriteset_Global\" => %i[update],\n"
        "\t\t\t\"Game_Map\" => %i[update refresh setup],\n"
        "\t\t\t\"PokemonMapFactory\" => %i[updateMaps setMapChanged setup],\n"
        "\t\t\t\"Game_Player\" => %i[update],\n"
        "\t\t\t\"Game_Event\" => %i[update refresh],\n"
        "\t\t\t\"Game_Character\" => %i[update],\n"
        "\t\t\t\"Interpreter\" => %i[update setup],\n"
        "\t\t\t\"Sprite_Character\" => %i[initialize update],\n"
        "\t\t\t\"Sprite_Reflection\" => %i[update],\n"
        "\t\t\t\"TilemapRenderer\" => %i[update refresh],\n"
        "\t\t\t\"LocationWindow\" => %i[initialize update],\n"
        "\t\t\t\"SpriteWindow_Base\" => %i[initialize update privRefresh],\n"
        "\t\t\t\"Window_AdvancedTextPokemon\" => %i[initialize text= refresh resizeToFit],\n"
        "\t\t\t\"Window_UnformattedTextPokemon\" => %i[initialize refresh],\n"
        "\t\t\t\"Game_Screen\" => %i[update],\n"
        "\t\t\t\"Game_System\" => %i[update],\n"
        "\t\t\t\"Object\" => %i[getFormattedText drawFormattedChars pbDayNightTint pbUpdateSceneMap pbMapInterpreter\n"
        "\t\t\t                pbGetTileset pbGetAutotile pbResolveBitmap pbGetTileBitmap],\n"
        "\t\t\t\"Kernel.\" => %i[pbOnSpritesetCreate pbOnStartingMap],\n"
        "\t\t\t\"ReflectedSprite\" => %i[initialize update],\n"
        "\t\t\t\"Sprite_Picture\" => %i[initialize update],\n"
        "\t\t\t\"AnimatedPlane\" => %i[initialize update],\n"
        "\t\t\t\"AnimatedBitmap\" => %i[initialize update],\n"
        "\t\t\t\"BushBitmap\" => %i[initialize],\n"
        "\t\t\t\"Events\" => %i[onMapUpdate onSpritesetCreate],\n"
        "\t\t}\n"
        "\t\t@game_times = Hash.new(0.0)\n"
        "\t\t@game_counts = Hash.new(0)\n"
        "\t\t@probes_done = false\n"
        "\n"
        "\t\tdef self.install_probes\n"
        "\t\t\t@probes_done = true\n"
        "\t\t\tPROBES.each do |cname, names|\n"
        "\t\t\t\tsingle = cname.end_with?(\".\")\n"
        "\t\t\t\tklass = Object.const_get(cname.chomp(\".\")) rescue nil\n"
        "\t\t\t\tnext unless klass.is_a?(Module)\n"
        "\t\t\t\tklass = klass.singleton_class if single\n"
        "\t\t\t\tmod = Module.new\n"
        "\t\t\t\tnames.each do |name|\n"
        "\t\t\t\t\tnext unless klass.method_defined?(name) || klass.private_method_defined?(name)\n"
        "\t\t\t\t\tnext if cname == \"Object\" && name.to_s.empty?\n"
        "\t\t\t\t\tkey = cname == \"Object\" ? name.to_s : single ? \"#{cname}#{name}\" : \"#{cname}##{name}\"\n"
        "\t\t\t\t\tpriv = klass.private_method_defined?(name)\n"
        "\t\t\t\t\tmod.send(:define_method, name) do |*args, **kw, &blk|\n"
        "\t\t\t\t\t\tt = SwitchPerf.now\n"
        "\t\t\t\t\t\tbegin\n"
        "\t\t\t\t\t\t\tsuper(*args, **kw, &blk)\n"
        "\t\t\t\t\t\tensure\n"
        "\t\t\t\t\t\t\tSwitchPerf.game_time(key, SwitchPerf.now - t)\n"
        "\t\t\t\t\t\tend\n"
        "\t\t\t\t\tend\n"
        "\t\t\t\t\tmod.send(:private, name) if priv\n"
        "\t\t\t\tend\n"
        "\t\t\t\tklass.prepend(mod)\n"
        "\t\t\tend\n"
        "\t\t\tputs \"[perf] timing the game's map, sprite and window methods\"\n"
        "\t\trescue StandardError => e\n"
        "\t\t\tputs \"[perf] probes not installed: #{e.class}: #{e.message}\"\n"
        "\t\tend\n"
        "\n"
        "\t\tdef self.game_time(key, dt)\n"
        "\t\t\t@game_times[key] += dt\n"
        "\t\t\t@game_counts[key] += 1\n"
        "\t\tend\n"
        "\n"
        "\t\tdef self.game_summary\n"
        "\t\t\treturn nil if @game_times.empty?\n"
        "\t\t\t@game_times.sort_by { |_, v| -v }.first(8).map do |k, v|\n"
        "\t\t\t\tformat(\"%s=%dms(%d)\", k, v * 1000, @game_counts[k])\n"
        "\t\t\tend.join(\" \")\n"
        "\t\tend\n"
        "\n"
        "\t\tdef self.game_clear\n"
        "\t\t\tinstall_probes if !@probes_done && defined?(::Scene_Map) && $scene.is_a?(::Scene_Map)\n"
        "\t\t\t@game_times.clear\n"
        "\t\t\t@game_counts.clear\n"
        "\t\tend\n"
        "\tend\n"
        "\n"
    )
    patch_file(
        "switch/romfs-root/preload/perf_trace.rb",
        "# [switch2-perf-probes]",
        [
            (
                "\t\t\t\tline << \" major_gc_in=#{@major_in.join(\",\")}\" unless @major_in.empty?\n",
                "\t\t\t\tline << \" major_gc_in=#{@major_in.join(\",\")}\" unless @major_in.empty?\n"
                "\t\t\t\tgame = SwitchPerf.game_summary\n"
                "\t\t\t\tline << \" || game: #{game}\" if game\n",
            ),
            (
                "\t\t\t@major_in.clear\n",
                "\t\t\t@major_in.clear\n"
                "\t\t\tSwitchPerf.game_clear\n",
            ),
            (
                "\tputs \"[perf] tracing slow frames\"\nend\n",
                probes + "\tputs \"[perf] tracing slow frames\"\nend\n",
            ),
        ],
    )


def patch_log_level() -> None:
    # Basic / Advanced log (launcher game settings: "log": "advanced"). Basic filters the noise out of mkxpz.log.
    filter_code = '// [switch2-log-level] Basic / Advanced log, set per game in the launcher ("log": "advanced" in\n// sw2rpgmgl.json). Advanced writes everything to mkxpz.log, as before. Basic filters stdout/stderr line by\n// line: driver chatter, font fallbacks, script warnings and per-frame details are left out; errors stay.\n#include <sys/iosupport.h>\n#include <mutex>\n#include <string>\n#include <cstring>\n\nstatic int g_sw2LogFd = -1;\nstatic bool g_sw2LogAdvanced = false;\nstatic std::mutex g_sw2LogMutex;\nstatic std::string g_sw2LogLine[2];\nstatic devoptab_t g_sw2LogDev[2];\n\nstatic bool sw2LogKeep(const std::string &l) {\n    static const char *const kDrop[] = {\n        "MESA: info", "WARNING: NVK is not a conformant", "launch: ", "GL Vendor", "GL Renderer",\n        "GL Version", "GLSL Version", "Loading path cache", "Path cache completed", "ALC_SOFT_pause_device",\n        "Warning: No soundfont", "RGSS version", "Primary font not found", "Fallback font not found",\n        "[screen] ", "[perf]", "[compat] ", "[quickmenu] opened", "[bindings] ", "EventThread termination",\n        "RGSS thread ack", "openal: ", "[fs] Recovered Japanese filename alias",\n    };\n    for (const char *p : kDrop)\n        if (l.compare(0, strlen(p), p) == 0) return false;\n    // Ruby warnings from the game\'s scripts ("x.rb:12: warning: already initialized constant ...")\n    if (l.find(": warning: ") != std::string::npos) return false;\n    return true;\n}\n\nstatic void sw2LogEmit(int stream, const char *ptr, size_t len) {\n    std::lock_guard<std::mutex> lock(g_sw2LogMutex);\n    std::string &buf = g_sw2LogLine[stream];\n    size_t start = 0;\n    for (size_t i = 0; i < len; i++) {\n        if (ptr[i] != \'\\n\') continue;\n        buf.append(ptr + start, i - start + 1);\n        if (sw2LogKeep(buf)) write(g_sw2LogFd, buf.data(), buf.size());\n        buf.clear();\n        start = i + 1;\n    }\n    buf.append(ptr + start, len - start);\n    if (buf.size() > 4096) {\n        write(g_sw2LogFd, buf.data(), buf.size());\n        buf.clear();\n    }\n}\n\nstatic ssize_t sw2LogWriteOut(struct _reent *, void *, const char *ptr, size_t len) {\n    sw2LogEmit(0, ptr, len);\n    return (ssize_t)len;\n}\n\nstatic ssize_t sw2LogWriteErr(struct _reent *, void *, const char *ptr, size_t len) {\n    sw2LogEmit(1, ptr, len);\n    return (ssize_t)len;\n}\n\n// "log" from a sw2rpgmgl.json (or mv-loader.json) in `dir`: 1 advanced, 0 basic, -1 none\nstatic int sw2ReadLogSetting(const std::string &dir) {\n    for (const char *name : {"sw2rpgmgl.json", "mv-loader.json"}) {\n        std::string path = dir + "/" + name;\n        FILE *f = fopen(path.c_str(), "rb");\n        if (!f) continue;\n        std::string text;\n        char chunk[4096];\n        size_t n;\n        while ((n = fread(chunk, 1, sizeof(chunk), f)) > 0) text.append(chunk, n);\n        fclose(f);\n        size_t k = text.find("\\"log\\"");\n        if (k == std::string::npos) return -1;\n        k += 5;\n        while (k < text.size() && (text[k] == \' \' || text[k] == \'\\t\' || text[k] == \'\\r\' || text[k] == \'\\n\' || text[k] == \':\')) k++;\n        return text.compare(k, 10, "\\"advanced\\"") == 0 ? 1 : 0;\n    }\n    return -1;\n}\n\n// Reads "log" from the game\'s sw2rpgmgl.json before logging starts; without one, from the launcher-wide\n// <launcher>/sw2rpgmgl.json (X menu "Log (All Games)"), the launcher folder being the part before /games/\nextern "C" void switch_set_log_game_dir(const char *dir) {\n    g_sw2LogAdvanced = false;\n    if (!dir || !dir[0]) return;\n    const std::string game(dir);\n    int v = sw2ReadLogSetting(game);\n    const size_t g = game.find("/games/");\n    if (v < 0 && g != std::string::npos && g > 0) v = sw2ReadLogSetting(game.substr(0, g));\n    g_sw2LogAdvanced = v == 1;\n    if (g_sw2LogAdvanced) setenv("SW2_LOG_ADVANCED", "1", 1);\n}\n\n// Helper to redirect stdout/stderr to a file on the SD card\n'
    patch_file(
        "switch/switch_main.cpp",
        "// [switch2-log-level]",
        [
            ("// Helper to redirect stdout/stderr to a file on the SD card\n", filter_code),
            (
                "        // Redirect stdout (1) and stderr (2) to the file descriptor\n"
                "        dup2(fd, STDOUT_FILENO);\n"
                "        dup2(fd, STDERR_FILENO);\n"
                "        \n"
                "        // Close the original file descriptor (dup2 kept a copy)\n"
                "        close(fd);\n",
                "        if (g_sw2LogAdvanced || switch_trace_enabled_file()) {\n"
                "            // Redirect stdout (1) and stderr (2) to the file descriptor\n"
                "            dup2(fd, STDOUT_FILENO);\n"
                "            dup2(fd, STDERR_FILENO);\n"
                "            // Close the original file descriptor (dup2 kept a copy)\n"
                "            close(fd);\n"
                "        } else {\n"
                "            // [switch2-log-level] Basic: stdout / stderr go through the line filter above\n"
                "            g_sw2LogFd = fd;\n"
                "            for (int s = 0; s < 2; s++) {\n"
                "                std::memset(&g_sw2LogDev[s], 0, sizeof(devoptab_t));\n"
                "                g_sw2LogDev[s].name = s == 0 ? \"sw2out\" : \"sw2err\";\n"
                "                g_sw2LogDev[s].write_r = s == 0 ? sw2LogWriteOut : sw2LogWriteErr;\n"
                "            }\n"
                "            devoptab_list[STD_OUT] = &g_sw2LogDev[0];\n"
                "            devoptab_list[STD_ERR] = &g_sw2LogDev[1];\n"
                "        }\n",
            ),
            (
                "        printf(\"--- MKXP-Z Switch Log Start ---%s\\n\",\n"
                "               switch_trace_enabled ? \" (debug tracing on)\" : \"\");\n",
                "        printf(\"--- MKXP-Z Switch Log Start ---%s%s\\n\",\n"
                "               switch_trace_enabled ? \" (debug tracing on)\" : \"\",\n"
                "               g_sw2LogAdvanced ? \" (advanced log)\" : \"\");\n",
            ),
        ],
    )
    # debug.txt (the developer trace) also keeps the full, unfiltered log
    patch_file(
        "switch/switch_main.cpp",
        "// [switch2-log-level-debug]",
        [
            (
                "// Helper to redirect stdout/stderr to a file on the SD card\n",
                "// [switch2-log-level-debug] the developer trace file keeps the full log\n"
                "static bool switch_trace_enabled_file() {\n"
                "    struct stat st;\n"
                "    return stat(DEBUG_FLAG_FILE, &st) == 0 || stat(\"sdmc:/switch/SW2RPGMGL/debug.txt\", &st) == 0;\n"
                "}\n"
                "\n"
                "// Helper to redirect stdout/stderr to a file on the SD card\n",
            ),
        ],
    )
    patch_file(
        "src/main.cpp",
        "// [switch2-log-level]",
        [
            (
                "extern \"C\" void switch_enable_logging();\n",
                "extern \"C\" void switch_enable_logging();\n"
                "// [switch2-log-level] Basic / Advanced log from the game's sw2rpgmgl.json\n"
                "extern \"C\" void switch_set_log_game_dir(const char *dir);\n",
            ),
            (
                "    switch_enable_logging();\n"
                "    // Before the bindings are generated: a custom profile replaces the\n",
                "    switch_set_log_game_dir(switchGameDir);\n"
                "    switch_enable_logging();\n"
                "    // Before the bindings are generated: a custom profile replaces the\n",
            ),
        ],
    )
    # The slow-frame tracer also runs with the advanced log
    patch_file(
        "switch/romfs-root/preload/perf_trace.rb",
        "# [switch2-perf-advanced-log]",
        [
            (
                'if File.exist?("sdmc:/switch/SW2RPGMGL/debug.txt") || File.exist?("sdmc:/switch/mkxp-z/debug.txt")\n',
                '# [switch2-perf-advanced-log] also with the advanced log (launcher game settings)\n'
                'if ENV["SW2_LOG_ADVANCED"] == "1" || File.exist?("sdmc:/switch/SW2RPGMGL/debug.txt") ||\n'
                '   File.exist?("sdmc:/switch/mkxp-z/debug.txt")\n',
            ),
        ],
    )


def patch_quickmenu_scaling_filter() -> None:
    # VX Ace / VX / XP: a "Scaling Filter" Quick Menu item (Sharp by default, like the WOLF engine), saved per game.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-scaling-filter]",
        [
            ("\tdef self.cycle_hud\n", '\t# [switch2-scaling-filter] Scaling filter (Quick Menu, and "filterMode" in sw2rpgmgl.json), like the WOLF\n\t# engine\'s: Sharp = whole-number scale with crisp pixels, then a smooth last step (no blur, no uneven\n\t# pixels); also mkxp-z\'s own Bicubic, Lanczos3 and xBRZ (a pixel-art upscaler).\n\tFILTERS = [\n\t\t["sharp", "Sharp", 1, true],\n\t\t["bilinear", "Smooth (Bilinear)", 1, false],\n\t\t["nearest", "Crisp (Nearest)", 0, false],\n\t\t["bicubic", "Bicubic", 2, false],\n\t\t["lanczos", "Lanczos3", 3, false],\n\t\t["xbrz", "xBRZ (pixel art)", 4, false],\n\t]\n\t@filter = "sharp"\n\n\tdef self.filter_label\n\t\t(FILTERS.find { |f| f[0] == @filter } || FILTERS[0])[1]\n\tend\n\n\tdef self.apply_filter\n\t\tf = FILTERS.find { |x| x[0] == @filter } || FILTERS[0]\n\t\tGraphics.smooth_scaling = f[2] if Graphics.respond_to?(:smooth_scaling=)\n\t\tGraphics.last_mile_scaling = true if f[3] && Graphics.respond_to?(:last_mile_scaling=)\n\t\tGraphics.integer_scaling = f[3] if Graphics.respond_to?(:integer_scaling=)\n\trescue StandardError => e\n\t\tputs "[screen] scaling filter #{@filter} not applied: #{e.class}: #{e.message}"\n\tend\n\n\tdef self.settings_text\n\t\t["sw2rpgmgl.json", "mv-loader.json"].each do |name|\n\t\t\tnext unless File.file?(name)\n\t\t\tt = File.binread(name) rescue nil\n\t\t\treturn t if t && !t.strip.empty?\n\t\tend\n\t\tnil\n\tend\n\n\tdef self.load_filter\n\t\tt = settings_text\n\t\tm = t && t.match(/"filterMode"\\s*:\\s*"([a-z]+)"/)\n\t\t@filter = m[1] if m && FILTERS.any? { |f| f[0] == m[1] }\n\t\tapply_filter\n\tend\n\n\tdef self.save_filter\n\t\tt = settings_text || "{}"\n\t\tt = t.dup.force_encoding(Encoding::BINARY)\n\t\tentry = %("filterMode": "#{@filter}").b\n\t\tif t =~ /"filterMode"\\s*:\\s*"[^"]*"/n\n\t\t\tt = t.sub(/"filterMode"\\s*:\\s*"[^"]*"/n, entry)\n\t\telsif t =~ /\\{\\s*\\}/n\n\t\t\tt = t.sub(/\\{\\s*\\}/n, "{ #{entry} }".b)\n\t\telse\n\t\t\tt = t.sub("{".b, "{\\n  #{entry},".b)\n\t\tend\n\t\tFile.binwrite("sw2rpgmgl.json.tmp", t)\n\t\tFile.delete("sw2rpgmgl.json") if File.exist?("sw2rpgmgl.json")\n\t\tFile.rename("sw2rpgmgl.json.tmp", "sw2rpgmgl.json")\n\trescue StandardError => e\n\t\tputs "[screen] scaling filter not saved: #{e.class}: #{e.message}"\n\tend\n\n\tdef self.cycle_filter\n\t\ti = FILTERS.index { |f| f[0] == @filter } || 0\n\t\t@filter = FILTERS[(i + 1) % FILTERS.length][0]\n\t\tapply_filter\n\t\tsave_filter\n\tend\n\n\tdef self.cycle_hud\n'),
            (
                '\t\t\titems = [[:resume, "Resume Game"]]\n',
                '\t\t\titems = [[:resume, "Resume Game"]]\n'
                '\t\t\titems << [:filter, "Scaling Filter: #{SwitchControls.filter_label}"]\n',
            ),
            (
                "\t\t\t\telsif chosen == :hud\n",
                "\t\t\t\telsif chosen == :filter\n"
                "\t\t\t\t\tSwitchControls.cycle_filter\n"
                "\t\t\t\t\titems = draw_menu.call\n"
                "\t\t\t\telsif chosen == :hud\n",
            ),
            (
                "class << Graphics\nend\n",
                "class << Graphics\nend\n"
                "\n"
                "# [switch2-scaling-filter] the game's scaling filter from its settings (Sharp when none is set)\n"
                "SwitchControls.load_filter\n",
            ),
        ],
    )


def patch_quickmenu_volume() -> None:
    # One volume for all sound of the game (Quick Menu, "volume" in sw2rpgmgl.json, 0-100): the gain of OpenAL's
    # listener, so music, sounds, MIDI and movies change together and the game's own volume settings stay as they are.
    patch_file(
        "binding/audio-binding.cpp",
        "// [switch2-volume]",
        [
            (
                '#include "exception.h"\n',
                '#include "exception.h"\n'
                "\n"
                "// [switch2-volume] Audio.sw2_set_volume(0.0..1.0): the volume of everything\n"
                "#include <al.h>\n"
                "RB_METHOD(audioSw2SetVolume)\n"
                "{\n"
                "\tRB_UNUSED_PARAM;\n"
                "\tdouble volume = 1.0;\n"
                '\trb_get_args(argc, argv, "f", &volume RB_ARG_END);\n'
                "\tif (volume >= 0.0 && volume <= 1.0)\n"
                "\t\talListenerf(AL_GAIN, (float) volume);\n"
                "\treturn Qnil;\n"
                "}\n",
            ),
            (
                '\t_rb_define_module_function(module, "__reset__", audioReset);\n',
                '\t_rb_define_module_function(module, "__reset__", audioReset);\n'
                '\t_rb_define_module_function(module, "sw2_set_volume", audioSw2SetVolume); // [switch2-volume]\n',
            ),
        ],
    )
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-volume]",
        [
            (
                "\tdef self.cycle_hud\n",
                """	# [switch2-volume] Volume of all sound in percent; 100 is the default and is not written
	@volume = 100
	@volume_before_mute = 100
	@volume_changed = false
	SW2_SET_VOLUME = (Audio.method(:sw2_set_volume) rescue nil) # kept: some games replace the Audio module

	def self.volume_label(selected)
		v = @volume > 0 ? "#{@volume}%" : "Off"
		"Volume: #{selected ? "<  #{v}  >" : v}"
	end

	def self.apply_volume
		# squared: loudness is heard that way, so 50 sounds about half as loud
		SW2_SET_VOLUME.call((@volume / 100.0)**2) if SW2_SET_VOLUME
	rescue StandardError => e
		puts "[audio] volume not applied: #{e.class}: #{e.message}"
	end

	def self.load_volume
		t = settings_text
		m = t && t.b.match(/"volume"\\s*:\\s*(\\d+)/n)
		return unless m
		@volume = [m[1].to_i, 100].min
		return if @volume == 100
		puts "[audio] volume: #{@volume}%"
		apply_volume
	end

	def self.change_volume(dir)
		@volume = ((dir > 0 ? @volume / 10 + 1 : (@volume + 9) / 10 - 1) * 10).clamp(0, 100)
		@volume_changed = true
		apply_volume
	end

	def self.toggle_mute
		if @volume > 0
			@volume_before_mute = @volume
			@volume = 0
		else
			@volume = @volume_before_mute
		end
		@volume_changed = true
		apply_volume
	end

	def self.volume_settings(text)
		t = text.b
		if @volume == 100
			rest = t.sub(/,\\s*"volume"\\s*:\\s*[\\d.]+/n, "".b)
			rest = t.sub(/"volume"\\s*:\\s*[\\d.]+\\s*,?\\s*/n, "".b) if rest == t
			return rest
		end
		entry = %("volume": #{@volume}).b
		if t =~ /"volume"\\s*:\\s*[\\d.]+/n
			t.sub(/"volume"\\s*:\\s*[\\d.]+/n, entry)
		elsif t =~ /\\{\\s*\\}/n
			t.sub(/\\{\\s*\\}/n, "{ #{entry} }".b)
		else
			t.sub("{".b, "{\\n  #{entry},".b)
		end
	end

	# When the row is left or the menu closes, not on every step
	def self.save_volume
		return unless @volume_changed
		@volume_changed = false
		File.binwrite("sw2rpgmgl.json.tmp", volume_settings(settings_text || "{}"))
		File.delete("sw2rpgmgl.json") if File.exist?("sw2rpgmgl.json")
		File.rename("sw2rpgmgl.json.tmp", "sw2rpgmgl.json")
		puts "[audio] volume -> #{@volume}%"
	rescue StandardError => e
		puts "[audio] volume not saved: #{e.class}: #{e.message}"
	end

	def self.cycle_hud
""",
            ),
            (
                '\t\t\titems << [:filter, "Scaling Filter: #{SwitchControls.filter_label}"]\n',
                '\t\t\titems << [:filter, "Scaling Filter: #{SwitchControls.filter_label}"]\n'
                '\t\t\titems << [:volume, SwitchControls.volume_label(slot == items.length)] if SW2_SET_VOLUME\n',
            ),
            (
                '\t\t\tSwitchControls.draw_menu_panel(bmp, SwitchControls.menu_title, "A: Confirm  •  B / Minus: Resume",\n',
                '\t\t\tSwitchControls.draw_menu_panel(bmp, SwitchControls.menu_title,\n'
                '\t\t\t\t\t\t\t\t\t\t   items[slot][0] == :volume ? "Left / Right: Volume  •  A: Mute  •  B / Minus: Resume" : "A: Confirm  •  B / Minus: Resume",\n',
            ),
            (
                "\t\t\tprev_minus = m_down\n"
                "\t\t\tif raw_repeat?(:UP, Input::UP)\n"
                "\t\t\t\tslot = (slot - 1) % items.length\n",
                "\t\t\tprev_minus = m_down\n"
                "\t\t\ton_volume = items[slot][0] == :volume\n"
                "\t\t\tSwitchControls.save_volume unless on_volume\n"
                "\t\t\tif on_volume && raw_repeat?(:LEFT, Input::LEFT)\n"
                "\t\t\t\tSwitchControls.change_volume(-1)\n"
                "\t\t\t\titems = draw_menu.call\n"
                "\t\t\telsif on_volume && raw_repeat?(:RIGHT, Input::RIGHT)\n"
                "\t\t\t\tSwitchControls.change_volume(1)\n"
                "\t\t\t\titems = draw_menu.call\n"
                "\t\t\telsif raw_repeat?(:UP, Input::UP)\n"
                "\t\t\t\tslot = (slot - 1) % items.length\n",
            ),
            (
                "\t\t\t\telsif chosen == :filter\n",
                "\t\t\t\telsif chosen == :volume\n"
                "\t\t\t\t\tSwitchControls.toggle_mute\n"
                "\t\t\t\t\titems = draw_menu.call\n"
                "\t\t\t\telsif chosen == :filter\n",
            ),
            (
                "\tensure\n"
                "\t\tGraphics.sw2_overlay = nil if screen_overlay?\n"
                "\t\tbmp.dispose if bmp && !bmp.disposed?\n"
                "\t\tsprite.dispose if sprite && !sprite.disposed?\n"
                "\t\tvp.dispose if vp && !vp.disposed?\n",
                "\tensure\n"
                "\t\tSwitchControls.save_volume\n"
                "\t\tGraphics.sw2_overlay = nil if screen_overlay?\n"
                "\t\tbmp.dispose if bmp && !bmp.disposed?\n"
                "\t\tsprite.dispose if sprite && !sprite.disposed?\n"
                "\t\tvp.dispose if vp && !vp.disposed?\n",
            ),
            (
                "SwitchControls.load_filter\n",
                "SwitchControls.load_filter\n"
                "SwitchControls.load_volume # [switch2-volume]\n",
            ),
        ],
    )


def patch_zl_yields_to_xinput_games() -> None:
    # Games with their own XInput gamepad layer (LonaRPG's WolfPad, Rachnera Mixed Input) read ZL as their
    # Left Trigger (LonaRPG: "LT + direction" looks around). ZL is also the engine's soft-reset button, so
    # its Yes/No prompt popped up instead. Once a game polls XInputGetState, ZL belongs to the game; soft
    # reset stays available from the (-) Quick Menu.
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-zl-xinput-yield]",
        [
            (
                "\t\t\t\tuser_idx = args[0].to_i\n"
                "\t\t\t\treturn 1167 if user_idx != 0\n",
                "\t\t\t\tuser_idx = args[0].to_i\n"
                "\t\t\t\treturn 1167 if user_idx != 0\n"
                "\t\t\t\t# [switch2-zl-xinput-yield]\n"
                "\t\t\t\tunless $__sw2_xinput_game\n"
                "\t\t\t\t\t$__sw2_xinput_game = true\n"
                "\t\t\t\t\tputs \"[input] Game reads the controller via XInput: ZL is its Left Trigger, soft reset stays in the (-) menu\"\n"
                "\t\t\t\tend\n",
            ),
        ],
    )
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-zl-xinput-yield]",
        [
            (
                "\tdef self.poll_soft_reset\n"
                "\t\tdown = raw_down?(:F5, SOFT_RESET)\n",
                "\tdef self.poll_soft_reset\n"
                "\t\tdown = raw_down?(:F5, SOFT_RESET)\n"
                "\t\t# [switch2-zl-xinput-yield] ZL is the game's own Left Trigger in XInput games\n"
                "\t\tdown = false if $__sw2_xinput_game\n",
            ),
        ],
    )
    # ZL is no longer a soft-reset button in any game (soft reset lives in the (-) Quick Menu). It is the
    # Left Trigger for XInput games and also presses the keyboard Alt key, which games with keyboard-style
    # bindings use for the same action (LonaRPG: Alt / LT + direction = look around / turn in place).
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-zl-no-soft-reset]",
        [
            (
                "\t\tdown = false if $__sw2_xinput_game\n",
                "\t\t# [switch2-zl-no-soft-reset] soft reset is in the (-) Quick Menu; ZL is the game's LT / Alt\n"
                "\t\tdown = false\n",
            ),
        ],
    )
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-zl-alt-key]",
        [
            (
                "def common_keystate(vkey)\n"
                "\tvkey_name = Scancodes::WIN32INV[vkey]\n",
                "# [switch2-zl-alt-key] ZL (left trigger) also presses the keyboard Alt key.\n"
                "def sw2_zl_down?\n"
                "\taxes = (Input::Controller.raw_axes rescue nil)\n"
                "\taxes.is_a?(Array) && axes[4].to_i > 16000\n"
                "end\n"
                "\n"
                "def common_keystate(vkey)\n"
                "\tvkey_name = Scancodes::WIN32INV[vkey]\n"
                "\treturn 1 if (vkey_name == :MENU || vkey_name == :LMENU) && sw2_zl_down?\n",
            ),
        ],
    )
    # mkxp-z's Input::Controller.raw_axes returns floats in -1.0..1.0 (value / 32767), but the XInput,
    # controller-used and ZL helpers treated them as raw int16: triggers always read 0 and sticks centred
    # (LonaRPG's key mapping saw nothing on LT/RT). Convert once to int16 for all of them.
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-xinput-axis-scale]",
        [
            (
                "# [switch2-zl-alt-key] ZL (left trigger) also presses the keyboard Alt key.\n"
                "def sw2_zl_down?\n"
                "\taxes = (Input::Controller.raw_axes rescue nil)\n"
                "\taxes.is_a?(Array) && axes[4].to_i > 16000\n"
                "end\n",
                "# [switch2-xinput-axis-scale] raw_axes are floats -1.0..1.0; XInput and Win32 code wants int16.\n"
                "def sw2_raw_axes_i16\n"
                "\taxes = (Input::Controller.raw_axes rescue nil)\n"
                "\treturn [0, 0, 0, 0, 0, 0] unless axes.is_a?(Array)\n"
                "\taxes.map { |v| (v.to_f * 32767.0).round.clamp(-32768, 32767) }\n"
                "end\n"
                "\n"
                "# [switch2-zl-alt-key] ZL (left trigger) also presses the keyboard Alt key.\n"
                "def sw2_zl_down?\n"
                "\tsw2_raw_axes_i16[4].to_i > 16000\n"
                "end\n",
            ),
            (
                "\t\t\t\taxes = (Input::Controller.raw_axes rescue [])\n",
                "\t\t\t\taxes = sw2_raw_axes_i16\n",
            ),
            (
                "\t\t\t\taxes = (Input::Controller.raw_axes rescue nil)\n",
                "\t\t\t\taxes = sw2_raw_axes_i16\n",
            ),
        ],
    )
    # Games that read the controller through XInput get it only that way: the engine also presses keyboard
    # keys for controller buttons (Y and + = Escape, X = Shift + D ...) for keyboard-only games, and those
    # doubled presses broke LonaRPG's key mapping (+ cancelled the mapping prompt via Escape).
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-xinput-no-key-emulation]",
        [
            (
                "\treturn 1 if (vkey_name == :MENU || vkey_name == :LMENU) && sw2_zl_down?\n",
                "\treturn 1 if (vkey_name == :MENU || vkey_name == :LMENU) && sw2_zl_down?\n"
                "\t# [switch2-xinput-no-key-emulation] XInput games read the pad directly; no emulated keys\n"
                "\treturn 0 if $__sw2_xinput_game && ![:LBUTTON, :RBUTTON, :MBUTTON].include?(vkey_name)\n",
            ),
        ],
    )
    # Hold (-) for 0.7 s to open the Quick Menu (a hint bar fills while holding); a short tap goes to the
    # game instead, as XInput Back for games that read the pad themselves (LonaRPG's default Menu button).
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-minus-hold-menu]",
        [
            (
                "\tdef self.poll_quick_menu\n"
                "\t\tdown = raw_down?(:F8, QUICK_MENU)\n"
                "\t\tpressed = down && !@menu_down\n"
                "\t\t@menu_down = down\n"
                "\t\treturn unless pressed && !@menu_open && !@prompting\n",
                "\t# [switch2-minus-hold-menu]\n"
                "\tMENU_HOLD_SECONDS = 0.7\n"
                "\n"
                "\tdef self.draw_hold_hint(progress)\n"
                "\t\tif !@hold_vp || @hold_vp.disposed?\n"
                "\t\t\t@hold_vp = Viewport.new(0, 0, Graphics.width, Graphics.height)\n"
                "\t\t\t@hold_vp.z = 999_999\n"
                "\t\t\t@hold_sprite = Sprite.new(@hold_vp)\n"
                "\t\t\t@hold_bmp = Bitmap.new(240, 40)\n"
                "\t\t\t@hold_sprite.bitmap = @hold_bmp\n"
                "\t\t\t@hold_sprite.x = (Graphics.width - 240) / 2\n"
                "\t\t\t@hold_sprite.y = Graphics.height - 64\n"
                "\t\tend\n"
                "\t\tp = [[progress.to_f, 0.0].max, 1.0].min\n"
                "\t\t@hold_bmp.clear\n"
                "\t\t@hold_bmp.fill_rect(0, 0, 240, 40, Color.new(0, 0, 0, 185))\n"
                "\t\t@hold_bmp.font.size = 16\n"
                "\t\t@hold_bmp.font.color = Color.new(240, 240, 240)\n"
                "\t\t@hold_bmp.draw_text(0, 2, 240, 20, \"Hold (-) for Quick Menu\", 1)\n"
                "\t\t@hold_bmp.fill_rect(12, 26, 216, 8, Color.new(70, 70, 70, 255))\n"
                "\t\t@hold_bmp.fill_rect(12, 26, (216 * p).round, 8, Color.new(240, 181, 255, 255))\n"
                "\tend\n"
                "\n"
                "\tdef self.hide_hold_hint\n"
                "\t\t@hold_bmp.dispose if @hold_bmp && !@hold_bmp.disposed?\n"
                "\t\t@hold_sprite.dispose if @hold_sprite && !@hold_sprite.disposed?\n"
                "\t\t@hold_vp.dispose if @hold_vp && !@hold_vp.disposed?\n"
                "\t\t@hold_bmp = @hold_sprite = @hold_vp = nil\n"
                "\tend\n"
                "\n"
                "\tdef self.poll_quick_menu\n"
                "\t\t$__sw2_minus_tap_frames = $__sw2_minus_tap_frames.to_i - 1 if $__sw2_minus_tap_frames.to_i > 0\n"
                "\t\tdown = raw_down?(:F8, QUICK_MENU)\n"
                "\t\tnow = Time.now.to_f\n"
                "\t\tif down && !@menu_down\n"
                "\t\t\t@menu_hold_t0 = now\n"
                "\t\t\t@menu_hold_fired = false\n"
                "\t\tend\n"
                "\t\twas_down = @menu_down\n"
                "\t\t@menu_down = down\n"
                "\t\tif was_down && !down\n"
                "\t\t\t# short tap -> the game (XInput Back) for a few frames\n"
                "\t\t\t$__sw2_minus_tap_frames = 3 if @menu_hold_t0 && !@menu_hold_fired\n"
                "\t\t\t@menu_hold_t0 = nil\n"
                "\t\t\thide_hold_hint\n"
                "\t\tend\n"
                "\t\tpressed = false\n"
                "\t\tif down && @menu_hold_t0 && !@menu_hold_fired\n"
                "\t\t\theld = now - @menu_hold_t0\n"
                "\t\t\tdraw_hold_hint(held / MENU_HOLD_SECONDS) if held >= 0.12\n"
                "\t\t\tif held >= MENU_HOLD_SECONDS\n"
                "\t\t\t\t@menu_hold_fired = true\n"
                "\t\t\t\thide_hold_hint\n"
                "\t\t\t\tpressed = true\n"
                "\t\t\tend\n"
                "\t\tend\n"
                "\t\treturn unless pressed && !@menu_open && !@prompting\n",
            ),
        ],
    )
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-minus-hold-menu]",
        [
            (
                "\t\t\t\tw_buttons |= 0x0020 if btns[4]  # BACK (-)\n",
                "\t\t\t\t# [switch2-minus-hold-menu] (-) reaches the game only as a short tap (holding opens the Quick Menu)\n"
                "\t\t\t\tw_buttons |= 0x0020 if $__sw2_minus_tap_frames.to_i > 0  # BACK (-)\n",
            ),
        ],
    )
    # The hold hint appears a little later (0.35 s) and fills from empty to full until the menu opens.
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-minus-hold-hint-delay]",
        [
            (
                "\t\t\tdraw_hold_hint(held / MENU_HOLD_SECONDS) if held >= 0.12\n",
                "\t\t\t# [switch2-minus-hold-hint-delay]\n"
                "\t\t\tif held >= 0.35\n"
                "\t\t\t\tdraw_hold_hint((held - 0.35) / (MENU_HOLD_SECONDS - 0.35))\n"
                "\t\t\tend\n",
            ),
        ],
    )
    # Hold time 0.5 s, hint after 0.2 s (as in the other engines)
    patch_file(
        "switch/romfs-root/preload/switch_controls.rb",
        "# [switch2-minus-hold-0.5]",
        [
            ("\tMENU_HOLD_SECONDS = 0.7\n", "\t# [switch2-minus-hold-0.5]\n\tMENU_HOLD_SECONDS = 0.5\n"),
            (
                "\t\t\tif held >= 0.35\n"
                "\t\t\t\tdraw_hold_hint((held - 0.35) / (MENU_HOLD_SECONDS - 0.35))\n",
                "\t\t\tif held >= 0.2\n"
                "\t\t\t\tdraw_hold_hint((held - 0.2) / (MENU_HOLD_SECONDS - 0.2))\n",
            ),
        ],
    )
    # X and Y came out swapped in LonaRPG's key mapping: report the Switch X button as XInput X and the
    # Switch Y button as XInput Y (matching the labels the player sees).
    patch_file(
        "scripts/preload/win32_wrap.rb",
        "# [switch2-xinput-xy-labels]",
        [
            (
                "\t\t\t\tw_buttons |= 0x4000 if btns[3]  # Switch X -> XInput X\n"
                "\t\t\t\tw_buttons |= 0x8000 if btns[2]  # Switch Y -> XInput Y\n",
                "\t\t\t\t# [switch2-xinput-xy-labels]\n"
                "\t\t\t\tw_buttons |= 0x4000 if btns[2]  # Switch X -> XInput X\n"
                "\t\t\t\tw_buttons |= 0x8000 if btns[3]  # Switch Y -> XInput Y\n",
            ),
        ],
    )


def patch_switch2_perf_v0310() -> None:
    # 1. Raise Ruby old-object limit factor to cut background major GCs in large Essentials games.
    patch_file(
        "binding/binding-mri.cpp",
        "// [switch2-ruby-gc-params-v2]",
        [
            (
                "    setenv(\"RUBY_GC_OLDMALLOC_LIMIT_GROWTH_FACTOR\", \"1.5\", 0);\n",
                "    setenv(\"RUBY_GC_OLDMALLOC_LIMIT_GROWTH_FACTOR\", \"1.5\", 0);\n"
                "    // [switch2-ruby-gc-params-v2] fewer major & minor GCs over 1-3M live objects\n"
                "    setenv(\"RUBY_GC_HEAP_OLDOBJECT_LIMIT_FACTOR\", \"2.5\", 0);\n"
                "    setenv(\"RUBY_GC_HEAP_FREE_SLOTS_MIN_RATIO\", \"0.50\", 0);\n"
                "    setenv(\"RUBY_GC_HEAP_FREE_SLOTS_MAX_RATIO\", \"0.75\", 0);\n",
            ),
        ],
    )
    # 2. O(1) negative hits in FileSystem::exists() for scanned Graphics/ & Audio/ asset folders
    #    (eliminates 37-50 ms SD card stat storms on battle transitions and Pokemon cries).
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-exists-cache-v2]",
        [
            (
                "    if (p->pathCache.contains(low))\n"
                "      return true;\n"
                "  }\n",
                "    if (p->pathCache.contains(low))\n"
                "      return true;\n"
                "    // [switch2-exists-cache-v2] negative cache for scanned read-only asset trees\n"
                "    if ((low.rfind(\"graphics/\", 0) == 0 || low.rfind(\"audio/\", 0) == 0) &&\n"
                "        !p->fileLists.contains(low))\n"
                "      return false;\n"
                "  }\n",
            ),
        ],
    )
    # 3. Drop unused realDirs/realFiles hash-set insertions in scanRealDirMounted() (29k+ wasted allocs at boot).
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-scan-fast-v2]",
        [
            (
                "    if (!virtDir.empty())\n"
                "      realDirs.insert(virtDir);\n"
                "    std::string lowerDir = virtDir;\n"
                "    strTolower(lowerDir);\n"
                "    std::vector<std::string> &dirList = p->fileLists[lowerDir];\n"
                "    while (struct dirent *e = readdir(d)) {\n"
                "      if (!strcmp(e->d_name, \".\") || !strcmp(e->d_name, \"..\"))\n"
                "        continue;\n"
                "      std::string vpath = virtDir.empty() ? e->d_name : (virtDir + \"/\" + e->d_name);\n"
                "      if (e->d_type == DT_DIR) {\n"
                "        realDirs.insert(vpath);\n"
                "        scanRealDirMounted(fsBase, vpath);\n"
                "      } else {\n"
                "        realFiles.insert(vpath);\n",
                "    // [switch2-scan-fast-v2] skip unused realDirs/realFiles insertions\n"
                "    std::string lowerDir = virtDir;\n"
                "    strTolower(lowerDir);\n"
                "    std::vector<std::string> &dirList = p->fileLists[lowerDir];\n"
                "    while (struct dirent *e = readdir(d)) {\n"
                "      if (!strcmp(e->d_name, \".\") || !strcmp(e->d_name, \"..\"))\n"
                "        continue;\n"
                "      std::string vpath = virtDir.empty() ? e->d_name : (virtDir + \"/\" + e->d_name);\n"
                "      if (e->d_type == DT_DIR) {\n"
                "        scanRealDirMounted(fsBase, vpath);\n"
                "      } else {\n",
            ),
        ],
    )
    # 4. Non-blocking AudioStream::stop() so Audio.bgm_stop no longer stalls 7-10 ms on the game thread.
    patch_file(
        "src/audio/audiostream.h",
        "// [switch2-audio-async-stop]",
        [
            (
                "\tbool asyncMutedOld = false;\n",
                "\tbool asyncMutedOld = false;\n"
                "\tbool asyncStopPending = false; // [switch2-audio-async-stop]\n",
            ),
        ],
    )
    patch_file(
        "src/audio/audiostream.cpp",
        "// [switch2-audio-async-stop]",
        [
            # A start or cancel after a deferred stop replaces it: the worker must not stop the new track later
            # (bgm_stop + bgm_play in one frame). stop() sets the flag again after its own cancel.
            (
                "void AudioStream::cancelAsyncLocked(bool keepMute)\n{\n\t++asyncGen;\n",
                "void AudioStream::cancelAsyncLocked(bool keepMute)\n{\n\t++asyncGen;\n"
                "\tasyncStopPending = false; // [switch2-audio-async-stop] a newer request replaces the stop\n",
            ),
            # seek / bgm_pos right after bgm_stop see the stopped stream, as before
            (
                "\twhile (asyncThread && asyncPendingLocked())\n\t\tSDL_CondWait(asyncDoneCond, streamMut);\n",
                "\twhile (asyncThread && (asyncPendingLocked() || asyncStopPending))\n"
                "\t\tSDL_CondWait(asyncDoneCond, streamMut);\n",
            ),
            (
                "\t\twhile (!asyncQuit && !asyncReq.has)\n"
                "\t\t\tSDL_CondWait(asyncCond, streamMut);\n"
                "\t\tif (asyncQuit)\n"
                "\t\t\tbreak;\n",
                "\t\twhile (!asyncQuit && !asyncReq.has && !asyncStopPending)\n"
                "\t\t\tSDL_CondWait(asyncCond, streamMut);\n"
                "\t\tif (asyncQuit)\n"
                "\t\t\tbreak;\n"
                "\t\t// [switch2-audio-async-stop]\n"
                "\t\tif (asyncStopPending && !asyncReq.has)\n"
                "\t\t{\n"
                "\t\t\tasyncStopPending = false;\n"
                "\t\t\tstd::vector<SDL_Thread *> zombies;\n"
                "\t\t\tzombies.swap(asyncZombies);\n"
                "\t\t\tunlockStream();\n"
                "\t\t\tfor (SDL_Thread *t : zombies)\n"
                "\t\t\t\tSDL_WaitThread(t, 0);\n"
                "\t\t\tlockStream();\n"
                "\t\t\tif (!asyncReq.has)\n"
                "\t\t\t{\n"
                "\t\t\t\tstream.stop();\n"
                "\t\t\t\tif (asyncMutedOld)\n"
                "\t\t\t\t{\n"
                "\t\t\t\t\tsetVolume(FadeOut, 1.0f);\n"
                "\t\t\t\t\tasyncMutedOld = false;\n"
                "\t\t\t\t}\n"
                "\t\t\t}\n"
                "\t\t\tSDL_CondBroadcast(asyncDoneCond);\n"
                "\t\t\tcontinue;\n"
                "\t\t}\n",
            ),
            (
                "void AudioStream::stop()\n"
                "{\n"
                "\tfiniFadeOutInt();\n"
                "\n"
                "\tlockStream();\n"
                "\tcancelAsyncLocked();\n"
                "\n"
                "\tnoResumeStop = true;\n"
                "\n"
                "\tstream.stop();\n"
                "\n"
                "\tunlockStream();\n"
                "}\n",
                "void AudioStream::stop()\n"
                "{\n"
                "\tif (asyncEnabled)\n"
                "\t{\n"
                "\t\tif (fadeIn.thread)\n"
                "\t\t{\n"
                "\t\t\tfadeIn.rqFini.set();\n"
                "\t\t\tSDL_WaitThread(fadeIn.thread, 0);\n"
                "\t\t\tfadeIn.thread = 0;\n"
                "\t\t}\n"
                "\t\tlockStream();\n"
                "\t\tif (fade.thread)\n"
                "\t\t{\n"
                "\t\t\tfade.reqTerm.set();\n"
                "\t\t\tasyncZombies.push_back(fade.thread);\n"
                "\t\t\tfade.thread = 0;\n"
                "\t\t}\n"
                "\t\tsetVolume(FadeOut, 0);\n"
                "\t\tasyncMutedOld = true;\n"
                "\t\tcancelAsyncLocked(true);\n"
                "\t\tnoResumeStop = true;\n"
                "\t\tasyncStopPending = true;\n"
                "\t\tif (!asyncThread)\n"
                "\t\t\tasyncThread = createSDLThread\n"
                "\t\t\t\t<AudioStream, &AudioStream::asyncThreadFun>(this, fade.threadName + \" open\");\n"
                "\t\tSDL_CondSignal(asyncCond);\n"
                "\t\tunlockStream();\n"
                "\t\treturn;\n"
                "\t}\n"
                "\tfiniFadeOutInt();\n"
                "\n"
                "\tlockStream();\n"
                "\tcancelAsyncLocked();\n"
                "\n"
                "\tnoResumeStop = true;\n"
                "\n"
                "\tstream.stop();\n"
                "\n"
                "\tunlockStream();\n"
                "}\n",
            ),
        ],
    )


    # 5. Native Sprite#sw2_set_pos(x, y), sw2_set_pos_z(x, y, z), sw2_set_z_if_changed(z)
    # to cut Ruby->C++ calls and avoid @sw2_z ivar lookups in TilemapRenderer / CustomTilemap.
    patch_file(
        "binding/sprite-binding.cpp",
        "// [switch2-sprite-set-pos]",
        [
            (
                "    INIT_PROP_BIND(Sprite, X, \"x\");\n",
                "    INIT_PROP_BIND(Sprite, X, \"x\");\n"
                "    _rb_define_method(klass, \"sw2_set_pos\", spriteSw2SetPos); // [switch2-sprite-set-pos]\n"
                "    _rb_define_method(klass, \"sw2_set_pos_z\", spriteSw2SetPosZ);\n"
                "    _rb_define_method(klass, \"sw2_set_z_if_changed\", spriteSw2SetZIfChanged);\n"
                "    _rb_define_method(klass, \"sw2_set_tile\", spriteSw2SetTile);\n",
            ),
            (
                "void spriteBindingInit() {\n",
                "// [switch2-sprite-set-pos]\n"
                "RB_METHOD(spriteSw2SetPos)\n"
                "{\n"
                "    int x, y;\n"
                "    rb_get_args(argc, argv, \"ii\", &x, &y);\n"
                "    Sprite *s = getPrivateData<Sprite>(self);\n"
                "    GFX_GUARD_EXC( s->setX(x); s->setY(y); );\n"
                "    return Qnil;\n"
                "}\n\n"
                "RB_METHOD(spriteSw2SetPosZ)\n"
                "{\n"
                "    int x, y, z;\n"
                "    rb_get_args(argc, argv, \"iii\", &x, &y, &z);\n"
                "    Sprite *s = getPrivateData<Sprite>(self);\n"
                "    GFX_GUARD_EXC(\n"
                "        s->setX(x);\n"
                "        s->setY(y);\n"
                "        if (s->getZ() != z) s->setZ(z);\n"
                "    );\n"
                "    return Qnil;\n"
                "}\n\n"
                "RB_METHOD(spriteSw2SetZIfChanged)\n"
                "{\n"
                "    int z;\n"
                "    rb_get_args(argc, argv, \"i\", &z);\n"
                "    Sprite *s = getPrivateData<Sprite>(self);\n"
                "    GFX_GUARD_EXC( if (s->getZ() != z) s->setZ(z); );\n"
                "    return Qnil;\n"
                "}\n\n"
                "RB_METHOD(spriteSw2SetTile)\n"
                "{\n"
                "    VALUE bmpObj;\n"
                "    int sw, sh;\n"
                "    double zx, zy;\n"
                "    rb_get_args(argc, argv, \"oiiff\", &bmpObj, &sw, &sh, &zx, &zy);\n"
                "    Sprite *s = getPrivateData<Sprite>(self);\n"
                "    Bitmap *b = NIL_P(bmpObj) ? 0 : getPrivateDataCheck<Bitmap>(bmpObj, BitmapType);\n"
                "    GFX_GUARD_EXC(\n"
                "        if (s->getBitmap() != b) {\n"
                "            rb_iv_set(self, \"bitmap\", bmpObj);\n"
                "            s->setBitmap(b);\n"
                "        }\n"
                "        Rect &r = s->getSrcRect();\n"
                "        if (r.x != 0 || r.y != 0 || r.width != sw || r.height != sh)\n"
                "            r.set(0, 0, sw, sh);\n"
                "        if (s->getZoomX() != zx) s->setZoomX(zx);\n"
                "        if (s->getZoomY() != zy) s->setZoomY(zy);\n"
                "    );\n"
                "    return Qnil;\n"
                "}\n\n"
                "void spriteBindingInit() {\n",
            ),
        ],
    )
    # 6. Map missing "Arial" to bundled "Liberation Sans" and deduplicate missing-font log spam.
    patch_file(
        "src/display/font.cpp",
        "// [switch2-font-arial-dedup]",
        [
            (
                "#include \"font.h\"\n",
                "#include \"font.h\"\n#include <unordered_set>\n",
            ),
            (
                "static bool pickExistingFontName(const std::vector<std::string> &names,\n"
                "                          std::string &out,\n"
                "                          const SharedFontState &sfs)\n"
                "{\n"
                "\t/* Note: In RMXP, a names array with no existing entry\n"
                "\t * results in no text being drawn at all (same for \"\" and []);\n"
                "\t * we can't replicate this in mkxp due to the default substitute. */\n"
                "\n"
                "\tfor (size_t i = 0; i < names.size(); ++i)\n"
                "\t{\n"
                "\t\tif (sfs.fontPresent(names[i]))\n"
                "\t\t{\n"
                "\t\t\tif (out == names[i])\n"
                "\t\t\t\treturn false;\n"
                "\t\t\tout = names[i];\n"
                "\t\t\treturn true;\n"
                "\t\t}\n"
                "\t\telse\n"
                "\t\t{\n"
                "\t\t\tif (i == 0)\n"
                "\t\t\t{\n"
                "\t\t\t\tDebug() << \"Primary font not found:\" << names[i];\n"
                "\t\t\t}\n"
                "\t\t\telse\n"
                "\t\t\t{\n"
                "\t\t\t\tDebug() << \"Fallback font not found:\" << names[i];\n"
                "\t\t\t}\n"
                "\t\t}\n"
                "\t}\n",
                "// [switch2-font-arial-dedup]\n"
                "static std::unordered_set<std::string> g_sw2LoggedMissingFonts;\n"
                "static bool pickExistingFontName(const std::vector<std::string> &names,\n"
                "                          std::string &out,\n"
                "                          const SharedFontState &sfs)\n"
                "{\n"
                "\tfor (size_t i = 0; i < names.size(); ++i)\n"
                "\t{\n"
                "\t\tif (sfs.fontPresent(names[i]))\n"
                "\t\t{\n"
                "\t\t\tif (out == names[i])\n"
                "\t\t\t\treturn false;\n"
                "\t\t\tout = names[i];\n"
                "\t\t\treturn true;\n"
                "\t\t}\n"
                "\t\t// Map common Windows Arial requests to bundled Liberation Sans\n"
                "\t\tif (names[i].size() == 5 &&\n"
                "\t\t    (names[i][0] == 'A' || names[i][0] == 'a') &&\n"
                "\t\t    (names[i][1] == 'r' || names[i][1] == 'R') &&\n"
                "\t\t    (names[i][2] == 'i' || names[i][2] == 'I') &&\n"
                "\t\t    (names[i][3] == 'a' || names[i][3] == 'A') &&\n"
                "\t\t    (names[i][4] == 'l' || names[i][4] == 'L') &&\n"
                "\t\t    sfs.fontPresent(\"Liberation Sans\"))\n"
                "\t\t{\n"
                "\t\t\tif (out == \"Liberation Sans\")\n"
                "\t\t\t\treturn false;\n"
                "\t\t\tout = \"Liberation Sans\";\n"
                "\t\t\treturn true;\n"
                "\t\t}\n"
                "\t\tif (g_sw2LoggedMissingFonts.insert(names[i]).second)\n"
                "\t\t{\n"
                "\t\t\tif (i == 0)\n"
                "\t\t\t\tDebug() << \"Primary font not found:\" << names[i];\n"
                "\t\t\telse\n"
                "\t\t\t\tDebug() << \"Fallback font not found:\" << names[i];\n"
                "\t\t}\n"
                "\t}\n",
            ),
        ],
    )
    # 7. Merge mkxpz_boot.log into mkxpz.log (and clean up any stale mkxpz_boot.log on SD).
    patch_file(
        "switch/switch_main.cpp",
        "// [switch2-merge-boot-log]",
        [
            (
                '#define BOOT_LOG_FILE "sdmc:/switch/SW2RPGMGL/log/mkxpz_boot.log"',
                '// [switch2-merge-boot-log]\n'
                '#define BOOT_LOG_FILE "sdmc:/switch/SW2RPGMGL/log/mkxpz.log"',
            ),
            (
                '    int fd = open_log_fd("sdmc:/switch/SW2RPGMGL/log/mkxpz.log", O_WRONLY | O_CREAT | O_TRUNC);',
                '    int fd = open_log_fd("sdmc:/switch/SW2RPGMGL/log/mkxpz.log", O_WRONLY | O_CREAT | O_APPEND);',
            ),
            (
                'void userAppInit(void) {\n'
                '    // Start a fresh boot log for this launch.\n'
                '    int fd = open(BOOT_LOG_FILE, O_WRONLY | O_CREAT | O_TRUNC, 0666);',
                'void userAppInit(void) {\n'
                '    mkdir("sdmc:/switch/SW2RPGMGL", 0777);\n'
                '    mkdir("sdmc:/switch/SW2RPGMGL/log", 0777);\n'
                '    remove("sdmc:/switch/SW2RPGMGL/log/mkxpz_boot.log");\n'
                '    // Start a fresh unified mkxpz.log for this launch.\n'
                '    int fd = open(BOOT_LOG_FILE, O_WRONLY | O_CREAT | O_TRUNC, 0666);',
            ),
        ],
    )
    # 8. Replace O(N) knownEmptyDirs std::vector with O(1) std::unordered_set in filesystem.cpp.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-empty-dirs-set]",
        [
            (
                "    static std::vector<std::string> knownEmptyDirs;\n"
                "    const size_t sl = filename_nm.find_last_of('/');\n"
                "    const std::string odir = sl == std::string::npos ? std::string() : filename_nm.substr(0, sl);\n"
                "    const std::string ofile = sl == std::string::npos ? filename_nm : filename_nm.substr(sl + 1);\n"
                "    bool knownEmpty = false;\n"
                "    for (const auto &d : knownEmptyDirs) if (d == odir) { knownEmpty = true; break; }\n",
                "    // [switch2-empty-dirs-set]\n"
                "    static std::unordered_set<std::string> knownEmptyDirs;\n"
                "    const size_t sl = filename_nm.find_last_of('/');\n"
                "    const std::string odir = sl == std::string::npos ? std::string() : filename_nm.substr(0, sl);\n"
                "    const std::string ofile = sl == std::string::npos ? filename_nm : filename_nm.substr(sl + 1);\n"
                "    const bool knownEmpty = knownEmptyDirs.find(odir) != knownEmptyDirs.end();\n",
            ),
            (
                "      if (!any && knownEmptyDirs.size() < 4096) knownEmptyDirs.push_back(odir);\n",
                "      if (!any && knownEmptyDirs.size() < 4096) knownEmptyDirs.insert(odir);\n",
            ),
        ],
    )


def patch_fsdirread_resolve_dots() -> None:
    # The RTP folder is mounted as "../../RPGVXAce" (from the game folder). fsFsOpenDirectory does not resolve
    # ".." and failed, so its scan fell back to readdir, one SD access per file: 3.5 s at every VX Ace start.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-fsdirread-dots]",
        [
            (
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0) {\n",
                "      // [switch2-fsdirread-dots] resolve \".\" and \"..\" (sdmc:/a/b/../c -> sdmc:/a/c)\n"
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0 && absDir.find(\"/.\") != std::string::npos) {\n"
                "        std::vector<std::string> parts;\n"
                "        size_t at = 5;\n"
                "        while (at <= absDir.size()) {\n"
                "          size_t slash = absDir.find('/', at);\n"
                "          if (slash == std::string::npos) slash = absDir.size();\n"
                "          std::string part = absDir.substr(at, slash - at);\n"
                "          if (part == \"..\") { if (!parts.empty()) parts.pop_back(); }\n"
                "          else if (!part.empty() && part != \".\") parts.push_back(part);\n"
                "          at = slash + 1;\n"
                "        }\n"
                "        std::string clean = \"sdmc:\";\n"
                "        for (const auto &part : parts) clean += \"/\" + part;\n"
                "        absDir = clean.size() > 5 ? clean : std::string(\"sdmc:/\");\n"
                "      }\n"
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0) {\n",
            ),
        ],
    )


def patch_rtp_scan_entry_types() -> None:
    # With the RTP mounted as well (more than one mount), the game folder walk asks PHYSFS_stat for every entry
    # the game-folder scan did not list: each RTP file cost several ms of filesystem calls (650 files: 3.5 s at
    # every VX Ace start). The entry types of the other folder mounts are noted too, so no stat is needed.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-rtp-scan-types]",
        [
            (
                "  void scanRealDirMounted(const std::string &fsBase, const std::string &virtDir) {\n",
                "  // [switch2-rtp-scan-types] entries of another mounted folder (the RTP) under their game paths\n"
                "  void scanRealDirUnder(const std::string &base, const std::string &rel) {\n"
                "    DIR *d = opendir(rel.empty() ? base.c_str() : (base + \"/\" + rel).c_str());\n"
                "    if (!d)\n"
                "      return;\n"
                "    while (struct dirent *e = readdir(d)) {\n"
                "      if (!strcmp(e->d_name, \".\") || !strcmp(e->d_name, \"..\"))\n"
                "        continue;\n"
                "      std::string path = rel.empty() ? e->d_name : rel + \"/\" + e->d_name;\n"
                "      if (e->d_type == DT_DIR) {\n"
                "        realDirs.insert(path);\n"
                "        scanRealDirUnder(base, path);\n"
                "      } else {\n"
                "        realFiles.insert(path);\n"
                "      }\n"
                "    }\n"
                "    closedir(d);\n"
                "  }\n"
                "\n"
                "  void scanRealDirMounted(const std::string &fsBase, const std::string &virtDir) {\n",
            ),
            (
                "      data.scanRealDir(\"\");\n",
                "      data.scanRealDir(\"\");\n"
                "      // [switch2-rtp-scan-types] the other folder mounts (archives are skipped: opendir fails)\n"
                "      char **sp2 = PHYSFS_getSearchPath();\n"
                "      for (char **i = sp2; i && *i; ++i) {\n"
                "        if (i == sp2)\n"
                "          continue;  // the game folder, scanned above\n"
                "        DIR *probe = opendir(*i);\n"
                "        if (!probe)\n"
                "          continue;\n"
                "        closedir(probe);\n"
                "        data.scanRealDirUnder(*i, \"\");\n"
                "      }\n"
                "      PHYSFS_freeList(sp2);\n",
            ),
        ],
    )


def patch_switch2_fsdirread_v0313() -> None:
    # Batched Horizon fsDirRead (128 entries/IPC) in scanRealDirMounted() for sdmc:/ directories.
    # Closes FsDir before recursing so only 1 Horizon dir handle is open at a time.
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-fsdirread-v0313]",
        [
            (
                "// [switch2-fs-mojibake-v4]\n#include <iconv.h>",
                "// [switch2-fs-mojibake-v4]\n#include <iconv.h>\n"
                "// [switch2-fsdirread-v0313]\n"
                "#ifdef __SWITCH__\n"
                "extern \"C\" {\n"
                "#include <switch/services/fs.h>\n"
                "#include <switch/runtime/devices/fs_dev.h>\n"
                "}\n"
                "#include <unistd.h>\n"
                "#endif",
            ),
            (
                "  void scanRealDirMounted(const std::string &fsBase, const std::string &virtDir) {\n"
                "    std::string fsDir = virtDir.empty() ? fsBase : (fsBase + \"/\" + virtDir);\n"
                "    DIR *d = opendir(fsDir.c_str());\n"
                "    if (!d)\n"
                "      return;\n"
                "    // [switch2-scan-fast-v2] skip unused realDirs/realFiles insertions\n"
                "    std::string lowerDir = virtDir;\n"
                "    strTolower(lowerDir);\n"
                "    std::vector<std::string> &dirList = p->fileLists[lowerDir];\n",
                "  void scanRealDirMounted(const std::string &fsBase, const std::string &virtDir) {\n"
                "    std::string fsDir = virtDir.empty() ? fsBase : (fsBase + \"/\" + virtDir);\n"
                "    // [switch2-scan-fast-v2] skip unused realDirs/realFiles insertions\n"
                "    std::string lowerDir = virtDir;\n"
                "    strTolower(lowerDir);\n"
                "    std::vector<std::string> &dirList = p->fileLists[lowerDir];\n"
                "#ifdef __SWITCH__\n"
                "    {\n"
                "      std::string absDir;\n"
                "      if (fsDir.compare(0, 5, \"sdmc:\") == 0) {\n"
                "        absDir = fsDir;\n"
                "      } else {\n"
                "        char cwdBuf[FS_MAX_PATH];\n"
                "        if (getcwd(cwdBuf, sizeof(cwdBuf)) && strncmp(cwdBuf, \"sdmc:\", 5) == 0) {\n"
                "          if (fsDir == \".\") absDir = cwdBuf;\n"
                "          else if (fsDir.compare(0, 2, \"./\") == 0) absDir = std::string(cwdBuf) + \"/\" + fsDir.substr(2);\n"
                "          else absDir = std::string(cwdBuf) + \"/\" + fsDir;\n"
                "        }\n"
                "      }\n"
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0) {\n"
                "        FsFileSystem *fs = fsdevGetDeviceFileSystem(\"sdmc\");\n"
                "        std::string rel = absDir.substr(5);\n"
                "        if (rel.empty()) rel = \"/\";\n"
                "        while (rel.size() > 1 && rel.back() == '/') rel.pop_back();\n"
                "        if (fs && rel.size() < FS_MAX_PATH) {\n"
                "          char pathBuf[FS_MAX_PATH] = {};\n"
                "          memcpy(pathBuf, rel.c_str(), rel.size());\n"
                "          FsDir fsd;\n"
                "          if (R_SUCCEEDED(fsFsOpenDirectory(fs, pathBuf, FsDirOpenMode_ReadDirs | FsDirOpenMode_ReadFiles, &fsd))) {\n"
                "            static bool loggedFsDirRead = false;\n"
                "            if (!loggedFsDirRead) {\n"
                "              loggedFsDirRead = true;\n"
                "              Debug() << \"[fs] batched fsDirRead scan active\";\n"
                "            }\n"
                "            std::vector<FsDirectoryEntry> buf(128);\n"
                "            std::vector<std::string> subdirs;\n"
                "            for (;;) {\n"
                "              s64 n = 0;\n"
                "              if (R_FAILED(fsDirRead(&fsd, &n, buf.size(), buf.data())) || n <= 0) break;\n"
                "              for (s64 i = 0; i < n; i++) {\n"
                "                const char *nm = buf[static_cast<size_t>(i)].name;\n"
                "                if (!nm[0] || !strcmp(nm, \".\") || !strcmp(nm, \"..\")) continue;\n"
                "                std::string vpath = virtDir.empty() ? std::string(nm) : (virtDir + \"/\" + nm);\n"
                "                if (buf[static_cast<size_t>(i)].type == FsDirEntryType_Dir) {\n"
                "                  subdirs.push_back(std::move(vpath));\n"
                "                } else {\n"
                "                  std::string lowerCase = vpath;\n"
                "                  strTolower(lowerCase);\n"
                "                  if (!p->pathCache.contains(lowerCase)) {\n"
                "                    std::string lowerFile(nm);\n"
                "                    strTolower(lowerFile);\n"
                "                    dirList.push_back(std::move(lowerFile));\n"
                "                    p->pathCache.insert(lowerCase, vpath);\n"
                "                  }\n"
                "                  registerMojibakeAliases(p, vpath);\n"
                "                }\n"
                "              }\n"
                "            }\n"
                "            fsDirClose(&fsd);\n"
                "            for (const auto &sd : subdirs)\n"
                "              scanRealDirMounted(fsBase, sd);\n"
                "            return;\n"
                "          }\n"
                "        }\n"
                "      }\n"
                "    }\n"
                "#endif\n"
                "    DIR *d = opendir(fsDir.c_str());\n"
                "    if (!d)\n"
                "      return;\n",
            ),
        ],
    )


def patch_play_from_zip() -> None:
    # A game in a .sw2zip is mounted before main(): shared/sw2_zipfs.h, in a source file of its own (libnx and mkxp
    # use some of the same type names). Its folders are listed with readdir: fsDirRead only sees the SD card.
    header = Path(__file__).resolve().parent.parent / "shared" / "sw2_zipfs.h"
    write_if_changed(ROOT / "src" / "sw2_zipfs.h", header.read_text(encoding="utf-8"))
    write_if_changed(
        ROOT / "src" / "sw2_zipfs.cpp",
        "// Games in a .sw2zip (scripts/patch-mkxpz-switch2.py, patch_play_from_zip)\n"
        "#define SW2ZIP_AUTOMOUNT\n"
        "#include \"sw2_zipfs.h\"\n",
    )
    patch_file(
        "src/meson.build",
        "sw2_zipfs.cpp",
        [("main_source = files(\n    'main.cpp',\n", "main_source = files(\n    'main.cpp',\n    'sw2_zipfs.cpp',\n")],
    )
    patch_file(
        "src/main.cpp",
        "// [switch2-play-from-zip]",
        [
            (
                "int main(int argc, char *argv[]) {\n",
                "// [switch2-play-from-zip]\n"
                "extern \"C\" const char *sw2zip_status(void);\n\n"
                "int main(int argc, char *argv[]) {\n",
            ),
            (
                "    switch_enable_logging();\n",
                "    switch_enable_logging();\n"
                "    if (*sw2zip_status()) Debug() << sw2zip_status();\n",
            ),
        ],
    )
    patch_file(
        "src/filesystem/filesystem.cpp",
        "// [switch2-play-from-zip]",
        [
            (
                "// [switch2-fsdirread-v0313]\n#ifdef __SWITCH__\n",
                "// [switch2-fsdirread-v0313]\n#ifdef __SWITCH__\n"
                "extern \"C\" int sw2zip_covers(const char *path); // [switch2-play-from-zip]\n",
            ),
            (
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0) {\n        FsFileSystem *fs",
                "      if (absDir.compare(0, 5, \"sdmc:\") == 0 && !sw2zip_covers(absDir.c_str())) {\n        FsFileSystem *fs",
            ),
        ],
    )


def patch_sharp_text() -> None:
    # "sharpText": true in sw2rpgmgl.json: mkxp-z's high-res mode, only for bitmaps the game makes itself (text,
    # window contents). They and the screen get twice the resolution; pictures stay as they are.
    patch_file(
        "src/config.cpp",
        "// [switch2-sharp-text]",
        [
            (
                "namespace json = json5pp;\n",
                "namespace json = json5pp;\n"
                "\n"
                "// [switch2-sharp-text] \"sharpText\": true in the game's sw2rpgmgl.json\n"
                "bool sw2SharpText = false;\n"
                "#ifdef __SWITCH__\n"
                "static bool sw2ReadSharpText() {\n"
                "    std::ifstream in(\"sw2rpgmgl.json\", std::ios::binary);\n"
                "    if (!in) return false;\n"
                "    const std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());\n"
                "    try {\n"
                "        json::value v = json::parse5(text);\n"
                "        if (!v.is_object()) return false;\n"
                "        auto &o = v.as_object();\n"
                "        auto it = o.find(\"sharpText\");\n"
                "        return it != o.end() && it->second.is_boolean() && it->second.as_boolean();\n"
                "    } catch (...) {\n"
                "        return false;\n"
                "    }\n"
                "}\n"
                "#endif\n",
            ),
            (
                "    SET_OPT(atlasScalingFactor, number);\n",
                "    SET_OPT(atlasScalingFactor, number);\n"
                "#ifdef __SWITCH__\n"
                "    if (!enableHires && sw2ReadSharpText()) {\n"
                "        sw2SharpText = true;\n"
                "        enableHires = true;\n"
                "        textureScalingFactor = 2.0;\n"
                "        framebufferScalingFactor = 2.0;\n"
                "        atlasScalingFactor = 1.0;\n"
                "        Debug() << \"[output] sharp text: 2x\";\n"
                "    }\n"
                "#endif\n",
            ),
        ],
    )
    # no search for a "Hires/" copy of every picture
    patch_file(
        "src/display/bitmap.cpp",
        "// [switch2-sharp-text]",
        [
            (
                "    if (shState->config().enableHires && filenameStd.compare(0, hiresPrefix.size(), hiresPrefix) != 0) {\n",
                "    extern bool sw2SharpText; // [switch2-sharp-text] config.cpp\n"
                "    if (shState->config().enableHires && !sw2SharpText && filenameStd.compare(0, hiresPrefix.size(), hiresPrefix) != 0) {\n",
            ),
        ],
    )
    # Quick Menu / Performance display: what was drawn is in the high-res copy; same size on the screen
    patch_file(
        "src/display/graphics.cpp",
        "// [switch2-sharp-text]",
        [
            (
                "    TEXFBO &t = b->getGLTypes();\n"
                "    const IntRect dst = fullScreen ? IntRect(0, winSize.y, winSize.x, -winSize.y)\n"
                "                                   : IntRect(0, winSize.y, t.width, -t.height);\n",
                "    TEXFBO &t = b->hasHires() ? b->getHires()->getGLTypes() : b->getGLTypes(); // [switch2-sharp-text]\n"
                "    const IntRect dst = fullScreen ? IntRect(0, winSize.y, winSize.x, -winSize.y)\n"
                "                                   : IntRect(0, winSize.y, b->width(), -b->height());\n",
            ),
        ],
    )
    # Window skin parts (arrows, selection box) are drawn smoothed: at 2x the edge would mix in the pixels beside
    # the part (a thin line at the message arrow), so the source is a quarter pixel smaller on each side.
    patch_file(
        "src/display/gl/quad.h",
        "// [switch2-sharp-text]",
        [
            (
                "struct Quad\n{\n",
                "// [switch2-sharp-text] config.cpp\n"
                "extern bool sw2SharpText;\n"
                "inline FloatRect sw2Inset(const FloatRect &r)\n"
                "{\n"
                "\treturn sw2SharpText ? FloatRect(r.x + 0.25f, r.y + 0.25f, r.w - 0.5f, r.h - 0.5f) : r;\n"
                "}\n"
                "\n"
                "struct Quad\n{\n",
            ),
        ],
    )
    arrows = [(f"scrollArrowSrc.{d}, ", f"sw2Inset(scrollArrowSrc.{d}), ") for d in "ltrb"]
    patch_file(
        "src/display/windowvx.cpp",
        "sw2Inset(",
        arrows
        + [
            ("pauseSrc[0], pausePos", "sw2Inset(pauseSrc[0]), pausePos"),
            (
                "Quad::setTexRect(pauseVert, pauseSrc[pauseQuad[pauseQuadIdx]]);",
                "Quad::setTexRect(pauseVert, sw2Inset(pauseSrc[pauseQuad[pauseQuadIdx]]));",
            ),
            ("src.bg, bgPos", "sw2Inset(src.bg), bgPos"),
        ]
        + [(f"src.corners.{k}, ", f"sw2Inset(src.corners.{k}), ") for k in ("tl", "tr", "bl", "br")]
        + [(f"src.border.{k}, ", f"sw2Inset(src.border.{k}), ") for k in "lrtb"],
    )
    patch_file(
        "src/display/window.cpp",
        "sw2Inset(",
        arrows
        + [
            (
                "Quad::setTexPosRect(&vert[i*4], pauseAniSrc[pauseAniQuad[pauseAniQuadIdx]],",
                "Quad::setTexPosRect(&vert[i*4], sw2Inset(pauseAniSrc[pauseAniQuad[pauseAniQuadIdx]]),",
            ),
            (
                "Quad::setTexRect(pauseAniVert.vert, frameRect);",
                "Quad::setTexRect(pauseAniVert.vert, sw2Inset(frameRect));",
            ),
            # frame and background: drawn once at normal size, as without Sharp Text
            ("useBaseTex = opacity < 255;", "useBaseTex = opacity < 255 || sw2SharpText;"),
        ],
    )
    patch_file(
        "src/display/gl/tilequad.cpp",
        "sw2Inset(",
        [("\t\tQuad::setTexRect(&vert[i*4], quadRects[i]);\n", "\t\tQuad::setTexRect(&vert[i*4], sw2Inset(quadRects[i]));\n")],
    )
    # Copies from a high-res bitmap read its low-res texture (empty) with high-res coordinates: map graphics a game
    # puts together itself, clone / dup. A clone also gets its own high-res copy.
    patch_file(
        "src/display/gl/gl-meta.cpp",
        "// [switch2-sharp-text]",
        [
            (
                "\t\tgl.BindFramebuffer(GL_READ_FRAMEBUFFER, source.fbo.gl);\n",
                "\t\t// [switch2-sharp-text]\n"
                "\t\tgl.BindFramebuffer(GL_READ_FRAMEBUFFER, source.selfHires ? source.selfHires->fbo.gl : source.fbo.gl);\n",
            ),
        ],
    )
    patch_file(
        "src/display/bitmap.cpp",
        "// [switch2-sharp-text-clone]",
        [
            (
                "    if (other.hasHires()) {\n"
                "        Debug() << \"BUG: High-res Bitmap from animation not implemented\";\n"
                "    }\n",
                "    if (other.hasHires() && other.isAnimated()) {\n"
                "        Debug() << \"BUG: High-res Bitmap from animation not implemented\";\n"
                "    }\n",
            ),
            (
                "            p->animation.frames.push_back(newframe);\n"
                "        }\n"
                "    }\n"
                "    \n",
                "            p->animation.frames.push_back(newframe);\n"
                "        }\n"
                "    }\n"
                "    // [switch2-sharp-text-clone]\n"
                "    if (other.hasHires() && !other.isAnimated() && !p->megaSurface) {\n"
                "        setHires(new Bitmap(*other.getHires(), frame));\n"
                "        p->gl.selfHires = &p->selfHires->getGLTypes();\n"
                "    }\n"
                "    \n",
            ),
        ],
    )


if __name__ == "__main__":
    patch_switch_main()
    patch_gamepicker()
    patch_src_main()
    patch_rgssad_cp932()
    patch_filesystem_mojibake()
    patch_fs_rtp_for_self_contained_games()
    patch_audio_missing_graceful()
    patch_bitmap_missing_graceful()
    patch_viewport_disposed_graceful()
    patch_rgss_bool_truthiness()
    patch_switch_controls_raw_keys()
    patch_ruby_preloads()
    patch_minus_quick_menu()
    patch_ruby_stdlib_and_discord()
    patch_legacy_conf_and_autodetect_ini()
    patch_binding_mri_syntax()
    patch_binding_rgss18_retry()
    patch_binding_rgss18_retry_v3()
    patch_binding_runtime_error_context()
    patch_error_screen()
    patch_preload_stdlib_env_shims()
    patch_preload_compat_v2()
    patch_win32_hooks()
    patch_skip_game_win32_wrap()
    patch_fs_uncached_dir_fallback()
    patch_switch_controls_guards()
    patch_rgss1_source_fixups()
    patch_rgss1_source_fixups_v2()
    patch_rgss1_source_fixups_v3()
    patch_rgss1_source_fixups_v4()
    patch_rgss18_proc_return()
    patch_essentials_snap_to_bitmap()
    patch_texpool_stale_hires()
    patch_font_win_metrics()
    patch_resize_screen_recalc()
    patch_resize_screen_log()
    patch_essentials_xp_resolution()
    patch_loading_screen_progress()
    patch_loading_cancel()
    patch_switch_controls_keyboard()
    patch_zl_yields_to_xinput_games()
    patch_saved_bindings_switch_pad()
    patch_button_map()
    patch_quickmenu_scale_controls()
    patch_quickmenu_screen_overlay()
    patch_quickmenu_look()
    patch_quickmenu_order()
    patch_ui_font_and_hud()
    patch_hud_basic_fps_only()
    patch_hud_frame_rate()
    patch_path_cache_timing()
    patch_path_cache_deferred()
    patch_folder_lists_without_path_cache()
    patch_folder_exists_without_path_cache()
    patch_gc_exists_rtp()
    patch_cache_gc_keep_tilesets()
    patch_audio_async_open()
    patch_controls_keys_minus()
    patch_controls_controller_view()
    patch_ui_font_present()
    patch_missing_font_system_font()
    patch_perf_trace_stutter()
    patch_perf_trace_prepend()
    patch_perf_trace_game_probes()
    patch_log_level()
    patch_quickmenu_scaling_filter()
    patch_quickmenu_volume()
    patch_switch2_perf_v0310()
    patch_switch2_fsdirread_v0313()
    patch_fsdirread_resolve_dots()
    patch_rtp_scan_entry_types()
    patch_play_from_zip()
    patch_sharp_text()
    write_switch2_cross_files()
    print("[done] mkxp-z Switch 2 patches applied cleanly")
