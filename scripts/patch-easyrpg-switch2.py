#!/usr/bin/env python3
"""
SW2RPGMGL changes to EasyRPG Player (RPG Maker 2000 / 2003) for the Switch 2.

Applied by scripts/wsl-build-easyrpg.sh to a clean checkout of EasyRPG Player (default /var/tmp/easyrpg-sw2/player).
patch_file(rel, marker, [(old, new), ...]) replaces the first match of each `old` and skips the whole step when
`marker` is already in the file, like scripts/patch-mkxpz-switch2.py.
"""
from pathlib import Path
import sys

ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else "/var/tmp/easyrpg-sw2/player")


def patch_file(rel, marker, reps):
    p = ROOT / rel
    s = p.read_text(encoding="utf-8")
    if marker in s:
        print(f"[ok] {rel} ({marker}) already patched")
        return
    for old, new in reps:
        if old not in s:
            raise RuntimeError(f"Pattern not found in {rel}:\n{old[:200]}")
        s = s.replace(old, new, 1)
    p.write_text(s, encoding="utf-8", newline="\n")
    print(f"[patched] {rel} ({marker})")


def patch_launcher_handoff() -> None:
    # The SW2RPGMGL launcher starts the engine with argv[1] = game folder, argv[2] = launcher NRO. Run that game
    # (no game browser), keep its saves in its folder, write the log and the settings next to the launcher, and
    # go back to the launcher when the game ends.
    patch_file(
        "src/platform/switch/main.cpp",
        "// [sw2rpgmgl-handoff]",
        [
            (
                "namespace {\n"
                "\tint nxlinkSocket = -1;\n"
                "\tbool is_nro = true;\n"
                "}\n",
                "namespace {\n"
                "\tint nxlinkSocket = -1;\n"
                "\tbool is_nro = true;\n"
                "\t// [sw2rpgmgl-handoff] the launcher NRO to return to\n"
                "\tstd::string sw2ReturnNro;\n"
                "}\n",
            ),
            (
                "\t// HOS will close us immediately afterwards, if requested by home menu.\n",
                "\t// [sw2rpgmgl-handoff] back to the SW2RPGMGL game list\n"
                "\tif (!sw2ReturnNro.empty() && envHasNextLoad()) {\n"
                "\t\tstd::string a = \"\\\"\" + sw2ReturnNro + \"\\\"\";\n"
                "\t\tenvSetNextLoad(sw2ReturnNro.c_str(), a.c_str());\n"
                "\t}\n"
                "\n"
                "\t// HOS will close us immediately afterwards, if requested by home menu.\n",
            ),
            (
                "\tromfsInit();\n",
                "\t// [sw2rpgmgl-handoff] started by the launcher: \"<engine>\" \"<game folder>\" \"<launcher NRO>\"\n"
                "\tif (args.size() >= 2 && !args[1].empty() && args[1][0] != '-') {\n"
                "\t\tconst std::string gameDir = args[1];\n"
                "\t\tsw2ReturnNro = args.size() >= 3 ? args[2] : std::string();\n"
                "\t\tstd::string appDir = \"sdmc:/switch/SW2RPGMGL\";\n"
                "\t\tconst size_t slash = sw2ReturnNro.find_last_of('/');\n"
                "\t\tif (slash != std::string::npos) appDir = sw2ReturnNro.substr(0, slash);\n"
                "\t\tmkdir((appDir + \"/log\").c_str(), 0777);\n"
                "\t\t// EasyRPG's settings live in the game's sw2rpgmgl.json (\"easyrpg\"): src/game_config.cpp\n"
                "\t\tsetenv(\"SW2RPGMGL_GAME_CFG\", (gameDir + \"/sw2rpgmgl.json\").c_str(), 1);\n"
                "\t\targs = {args[0], \"--project-path\", gameDir, \"--save-path\", gameDir,\n"
                "\t\t\t\"--config-path\", appDir, \"--log-file\", appDir + \"/log/easyrpg.log\"};\n"
                "\t}\n"
                "\n"
                "\tromfsInit();\n",
            ),
            (
                "#include <unistd.h>\n",
                "#include <unistd.h>\n"
                "#include <sys/stat.h>\n",
            ),
        ],
    )


