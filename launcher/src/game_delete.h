// Deletes a game folder, on request without its saves and settings. Tested on the PC: scripts/test-game-delete.sh
#pragma once

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <dirent.h>
#include <set>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>
#include <vector>

namespace gamedelete {

struct Count {
    std::atomic<uint64_t> files{0};
    std::atomic<int> failed{0};
};

inline std::string lower(std::string s) {
    for (char& c : s) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + 32);
    return s;
}
inline bool endsWith(const std::string& s, const char* e) {
    const std::string x = e;
    return s.size() >= x.size() && s.compare(s.size() - x.size(), x.size(), x) == 0;
}

// Saves and settings of a game: rel is the lower-case path in the game folder. A folder that matches is kept whole.
//  - folders save, saves, savedata, userdata ... in the game folder, in www/, or one folder deeper (not img/save)
//  - save files of every engine, wherever they are: .rpgsave / .rmmzsave (MV / MZ), .lsd (2000 / 2003), .sav (WOLF)
//  - .rvdata2 / .rvdata / .rxdata outside Data/: the game's own ones are in there, so these are saves (Save1.rvdata2,
//    Game.rxdata, System.rvdata2 ...)
//  - sw2rpgmgl.json
inline bool isSaveData(const std::string& rel, bool dir) {
    static const std::set<std::string> kFolders = {"save", "saves", "savedata", "save data", "savefile", "savefiles",
                                                   "savegame", "savegames", "saved games", "userdata"};
    static const std::set<std::string> kAssets = {"img", "audio", "js", "data", "fonts", "movies", "graphics", "icon",
                                                  "effects", "css", "node_modules", "locales", "swiftshader",
                                                  "sw2rpgmgl-cache"};
    std::vector<std::string> parts;
    for (size_t a = 0; a <= rel.size();) {
        size_t b = rel.find('/', a);
        if (b == std::string::npos) b = rel.size();
        parts.push_back(rel.substr(a, b - a));
        a = b + 1;
    }
    bool inAssets = false;
    for (size_t i = 0; i + 1 < parts.size(); i++) inAssets = inAssets || kAssets.count(parts[i]);
    const std::string& name = parts.back();
    if (dir) return !inAssets && parts.size() <= 3 && kFolders.count(name);
    for (const char* e : {".rpgsave", ".rmmzsave", ".lsd", ".sav"}) if (endsWith(name, e)) return true;
    if (inAssets) return false;
    for (const char* e : {".rvdata2", ".rvdata", ".rxdata"}) if (endsWith(name, e)) return true;
    return name == "sw2rpgmgl.json" && parts.size() <= 3;
}

enum class Keep {
    Nothing,
    Saves,    // an unpacked game: what isSaveData() names
    OwnFiles  // a game in a .sw2zip: its folder has only what the game wrote, so everything but the plugin cache
};

// True when the folder is gone; false when something in it was kept (or could not be removed).
// The folder is listed first and changed afterwards (removing entries while reading a folder can skip some).
// Any name works the same way: UTF-8 (Japanese, accents, ...) and names starting with '.' (.git, .DS_Store).
// A name the card refuses is counted as failed, never fatal; the rest is still deleted.
inline bool removeTree(const std::string& path, Keep keep, Count& n, const std::string& rel = "", int depth = 0) {
    std::vector<std::pair<std::string, bool>> entries;  // name, is a folder
    if (DIR* d = opendir(path.c_str())) {
        while (struct dirent* e = readdir(d)) {
            const std::string name = e->d_name;
            if (name.empty() || name == "." || name == "..") continue;
            bool dir = e->d_type == DT_DIR;
            if (e->d_type == DT_UNKNOWN) {
                struct stat st {};
                dir = stat((path + "/" + name).c_str(), &st) == 0 && S_ISDIR(st.st_mode);
            }
            entries.emplace_back(name, dir);
        }
        closedir(d);
    }
    bool kept = false;
    for (const auto& [name, dir] : entries) {
        const std::string p = path + "/" + name;
        const std::string r = lower(rel.empty() ? name : rel + "/" + name);
        if (keep == Keep::OwnFiles && !(dir && name == "sw2rpgmgl-cache")) {
            kept = true;
            continue;
        }
        if (keep == Keep::Saves && isSaveData(r, dir)) {
            kept = true;
            continue;
        }
        if (dir && depth < 64) {
            if (!removeTree(p, keep == Keep::OwnFiles ? Keep::Nothing : keep, n, r, depth + 1)) kept = true;
        } else if (remove(p.c_str()) == 0) {
            n.files += 1;
        } else if (rmdir(p.c_str()) != 0) {  // a folder the listing did not mark as one
            n.failed += 1;
            kept = true;
        }
    }
    if (kept) return false;
    if (rmdir(path.c_str()) == 0) return true;
    n.failed += 1;
    return false;
}

}  // namespace gamedelete
