// Test of launcher/src/game_delete.h on Linux. Run by scripts/test-game-delete.sh: game_delete_test <empty folder>
#include "../../launcher/src/game_delete.h"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>

namespace fs = std::filesystem;
using L = std::vector<std::string>;
static fs::path g_dir;
static int g_bad = 0;

static void check(const char* what, const L& files, gamedelete::Keep keep, L want, size_t emptyDirs = 0) {
    const fs::path game = g_dir / "Game";
    fs::remove_all(game);
    for (const std::string& f : files) {
        const fs::path p = game / f;
        fs::create_directories(f.back() == '/' ? p : p.parent_path());
        if (f.back() != '/') std::ofstream(p) << f;
    }
    gamedelete::Count n;
    const bool gone = gamedelete::removeTree(game.string(), keep, n);
    L left;
    size_t dirs = 0;
    if (fs::exists(game)) {
        for (const auto& e : fs::recursive_directory_iterator(game)) {
            if (e.is_directory()) dirs += fs::is_empty(e.path());
            else left.push_back(fs::relative(e.path(), game).generic_string());
        }
    }
    std::sort(left.begin(), left.end());
    std::sort(want.begin(), want.end());
    const size_t all = static_cast<size_t>(std::count_if(files.begin(), files.end(), [](const std::string& f) { return f.back() != '/'; }));
    const bool ok = left == want && n.failed == 0 && gone == (want.empty() && !emptyDirs) && fs::exists(game) != gone &&
                    dirs == emptyDirs && n.files == all - want.size();
    std::cout << (ok ? "[PASS] " : "[FAIL] ") << what << "\n";
    if (ok) return;
    g_bad++;
    for (const std::string& f : left) std::cout << "    left: " << f << "\n";
}

int main(int argc, char** argv) {
    if (argc < 2) return 2;
    g_dir = argv[1];
    using gamedelete::Keep;
    const L mv = {"Game.exe", "www/index.html", "www/js/plugins.js", "www/js/plugins/SaveCore.js", "www/img/save/bg.png",
                  "www/img/pictures/save1.png", "www/data/System.json", "www/audio/se/Save.ogg", "sw2rpgmgl-cache/a.js",
                  ".git/HEAD", "empty/", "www/save/file1.rpgsave", "www/save/config.rpgsave", "www/save/shots/1.png",
                  "save/file2.rpgsave", "sw2rpgmgl.json"};
    check("everything is deleted", mv, Keep::Nothing, {});
    check("MV: saves and settings stay", mv, Keep::Saves,
          {"www/save/file1.rpgsave", "www/save/config.rpgsave", "www/save/shots/1.png", "save/file2.rpgsave", "sw2rpgmgl.json"});
    check("MZ: saves stay", {"js/rmmz_core.js", "data/Map001.json", "save/file0.rmmzsave", "save/global.rmmzsave"}, Keep::Saves,
          {"save/file0.rmmzsave", "save/global.rmmzsave"});
    check("VX Ace: saves in the game folder, Save/ and userdata/ stay",
          {"Game.ini", "Game.rgss3a", "Data/Scripts.rvdata2", "Data/Save.rvdata2", "Graphics/System/Save.png", "Save01.rvdata2",
           "Save/Save02.rvdata2", "userdata/AppData/Roaming/Game/Save.dat", "System.rvdata2"}, Keep::Saves,
          {"Save01.rvdata2", "Save/Save02.rvdata2", "userdata/AppData/Roaming/Game/Save.dat", "System.rvdata2"});
    check("XP: saves stay", {"Game.ini", "Data/Scripts.rxdata", "Data/PkmnAnimations.rxdata", "Save1.rxdata", "Game.rxdata"},
          Keep::Saves, {"Save1.rxdata", "Game.rxdata"});
    check("WOLF: saves stay", {"Data.wolf", "Game.exe", "Data/BasicData/Game.dat", "Save/SaveData01.sav", "Save/System.sav"},
          Keep::Saves, {"Save/SaveData01.sav", "Save/System.sav"});
    check("2000 / 2003: saves stay", {"RPG_RT.ldb", "RPG_RT.lmt", "Map0001.lmu", "Music/a.mid", "Save01.lsd", "SAVE02.LSD"},
          Keep::Saves, {"Save01.lsd", "SAVE02.LSD"});
    check("a game one folder deeper", {"Inner/www/index.html", "Inner/www/save/file1.rpgsave", "readme.txt"}, Keep::Saves,
          {"Inner/www/save/file1.rpgsave"});
    check("no saves: the folder goes too", {"RPG_RT.ldb", "Music/a.mid"}, Keep::Saves, {});
    check("game in a .sw2zip: all it wrote stays, the plugin cache goes",
          {".sw2zip", ".sw2zip-deleted", "www/save/file1.rpgsave", "www/data/unlocked.txt", "sw2rpgmgl.json", "sw2rpgmgl-cache/a.js"},
          Keep::OwnFiles, {".sw2zip", ".sw2zip-deleted", "www/save/file1.rpgsave", "www/data/unlocked.txt", "sw2rpgmgl.json"});
    std::cout << (g_bad ? "GAME DELETE TESTS FAILED\n" : "GAME DELETE TESTS PASSED\n");
    return g_bad ? 1 : 0;
}