def patch_full_screen() -> None:
    # The Switch 1 code drew 1280x720 in handheld mode (with a touch keypad beside the game) and 1920x1080 docked.
    # On kaiHEN the operation mode reads "handheld" and the Switch 2 screen is 1080p either way: the picture sat in
    # the top-left corner. Always 1920x1080 like the other engines, the game 4:3 and centred, no keypad.
    patch_file(
        "src/platform/switch/ui.cpp",
        "// [sw2rpgmgl-full-screen]",
        [
            (
                "\t\tcase AppletHookType_OnOperationMode:\n"
                "\t\t\tint width, height;\n"
                "\t\t\tif (appletGetOperationMode() == AppletOperationMode_Console) {\n",
                "\t\tcase AppletHookType_OnOperationMode:\n"
                "\t\t\tint width, height;\n"
                "\t\t\t// [sw2rpgmgl-full-screen] Switch 2: 1920x1080 docked and handheld, no touch keypad\n"
                "\t\t\tif (true) {\n",
            ),
            (
                "\tcfg.touch_ui.SetOptionVisible(true);\n",
                "\tcfg.touch_ui.SetOptionVisible(false);\n",
            ),
        ],
    )


def patch_minus_opens_menu() -> None:
    # Holding - opens the menu in every SW2RPGMGL engine; in EasyRPG it reset the game (progress since the last
    # save lost by habit). - opens EasyRPG's settings menu now, like + (both stay changeable in its Input menu).
    patch_file(
        "src/platform/switch/input_buttons.cpp",
        "// [sw2rpgmgl-minus-menu]",
        [
            (
                "\t\t{RESET, Keys::JOY_BACK},\n",
                "\t\t{SETTINGS_MENU, Keys::JOY_BACK}, // [sw2rpgmgl-minus-menu] - opens the menu, as in the other engines\n",
            ),
        ],
    )


JSON_CONFIG_HELPERS = r'''
#ifdef __SWITCH__
// [sw2rpgmgl-json-config] EasyRPG's settings in the game's sw2rpgmgl.json ("easyrpg": {"Section": {"Key": "value"}})
// instead of a config.ini: read as INI text from memory, saved from the settings menu back into the JSON file.
#include "sw2_json.h"
#include <cstdio>
#include <cstdlib>
#include <sstream>

namespace {

std::string sw2CfgPath() {
	const char* p = getenv("SW2RPGMGL_GAME_CFG");
	return p ? std::string(p) : std::string();
}

bool sw2ReadFile(const std::string& path, std::string& out) {
	FILE* f = fopen(path.c_str(), "rb");
	if (!f) return false;
	char buf[4096];
	size_t n;
	while ((n = fread(buf, 1, sizeof(buf), f)) > 0) out.append(buf, n);
	fclose(f);
	return true;
}

// "easyrpg" of sw2rpgmgl.json -> INI text ("" when there is none)
std::string sw2JsonToIni(const std::string& path) {
	std::string text;
	sw2json::JVal root;
	if (!sw2ReadFile(path, text) || !sw2json::parseJson(text, root) || root.type != sw2json::JVal::Obj) return "";
	const sw2json::JVal* e = sw2json::jsonGet(root, "easyrpg");
	if (!e || e->type != sw2json::JVal::Obj) return "";
	std::string ini;
	for (const auto& [section, keys] : e->obj) {
		if (keys.type != sw2json::JVal::Obj) continue;
		ini += "[" + section + "]\n";
		for (const auto& [key, v] : keys.obj) {
			std::string value = v.type == sw2json::JVal::Bool ? (v.b ? "1" : "0") : v.s;
			ini += key + "=" + value + "\n";
		}
	}
	return ini;
}

// INI text (what EasyRPG writes as config.ini) -> "easyrpg" of sw2rpgmgl.json; the rest of the file stays as it was
void sw2SaveIniToJson(const std::string& path, const std::string& ini) {
	sw2json::JVal cfg;
	cfg.type = sw2json::JVal::Obj;
	sw2json::JVal* section = nullptr;
	std::istringstream in(ini);
	std::string line;
	while (std::getline(in, line)) {
		while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
		if (line.empty() || line[0] == ';' || line[0] == '#') continue;
		if (line.front() == '[' && line.back() == ']') {
			sw2json::JVal s;
			s.type = sw2json::JVal::Obj;
			sw2json::jsonSet(cfg, line.substr(1, line.size() - 2), s);
			section = &cfg.obj.back().second;
			continue;
		}
		const size_t eq = line.find('=');
		if (!section || eq == std::string::npos) continue;
		sw2json::JVal v;
		v.type = sw2json::JVal::Str;
		v.s = line.substr(eq + 1);
		sw2json::jsonSet(*section, line.substr(0, eq), v);
	}
	std::string text;
	sw2json::JVal root;
	if (!sw2ReadFile(path, text) || !sw2json::parseJson(text, root) || root.type != sw2json::JVal::Obj) {
		if (!text.empty()) return;  // a settings file that cannot be read is not overwritten
		root = sw2json::JVal{};
		root.type = sw2json::JVal::Obj;
	}
	sw2json::jsonSet(root, "easyrpg", cfg);
	std::string out;
	sw2json::jsonWrite(out, root, 0);
	out += '\n';
	const std::string tmp = path + ".tmp";
	FILE* f = fopen(tmp.c_str(), "wb");
	if (!f) return;
	const bool ok = fwrite(out.data(), 1, out.size(), f) == out.size();
	if (fclose(f) != 0 || !ok) {
		remove(tmp.c_str());
		return;
	}
	remove(path.c_str());
	rename(tmp.c_str(), path.c_str());
}

// What the settings menu writes: saved into sw2rpgmgl.json when the stream closes
class Sw2JsonSaveBuf : public std::stringbuf {
public:
	explicit Sw2JsonSaveBuf(std::string path) : path_(std::move(path)) {}
	~Sw2JsonSaveBuf() override { sw2SaveIniToJson(path_, str()); }
private:
	std::string path_;
};

} // namespace
#endif
'''


def patch_settings_in_game_json() -> None:
    # Like the other engines, the settings of a game are in its sw2rpgmgl.json: no config.ini, no extra folder.
    # EasyRPG reads them as INI text from memory and its "save settings" writes them back into the JSON file.
    patch_file(
        "src/game_config.cpp",
        "// [sw2rpgmgl-json-config]",
        [
            (
                "#include <lcf/inireader.h>\n",
                "#include <lcf/inireader.h>\n" + JSON_CONFIG_HELPERS,
            ),
            (
                "\tcp.Rewind();\n\n\tconfig_path = GetConfigPath(cp);\n",
                "#ifdef __SWITCH__\n"
                "\t// [sw2rpgmgl-json-config] started by the launcher: the game's sw2rpgmgl.json\n"
                "\tif (!sw2CfgPath().empty()) {\n"
                "\t\tcp.Rewind();\n"
                "\t\tconfig_path = GetConfigPath(cp);  // only for EasyRPG's Font / Soundfont folders, made when used\n"
                "\t\tcfg.input.buttons = Input::GetDefaultButtonMappings();\n"
                "\t\tFilesystem_Stream::InputStream js(new std::stringbuf(sw2JsonToIni(sw2CfgPath())), \"sw2rpgmgl.json\");\n"
                "\t\tcfg.LoadFromStream(js);\n"
                "\t\tcp.Rewind();\n"
                "\t\tcfg.LoadFromArgs(cp);\n"
                "\t\treturn cfg;\n"
                "\t}\n"
                "#endif\n"
                "\tcp.Rewind();\n\n\tconfig_path = GetConfigPath(cp);\n",
            ),
            (
                "Filesystem_Stream::OutputStream Game_Config::GetGlobalConfigFileOutput() {\n",
                "Filesystem_Stream::OutputStream Game_Config::GetGlobalConfigFileOutput() {\n"
                "#ifdef __SWITCH__\n"
                "\tif (!sw2CfgPath().empty())  // [sw2rpgmgl-json-config]\n"
                "\t\treturn Filesystem_Stream::OutputStream(new Sw2JsonSaveBuf(sw2CfgPath()), FilesystemView(), \"sw2rpgmgl.json\");\n"
                "#endif\n",
            ),
        ],
    )


def patch_rtp_folders() -> None:
    # The RPG Maker 2000 / 2003 RTP next to the VX Ace one: switch/SW2RPGMGL/RPG2000 and RPG2003 (EasyRPG's own
    # places, ./rtp/<version> and /switch/easyrpg-player/rtp/<version>, still work).
    patch_file(
        "src/filefinder_rtp.cpp",
        "// [sw2rpgmgl-rtp-folders]",
        [
            (
                "#elif defined(__SWITCH__)\n"
                "\tAddPath(\"./rtp/\" + version_str);\n",
                "#elif defined(__SWITCH__)\n"
                "\tAddPath(\"/switch/SW2RPGMGL/RPG\" + version_str);  // [sw2rpgmgl-rtp-folders] RPG2000 / RPG2003\n"
                "\tAddPath(\"./rtp/\" + version_str);\n",
            ),
        ],
    )


def patch_no_empty_folders() -> None:
    # The config path is switch/SW2RPGMGL itself (the settings live in sw2rpgmgl.json). The Font and Soundfont pages of
    # the settings menu use SW2RPGMGL/Font and SW2RPGMGL/Soundfont only when the user made them, and never create
    # them: without one they list the SW2RPGMGL folder, which holds no fonts. Needs sw2CfgPath() (json-config step).
    guard = (
        "#ifdef __SWITCH__\n"
        "\t// [sw2rpgmgl-no-empty-folders] only an existing folder, never create one\n"
        "\tif (!sw2CfgPath().empty() && {var}.empty() && !FileFinder::Root().IsDirectory(path, true))\n"
        "\t\tpath = GetGlobalConfigFilesystem().GetFullPath();\n"
        "#endif\n"
    )
    patch_file(
        "src/game_config.cpp",
        "// [sw2rpgmgl-no-empty-folders]",
        [
            (
                "\t\tpath = FileFinder::MakePath(GetGlobalConfigFilesystem().GetFullPath(), \"Soundfont\");\n\t}\n",
                "\t\tpath = FileFinder::MakePath(GetGlobalConfigFilesystem().GetFullPath(), \"Soundfont\");\n\t}\n"
                + guard.format(var="soundfont_path"),
            ),
            (
                "\t\tpath = FileFinder::MakePath(GetGlobalConfigFilesystem().GetFullPath(), \"Font\");\n\t}\n",
                "\t\tpath = FileFinder::MakePath(GetGlobalConfigFilesystem().GetFullPath(), \"Font\");\n\t}\n"
                + guard.format(var="font_path"),
            ),
        ],
    )


def patch_play_from_zip() -> None:
    # A game in a .sw2zip is mounted before main() (shared/sw2_zipfs.h, copied by wsl-build-easyrpg.sh)
    patch_file(
        "src/platform/switch/main.cpp",
        "// [sw2rpgmgl-zip]",
        [
            (
                "#include \"output.h\"\n",
                "#include \"output.h\"\n"
                "// [sw2rpgmgl-zip] a game in a .sw2zip: mounted before main()\n"
                "#define SW2ZIP_AUTOMOUNT\n"
                "#include \"sw2_zipfs.h\"\n",
            ),
            (
                "\tromfsInit();\n",
                "\tif (*sw2zip_status()) Output::Debug(\"{}\", sw2zip_status());\n"
                "\tromfsInit();\n",
            ),
        ],
    )


if __name__ == "__main__":
    patch_launcher_handoff()
    patch_play_from_zip()
    patch_full_screen()
    patch_minus_opens_menu()
    patch_settings_in_game_json()
    patch_no_empty_folders()
    patch_rtp_folders()
