/**
 * SW2RPGMGL — Native Switch 2 (libounce) Universal RPG Maker Launcher
 *
 * Lightweight (~2 MiB), instant-boot (< 0.2s) native launcher UI for Nintendo Switch 2
 * (kaiHEN / ounce-devkit) that discovers RPG Maker MV and VX Ace / VX / XP games on
 * the SD card and chain-loads modular engine NROs via envSetNextLoad:
 *   - engines/mv-engine-switch2.nro   (RPG Maker MV via nx.js + OunceVK)
 *   - engines/mkxp-z-switch2.nro      (RPG Maker VX Ace / VX / XP via mkxp-z + OunceVK)
 */
#include <switch.h>

#include <ft2build.h>
#include FT_FREETYPE_H

#include <png.h>
#include <jpeglib.h>
#include <curl/curl.h>
#include <minizip/unzip.h>
#include <sys/statvfs.h>
#include <unistd.h>

#include "exe_icon.h"
#include "sw2_json.h"
#include "sw2_zipfs.h"
#include "game_delete.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <thread>
#include <dirent.h>
#include <fstream>
#include <memory>
#include <set>
#include <sstream>
#include <string>
#include <sys/stat.h>
#include <unordered_map>
#include <vector>

#ifndef SW2RPGMGL_VERSION
#define SW2RPGMGL_VERSION "0.5.2"
#endif

namespace {

constexpr int SCREEN_W = 1280;
constexpr int SCREEN_H = 720;

// ============================================================================
// Logging
// ============================================================================
FILE* g_logFile = nullptr;
uint64_t g_bootTicks = 0;

double nowMs() {
    uint64_t dt = armGetSystemTick() - g_bootTicks;
    return static_cast<double>(armTicksToNs(dt)) / 1e6;
}

std::mutex g_logMutex;  // the game scan also logs, from its own thread

void logMsg(const char* fmt, ...) {
    if (!g_logFile) return;
    std::lock_guard<std::mutex> lock(g_logMutex);
    fprintf(g_logFile, "[%6.0fms] ", nowMs());
    va_list ap;
    va_start(ap, fmt);
    vfprintf(g_logFile, fmt, ap);
    va_end(ap);
    fputc('\n', g_logFile);
    fflush(g_logFile);
}

// ============================================================================
// String / Path / FS Helpers
// ============================================================================
std::string toLower(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::string trim(const std::string& s) {
    size_t a = 0;
    while (a < s.size() && std::isspace(static_cast<unsigned char>(s[a]))) a++;
    size_t b = s.size();
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1]))) b--;
    return s.substr(a, b - a);
}

bool endsWithIgnoreCase(const std::string& s, const std::string& suffix) {
    if (s.size() < suffix.size()) return false;
    return toLower(s.substr(s.size() - suffix.size())) == toLower(suffix);
}

bool startsWithIgnoreCase(const std::string& s, const std::string& prefix) {
    if (s.size() < prefix.size()) return false;
    return toLower(s.substr(0, prefix.size())) == toLower(prefix);
}

bool isDir(const std::string& p) {
    struct stat st {};
    return stat(p.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
}

bool isRegularFile(const std::string& p) {
    struct stat st {};
    return stat(p.c_str(), &st) == 0 && S_ISREG(st.st_mode);
}

std::string readTextFile(const std::string& p, size_t maxBytes = 512 * 1024) {
    FILE* f = fopen(p.c_str(), "rb");
    if (!f) return {};
    std::string out;
    char buf[4096];
    while (out.size() < maxBytes) {
        size_t want = std::min(sizeof(buf), maxBytes - out.size());
        size_t n = fread(buf, 1, want, f);
        if (n == 0) break;
        out.append(buf, n);
    }
    fclose(f);
    // Strip UTF-8 BOM if present
    if (out.size() >= 3 &&
        static_cast<unsigned char>(out[0]) == 0xEF &&
        static_cast<unsigned char>(out[1]) == 0xBB &&
        static_cast<unsigned char>(out[2]) == 0xBF) {
        out.erase(0, 3);
    }
    return out;
}

struct DirEntryInfo {
    std::string name;
    bool isDir = false;
    uint64_t size = 0;
};

std::vector<DirEntryInfo> listDirEntries(const std::string& dir) {
    std::vector<DirEntryInfo> out;
    if (dir.compare(0, 5, "sdmc:") == 0 && !sw2zip_covers(dir.c_str())) {  // a game in a .sw2zip: readdir below
        FsFileSystem* fs = fsdevGetDeviceFileSystem("sdmc");
        std::string p = dir.substr(5);
        if (p.empty()) p = "/";
        if (fs && p.size() < FS_MAX_PATH) {
            char path[FS_MAX_PATH] = {};
            memcpy(path, p.c_str(), p.size());
            FsDir d;
            if (R_SUCCEEDED(fsFsOpenDirectory(fs, path, FsDirOpenMode_ReadDirs | FsDirOpenMode_ReadFiles, &d))) {
                static std::atomic<bool> loggedFsDirRead{false};
                if (!loggedFsDirRead.exchange(true)) {
                    logMsg("[scan] batched fsDirRead active");
                }
                std::vector<FsDirectoryEntry> buf(128);
                for (;;) {
                    s64 n = 0;
                    if (R_FAILED(fsDirRead(&d, &n, buf.size(), buf.data())) || n <= 0) break;
                    for (s64 i = 0; i < n; i++) {
                        const FsDirectoryEntry& e = buf[static_cast<size_t>(i)];
                        if (!e.name[0]) continue;
                        if (strcmp(e.name, ".") == 0 || strcmp(e.name, "..") == 0) continue;
                        out.push_back({e.name, e.type == FsDirEntryType_Dir, static_cast<uint64_t>(e.file_size)});
                    }
                }
                fsDirClose(&d);
                return out;
            }
        }
    }
    DIR* d = opendir(dir.c_str());
    if (!d) return out;
    while (struct dirent* ent = readdir(d)) {
        if (ent->d_name[0] == '\0') continue;
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        bool dirFlag = false;
        uint64_t sz = 0;
        if (ent->d_type == DT_DIR) {
            dirFlag = true;
        } else if (ent->d_type == DT_UNKNOWN) {
            struct stat st {};
            if (stat((dir + "/" + ent->d_name).c_str(), &st) == 0) {
                dirFlag = S_ISDIR(st.st_mode);
                sz = static_cast<uint64_t>(st.st_size);
            }
        }
        out.push_back({ent->d_name, dirFlag, sz});
    }
    closedir(d);
    return out;
}

std::vector<std::string> listDirNames(const std::string& dir) {
    auto entries = listDirEntries(dir);
    std::vector<std::string> names;
    names.reserve(entries.size());
    for (auto& e : entries) names.push_back(std::move(e.name));
    return names;
}

std::string normalizeSdmcPath(std::string raw) {
    for (char& c : raw) if (c == '\\') c = '/';
    raw = trim(raw);
    while (raw.size() > 1 && raw.back() == '/') raw.pop_back();
    if (raw.empty()) return {};
    if (raw[0] == '/') return "sdmc:" + raw;
    if (startsWithIgnoreCase(raw, "sdmc:/")) return raw;
    return raw;
}

std::string dirNameOf(const std::string& path) {
    size_t pos = path.rfind('/');
    if (pos == std::string::npos || pos <= 5) return "sdmc:/switch/SW2RPGMGL";
    return path.substr(0, pos);
}

bool isValidUtf8(const std::string& s) {
    size_t i = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80) { i++; continue; }
        int extra = 0;
        if ((c & 0xE0) == 0xC0 && c >= 0xC2) extra = 1;
        else if ((c & 0xF0) == 0xE0) extra = 2;
        else if ((c & 0xF8) == 0xF0 && c <= 0xF4) extra = 3;
        else return false;
        if (i + extra >= s.size()) return false;
        for (int k = 1; k <= extra; k++) {
            if ((static_cast<unsigned char>(s[i + k]) & 0xC0) != 0x80) return false;
        }
        i += extra + 1;
    }
    return true;
}

// ---- Per-game settings file: <game>/sw2rpgmgl.json (older versions: mv-loader.json, still read) ----
constexpr const char* kGameCfgName = "sw2rpgmgl.json";
constexpr const char* kOldGameCfgName = "mv-loader.json";

// Settings files are written as "<file>.tmp", then the old file is removed and the new one renamed. Power loss
// between those two steps left only the .tmp (complete): it is put in place. Both there: the write was cut off,
// the .tmp is dropped.
void recoverTmpFile(const std::string& path) {
    const std::string tmp = path + ".tmp";
    if (!isRegularFile(tmp)) return;
    if (isRegularFile(path)) {
        remove(tmp.c_str());
    } else if (rename(tmp.c_str(), path.c_str()) == 0) {
        logMsg("[state] %s restored from its .tmp (power loss while saving)", path.c_str());
    }
}

std::string readGameConfigText(const std::string& gameDir) {
    recoverTmpFile(gameDir + "/" + kGameCfgName);
    std::string t = readTextFile(gameDir + "/" + kGameCfgName, 256 * 1024);
    if (!t.empty() || isRegularFile(gameDir + "/" + kGameCfgName)) return t;
    return readTextFile(gameDir + "/" + kOldGameCfgName, 256 * 1024);
}

using namespace sw2json;  // JVal, parseJson, jsonWrite, jsonGet / jsonSet / jsonRemove

struct GameCfgFile {
    JVal root;
    bool ok = true;       // false: the file is there but is not valid JSON (it is then never written)
    bool fromOld = false; // read from mv-loader.json: replaced by sw2rpgmgl.json on the first change
};

GameCfgFile loadGameCfg(const std::string& gameDir) {
    GameCfgFile c;
    c.root.type = JVal::Obj;
    std::string path = gameDir + "/" + kGameCfgName;
    recoverTmpFile(path);
    if (!isRegularFile(path)) {
        path = gameDir + "/" + kOldGameCfgName;
        if (!isRegularFile(path)) return c;
        c.fromOld = true;
    }
    JVal v;
    if (parseJson(readTextFile(path, 256 * 1024), v) && v.type == JVal::Obj) c.root = std::move(v);
    else c.ok = false;
    return c;
}

// ---- JIT (MV / MZ): "jit" ("on" / "off", default on) in the game's sw2rpgmgl.json. The engines read it from
// engines/nxjs.ini before any game file, so the launcher writes the game's choice there right before the start.
// [ini-jit-begin]
// The [v8] section's jit value in `text` ("" = none). With `set`, also changes it (or adds it) in `text`.
std::string iniJit(std::string& text, const char* set = nullptr) {
    bool inV8 = false;
    size_t v8End = std::string::npos;  // just after the "[v8]" line
    for (size_t pos = 0; pos < text.size();) {
        size_t eol = text.find('\n', pos);
        if (eol == std::string::npos) eol = text.size();
        const std::string line = toLower(trim(text.substr(pos, eol - pos)));
        const size_t next = std::min(eol + 1, text.size());
        if (!line.empty() && line[0] == '[') {
            inV8 = line.compare(0, 4, "[v8]") == 0;
            if (inV8 && v8End == std::string::npos) v8End = next;
        } else if (inV8) {
            const size_t eq = line.find('=');
            if (eq != std::string::npos && trim(line.substr(0, eq)) == "jit") {
                std::string value = line.substr(eq + 1);
                value = trim(value.substr(0, value.find(';')));
                if (set) {
                    const bool cr = eol > pos && text[eol - 1] == '\r';
                    text.replace(pos, eol - pos, std::string("jit = ") + set + (cr ? "\r" : ""));
                }
                return value;
            }
        }
        pos = next;
    }
    if (set) {
        const std::string add = std::string("jit = ") + set + "\n";
        if (v8End == std::string::npos) text = "[v8]\n" + add + "\n" + text;
        else if (text[v8End - 1] != '\n') text.insert(v8End, "\n" + add);
        else text.insert(v8End, add);
    }
    return "";
}
// [ini-jit-end]

std::string nxjsIniPath(const std::string& launcherDir) { return launcherDir + "/engines/nxjs.ini"; }

bool engineJitOn(const std::string& launcherDir) {
    recoverTmpFile(nxjsIniPath(launcherDir));
    std::string text = readTextFile(nxjsIniPath(launcherDir));
    const std::string v = iniJit(text);
    return !(v == "off" || v == "false" || v == "0");  // on by default
}

bool setEngineJit(const std::string& launcherDir, bool on) {
    const std::string path = nxjsIniPath(launcherDir);
    std::string text = readTextFile(path);
    if (text.empty() && isRegularFile(path)) return false;  // there but not readable: not overwritten
    iniJit(text, on ? "on" : "off");
    const std::string tmp = path + ".tmp";
    FILE* f = fopen(tmp.c_str(), "wb");
    if (!f) return false;
    bool ok = fwrite(text.data(), 1, text.size(), f) == text.size();
    ok = (fclose(f) == 0) && ok;
    if (!ok) { remove(tmp.c_str()); return false; }
    remove(path.c_str());
    return rename(tmp.c_str(), path.c_str()) == 0;
}

bool saveGameCfg(const std::string& gameDir, GameCfgFile& c);

// The game's JIT setting: on unless its sw2rpgmgl.json says "jit": "off".
bool gameJitOn(const std::string& gameDir) {
    const GameCfgFile c = loadGameCfg(gameDir);
    const JVal* v = jsonGet(c.root, "jit");
    if (!v) return true;
    return !((v->type == JVal::Str && v->s == "off") || (v->type == JVal::Bool && !v->b));
}

// Puts `want` into nxjs.ini and returns what the engines will use. Before every MV / MZ game, and at launcher start
// (on again after a game without it: an engine started without the launcher then has the default).
bool syncEngineJit(const std::string& launcherDir, bool want) {
    const bool now = engineJitOn(launcherDir);
    if (want == now) return now;
    if (setEngineJit(launcherDir, want)) return want;
    logMsg("[settings] could not write engines/nxjs.ini (errno %d)", errno);
    return engineJitOn(launcherDir);
}

bool saveGameCfg(const std::string& gameDir, GameCfgFile& c) {
    if (!c.ok) return false;
    const std::string path = gameDir + "/" + kGameCfgName;
    if (c.root.obj.empty()) {  // all at default: no file
        remove(path.c_str());
        remove((gameDir + "/" + kOldGameCfgName).c_str());
        c.fromOld = false;
        return true;
    }
    std::string out;
    jsonWrite(out, c.root, 0);
    out += '\n';
    const std::string tmp = path + ".tmp";
    FILE* f = fopen(tmp.c_str(), "wb");
    if (!f) return false;
    bool ok = fwrite(out.data(), 1, out.size(), f) == out.size();
    ok = (fclose(f) == 0) && ok;
    if (!ok) { remove(tmp.c_str()); return false; }
    remove(path.c_str());
    if (rename(tmp.c_str(), path.c_str()) != 0) return false;
    if (c.fromOld) {
        remove((gameDir + "/" + kOldGameCfgName).c_str());
        c.fromOld = false;
    }
    return true;
}

// Lightweight JSON string-field extractor (handles escaped quotes and \uXXXX escapes)
std::string extractJsonStringField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return {};
    pos += needle.size();
    while (pos < json.size() && std::isspace(static_cast<unsigned char>(json[pos]))) pos++;
    if (pos >= json.size() || json[pos] != ':') return {};
    pos++;
    while (pos < json.size() && std::isspace(static_cast<unsigned char>(json[pos]))) pos++;
    if (pos >= json.size() || json[pos] != '"') return {};
    pos++;
    std::string out;
    while (pos < json.size()) {
        char c = json[pos++];
        if (c == '"') break;
        if (c == '\\' && pos < json.size()) {
            char esc = json[pos++];
            if (esc == '"' || esc == '\\' || esc == '/') out.push_back(esc);
            else if (esc == 'n') out.push_back(' ');
            else if (esc == 't') out.push_back(' ');
            else if (esc == 'u' && pos + 4 <= json.size()) {
                unsigned int cp = 0;
                if (sscanf(json.c_str() + pos, "%4x", &cp) == 1) {
                    if (cp < 0x80) {
                        out.push_back(static_cast<char>(cp));
                    } else if (cp < 0x800) {
                        out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
                        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                    } else {
                        out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
                        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                    }
                }
                pos += 4;
            }
        } else {
            out.push_back(c);
        }
    }
    return trim(out);
}

bool extractJsonBoolField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos += needle.size();
    while (pos < json.size() && (std::isspace(static_cast<unsigned char>(json[pos])) || json[pos] == ':')) pos++;
    return json.compare(pos, 4, "true") == 0;
}

// ============================================================================
// RGBA Color & Software Canvas Renderer (1280x720)
// ============================================================================
struct Color {
    uint8_t r, g, b, a;
};

constexpr Color rgb(uint8_t r, uint8_t g, uint8_t b, uint8_t a = 255) {
    return {r, g, b, a};
}

constexpr Color hexColor(uint32_t hex, uint8_t a = 255) {
    return {
        static_cast<uint8_t>((hex >> 16) & 0xFF),
        static_cast<uint8_t>((hex >> 8) & 0xFF),
        static_cast<uint8_t>(hex & 0xFF),
        a
    };
}

inline uint32_t packColor(uint8_t r, uint8_t g, uint8_t b, uint8_t a = 255) {
    return (static_cast<uint32_t>(a) << 24) |
           (static_cast<uint32_t>(b) << 16) |
           (static_cast<uint32_t>(g) << 8) |
           static_cast<uint32_t>(r);
}

struct ImageRGBA {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> pixels; // RGBA8
    bool valid() const { return w > 0 && h > 0 && pixels.size() >= static_cast<size_t>(w * h * 4); }
};

class Canvas {
public:
    uint32_t* pixels = nullptr;
    int width = SCREEN_W;
    int height = SCREEN_H;
    int pitch = SCREEN_W;

    void bind(uint32_t* buf, int w, int h, int strideBytes) {
        pixels = buf;
        width = w;
        height = h;
        pitch = strideBytes / 4;
    }

    inline void blendPixel(int x, int y, uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
        if (x < 0 || y < 0 || x >= width || y >= height || a == 0) return;
        uint32_t& dst = pixels[y * pitch + x];
        if (a == 255) {
            dst = packColor(r, g, b, 255);
            return;
        }
        uint32_t dr = dst & 0xFF;
        uint32_t dg = (dst >> 8) & 0xFF;
        uint32_t db = (dst >> 16) & 0xFF;
        uint32_t inv = 255 - a;
        uint8_t nr = static_cast<uint8_t>((r * a + dr * inv + 127) / 255);
        uint8_t ng = static_cast<uint8_t>((g * a + dg * inv + 127) / 255);
        uint8_t nb = static_cast<uint8_t>((b * a + db * inv + 127) / 255);
        dst = packColor(nr, ng, nb, 255);
    }

    void fillRect(int x, int y, int w, int h, Color c) {
        int x0 = std::max(0, x);
        int y0 = std::max(0, y);
        int x1 = std::min(width, x + w);
        int y1 = std::min(height, y + h);
        if (x0 >= x1 || y0 >= y1 || c.a == 0) return;
        if (c.a == 255) {
            uint32_t packed = packColor(c.r, c.g, c.b, 255);
            for (int py = y0; py < y1; py++) {
                uint32_t* row = pixels + py * pitch + x0;
                for (int px = x0; px < x1; px++) *row++ = packed;
            }
        } else {
            for (int py = y0; py < y1; py++) {
                for (int px = x0; px < x1; px++) {
                    blendPixel(px, py, c.r, c.g, c.b, c.a);
                }
            }
        }
    }

    // Anti-aliased rounded rectangle (filled + optional border)
    void drawRoundedRect(int x, int y, int w, int h, int radius, Color fill, int borderW = 0, Color border = rgb(0, 0, 0, 0)) {
        if (w <= 0 || h <= 0) return;
        int r = std::max(0, std::min(radius, std::min(w, h) / 2));
        if (r == 0) {
            fillRect(x, y, w, h, fill);
            if (borderW > 0 && border.a > 0) {
                fillRect(x, y, w, borderW, border);
                fillRect(x, y + h - borderW, w, borderW, border);
                fillRect(x, y, borderW, h, border);
                fillRect(x + w - borderW, y, borderW, h, border);
            }
            return;
        }

        // Fast interior fill (non-corner rows & middle band)
        const float fr = static_cast<float>(r);
        const float innerR = std::max(0.0f, fr - static_cast<float>(borderW));
        const int x0 = std::max(0, x);
        const int y0 = std::max(0, y);
        const int x1 = std::min(width, x + w);
        const int y1 = std::min(height, y + h);

        // Middle band without rounded corners (fast path!)
        int midY0 = std::max(y0, y + r);
        int midY1 = std::min(y1, y + h - r);
        if (midY0 < midY1) {
            if (borderW > 0 && border.a > 0) {
                fillRect(x, midY0, borderW, midY1 - midY0, border);
                fillRect(x + w - borderW, midY0, borderW, midY1 - midY0, border);
                fillRect(x + borderW, midY0, w - 2 * borderW, midY1 - midY0, fill);
            } else {
                fillRect(x, midY0, w, midY1 - midY0, fill);
            }
        }

        // Top and bottom bands (height r each) with smooth subpixel corner AA
        auto drawCornerBand = [&](int bandY0, int bandY1) {
            int by0 = std::max(y0, bandY0);
            int by1 = std::min(y1, bandY1);
            for (int py = by0; py < by1; py++) {
                float cy = (py < y + r) ? static_cast<float>(y + r) : static_cast<float>(y + h - r - 1);
                float dy = static_cast<float>(py) - cy;
                // Middle horizontal strip between corners
                int midX0 = std::max(x0, x + r);
                int midX1 = std::min(x1, x + w - r);
                bool inBorderY = (borderW > 0 && border.a > 0) &&
                                 (py < y + borderW || py >= y + h - borderW);
                Color stripCol = inBorderY ? border : fill;
                if (midX0 < midX1 && stripCol.a > 0) {
                    if (stripCol.a == 255) {
                        uint32_t packed = packColor(stripCol.r, stripCol.g, stripCol.b, 255);
                        uint32_t* row = pixels + py * pitch + midX0;
                        for (int px = midX0; px < midX1; px++) *row++ = packed;
                    } else {
                        for (int px = midX0; px < midX1; px++) {
                            blendPixel(px, py, stripCol.r, stripCol.g, stripCol.b, stripCol.a);
                        }
                    }
                }
                // Left and right corner spans
                auto drawSpan = [&](int sx0, int sx1, float cx) {
                    sx0 = std::max(x0, sx0);
                    sx1 = std::min(x1, sx1);
                    for (int px = sx0; px < sx1; px++) {
                        float dx = static_cast<float>(px) - cx;
                        float dist = std::sqrt(dx * dx + dy * dy);
                        float outerCov = std::clamp(fr - dist + 0.5f, 0.0f, 1.0f);
                        if (outerCov <= 0.0f) continue;
                        if (borderW > 0 && border.a > 0) {
                            float innerCov = std::clamp(innerR - dist + 0.5f, 0.0f, 1.0f);
                            float borderCov = std::max(0.0f, outerCov - innerCov);
                            if (innerCov > 0.0f && fill.a > 0) {
                                uint8_t a = static_cast<uint8_t>(fill.a * innerCov + 0.5f);
                                blendPixel(px, py, fill.r, fill.g, fill.b, a);
                            }
                            if (borderCov > 0.0f) {
                                uint8_t a = static_cast<uint8_t>(border.a * borderCov + 0.5f);
                                blendPixel(px, py, border.r, border.g, border.b, a);
                            }
                        } else if (fill.a > 0) {
                            uint8_t a = static_cast<uint8_t>(fill.a * outerCov + 0.5f);
                            blendPixel(px, py, fill.r, fill.g, fill.b, a);
                        }
                    }
                };
                drawSpan(x, x + r, static_cast<float>(x + r));
                drawSpan(x + w - r, x + w, static_cast<float>(x + w - r - 1));
            }
        };
        drawCornerBand(y, y + r);
        drawCornerBand(y + h - r, y + h);
    }

    void blitImageRounded(const ImageRGBA& img, int x, int y, int radius) {
        if (!img.valid()) return;
        const float fr = static_cast<float>(std::max(0, std::min(radius, std::min(img.w, img.h) / 2)));
        for (int iy = 0; iy < img.h; iy++) {
            int py = y + iy;
            if (py < 0 || py >= height) continue;
            for (int ix = 0; ix < img.w; ix++) {
                int px = x + ix;
                if (px < 0 || px >= width) continue;
                float cov = 1.0f;
                if (fr > 0.0f) {
                    float dx = 0.0f, dy = 0.0f;
                    if (ix < fr) dx = fr - ix;
                    else if (ix >= img.w - fr) dx = ix - (img.w - fr - 1);
                    if (iy < fr) dy = fr - iy;
                    else if (iy >= img.h - fr) dy = iy - (img.h - fr - 1);
                    if (dx > 0.0f && dy > 0.0f) {
                        float dist = std::sqrt(dx * dx + dy * dy);
                        cov = std::clamp(fr - dist + 0.5f, 0.0f, 1.0f);
                    }
                }
                if (cov <= 0.0f) continue;
                const uint8_t* sp = &img.pixels[(iy * img.w + ix) * 4];
                uint8_t a = static_cast<uint8_t>(sp[3] * cov + 0.5f);
                blendPixel(px, py, sp[0], sp[1], sp[2], a);
            }
        }
    }
};

// ============================================================================
// FreeType Font Renderer (Switch 2 Built-in Shared Font + Glyph Cache)
// ============================================================================
struct CachedGlyph {
    int w = 0;
    int h = 0;
    int left = 0;
    int top = 0;
    int advance = 0;
    std::vector<uint8_t> alpha;
};

class FontRenderer {
public:
    FT_Library ft = nullptr;
    FT_Face face = nullptr;
    int currentSize = 0;
    std::unordered_map<uint64_t, CachedGlyph> cache;

    bool init(const PlFontData& fontData) {
        if (FT_Init_FreeType(&ft) != 0) return false;
        if (FT_New_Memory_Face(ft, reinterpret_cast<const FT_Byte*>(fontData.address),
                               static_cast<FT_Long>(fontData.size), 0, &face) != 0) {
            FT_Done_FreeType(ft);
            ft = nullptr;
            return false;
        }
        FT_Select_Charmap(face, FT_ENCODING_UNICODE);
        return true;
    }

    void shutdown() {
        cache.clear();
        if (face) { FT_Done_Face(face); face = nullptr; }
        if (ft) { FT_Done_FreeType(ft); ft = nullptr; }
    }

    static uint32_t nextUtf8(const std::string& s, size_t& i) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80) { i++; return c; }
        if ((c & 0xE0) == 0xC0 && i + 1 < s.size()) {
            uint32_t cp = ((c & 0x1F) << 6) | (static_cast<unsigned char>(s[i + 1]) & 0x3F);
            i += 2;
            return cp;
        }
        if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) {
            uint32_t cp = ((c & 0x0F) << 12) |
                          ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 6) |
                          (static_cast<unsigned char>(s[i + 2]) & 0x3F);
            i += 3;
            return cp;
        }
        if ((c & 0xF8) == 0xF0 && i + 3 < s.size()) {
            uint32_t cp = ((c & 0x07) << 18) |
                          ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 12) |
                          ((static_cast<unsigned char>(s[i + 2]) & 0x3F) << 6) |
                          (static_cast<unsigned char>(s[i + 3]) & 0x3F);
            i += 4;
            return cp;
        }
        i++;
        return '?';
    }

    const CachedGlyph& getGlyph(uint32_t cp, int pxSize) {
        uint64_t key = (static_cast<uint64_t>(cp) << 16) | static_cast<uint64_t>(pxSize & 0xFFFF);
        auto it = cache.find(key);
        if (it != cache.end()) return it->second;

        CachedGlyph g;
        if (face) {
            if (currentSize != pxSize) {
                FT_Set_Pixel_Sizes(face, 0, pxSize);
                currentSize = pxSize;
            }
            FT_UInt gi = FT_Get_Char_Index(face, cp);
            if (gi == 0 && cp != ' ') gi = FT_Get_Char_Index(face, '?');
            if (FT_Load_Glyph(face, gi, FT_LOAD_RENDER) == 0) {
                FT_GlyphSlot slot = face->glyph;
                g.w = slot->bitmap.width;
                g.h = slot->bitmap.rows;
                g.left = slot->bitmap_left;
                g.top = slot->bitmap_top;
                g.advance = static_cast<int>(slot->advance.x >> 6);
                if (g.w > 0 && g.h > 0 && slot->bitmap.buffer) {
                    g.alpha.resize(static_cast<size_t>(g.w * g.h));
                    for (int row = 0; row < g.h; row++) {
                        memcpy(&g.alpha[row * g.w],
                               slot->bitmap.buffer + row * slot->bitmap.pitch,
                               static_cast<size_t>(g.w));
                    }
                }
            }
        }
        if (cache.size() > 4096) cache.clear();
        auto res = cache.emplace(key, std::move(g));
        return res.first->second;
    }

    int measureWidth(const std::string& text, int pxSize) {
        int w = 0;
        size_t i = 0;
        while (i < text.size()) {
            uint32_t cp = nextUtf8(text, i);
            w += getGlyph(cp, pxSize).advance;
        }
        return w;
    }

    std::string truncate(const std::string& text, int pxSize, int maxW) {
        if (measureWidth(text, pxSize) <= maxW) return text;
        const std::string ell = "\xE2\x80\xA6"; // UTF-8 ellipsis
        int ellW = measureWidth(ell, pxSize);
        if (ellW >= maxW) return ell;
        int acc = 0;
        size_t i = 0;
        size_t lastOk = 0;
        while (i < text.size()) {
            size_t nextI = i;
            uint32_t cp = nextUtf8(text, nextI);
            int adv = getGlyph(cp, pxSize).advance;
            if (acc + adv + ellW > maxW) break;
            acc += adv;
            lastOk = nextI;
            i = nextI;
        }
        return text.substr(0, lastOk) + ell;
    }

    enum class Align { Left, Center, Right };

    void drawText(Canvas& canvas, const std::string& text, int x, int y, int pxSize,
                  Color col, Align align = Align::Left, bool verticalCenter = false) {
        if (text.empty() || !face) return;
        int penX = x;
        if (align == Align::Center) penX -= measureWidth(text, pxSize) / 2;
        else if (align == Align::Right) penX -= measureWidth(text, pxSize);

        // Baseline placement matching HTML Canvas textBaseline='top' / 'middle'
        int baselineY = verticalCenter
            ? (y + static_cast<int>(pxSize * 0.35f))
            : (y + static_cast<int>(pxSize * 0.85f));

        size_t i = 0;
        while (i < text.size()) {
            uint32_t cp = nextUtf8(text, i);
            const CachedGlyph& g = getGlyph(cp, pxSize);
            int gx0 = penX + g.left;
            int gy0 = baselineY - g.top;
            for (int row = 0; row < g.h; row++) {
                int py = gy0 + row;
                if (py < 0 || py >= canvas.height) continue;
                const uint8_t* srcRow = &g.alpha[row * g.w];
                for (int colIdx = 0; colIdx < g.w; colIdx++) {
                    uint8_t ga = srcRow[colIdx];
                    if (ga == 0) continue;
                    uint8_t a = (col.a == 255) ? ga : static_cast<uint8_t>((ga * col.a + 127) / 255);
                    canvas.blendPixel(gx0 + colIdx, py, col.r, col.g, col.b, a);
                }
            }
            penX += g.advance;
        }
    }
};

// ============================================================================
// PNG / JPEG Image Decoder & High-Quality Area-Box Scaler
// ============================================================================
struct PngMemReader {
    const uint8_t* data;
    size_t size;
    size_t pos;
};

static void pngMemRead(png_structp png, png_bytep out, png_size_t len) {
    PngMemReader* r = static_cast<PngMemReader*>(png_get_io_ptr(png));
    if (!r || r->pos + len > r->size) {
        png_error(png, "png: read past end");
        return;
    }
    memcpy(out, r->data + r->pos, len);
    r->pos += len;
}

ImageRGBA decodePngMemory(const uint8_t* data, size_t size) {
    ImageRGBA img;
    std::vector<png_bytep> rows;  // declared before setjmp so longjmp never skips its destructor
    if (!data || size < 8 || png_sig_cmp(data, 0, 8) != 0) return img;

    png_structp png = png_create_read_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
    if (!png) return img;
    png_infop info = png_create_info_struct(png);
    if (!info) { png_destroy_read_struct(&png, nullptr, nullptr); return img; }

    if (setjmp(png_jmpbuf(png))) {
        png_destroy_read_struct(&png, &info, nullptr);
        img.pixels.clear();
        img.w = img.h = 0;
        return img;
    }

    PngMemReader reader{data, size, 8};
    png_set_read_fn(png, &reader, pngMemRead);
    png_set_sig_bytes(png, 8);
    png_read_info(png, info);

    png_uint_32 w = png_get_image_width(png, info);
    png_uint_32 h = png_get_image_height(png, info);
    png_byte colorType = png_get_color_type(png, info);
    png_byte bitDepth = png_get_bit_depth(png, info);

    if (w == 0 || h == 0 || w > 2048 || h > 2048) {
        png_destroy_read_struct(&png, &info, nullptr);
        return img;
    }

    if (bitDepth == 16) png_set_strip_16(png);
    if (colorType == PNG_COLOR_TYPE_PALETTE) png_set_palette_to_rgb(png);
    if (colorType == PNG_COLOR_TYPE_GRAY && bitDepth < 8) png_set_expand_gray_1_2_4_to_8(png);
    if (png_get_valid(png, info, PNG_INFO_tRNS)) png_set_tRNS_to_alpha(png);
    if (colorType == PNG_COLOR_TYPE_RGB || colorType == PNG_COLOR_TYPE_GRAY || colorType == PNG_COLOR_TYPE_PALETTE) {
        png_set_filler(png, 0xFF, PNG_FILLER_AFTER);
    }
    if (colorType == PNG_COLOR_TYPE_GRAY || colorType == PNG_COLOR_TYPE_GRAY_ALPHA) {
        png_set_gray_to_rgb(png);
    }
    png_read_update_info(png, info);

    img.w = static_cast<int>(w);
    img.h = static_cast<int>(h);
    img.pixels.resize(static_cast<size_t>(w * h * 4));
    rows.resize(h);
    for (png_uint_32 y = 0; y < h; y++) {
        rows[y] = &img.pixels[y * w * 4];
    }
    png_read_image(png, rows.data());
    png_destroy_read_struct(&png, &info, nullptr);
    return img;
}

ImageRGBA decodePngFile(const std::string& path) {
    FILE* fp = fopen(path.c_str(), "rb");
    if (!fp) return {};
    std::vector<uint8_t> bytes;
    if (fseek(fp, 0, SEEK_END) == 0) {
        long len = ftell(fp);
        if (len > 0 && len <= 32L * 1024 * 1024 && fseek(fp, 0, SEEK_SET) == 0) {
            bytes.resize(static_cast<size_t>(len));
            if (fread(bytes.data(), 1, bytes.size(), fp) != bytes.size()) bytes.clear();
        }
    }
    fclose(fp);
    return decodePngMemory(bytes.data(), bytes.size());
}

// libjpeg's default error_exit calls exit(): a broken JPEG icon closed the launcher. It jumps back instead.
struct JpegErrorJump {
    struct jpeg_error_mgr mgr;
    jmp_buf jump;
};

void jpegErrorExit(j_common_ptr cinfo) {
    longjmp(reinterpret_cast<JpegErrorJump*>(cinfo->err)->jump, 1);
}

ImageRGBA decodeJpegFile(const std::string& path) {
    ImageRGBA img;
    std::vector<uint8_t> rowBuf;  // declared before setjmp: nothing is skipped when an error jumps back
    FILE* fp = fopen(path.c_str(), "rb");
    if (!fp) return img;

    struct jpeg_decompress_struct cinfo {};
    JpegErrorJump jerr {};
    cinfo.err = jpeg_std_error(&jerr.mgr);
    jerr.mgr.error_exit = jpegErrorExit;
    if (setjmp(jerr.jump)) {
        logMsg("[icon] broken JPEG, no icon: %s", path.c_str());
        jpeg_destroy_decompress(&cinfo);
        fclose(fp);
        return ImageRGBA{};
    }
    jpeg_create_decompress(&cinfo);
    jpeg_stdio_src(&cinfo, fp);
    if (jpeg_read_header(&cinfo, TRUE) != JPEG_HEADER_OK) {
        jpeg_destroy_decompress(&cinfo);
        fclose(fp);
        return img;
    }
    cinfo.out_color_space = JCS_RGB;
    jpeg_start_decompress(&cinfo);

    if (cinfo.output_width == 0 || cinfo.output_height == 0 ||
        cinfo.output_width > 2048 || cinfo.output_height > 2048) {
        jpeg_destroy_decompress(&cinfo);
        fclose(fp);
        return img;
    }

    img.w = static_cast<int>(cinfo.output_width);
    img.h = static_cast<int>(cinfo.output_height);
    img.pixels.resize(static_cast<size_t>(img.w * img.h * 4));
    rowBuf.resize(static_cast<size_t>(img.w * 3));
    while (cinfo.output_scanline < cinfo.output_height) {
        int y = static_cast<int>(cinfo.output_scanline);
        JSAMPROW rowPtr = rowBuf.data();
        jpeg_read_scanlines(&cinfo, &rowPtr, 1);
        uint8_t* dst = &img.pixels[y * img.w * 4];
        for (int x = 0; x < img.w; x++) {
            dst[x * 4 + 0] = rowBuf[x * 3 + 0];
            dst[x * 4 + 1] = rowBuf[x * 3 + 1];
            dst[x * 4 + 2] = rowBuf[x * 3 + 2];
            dst[x * 4 + 3] = 255;
        }
    }
    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
    fclose(fp);
    return img;
}

ImageRGBA resizeImageSquareFit(const ImageRGBA& src, int dstSize) {
    ImageRGBA dst;
    if (!src.valid() || dstSize <= 0) return dst;
    dst.w = dstSize;
    dst.h = dstSize;
    dst.pixels.assign(static_cast<size_t>(dstSize * dstSize * 4), 0);

    // Fill dark backing box (#0b0e17)
    for (int i = 0; i < dstSize * dstSize; i++) {
        dst.pixels[i * 4 + 0] = 11;
        dst.pixels[i * 4 + 1] = 14;
        dst.pixels[i * 4 + 2] = 23;
        dst.pixels[i * 4 + 3] = 255;
    }

    float scale = std::min(static_cast<float>(dstSize) / src.w, static_cast<float>(dstSize) / src.h);
    int drawW = std::max(1, static_cast<int>(std::round(src.w * scale)));
    int drawH = std::max(1, static_cast<int>(std::round(src.h * scale)));
    int offX = (dstSize - drawW) / 2;
    int offY = (dstSize - drawH) / 2;

    float sxStep = static_cast<float>(src.w) / drawW;
    float syStep = static_cast<float>(src.h) / drawH;

    for (int dy = 0; dy < drawH; dy++) {
        float sy0 = dy * syStep;
        float sy1 = std::min(static_cast<float>(src.h), (dy + 1) * syStep);
        int iy0 = static_cast<int>(std::floor(sy0));
        int iy1 = std::min(src.h - 1, static_cast<int>(std::floor(sy1)));
        for (int dx = 0; dx < drawW; dx++) {
            float sx0 = dx * sxStep;
            float sx1 = std::min(static_cast<float>(src.w), (dx + 1) * sxStep);
            int ix0 = static_cast<int>(std::floor(sx0));
            int ix1 = std::min(src.w - 1, static_cast<int>(std::floor(sx1)));
            float r = 0, g = 0, b = 0, a = 0, wSum = 0;
            for (int sy = iy0; sy <= iy1; sy++) {
                float wy = std::min(static_cast<float>(sy + 1), sy1) - std::max(static_cast<float>(sy), sy0);
                if (wy <= 0.0f) continue;
                for (int sx = ix0; sx <= ix1; sx++) {
                    float wx = std::min(static_cast<float>(sx + 1), sx1) - std::max(static_cast<float>(sx), sx0);
                    if (wx <= 0.0f) continue;
                    float w = wx * wy;
                    const uint8_t* sp = &src.pixels[(sy * src.w + sx) * 4];
                    r += sp[0] * w;
                    g += sp[1] * w;
                    b += sp[2] * w;
                    a += sp[3] * w;
                    wSum += w;
                }
            }
            if (wSum <= 0.0f) continue;
            float inv = 1.0f / wSum;
            uint8_t sr = static_cast<uint8_t>(std::clamp(r * inv, 0.0f, 255.0f));
            uint8_t sg = static_cast<uint8_t>(std::clamp(g * inv, 0.0f, 255.0f));
            uint8_t sb = static_cast<uint8_t>(std::clamp(b * inv, 0.0f, 255.0f));
            uint8_t sa = static_cast<uint8_t>(std::clamp(a * inv, 0.0f, 255.0f));
            uint8_t* dp = &dst.pixels[((offY + dy) * dstSize + (offX + dx)) * 4];
            if (sa == 255) {
                dp[0] = sr; dp[1] = sg; dp[2] = sb; dp[3] = 255;
            } else if (sa > 0) {
                int invA = 255 - sa;
                dp[0] = static_cast<uint8_t>((sr * sa + dp[0] * invA + 127) / 255);
                dp[1] = static_cast<uint8_t>((sg * sa + dp[1] * invA + 127) / 255);
                dp[2] = static_cast<uint8_t>((sb * sa + dp[2] * invA + 127) / 255);
                dp[3] = 255;
            }
        }
    }
    return dst;
}

// Icons that ship unchanged with an engine (RPG Maker MV/MZ castle, VX Ace dragon, NW.js compass,
// WOLF / WOLF Pro wolf). A game whose .exe only has one of these keeps its monogram instead, so the list
// doesn't fill up with identical engine logos. FNV-1a of the raw RT_ICON resource.
bool isEngineDefaultExeIcon(uint64_t hash) {
    static const uint64_t kDefaults[] = {
        0xf9fec3151551834dull,  // RPG Maker MV / MZ (castle)
        0x9388b49a0324b9cbull,  // RPG Maker VX Ace (dragon)
        0x0b9789fb05eda082ull,  // NW.js (compass), RPG Maker MZ deployments
        0x65c849fadd98c6a7ull,  // WOLF RPG Editor (wolf)
        0x4ae23bde5d1550e4ull,  // WOLF RPG Editor Pro (wolf "P")
    };
    for (uint64_t d : kDefaults) {
        if (d == hash) return true;
    }
    return false;
}

ImageRGBA loadExeIconImage(const std::string& exePath) {
    ExeIcon ic;
    if (!loadExeIcon(exePath, ic) || isEngineDefaultExeIcon(ic.hash)) return {};
    if (!ic.png.empty()) return decodePngMemory(ic.png.data(), ic.png.size());
    ImageRGBA img;
    img.w = ic.w;
    img.h = ic.h;
    img.pixels = std::move(ic.rgba);
    return img;
}

ImageRGBA loadGameIconRaw(const std::string& path) {
    if (path.empty()) return {};
    if (endsWithIgnoreCase(path, ".exe")) return loadExeIconImage(path);
    if (endsWithIgnoreCase(path, ".png")) return decodePngFile(path);
    if (endsWithIgnoreCase(path, ".jpg") || endsWithIgnoreCase(path, ".jpeg")) return decodeJpegFile(path);
    return {};
}

// ============================================================================
// Game Discovery & Metadata (Exact Parity with loader/src/games.ts)
// ============================================================================
enum class GameEngine { MV, MZ, VXAce, VX, XP, Wolf, EasyRPG, Packed, Unsupported };  // Packed: a .sw2zip that cannot be played as it is  // new ones at the end: launcher.json keeps the numbers

struct GameEntry {
    std::string id;
    std::string folderName;
    GameEngine engine = GameEngine::MV;
    std::string title;
    std::string gameDir;
    std::string wwwRoot;
    std::string saveDir;
    std::string iconPath;
    int pluginCount = 0;
    int saveCount = 0;
    bool encrypted = false;
    long long firstSeen = 0;   // when the launcher first found it (or its folder date)
    long long lastPlayed = 0;  // 0 = never started from the launcher
    bool hidden = false;       // hidden from the list (shown with ZL)
    bool favorite = false;     // at the top of the list in every sort order
    std::string baseTitle;     // the name without the one set in sw2rpgmgl.json
    std::vector<std::string> packParts;  // a game in a .sw2zip: the archive files (part order), else empty
    uint64_t packBytes = 0;              // their size
    std::string unsupportedWhy;          // why it cannot run (shown in the list); Packed: empty when unpacking helps

    // Lazily decoded icon cache
    bool iconAttempted = false;
    ImageRGBA iconSmall; // 56x56
    ImageRGBA iconLarge; // 112x112
};

const std::set<std::string> IGNORED_DIRS = {
    ".", "..", "engines", "games", "log", "save", "screenshots", "userdata",
    "rpgvxace", "rtp-vxace", "rtp-vx", "rtp-xp", "rtp", "__macosx"
};

const char* engineBadgeLabel(GameEngine e) {
    switch (e) {
        case GameEngine::MV: return "MV";
        case GameEngine::MZ: return "MZ";
        case GameEngine::VXAce: return "VX ACE";
        case GameEngine::VX: return "VX";
        case GameEngine::XP: return "XP";
        case GameEngine::Wolf: return "WOLF";
        case GameEngine::EasyRPG: return "2000/03";
        case GameEngine::Packed: return "PACKED";
        case GameEngine::Unsupported: return "N/A";
    }
    return "MV";
}

const char* engineFullLabel(GameEngine e) {
    switch (e) {
        case GameEngine::MV: return "RPG Maker MV (nx.js)";
        case GameEngine::MZ: return "RPG Maker MZ (nx.js WebGL2)";
        case GameEngine::VXAce: return "RPG Maker VX Ace (mkxp-z)";
        case GameEngine::VX: return "RPG Maker VX (mkxp-z)";
        case GameEngine::XP: return "RPG Maker XP (mkxp-z)";
        case GameEngine::Wolf: return "WOLF RPG Editor (Woditor ARM64)";
        case GameEngine::EasyRPG: return "RPG Maker 2000 / 2003 (EasyRPG)";
        case GameEngine::Packed: return "Packed game (has to be unpacked)";
        case GameEngine::Unsupported: return "Not supported";
    }
    return "RPG Maker MV";
}

std::pair<Color, Color> engineBadgeColor(GameEngine e) {
    switch (e) {
        case GameEngine::MV:    return {hexColor(0x23386b), hexColor(0x9ec5ff)};
        case GameEngine::MZ:    return {hexColor(0x1b4d4a), hexColor(0x7ef7e6)};
        case GameEngine::VXAce: return {hexColor(0x4b2459), hexColor(0xf0b5ff)};
        case GameEngine::VX:    return {hexColor(0x244c59), hexColor(0x9eeaff)};
        case GameEngine::XP:    return {hexColor(0x28543a), hexColor(0x9ef5be)};
        case GameEngine::Wolf:  return {hexColor(0x4a3319), hexColor(0xffcf87)};
        case GameEngine::EasyRPG: return {hexColor(0x5a2430), hexColor(0xffb3c1)};
        case GameEngine::Packed: return {hexColor(0x33384a), hexColor(0xd0d6e6)};
        case GameEngine::Unsupported: return {hexColor(0x3a2a2e), hexColor(0x9c8a90)};
    }
    return {hexColor(0x23386b), hexColor(0x9ec5ff)};
}

std::pair<Color, Color> pickMonogramColors(const std::string& seed) {
    static const std::pair<uint32_t, uint32_t> palette[] = {
        {0x3b4252, 0xd8dee9}, {0x4c285e, 0xf2c6ff}, {0x1e4d5c, 0xa8ecff},
        {0x5c3624, 0xffd0b0}, {0x264d36, 0xb2f5cc}, {0x52263b, 0xffb8d9},
        {0x2b3e6b, 0xb8d0ff},
    };
    unsigned int h = 0;
    for (unsigned char c : seed) h = (h * 31u + c) & 0xFFFFu;
    const auto& p = palette[h % (sizeof(palette) / sizeof(palette[0]))];
    return {hexColor(p.first), hexColor(p.second)};
}

int countEnabledPlugins(const std::string& src) {
    int count = 0;
    size_t pos = 0;
    while ((pos = src.find("status", pos)) != std::string::npos) {
        bool validBefore = (pos == 0) ||
            src[pos - 1] == '"' || src[pos - 1] == '{' || src[pos - 1] == ',' ||
            std::isspace(static_cast<unsigned char>(src[pos - 1]));
        pos += 6;
        if (!validBefore) continue;
        if (pos < src.size() && src[pos] == '"') pos++;
        while (pos < src.size() && std::isspace(static_cast<unsigned char>(src[pos]))) pos++;
        if (pos >= src.size() || src[pos] != ':') continue;
        pos++;
        while (pos < src.size() && std::isspace(static_cast<unsigned char>(src[pos]))) pos++;
        if (src.compare(pos, 4, "true") == 0) count++;
    }
    return count;
}

std::string parseHtmlTitle(const std::string& html) {
    std::string lower = toLower(html);
    size_t a = lower.find("<title");
    if (a == std::string::npos) return {};
    a = lower.find('>', a);
    if (a == std::string::npos) return {};
    size_t b = lower.find("</title>", a + 1);
    if (b == std::string::npos || b <= a + 1) return {};
    return trim(html.substr(a + 1, b - a - 1));
}

std::string findMvIconPath(const std::string& wwwRoot) {
    std::string direct = wwwRoot + "/icon/icon.png";
    if (isRegularFile(direct)) return direct;
    std::string iconDir = wwwRoot + "/icon";
    std::vector<std::string> names = listDirNames(iconDir);
    std::string fallback;
    for (const auto& name : names) {
        if (toLower(name) == "icon.png") return iconDir + "/" + name;
        if (fallback.empty() &&
            (endsWithIgnoreCase(name, ".png") || endsWithIgnoreCase(name, ".jpg") || endsWithIgnoreCase(name, ".jpeg"))) {
            fallback = iconDir + "/" + name;
        }
    }
    return fallback;
}

std::string findRgssIconPath(const std::string& gameDir) {
    static const char* cands[] = {"icon.png", "cover.png", "icon.jpg", "cover.jpg", "icon.jpeg", "cover.jpeg"};
    for (const char* c : cands) {
        std::string p = gameDir + "/" + c;
        if (isRegularFile(p)) return p;
    }
    for (const auto& name : listDirNames(gameDir)) {
        std::string l = toLower(name);
        if (l == "icon.png" || l == "cover.png" || l == "icon.jpg" || l == "cover.jpg") {
            return gameDir + "/" + name;
        }
    }
    return {};
}

// The game's Windows .exe, whose embedded icon is used when the folder has no icon image.
std::string findGameExePath(const std::string& gameDir) {
    std::string fallback;
    for (const auto& name : listDirNames(gameDir)) {
        std::string l = toLower(name);
        if (!endsWithIgnoreCase(l, ".exe")) continue;
        if (l == "game.exe" || l == "gamepro.exe") return gameDir + "/" + name;
        // Skip helpers that ship next to games (config tools, uninstallers, crash/update helpers).
        if (l.rfind("unins", 0) == 0 || l.find("config") != std::string::npos ||
            l.find("crash") != std::string::npos || l.find("helper") != std::string::npos ||
            l.find("setup") != std::string::npos || l.find("update") != std::string::npos ||
            l == "nwjc.exe" || l == "payload.exe" || l == "notification_helper.exe") {
            continue;
        }
        if (fallback.empty()) fallback = gameDir + "/" + name;
    }
    return fallback;
}

int countMvSaves(const std::string& saveDir) {
    int count = 0;
    for (const auto& name : listDirNames(saveDir)) {
        std::string l = toLower(name);
        if ((endsWithIgnoreCase(l, ".rpgsave") && l != "config.rpgsave" && l != "global.rpgsave") ||
            (endsWithIgnoreCase(l, ".rmmzsave") && l != "config.rmmzsave" && l != "global.rmmzsave")) {
            count++;
        }
    }
    return count;
}

int countRgssSaves(const std::string& gameDir) {
    // Deduplicate by lowercase relative key so case-insensitive FAT32/exFAT doesn't
    // double-count Save/ and save/.
    std::set<std::string> seen;
    auto scan = [&](const std::string& d, const std::string& prefix) {
        for (const auto& name : listDirNames(d)) {
            std::string l = toLower(name);
            if (startsWithIgnoreCase(l, "save") &&
                (endsWithIgnoreCase(l, ".rvdata2") || endsWithIgnoreCase(l, ".rvdata") || endsWithIgnoreCase(l, ".rxdata"))) {
                seen.insert(prefix + l);
            }
        }
    };
    scan(gameDir, "root/");
    scan(gameDir + "/Save", "save/");
    scan(gameDir + "/save", "save/");
    return static_cast<int>(seen.size());
}

// RPG Maker 2000 / 2003 saves: Save01.lsd ... in the game folder (EasyRPG uses the game folder as save path)
int countRm2kSaves(const std::string& gameDir) {
    int n = 0;
    for (const auto& name : listDirNames(gameDir)) {
        const std::string l = toLower(name);
        if (l.rfind("save", 0) == 0 && endsWithIgnoreCase(l, ".lsd")) n++;
    }
    return n;
}

int countWolfSaves(const std::string& gameDir) {
    std::set<std::string> seen;
    auto scan = [&](const std::string& d) {
        for (const auto& name : listDirNames(d)) {
            std::string l = toLower(name);
            if (endsWithIgnoreCase(l, ".sav") && l != "syssavedata.sav") {
                seen.insert(l);
            }
        }
    };
    scan(gameDir + "/Save");
    scan(gameDir + "/save");
    return static_cast<int>(seen.size());
}

GameEntry inspectMvGame(const std::string& id, const std::string& folderName,
                        const std::string& gameDir, const std::string& wwwRoot) {
    GameEntry g;
    g.id = id;
    g.folderName = folderName;
    g.engine = GameEngine::MV;
    g.gameDir = gameDir;
    g.wwwRoot = wwwRoot;
    g.saveDir = gameDir + "/save";

    std::string cfgText = readGameConfigText(gameDir);
    std::string cfgTitle = cfgText.empty() ? "" : extractJsonStringField(cfgText, "title");

    std::string sysText = readTextFile(wwwRoot + "/data/System.json", 2 * 1024 * 1024);
    std::string sysTitle = sysText.empty() ? "" : extractJsonStringField(sysText, "gameTitle");
    g.encrypted = !sysText.empty() &&
                  (extractJsonBoolField(sysText, "hasEncryptedImages") ||
                   extractJsonBoolField(sysText, "hasEncryptedAudio"));

    std::string htmlText = readTextFile(wwwRoot + "/index.html", 16 * 1024);
    std::string htmlTitle = htmlText.empty() ? "" : parseHtmlTitle(htmlText);

    if (!sysTitle.empty() && isValidUtf8(sysTitle)) g.baseTitle = sysTitle;
    else if (!htmlTitle.empty() && isValidUtf8(htmlTitle)) g.baseTitle = htmlTitle;
    else g.baseTitle = folderName;
    g.title = !cfgTitle.empty() ? cfgTitle : g.baseTitle;

    std::string pluginsText = readTextFile(wwwRoot + "/js/plugins.js", 512 * 1024);
    g.pluginCount = countEnabledPlugins(pluginsText);
    g.saveCount = countMvSaves(g.saveDir);
    g.iconPath = findMvIconPath(wwwRoot);
    if (g.iconPath.empty()) g.iconPath = findGameExePath(gameDir);
    return g;
}

struct RgssIniInfo {
    bool valid = false;
    GameEngine engine = GameEngine::VXAce;
    std::string title;
};

RgssIniInfo parseRgssIni(const std::string& iniPath) {
    RgssIniInfo out;
    std::string text = readTextFile(iniPath, 16 * 1024);
    if (text.empty()) return out;

    bool hasGameSection = false;
    bool hasRgssMarker = false;
    std::istringstream iss(text);
    std::string line;
    while (std::getline(iss, line)) {
        std::string t = trim(line);
        if (t.empty() || t[0] == ';' || t[0] == '#') continue;
        if (toLower(t) == "[game]") {
            hasGameSection = true;
            continue;
        }
        size_t eq = t.find('=');
        if (eq == std::string::npos) continue;
        std::string key = toLower(trim(t.substr(0, eq)));
        std::string val = trim(t.substr(eq + 1));
        std::string valLower = toLower(val);
        if (key == "library") {
            if (valLower.find("rgss3") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::VXAce;
            } else if (valLower.find("rgss2") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::VX;
            } else if (valLower.find("rgss1") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::XP;
            }
        } else if (key == "scripts") {
            if (valLower.find(".rvdata2") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::VXAce;
            } else if (valLower.find(".rvdata") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::VX;
            } else if (valLower.find(".rxdata") != std::string::npos) {
                hasRgssMarker = true;
                out.engine = GameEngine::XP;
            }
        } else if (key == "title" && !val.empty()) {
            if (isValidUtf8(val)) out.title = val;
        }
    }
    out.valid = hasGameSection && hasRgssMarker;
    return out;
}

bool tryInspectFolder(const std::string& id, const std::string& folderName,
                      const std::string& gameDir, GameEntry& out) {
    // 0. RPG Maker MZ: <dir>/js/rmmz_core.js or <dir>/www/js/rmmz_core.js
    if (isRegularFile(gameDir + "/js/rmmz_core.js")) {
        out = inspectMvGame(id, folderName, gameDir, gameDir);
        out.engine = GameEngine::MZ;
        return true;
    }
    if (isRegularFile(gameDir + "/www/js/rmmz_core.js")) {
        out = inspectMvGame(id, folderName, gameDir, gameDir + "/www");
        out.engine = GameEngine::MZ;
        return true;
    }
    // 1. Standard RPG Maker MV: <dir>/www/index.html
    if (isRegularFile(gameDir + "/www/index.html")) {
        out = inspectMvGame(id, folderName, gameDir, gameDir + "/www");
        return true;
    }
    // 2. Flat MV web export: <dir>/index.html + <dir>/js/rpg_core.js
    if (isRegularFile(gameDir + "/index.html") && isRegularFile(gameDir + "/js/rpg_core.js")) {
        out = inspectMvGame(id, folderName, gameDir, gameDir);
        return true;
    }

    // 3. RPG Maker VX Ace / VX / XP
    auto entries = listDirNames(gameDir);
    std::string validIniPath;
    RgssIniInfo iniInfo;
    bool hasRgss3a = false, hasRgss2a = false, hasRgssad = false;
    bool hasScripts3 = isRegularFile(gameDir + "/Data/Scripts.rvdata2") || isRegularFile(gameDir + "/data/Scripts.rvdata2");
    bool hasScripts2 = isRegularFile(gameDir + "/Data/Scripts.rvdata") || isRegularFile(gameDir + "/data/Scripts.rvdata");
    bool hasScripts1 = isRegularFile(gameDir + "/Data/Scripts.rxdata") || isRegularFile(gameDir + "/data/Scripts.rxdata");

    for (const auto& name : entries) {
        std::string l = toLower(name);
        if (endsWithIgnoreCase(l, ".rgss3a")) hasRgss3a = true;
        else if (endsWithIgnoreCase(l, ".rgss2a")) hasRgss2a = true;
        else if (endsWithIgnoreCase(l, ".rgssad")) hasRgssad = true;
        else if (endsWithIgnoreCase(l, ".ini")) {
            std::string p = gameDir + "/" + name;
            RgssIniInfo cand = parseRgssIni(p);
            if (cand.valid && (validIniPath.empty() || l == "game.ini")) {
                validIniPath = p;
                iniInfo = cand;
            }
        }
    }

    bool hasRgssAssets = hasRgss3a || hasRgss2a || hasRgssad || hasScripts3 || hasScripts2 || hasScripts1;
    // (a changed Game.ini beside the kept saves of a deleted .sw2zip is no game)
    const bool leftover = !hasRgssAssets && isRegularFile(gameDir + "/" + sw2zip::kMarker) && !sw2zip_covers(gameDir.c_str());
    if ((iniInfo.valid && !leftover) || hasRgssAssets) {
        GameEntry g;
        g.id = id;
        g.folderName = folderName;
        g.gameDir = gameDir;
        g.wwwRoot = gameDir;
        g.saveDir = gameDir;
        if (iniInfo.valid) {
            g.engine = iniInfo.engine;
        } else if (hasRgss3a || hasScripts3) {
            g.engine = GameEngine::VXAce;
        } else if (hasRgss2a || hasScripts2) {
            g.engine = GameEngine::VX;
        } else {
            g.engine = GameEngine::XP;
        }
        std::string cfgText = readGameConfigText(gameDir);
        std::string cfgTitle = cfgText.empty() ? "" : extractJsonStringField(cfgText, "title");
        g.baseTitle = !iniInfo.title.empty() ? iniInfo.title : folderName;
        g.title = !cfgTitle.empty() ? cfgTitle : g.baseTitle;

        g.encrypted = hasRgss3a || hasRgss2a || hasRgssad;
        g.saveCount = countRgssSaves(gameDir);
        g.iconPath = findRgssIconPath(gameDir);
        if (g.iconPath.empty()) g.iconPath = findGameExePath(gameDir);
        out = std::move(g);
        return true;
    }

    // 4. RPG Maker 2000 / 2003 (EasyRPG Player): RPG_RT.ldb and RPG_RT.lmt in the game folder
    {
        bool hasLdb = false, hasLmt = false;
        for (const auto& name : entries) {
            const std::string l = toLower(name);
            if (l == "rpg_rt.ldb") hasLdb = true;
            else if (l == "rpg_rt.lmt") hasLmt = true;
        }
        if (hasLdb && hasLmt) {
            GameEntry g;
            g.id = id;
            g.folderName = folderName;
            g.engine = GameEngine::EasyRPG;
            g.gameDir = gameDir;
            g.wwwRoot = gameDir;
            g.saveDir = gameDir;
            std::string cfgText = readGameConfigText(gameDir);
            std::string cfgTitle = cfgText.empty() ? "" : extractJsonStringField(cfgText, "title");
            g.baseTitle = folderName;
            g.title = !cfgTitle.empty() ? cfgTitle : g.baseTitle;
            g.saveCount = countRm2kSaves(gameDir);
            g.iconPath = findGameExePath(gameDir);
            out = std::move(g);
            return true;
        }
    }

    // 5. WOLF RPG Editor: Data.wolf, Data/*.wolf, or Data/BasicData/Game.dat
    bool hasWolfArchive = false;
    bool hasWolfExe = false;
    for (const auto& name : entries) {
        std::string l = toLower(name);
        if (l == "data.wolf" || l == "data.dxa") hasWolfArchive = true;
        else if (endsWithIgnoreCase(l, ".wolf")) hasWolfArchive = true;
        if (l == "game.exe" || l == "gamepro.exe" || l == "config.exe") hasWolfExe = true;
    }
    if (!hasWolfArchive && isDir(gameDir + "/Data")) {
        for (const auto& name : listDirNames(gameDir + "/Data")) {
            std::string l = toLower(name);
            if (endsWithIgnoreCase(l, ".wolf") || endsWithIgnoreCase(l, ".dxa")) {
                hasWolfArchive = true;
                break;
            }
        }
    }
    bool hasWolfBasicData = isRegularFile(gameDir + "/Data/BasicData/Game.dat") ||
                            isRegularFile(gameDir + "/Data/BasicData/SysDatabase.dat") ||
                            isRegularFile(gameDir + "/data/basicdata/game.dat");
    if (hasWolfArchive || hasWolfBasicData) {
        (void)hasWolfExe;
        GameEntry g;
        g.id = id;
        g.folderName = folderName;
        g.engine = GameEngine::Wolf;
        g.gameDir = gameDir;
        g.wwwRoot = gameDir;
        g.saveDir = gameDir + "/Save";

        std::string cfgText = readGameConfigText(gameDir);
        std::string cfgTitle = cfgText.empty() ? "" : extractJsonStringField(cfgText, "title");
        g.baseTitle = folderName;
        g.title = !cfgTitle.empty() ? cfgTitle : g.baseTitle;
        g.encrypted = hasWolfArchive;
        g.saveCount = countWolfSaves(gameDir);
        g.iconPath = findRgssIconPath(gameDir);
        if (g.iconPath.empty()) g.iconPath = findGameExePath(gameDir);
        out = std::move(g);
        return true;
    }
    return false;
}

// Set when a game starts or the launcher closes: a background scan stops at the next folder instead of making
// the launch wait for the rest of the SD card.
std::atomic<bool> g_cancelScan{false};

// Games that are made for a PC but cannot run here, listed so they do not just go missing. Now: NW.js games whose
// code is a compiled V8 snapshot (index.html loads game.bin with evalNWBin): there is no script to run.
bool inspectUnsupported(const std::string& id, const std::string& folderName, const std::string& dir, GameEntry& out) {
    const std::string html = readTextFile(dir + "/index.html", 64 * 1024);
    if (html.find("evalNWBin") == std::string::npos) return false;
    out = GameEntry {};
    out.id = id;
    out.folderName = folderName;
    out.gameDir = dir;
    out.engine = GameEngine::Unsupported;
    std::string title;
    const size_t t0 = html.find("<title>");
    const size_t t1 = t0 == std::string::npos ? t0 : html.find("</title>", t0);
    if (t1 != std::string::npos) title = html.substr(t0 + 7, t1 - t0 - 7);
    out.title = out.baseTitle = title.empty() ? folderName : title;
    out.unsupportedWhy = "compiled NW.js game code (game.bin): nothing this engine can run";
    return true;
}

// skip: folder names (lower case) that belong to an archive
void scanGamesRoot(const std::string& rootDir, const std::string& idPrefix, std::vector<GameEntry>& games,
                   const std::set<std::string>& skip = {}) {
    if (!isDir(rootDir)) return;
    for (const auto& ent : listDirEntries(rootDir)) {
        if (g_cancelScan) return;
        if (!ent.isDir) continue;
        const std::string& name = ent.name;
        if (name.empty() || name[0] == '.') continue;
        std::string lower = toLower(name);
        if (IGNORED_DIRS.count(lower) || skip.count(lower)) continue;
        if (endsWithIgnoreCase(lower, ".sw2old")) continue;  // GameUnpacker's
        if (lower.size() > 10 && lower.compare(lower.size() - 10, 10, ".unpacking") == 0) continue;  // GameUnpacker's
        std::string dir = rootDir + "/" + name;

        std::string fullId = idPrefix.empty() ? name : (idPrefix + "/" + name);
        GameEntry g;
        if (tryInspectFolder(fullId, name, dir, g)) {
            logMsg("[games] + '%s' [%s] (%s)", g.title.c_str(), engineBadgeLabel(g.engine), g.gameDir.c_str());
            games.push_back(std::move(g));
            continue;
        }
        if (inspectUnsupported(fullId, name, dir, g)) {
            logMsg("[games] + '%s' [not supported: %s] (%s)", g.title.c_str(), g.unsupportedWhy.c_str(), dir.c_str());
            games.push_back(std::move(g));
            continue;
        }
        // Check 1 level deeper for nested unzip folders
        for (const auto& subEnt : listDirEntries(dir)) {
            if (g_cancelScan) return;
            if (!subEnt.isDir) continue;
            const std::string& sub = subEnt.name;
            if (sub.empty() || sub[0] == '.' || IGNORED_DIRS.count(toLower(sub))) continue;
            std::string subDir = dir + "/" + sub;
            GameEntry nested;
            if (tryInspectFolder(fullId + "/" + sub, name, subDir, nested)) {
                logMsg("[games] + '%s' [%s] (nested: %s)", nested.title.c_str(),
                       engineBadgeLabel(nested.engine), nested.gameDir.c_str());
                games.push_back(std::move(nested));
            }
        }
    }
}

// ---- Packed games: <Game>.sw2zip (or <Game>.part1.sw2zip, .part2...) in games/, made by make-ftp-safe-pack.bat ----
struct PackedGame {
    std::string name;                // folder name of the game
    std::vector<std::string> parts;  // archive files, in part order
    uint64_t archiveBytes = 0;
};

std::vector<PackedGame> findPackedGames(const std::string& launcherDir) {
    std::map<std::string, std::map<int, std::string>> byName;
    std::map<std::string, uint64_t> bytes;
    const std::string dir = launcherDir + "/games";
    for (const auto& e : listDirEntries(dir)) {
        if (e.isDir || e.name.empty() || e.name[0] == '.') continue;
        const std::string low = toLower(e.name);
        const std::string ext = ".sw2zip";
        if (low.size() <= ext.size() || low.compare(low.size() - ext.size(), ext.size(), ext) != 0) continue;
        std::string base = e.name.substr(0, e.name.size() - ext.size());
        int part = 0;
        const size_t dot = toLower(base).rfind(".part");
        if (dot != std::string::npos && dot + 5 < base.size() &&
            base.find_first_not_of("0123456789", dot + 5) == std::string::npos) {
            part = std::atoi(base.c_str() + dot + 5);
            base = base.substr(0, dot);
        }
        if (base.empty()) continue;
        byName[base][part] = dir + "/" + e.name;
        uint64_t sz = e.size;
        if (sz == 0) {
            struct stat st {};
            if (stat((dir + "/" + e.name).c_str(), &st) == 0) sz = static_cast<uint64_t>(st.st_size);
        }
        bytes[base] += sz;
    }
    std::vector<PackedGame> out;
    for (auto& kv : byName) {
        PackedGame p;
        p.name = kv.first;
        for (auto& part : kv.second) p.parts.push_back(part.second);
        p.archiveBytes = bytes[kv.first];
        out.push_back(std::move(p));
    }
    return out;
}

std::vector<GameEntry> discoverGames(const std::string& launcherDir) {
    std::vector<GameEntry> games;
    // Games in a .sw2zip are played straight from it (sw2_zipfs.h): the archive is mounted at games/<Game>/, where the
    // game's saves and settings go. A normal folder of that name (no marker file) wins, and the archive is left out.
    std::vector<PackedGame> packs = findPackedGames(launcherDir);
    std::set<std::string> packDirs;
    for (size_t i = 0; i < packs.size();) {
        if (sw2zip::isUnpacked(launcherDir + "/games/" + packs[i].name)) {
            logMsg("[games] %s.sw2zip skipped: the folder games/%s exists already", packs[i].name.c_str(), packs[i].name.c_str());
            packs.erase(packs.begin() + static_cast<long>(i));
        } else {
            packDirs.insert(toLower(packs[i++].name));
        }
    }
    // Primary location: <launcherDir>/games/
    scanGamesRoot(launcherDir + "/games", "games", games, packDirs);
    for (PackedGame& p : packs) {
        if (g_cancelScan) break;
        const std::string dir = launcherDir + "/games/" + p.name;
        const std::string id = "games/" + p.name;
        std::string why;
        const uint64_t t0 = armGetSystemTick();
        if (sw2zip::mount(dir, p.parts, &why)) {
            GameEntry z;
            bool found = tryInspectFolder(id, p.name, dir, z);
            for (const auto& sub : found ? std::vector<DirEntryInfo>() : listDirEntries(dir)) {  // one folder deeper
                if (!sub.isDir || sub.name[0] == '.' || IGNORED_DIRS.count(toLower(sub.name))) continue;
                if ((found = tryInspectFolder(id + "/" + sub.name, p.name, dir + "/" + sub.name, z))) break;
            }
            if (found) {
                z.packParts = std::move(p.parts);
                z.packBytes = p.archiveBytes;
                logMsg("[games] + '%s' [%s] (from %s.sw2zip, %zu part(s), %llu MB, %.0f ms)", z.title.c_str(),
                       engineBadgeLabel(z.engine), p.name.c_str(), z.packParts.size(), (unsigned long long)(z.packBytes >> 20),
                       static_cast<double>(armTicksToNs(armGetSystemTick() - t0)) / 1e6);
                games.push_back(std::move(z));
                continue;
            }
            why = "no game found in it";
            sw2zip::unmount(dir);
        }
        logMsg("[games] %s.sw2zip cannot be played as it is: %s", p.name.c_str(), why.c_str());
        GameEntry g;
        g.id = id;
        g.folderName = p.name;
        g.title = g.baseTitle = p.name;
        g.engine = GameEngine::Packed;
        g.gameDir = dir;
        if (why.find("compressed") == std::string::npos && why != "no game found in it") g.unsupportedWhy = "not complete: still being copied? (X: Rescan SD Card)";
        g.packParts = std::move(p.parts);
        g.packBytes = p.archiveBytes;
        logMsg("[games] + '%s' [PACKED] (%zu part(s), %llu MB)", g.title.c_str(), g.packParts.size(),
               (unsigned long long)(g.packBytes >> 20));
        games.push_back(std::move(g));
    }
    // Backwards-compatible fallback: games directly in <launcherDir>/
    scanGamesRoot(launcherDir, "", games);

    std::sort(games.begin(), games.end(), [](const GameEntry& a, const GameEntry& b) {
        return toLower(a.title) < toLower(b.title);
    });
    logMsg("[games] discovered %zu game(s) in %s", games.size(), launcherDir.c_str());
    return games;
}

// ---- the last scan, so the list shows at once; a scan on its own thread then updates it (launcher.json) ----
// Reading ~70 game folders on the SD card took ~0.85 s of black screen at every start.
constexpr const char* kGameCacheHeader = "SW2RPGMGL game cache 1";

std::string cacheUnescape(const std::string& v) {
    std::string o;
    for (size_t i = 0; i < v.size(); i++) {
        if (v[i] == '\\' && i + 1 < v.size()) {
            const char n = v[++i];
            o += n == 't' ? '\t' : n == 'n' ? '\n' : n == 'r' ? '\r' : n;
        } else {
            o += v[i];
        }
    }
    return o;
}

bool legacyLoadGameCache(const std::string& launcherDir, std::vector<GameEntry>& games) {
    const std::string text = readTextFile(launcherDir + "/game-cache.txt", 4 * 1024 * 1024);
    std::istringstream in(text);
    std::string line;
    if (!std::getline(in, line) || trim(line) != kGameCacheHeader) return false;
    std::vector<GameEntry> out;
    while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        std::vector<std::string> f;
        size_t at = 0;
        for (;;) {
            const size_t tab = line.find('\t', at);
            f.push_back(cacheUnescape(line.substr(at, tab == std::string::npos ? std::string::npos : tab - at)));
            if (tab == std::string::npos) break;
            at = tab + 1;
        }
        if (f.size() != 12) return false;
        GameEntry g;
        g.id = f[0];
        g.folderName = f[1];
        g.engine = static_cast<GameEngine>(atoi(f[2].c_str()));
        g.title = f[3];
        g.baseTitle = f[4];
        g.gameDir = f[5];
        g.wwwRoot = f[6];
        g.saveDir = f[7];
        g.iconPath = f[8];
        g.pluginCount = atoi(f[9].c_str());
        g.saveCount = atoi(f[10].c_str());
        g.encrypted = f[11] == "1";
        out.push_back(std::move(g));
    }
    if (out.empty()) return false;
    games = std::move(out);
    return true;
}

// Same games with the same details (the order does not matter).
bool sameGames(const std::vector<GameEntry>& a, const std::vector<GameEntry>& b) {
    if (a.size() != b.size()) return false;
    std::map<std::string, const GameEntry*> byId;
    for (const auto& g : a) byId[g.id] = &g;
    for (const auto& g : b) {
        auto it = byId.find(g.id);
        if (it == byId.end()) return false;
        const GameEntry& o = *it->second;
        if (o.title != g.title || o.baseTitle != g.baseTitle || o.engine != g.engine || o.gameDir != g.gameDir ||
            o.wwwRoot != g.wwwRoot || o.saveDir != g.saveDir || o.iconPath != g.iconPath ||
            o.pluginCount != g.pluginCount || o.saveCount != g.saveCount || o.encrypted != g.encrypted ||
            o.folderName != g.folderName || o.packParts != g.packParts || o.packBytes != g.packBytes || o.unsupportedWhy != g.unsupportedWhy)
            return false;
    }
    return true;
}

std::string findMvEngineNro(const std::string& launcherDir) {
    std::vector<std::string> cands = {
        launcherDir + "/engines/mv-engine-switch2.nro",
        launcherDir + "/mv-engine-switch2.nro",
        launcherDir + "/engines/switch2-MV-loader.nro",
        launcherDir + "/switch2-MV-loader.nro",
    };
    for (const auto& c : cands) {
        if (isRegularFile(c)) return c;
    }
    return {};
}

std::string findMzEngineNro(const std::string& launcherDir) {
    std::vector<std::string> cands = {
        launcherDir + "/engines/mz-engine-switch2.nro",
        launcherDir + "/mz-engine-switch2.nro",
    };
    for (const auto& c : cands) {
        if (isRegularFile(c)) return c;
    }
    return {};
}

std::string findMkxpzEngineNro(const std::string& launcherDir) {
    std::vector<std::string> cands = {
        launcherDir + "/engines/mkxp-z-switch2.nro",
        launcherDir + "/mkxp-z-switch2.nro",
        launcherDir + "/engines/mkxp-z.nro",
        launcherDir + "/mkxp-z.nro",
        "sdmc:/switch/mkxp-z/mkxp-z-switch2.nro",
        "sdmc:/switch/mkxp-z/mkxp-z.nro",
    };
    for (const auto& c : cands) {
        if (isRegularFile(c)) return c;
    }
    return {};
}

std::string findEasyRpgEngineNro(const std::string& launcherDir) {
    std::vector<std::string> cands = {
        launcherDir + "/engines/easyrpg-switch2.nro",
        launcherDir + "/easyrpg-switch2.nro",
    };
    for (const auto& c : cands) {
        if (isRegularFile(c)) return c;
    }
    return {};
}

std::string findWolfEngineNro(const std::string& launcherDir) {
    std::vector<std::string> cands = {
        launcherDir + "/engines/wolf-engine-switch2.nro",
        launcherDir + "/wolf-engine-switch2.nro",
    };
    for (const auto& c : cands) {
        if (isRegularFile(c)) return c;
    }
    return {};
}

enum class SortMode { Name, LastPlayed, Added, Engine };
constexpr int kSortModeCount = 4;

const char* sortModeKey(SortMode m) {
    switch (m) {
        case SortMode::LastPlayed: return "lastPlayed";
        case SortMode::Added: return "added";
        case SortMode::Engine: return "engine";
        default: return "name";
    }
}

const char* sortModeLabel(SortMode m) {
    switch (m) {
        case SortMode::LastPlayed: return "Last Played";
        case SortMode::Added: return "Recently Added";
        case SortMode::Engine: return "Engine";
        default: return "Name (A-Z)";
    }
}

// Engine filter (Left / Right on the list). Archives that have to be unpacked first are only in All.
enum class EngineFilter { All, MV, MZ, RGSS, Wolf, EasyRPG };
constexpr int kEngineFilterCount = 6;

const char* engineFilterKey(EngineFilter f) {
    switch (f) {
        case EngineFilter::MV: return "mv";
        case EngineFilter::MZ: return "mz";
        case EngineFilter::RGSS: return "rgss";
        case EngineFilter::Wolf: return "wolf";
        case EngineFilter::EasyRPG: return "2000";
        default: return "all";
    }
}

const char* engineFilterLabel(EngineFilter f) {
    switch (f) {
        case EngineFilter::MV: return "MV";
        case EngineFilter::MZ: return "MZ";
        case EngineFilter::RGSS: return "VX Ace / VX / XP";
        case EngineFilter::Wolf: return "WOLF";
        case EngineFilter::EasyRPG: return "2000 / 2003";
        default: return "All";
    }
}

bool engineFilterMatches(EngineFilter f, GameEngine e) {
    switch (f) {
        case EngineFilter::MV: return e == GameEngine::MV;
        case EngineFilter::MZ: return e == GameEngine::MZ;
        case EngineFilter::RGSS: return e == GameEngine::VXAce || e == GameEngine::VX || e == GameEngine::XP;
        case EngineFilter::Wolf: return e == GameEngine::Wolf;
        case EngineFilter::EasyRPG: return e == GameEngine::EasyRPG;
        default: return true;
    }
}

// Search: every word of `query` is in the game's name or its folder name (upper / lower case does not matter).
bool searchMatches(const std::string& query, const std::string& title, const std::string& folder) {
    const std::string t = toLower(title), f = toLower(folder);
    std::istringstream words(toLower(query));
    std::string w;
    while (words >> w) {
        if (t.find(w) == std::string::npos && f.find(w) == std::string::npos) return false;
    }
    return true;
}

struct LauncherState {
    std::string lastGameId;
    SortMode sort = SortMode::Name;
    EngineFilter filter = EngineFilter::All;
    std::string updateDismissed;  // release tag left for later: no popup for it again, only the footer note
};

LauncherState legacyLoadLauncherState(const std::string& launcherDir) {
    LauncherState st;
    std::string text = readTextFile(launcherDir + "/loader-state.json", 4096);
    if (text.empty()) return st;
    st.lastGameId = extractJsonStringField(text, "lastGameId");
    const std::string sm = extractJsonStringField(text, "sortMode");
    for (int i = 0; i < kSortModeCount; i++) {
        if (sm == sortModeKey(static_cast<SortMode>(i))) st.sort = static_cast<SortMode>(i);
    }
    return st;
}

// game-history.txt: one line per game, "<id>\t<first seen>\t<last played>\t<hidden>" (Unix time, 0 = never)
struct GameHistory {
    long long firstSeen = 0;
    long long lastPlayed = 0;
    bool hidden = false;
    bool favorite = false;
};

std::map<std::string, GameHistory> legacyLoadGameHistory(const std::string& launcherDir) {
    std::map<std::string, GameHistory> out;
    std::string text = readTextFile(launcherDir + "/game-history.txt", 1024 * 1024);
    std::istringstream in(text);
    std::string line;
    while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        size_t t1 = line.find('\t');
        if (t1 == std::string::npos || t1 == 0) continue;
        size_t t2 = line.find('\t', t1 + 1);
        GameHistory h;
        h.firstSeen = atoll(line.c_str() + t1 + 1);
        if (t2 != std::string::npos) {
            h.lastPlayed = atoll(line.c_str() + t2 + 1);
            size_t t3 = line.find('\t', t2 + 1);
            if (t3 != std::string::npos) h.hidden = atoi(line.c_str() + t3 + 1) != 0;
        }
        out[line.substr(0, t1)] = h;
    }
    return out;
}

// ---- launcher.json: everything the launcher keeps (it replaces loader-state.json, game-history.txt and
// game-cache.txt, which are moved into it once). Per game: its history and the last scan's details.
// {
//   "lastGameId": "games/X", "sortMode": "name", "engineFilter": "all",
//   "games": { "games/X": { "firstSeen": 1733000000, "lastPlayed": 0, "hidden": false, "favorite": true,
//                           "scan": { "title": "...", "engine": 0, "dir": "sdmc:/...", ... } } }
// }
struct LauncherStore {
    bool loaded = false;
    LauncherState st;
    std::map<std::string, GameHistory> hist;
    std::vector<GameEntry> cache;  // scan details only (no icons)
    bool hasCache = false;
};
LauncherStore g_store;

JVal jStr(const std::string& v) { JVal j; j.type = JVal::Str; j.s = v; return j; }
JVal jNum(long long v) { JVal j; j.type = JVal::Num; j.s = std::to_string(v); return j; }
JVal jBool(bool v) { JVal j; j.type = JVal::Bool; j.b = v; return j; }
std::string jGetStr(const JVal& o, const char* k) { const JVal* v = jsonGet(o, k); return v && v->type == JVal::Str ? v->s : ""; }
long long jGetNum(const JVal& o, const char* k) { const JVal* v = jsonGet(o, k); return v && v->type == JVal::Num ? atoll(v->s.c_str()) : 0; }
bool jGetBool(const JVal& o, const char* k) { const JVal* v = jsonGet(o, k); return v && v->type == JVal::Bool && v->b; }

GameEntry scanDetailsOnly(const GameEntry& g) {
    GameEntry c;
    c.id = g.id; c.folderName = g.folderName; c.engine = g.engine; c.title = g.title; c.baseTitle = g.baseTitle;
    c.gameDir = g.gameDir; c.wwwRoot = g.wwwRoot; c.saveDir = g.saveDir; c.iconPath = g.iconPath;
    c.pluginCount = g.pluginCount; c.saveCount = g.saveCount; c.encrypted = g.encrypted;
    c.packParts = g.packParts; c.packBytes = g.packBytes;
    return c;
}

void writeLauncherStore(const std::string& launcherDir) {
    JVal root;
    root.type = JVal::Obj;
    jsonSet(root, "lastGameId", jStr(g_store.st.lastGameId));
    jsonSet(root, "sortMode", jStr(sortModeKey(g_store.st.sort)));
    jsonSet(root, "engineFilter", jStr(engineFilterKey(g_store.st.filter)));
    if (!g_store.st.updateDismissed.empty()) jsonSet(root, "updateDismissed", jStr(g_store.st.updateDismissed));
    JVal games;
    games.type = JVal::Obj;
    std::map<std::string, const GameEntry*> scanned;
    for (const auto& g : g_store.cache) scanned[g.id] = &g;
    std::set<std::string> ids;
    for (const auto& [id, h] : g_store.hist) ids.insert(id);
    for (const auto& [id, g] : scanned) ids.insert(id);
    for (const auto& id : ids) {
        JVal e;
        e.type = JVal::Obj;
        auto h = g_store.hist.find(id);
        if (h != g_store.hist.end()) {
            jsonSet(e, "firstSeen", jNum(h->second.firstSeen));
            jsonSet(e, "lastPlayed", jNum(h->second.lastPlayed));
            jsonSet(e, "hidden", jBool(h->second.hidden));
            if (h->second.favorite) jsonSet(e, "favorite", jBool(true));
        }
        auto sc = scanned.find(id);
        if (sc != scanned.end()) {
            const GameEntry& g = *sc->second;
            JVal d;
            d.type = JVal::Obj;
            jsonSet(d, "title", jStr(g.title));
            jsonSet(d, "baseTitle", jStr(g.baseTitle));
            jsonSet(d, "folder", jStr(g.folderName));
            jsonSet(d, "engine", jNum(static_cast<int>(g.engine)));
            jsonSet(d, "dir", jStr(g.gameDir));
            jsonSet(d, "www", jStr(g.wwwRoot));
            jsonSet(d, "saveDir", jStr(g.saveDir));
            jsonSet(d, "icon", jStr(g.iconPath));
            jsonSet(d, "plugins", jNum(g.pluginCount));
            jsonSet(d, "saves", jNum(g.saveCount));
            jsonSet(d, "encrypted", jBool(g.encrypted));
            if (!g.packParts.empty()) {
                JVal a;
                a.type = JVal::Arr;
                for (const auto& p : g.packParts) a.arr.push_back(jStr(p));
                jsonSet(d, "archives", std::move(a));
                jsonSet(d, "archiveBytes", jNum(static_cast<long long>(g.packBytes)));
            }
            jsonSet(e, "scan", std::move(d));
        }
        jsonSet(games, id, std::move(e));
    }
    jsonSet(root, "games", std::move(games));
    std::string out;
    jsonWrite(out, root, 0);
    out += '\n';
    const std::string path = launcherDir + "/launcher.json";
    const std::string tmp = path + ".tmp";
    FILE* f = fopen(tmp.c_str(), "wb");
    if (!f) return;
    const bool ok = fwrite(out.data(), 1, out.size(), f) == out.size();
    if (fclose(f) != 0 || !ok) { remove(tmp.c_str()); return; }
    remove(path.c_str());
    if (rename(tmp.c_str(), path.c_str()) != 0) {
        logMsg("[state] ERROR: rename(%s -> %s) failed (errno %d)", tmp.c_str(), path.c_str(), errno);
    }
}

// The files launcher.json replaced: removed once it is there (also when an earlier start could not).
void removeOldLauncherFiles(const std::string& launcherDir) {
    for (const char* name : {"/loader-state.json", "/game-history.txt", "/game-cache.txt"}) {
        const std::string p = launcherDir + name;
        if (!isRegularFile(p)) continue;
        if (remove(p.c_str()) == 0) logMsg("[state] removed %s (now in launcher.json)", name + 1);
        else logMsg("[state] could not remove %s (errno %d)", name + 1, errno);
    }
    // written by V8 in runtimes before 0.3.8 (now refused there, see __wrap_fopen in crash-switch.cc)
    const char* v8Log = "sdmc:/hello-v8-mman.log";
    if (isRegularFile(v8Log) && remove(v8Log) == 0) logMsg("[state] removed hello-v8-mman.log");
}

void loadLauncherStore(const std::string& launcherDir) {
    if (g_store.loaded) return;
    g_store.loaded = true;
    JVal root;
    const std::string storePath = launcherDir + "/launcher.json";
    recoverTmpFile(storePath);
    if (isRegularFile(storePath) && parseJson(readTextFile(storePath, 8 * 1024 * 1024), root) && root.type == JVal::Obj) {
        g_store.st.lastGameId = jGetStr(root, "lastGameId");
        g_store.st.updateDismissed = jGetStr(root, "updateDismissed");
        const std::string sm = jGetStr(root, "sortMode");
        for (int i = 0; i < kSortModeCount; i++) {
            if (sm == sortModeKey(static_cast<SortMode>(i))) g_store.st.sort = static_cast<SortMode>(i);
        }
        const std::string ef = jGetStr(root, "engineFilter");
        for (int i = 0; i < kEngineFilterCount; i++) {
            if (ef == engineFilterKey(static_cast<EngineFilter>(i))) g_store.st.filter = static_cast<EngineFilter>(i);
        }
        const JVal* games = jsonGet(root, "games");
        if (games && games->type == JVal::Obj) {
            for (const auto& [id, e] : games->obj) {
                if (e.type != JVal::Obj) continue;
                if (jsonGet(e, "firstSeen")) {
                    GameHistory h;
                    h.firstSeen = jGetNum(e, "firstSeen");
                    h.lastPlayed = jGetNum(e, "lastPlayed");
                    h.hidden = jGetBool(e, "hidden");
                    h.favorite = jGetBool(e, "favorite");
                    g_store.hist[id] = h;
                }
                const JVal* d = jsonGet(e, "scan");
                if (d && d->type == JVal::Obj) {
                    GameEntry g;
                    g.id = id;
                    g.title = jGetStr(*d, "title");
                    g.baseTitle = jGetStr(*d, "baseTitle");
                    g.folderName = jGetStr(*d, "folder");
                    int engVal = static_cast<int>(jGetNum(*d, "engine"));
                    if (engVal < 0 || engVal > static_cast<int>(GameEngine::EasyRPG)) continue;
                    g.engine = static_cast<GameEngine>(engVal);
                    g.gameDir = jGetStr(*d, "dir");
                    g.wwwRoot = jGetStr(*d, "www");
                    g.saveDir = jGetStr(*d, "saveDir");
                    g.iconPath = jGetStr(*d, "icon");
                    g.pluginCount = static_cast<int>(jGetNum(*d, "plugins"));
                    g.saveCount = static_cast<int>(jGetNum(*d, "saves"));
                    g.encrypted = jGetBool(*d, "encrypted");
                    const JVal* packs = jsonGet(*d, "archives");
                    if (packs && packs->type == JVal::Arr) {
                        for (const auto& p : packs->arr) if (p.type == JVal::Str) g.packParts.push_back(p.s);
                        g.packBytes = static_cast<uint64_t>(jGetNum(*d, "archiveBytes"));
                    }
                    g_store.cache.push_back(std::move(g));
                }
            }
        }
        g_store.hasCache = !g_store.cache.empty();
        removeOldLauncherFiles(launcherDir);
        return;
    }
    // first start with launcher.json: take the older files over, once
    const bool hadOld = isRegularFile(launcherDir + "/loader-state.json") ||
                        isRegularFile(launcherDir + "/game-history.txt") ||
                        isRegularFile(launcherDir + "/game-cache.txt");
    g_store.st = legacyLoadLauncherState(launcherDir);
    g_store.hist = legacyLoadGameHistory(launcherDir);
    g_store.hasCache = legacyLoadGameCache(launcherDir, g_store.cache);
    if (hadOld) {
        writeLauncherStore(launcherDir);
        if (isRegularFile(launcherDir + "/launcher.json")) {
            logMsg("[state] loader-state.json, game-history.txt and game-cache.txt moved into launcher.json");
            removeOldLauncherFiles(launcherDir);
        } else {
            logMsg("[state] could not write launcher.json (errno %d); the old files stay", errno);
        }
    }
}

LauncherState loadLauncherState(const std::string& launcherDir) {
    loadLauncherStore(launcherDir);
    return g_store.st;
}

void saveLauncherState(const std::string& launcherDir, const LauncherState& st) {
    loadLauncherStore(launcherDir);
    g_store.st = st;
    writeLauncherStore(launcherDir);
}

std::map<std::string, GameHistory> loadGameHistory(const std::string& launcherDir) {
    loadLauncherStore(launcherDir);
    return g_store.hist;
}

void saveGameHistory(const std::string& launcherDir, const std::map<std::string, GameHistory>& hist) {
    loadLauncherStore(launcherDir);
    g_store.hist = hist;
    writeLauncherStore(launcherDir);
}

bool loadGameCache(const std::string& launcherDir, std::vector<GameEntry>& games) {
    loadLauncherStore(launcherDir);
    if (!g_store.hasCache) return false;
    games.clear();
    for (const GameEntry& g : g_store.cache) {
        if (!g.packParts.empty()) {  // its archive again, so it can be started right away
            const std::string dir = launcherDir + "/games/" + g.folderName;
            if (sw2zip::isUnpacked(dir) || !sw2zip::mount(dir, g.packParts, nullptr)) continue;  // the scan sorts it out
        }
        games.push_back(g);
    }
    logMsg("[games] %zu game(s) from launcher.json; scanning the SD card in the background", games.size());
    return true;
}

void saveGameCache(const std::string& launcherDir, const std::vector<GameEntry>& games) {
    loadLauncherStore(launcherDir);
    g_store.cache.clear();
    for (const auto& g : games) {
        if (g.engine == GameEngine::Packed || g.engine == GameEngine::Unsupported) continue;  // found again by every scan
        g_store.cache.push_back(scanDetailsOnly(g));
    }
    g_store.hasCache = !g_store.cache.empty();
    writeLauncherStore(launcherDir);
}

// Fills firstSeen/lastPlayed; a game seen for the first time gets its folder's date (when it was copied).
void applyGameHistory(const std::string& launcherDir, std::map<std::string, GameHistory>& hist,
                      std::vector<GameEntry>& games) {
    const long long now = static_cast<long long>(time(nullptr));
    bool changed = false;
    for (auto& g : games) {
        auto it = hist.find(g.id);
        if (it == hist.end()) {
            GameHistory h;
            struct stat st {};
            const std::string dated = g.packParts.empty() ? g.gameDir : g.packParts.front();
            if (stat(dated.c_str(), &st) == 0 && st.st_mtime > 946684800 && st.st_mtime <= now) {
                h.firstSeen = static_cast<long long>(st.st_mtime);
            } else {
                h.firstSeen = now;
            }
            it = hist.emplace(g.id, h).first;
            changed = true;
        }
        g.firstSeen = it->second.firstSeen;
        g.lastPlayed = it->second.lastPlayed;
        g.hidden = it->second.hidden;
        g.favorite = it->second.favorite;
    }
    if (changed) saveGameHistory(launcherDir, hist);
}

// Sort by engine: RPG Maker in release order (2000 / 2003, XP, VX, VX Ace, MV, MZ), then WOLF RPG Editor
int engineSortRank(GameEngine e) {
    switch (e) {
        case GameEngine::EasyRPG: return 0;
        case GameEngine::XP: return 1;
        case GameEngine::VX: return 2;
        case GameEngine::VXAce: return 3;
        case GameEngine::MV: return 4;
        case GameEngine::MZ: return 5;
        case GameEngine::Wolf: return 6;
        case GameEngine::Packed: return 7;
        case GameEngine::Unsupported: return 8;
    }
    return 7;
}

void sortGames(std::vector<GameEntry>& games, SortMode mode) {
    auto byName = [](const GameEntry& a, const GameEntry& b) { return toLower(a.title) < toLower(b.title); };
    std::stable_sort(games.begin(), games.end(), [&](const GameEntry& a, const GameEntry& b) {
        if (a.favorite != b.favorite) return a.favorite;  // favorites first
        switch (mode) {
            case SortMode::LastPlayed:
                // played games newest first, then the ones never played by name
                if (a.lastPlayed != b.lastPlayed) return a.lastPlayed > b.lastPlayed;
                break;
            case SortMode::Added:
                if (a.firstSeen != b.firstSeen) return a.firstSeen > b.firstSeen;
                break;
            case SortMode::Engine:
                if (a.engine != b.engine) return engineSortRank(a.engine) < engineSortRank(b.engine);
                break;
            default:
                break;
        }
        return byName(a, b);
    });
}

std::string formatPlayDate(long long t) {
    if (t <= 0) return "Never";
    time_t tt = static_cast<time_t>(t);
    time_t now = time(nullptr);
    struct tm a {}, b {};
    localtime_r(&tt, &a);
    localtime_r(&now, &b);
    char buf[32];
    if (a.tm_year == b.tm_year && a.tm_yday == b.tm_yday) {
        snprintf(buf, sizeof(buf), "Today %02d:%02d", a.tm_hour, a.tm_min);
    } else {
        strftime(buf, sizeof(buf), "%Y-%m-%d", &a);
    }
    return buf;
}

struct Rect {
    int x = 0, y = 0, w = 0, h = 0;
    bool contains(int px, int py) const {
        return w > 0 && h > 0 && px >= x && py >= y && px <= x + w && py <= y + h;
    }
};

struct SettingChoice {
    const char* json;  // value in the file (nullptr: not set = default)
    const char* label;
    bool isBool;
};
struct SettingDef {
    enum Kind { Text, Choice, ResetAll, Controls, Button, ControlsView, Advanced } kind = Choice;
    std::string label;
    std::string key;
    std::vector<SettingChoice> choices;
};

// ---- Controls: "buttons": {"A": "B", "ZL": "None", "Minus": "X"} = each listed button does what the named one
// does ("Minus": the short tap of Minus); "keys": {"L": "Q"} = the button presses that keyboard key instead ----
const char* const kBtnNames[] = {"A", "B", "X", "Y", "L", "R", "ZL", "ZR", "Plus", "LStick", "RStick"};
const char* const kBtnLabels[] = {"A", "B", "X", "Y", "L", "R", "ZL", "ZR", "+", "L3 (left stick press)",
                                  "R3 (right stick press)"};
constexpr int kBtnCount = sizeof(kBtnNames) / sizeof(kBtnNames[0]);
// keyboard keys a button can press (the same list in all engines)
const char* const kKeyNames[] = {
    "Enter", "Escape", "Space", "Shift", "Ctrl", "Alt", "Tab", "Backspace", "Up", "Down", "Left", "Right",
    "PageUp", "PageDown", "Home", "End", "Insert", "Delete",
    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U",
    "V", "W", "X", "Y", "Z", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
};
constexpr int kKeyCount = sizeof(kKeyNames) / sizeof(kKeyNames[0]);
int g_ctlView = 0;  // Controls page: 0 = Buttons, 1 = Keyboard

std::string buttonLabel(const std::string& name) {
    if (name == "None") return "Nothing";
    for (int i = 0; i < kBtnCount; i++) if (name == kBtnNames[i]) return kBtnLabels[i];
    return name;
}

// An entry of the "buttons" / "keys" object; "" when there is none.
std::string controlEntry(const JVal& root, const char* obj, const std::string& name) {
    const JVal* b = jsonGet(root, obj);
    if (!b || b->type != JVal::Obj) return "";
    const JVal* v = jsonGet(*b, name);
    if (!v || v->type != JVal::Str || v->s == name) return "";
    return v->s;
}

void setControlEntry(JVal& root, const char* obj, const std::string& name, const std::string& value) {
    JVal* b = nullptr;
    for (auto& [k, v] : root.obj) if (k == obj) b = &v;
    const bool clear = value.empty() || value == name;
    if (!b || b->type != JVal::Obj) {
        if (clear) return;
        JVal o;
        o.type = JVal::Obj;
        jsonSet(root, obj, std::move(o));
        for (auto& [k, v] : root.obj) if (k == obj) b = &v;
    }
    if (clear) {
        jsonRemove(*b, name);
    } else {
        JVal v;
        v.type = JVal::Str;
        v.s = value;
        jsonSet(*b, name, std::move(v));
    }
    if (b->obj.empty()) jsonRemove(root, obj);
}

// The button `name` acts as; "" when it is not changed.
std::string buttonTarget(const JVal& root, const std::string& name) { return controlEntry(root, "buttons", name); }
std::string keyTarget(const JVal& root, const std::string& name) { return controlEntry(root, "keys", name); }

int changedButtonCount(const JVal& root) {
    int n = 0;
    for (const char* obj : {"buttons", "keys"}) {
        const JVal* b = jsonGet(root, obj);
        if (b && b->type == JVal::Obj) n += static_cast<int>(b->obj.size());
    }
    return n;
}

std::vector<SettingDef> controlDefs() {
    std::vector<SettingDef> d;
    d.push_back({SettingDef::ControlsView, "View", "", {}});
    for (int i = 0; i < kBtnCount; i++) d.push_back({SettingDef::Button, kBtnLabels[i], kBtnNames[i], {}});
    d.push_back({SettingDef::Button, "- (short tap)", "Minus", {}});
    d.push_back({SettingDef::ResetAll, g_ctlView == 0 ? "Reset All to Default" : "Reset Keys to Default", "", {}});
    return d;
}

// Game*.exe besides Game.exe in an MV / MZ game folder (games that pick their language by the name of the exe
// they were started as: Game_E.exe = English). Kept here: SettingChoice holds plain pointers.
std::vector<std::string> g_startAsExes;

// Advanced page (MV / MZ): options that are rarely needed
std::vector<SettingDef> advancedDefs(GameEngine e, const std::string& gameDir) {
    std::vector<SettingDef> d;
    // Compiled game scripts; the launcher copies it into engines/nxjs.ini before the game starts (syncEngineJit)
    d.push_back({SettingDef::Choice, "JIT", "jit",
                 {{nullptr, "Default (On)", false}, {"on", "On", false}, {"off", "Off", false}}});
    d.push_back({SettingDef::Choice, "Mouse Pointer", "pointer",
                 {{nullptr, "Default (Shown)", false}, {"shown", "Shown", false}, {"hidden", "Hidden", false}}});
    // "exe": the name the game sees as the program it runs in (process.execPath), loader/src/node-compat.ts
    g_startAsExes.clear();
    if (!gameDir.empty()) {
        for (const auto& ent : listDirEntries(gameDir)) {
            const std::string l = toLower(ent.name);
            if (ent.isDir || l == "game.exe" || l.size() < 9 || l.compare(0, 4, "game") != 0 ||
                !endsWithIgnoreCase(l, ".exe")) continue;
            g_startAsExes.push_back(ent.name);
        }
        std::sort(g_startAsExes.begin(), g_startAsExes.end());
    }
    if (!g_startAsExes.empty()) {
        SettingDef sd {SettingDef::Choice, "Start As", "exe", {{nullptr, "Default (Game.exe)", false}}};
        for (const auto& n : g_startAsExes) sd.choices.push_back({n.c_str(), n.c_str(), false});
        d.push_back(std::move(sd));
    }
    if (e == GameEngine::MV) {
        d.push_back({SettingDef::Choice, "Audio Format", "audioFormat",
                     {{nullptr, "Default (Auto)", false}, {"auto", "Auto", false}, {"ogg", "OGG", false}, {"m4a", "M4A", false}}});
        d.push_back({SettingDef::Choice, "Fast Menu", "fastMenu",
                     {{nullptr, "Default (On)", false}, {"true", "On", true}, {"false", "Off", true}}});
    }
    d.push_back({SettingDef::Choice, e == GameEngine::MV ? "Live2D / Spine Animation" : "Spine Animation", "live2dUpdateRate",
                 {{nullptr, "Default (Auto)", false}, {"auto", "Auto", false}, {"half", "Half Rate", false},
                  {"full", "Full Rate", false}}});
    d.push_back({SettingDef::Choice, "Log", "log",
                 {{nullptr, "Default (All Games)", false}, {"basic", "Basic", false}, {"advanced", "Advanced", false}}});
    d.push_back({SettingDef::ResetAll, "Reset Advanced to Default", "", {}});
    return d;
}

std::vector<SettingDef> settingDefsFor(GameEngine e) {
    std::vector<SettingDef> d;
    d.push_back({SettingDef::Text, "Name", "title", {}});
    // EasyRPG (2000 / 2003) does not read sw2rpgmgl.json's controls and log setting yet: only the name
    if (e != GameEngine::EasyRPG) d.push_back({SettingDef::Controls, "Controls", "", {}});
    if (e == GameEngine::MV || e == GameEngine::MZ) {
        d.push_back({SettingDef::Choice, "Output", "output",
                     {{nullptr, "Default (1080p)", false}, {"1080p", "1080p", false}, {"720p", "720p", false}}});
        d.push_back({SettingDef::Choice, "Display", "displayMode",
                     {{nullptr, "Default", false}, {"fit", "Fit", false}, {"pixel", "Pixel-perfect", false},
                      {"stretch", "Stretch", false}}});
        if (e == GameEngine::MV) {
            d.push_back({SettingDef::Choice, "Scaling Filter", "filterMode",
                         {{nullptr, "Default (Auto)", false}, {"auto", "Auto", false}, {"nearest", "Crisp", false},
                          {"bilinear", "Smooth", false}, {"trilinear", "Trilinear", false}, {"bicubic", "Bicubic", false}}});
        } else {
            // MZ draws with WebGL: Auto (the game's choice), Crisp or Smooth
            d.push_back({SettingDef::Choice, "Scaling Filter", "filterMode",
                         {{nullptr, "Default (Auto)", false}, {"auto", "Auto", false}, {"nearest", "Crisp", false},
                          {"bilinear", "Smooth", false}}});
        }
        // Window text drawn at 2x (loader/src/hires-text.ts)
        d.push_back({SettingDef::Choice, "Sharp Text", "sharpText",
                     {{nullptr, "Default (On)", false}, {"true", "On", true}, {"false", "Off", true}}});
        // A stick as a mouse pointer (loader/src/stick-mouse.ts; also in the Quick Menu)
        d.push_back({SettingDef::Choice, "Input", "input",
                     {{nullptr, "Default (Gamepad)", false}, {"gamepad", "Gamepad", false},
                      {"mouse", "Mouse (Right Stick)", false}, {"mouse-left", "Mouse (Left Stick)", false},
                      {"mouse-joycon", "Mouse (Joy-Con)", false}}});
    }
    if (e == GameEngine::VXAce || e == GameEngine::VX || e == GameEngine::XP) {
        // Scaling filter (also in the Quick Menu): scripts/patch-mkxpz-switch2.py, patch_quickmenu_scaling_filter
        d.push_back({SettingDef::Choice, "Scaling Filter", "filterMode",
                     {{nullptr, "Default (Sharp)", false}, {"sharp", "Sharp", false}, {"bilinear", "Smooth", false},
                      {"nearest", "Crisp", false}, {"bicubic", "Bicubic", false}, {"lanczos", "Lanczos3", false},
                      {"xbrz", "xBRZ", false}}});
        // Text and windows drawn at 2x (mkxp-z's high-res mode, patch_sharp_text)
        d.push_back({SettingDef::Choice, "Sharp Text", "sharpText",
                     {{nullptr, "Default (Off)", false}, {"true", "On", true}, {"false", "Off", true}}});
    }
    if (e == GameEngine::Wolf) {
        // What the game sees: a keyboard (default) or a gamepad (also in the Quick Menu): wolf-engine loadInputMode
        d.push_back({SettingDef::Choice, "Input", "input",
                     {{nullptr, "Default (Keyboard)", false}, {"keyboard", "Keyboard", false},
                      {"gamepad", "Gamepad", false}, {"mouse", "Mouse (Right Stick)", false},
                      {"mouse-left", "Mouse (Left Stick)", false}, {"mouse-joycon", "Mouse (Joy-Con)", false}}});
        // Mouse modes: draw the pointer, or not for games with their own (R3 / L3 toggles it in the game)
        d.push_back({SettingDef::Choice, "Mouse Pointer", "pointer",
                     {{nullptr, "Default (Shown)", false}, {"shown", "Shown", false}, {"hidden", "Hidden", false}}});
    }
    // Log detail for this game's engine log (from the next start): Basic or Advanced (MV / MZ: on the Advanced page)
    if (e != GameEngine::EasyRPG && e != GameEngine::MV && e != GameEngine::MZ) {
        // Default: the launcher-wide setting (X menu, "log" in switch/SW2RPGMGL/sw2rpgmgl.json)
        d.push_back({SettingDef::Choice, "Log", "log",
                     {{nullptr, "Default (All Games)", false}, {"basic", "Basic", false},
                      {"advanced", "Advanced", false}}});
    }
    if (e == GameEngine::MV || e == GameEngine::MZ) {
        d.push_back({SettingDef::Advanced, "Advanced", "", {}});
    }
    d.push_back({SettingDef::ResetAll, "Reset All to Default", "", {}});
    return d;
}

// The options of the Advanced page
const char* const kAdvancedKeys[] = {"jit", "pointer", "exe", "audioFormat", "fastMenu", "live2dUpdateRate", "log"};

int changedAdvancedCount(const JVal& root) {
    int n = 0;
    for (const char* k : kAdvancedKeys) n += jsonGet(root, k) ? 1 : 0;
    return n;
}

void resetAdvanced(JVal& root) {
    for (const char* k : kAdvancedKeys) jsonRemove(root, k);
}

// Index of the current value in d.choices; -1 for a value the list does not have.
int currentChoice(const JVal& root, const SettingDef& d) {
    const JVal* v = jsonGet(root, d.key);
    if (!v) return 0;
    for (size_t k = 1; k < d.choices.size(); k++) {
        const SettingChoice& c = d.choices[k];
        if (c.isBool ? (v->type == JVal::Bool && v->b == (strcmp(c.json, "true") == 0))
                     : (v->type == JVal::Str && v->s == c.json)) {
            return static_cast<int>(k);
        }
    }
    return -1;
}

std::string settingValueText(const JVal& root, const SettingDef& d, const std::string& baseTitle) {
    if (d.kind == SettingDef::ResetAll) return "";
    if (d.kind == SettingDef::Controls || d.kind == SettingDef::Advanced) {
        const int n = d.kind == SettingDef::Controls ? changedButtonCount(root) : changedAdvancedCount(root);
        if (n == 0) return "Default  >";
        return std::to_string(n) + (n == 1 ? " change  >" : " changes  >");
    }
    if (d.kind == SettingDef::ControlsView) return g_ctlView == 0 ? "Controller" : "Keyboard";
    if (d.kind == SettingDef::Button) {
        const std::string k = keyTarget(root, d.key);
        if (g_ctlView == 1) return k.empty() ? "Default (button)" : k;
        if (!k.empty()) return "Key " + k;
        const std::string t = buttonTarget(root, d.key);
        if (t.empty()) return d.key == "Minus" ? "Default (game)" : "Default";
        return buttonLabel(t);
    }
    if (d.kind == SettingDef::Text) {
        const JVal* v = jsonGet(root, d.key);
        if (v && v->type == JVal::Str && !v->s.empty()) return v->s;
        return "Default: " + baseTitle;
    }
    const int c = currentChoice(root, d);
    if (c >= 0) return d.choices[static_cast<size_t>(c)].label;
    const JVal* v = jsonGet(root, d.key);
    std::string raw;
    if (v) jsonWrite(raw, *v, 0);
    return "Custom: " + raw;
}

std::string makeInitials(const std::string& title, GameEngine engine) {
    std::string out;
    for (char c : title) {
        if (std::isalnum(static_cast<unsigned char>(c))) {
            out.push_back(static_cast<char>(std::toupper(static_cast<unsigned char>(c))));
            if (out.size() == 2) break;
        }
    }
    if (!out.empty()) return out;
    switch (engine) {  // a title without Latin letters or digits: the engine's short name
        case GameEngine::MV: return "MV";
        case GameEngine::MZ: return "MZ";
        case GameEngine::VXAce: return "VA";
        case GameEngine::VX: return "VX";
        case GameEngine::XP: return "XP";
        case GameEngine::Wolf: return "WF";
        case GameEngine::EasyRPG: return "2K";
        case GameEngine::Packed: return "ZIP";
        case GameEngine::Unsupported: return "NA";
    }
    return "RM";
}

// Decodes game icons on its own thread: reading an .exe's resources or a big PNG / JPEG on the drawing thread
// stopped the list while scrolling. The draw loop asks for the visible icons and takes the finished ones.
class IconLoader {
public:
    struct Icon {
        ImageRGBA small, large;  // 56x56 and 112x112; not valid when the file had no usable icon
    };

    IconLoader() : worker_([this]() { run(); }) {}
    ~IconLoader() { stop(); }

    void stop() {
        {
            std::lock_guard<std::mutex> lock(m_);
            stop_ = true;
        }
        cv_.notify_all();
        if (worker_.joinable()) worker_.join();
    }

    // Queues an icon once (LIFO so newly scrolled-to visible rows decode first).
    void request(const std::string& path) {
        std::lock_guard<std::mutex> lock(m_);
        if (!requested_.insert(path).second) return;
        jobs_.push_front(path);
        cv_.notify_one();
    }

    // Moves the finished icons into `cache` (by path). Returns true if any new icon arrived.
    bool collect(std::unordered_map<std::string, Icon>& cache) {
        std::lock_guard<std::mutex> lock(m_);
        bool any = !done_.empty();
        for (auto& d : done_) cache[d.first] = std::move(d.second);
        done_.clear();
        return any;
    }

    // Forgets queued and requested icons (a rescan: an icon file may have been replaced).
    void clear() {
        std::lock_guard<std::mutex> lock(m_);
        jobs_.clear();
        requested_.clear();
        done_.clear();
    }

private:
    void run() {
        for (;;) {
            std::string path;
            {
                std::unique_lock<std::mutex> lock(m_);
                cv_.wait(lock, [this]() { return stop_ || !jobs_.empty(); });
                if (stop_) return;
                path = std::move(jobs_.front());
                jobs_.pop_front();
            }
            Icon icon;
            ImageRGBA raw = loadGameIconRaw(path);
            if (raw.valid()) {
                icon.large = resizeImageSquareFit(raw, 112);
                icon.small = resizeImageSquareFit(icon.large, 56);
            }
            std::lock_guard<std::mutex> lock(m_);
            if (requested_.count(path)) done_.emplace_back(path, std::move(icon));
        }
    }

    std::mutex m_;
    std::condition_variable cv_;
    std::deque<std::string> jobs_;
    std::set<std::string> requested_;
    std::vector<std::pair<std::string, Icon>> done_;
    bool stop_ = false;
    std::thread worker_;  // last: started after the members it uses
};

// Persistent disk cache of resized 56x56 + 112x112 game icons (<launcherDir>/icons.cache).
// Avoids re-reading .exe resources / PNGs / JPEGs on every launcher start; cleared on X rescan.
static constexpr char kIconCacheMagic[8] = {'S', 'W', '2', 'I', 'C', 'N', '0', '1'};
static constexpr uint32_t kIconCacheMaxEntries = 256;

bool loadIconDiskCache(const std::string& launcherDir, std::unordered_map<std::string, IconLoader::Icon>& cache) {
    const std::string path = launcherDir + "/icons.cache";
    FILE* f = fopen(path.c_str(), "rb");
    if (!f) return false;
    char magic[8] = {};
    uint32_t count = 0;
    if (fread(magic, 1, 8, f) != 8 || memcmp(magic, kIconCacheMagic, 8) != 0 ||
        fread(&count, sizeof(count), 1, f) != 1 || count > kIconCacheMaxEntries) {
        fclose(f);
        return false;
    }
    size_t loaded = 0;
    for (uint32_t i = 0; i < count; i++) {
        uint32_t pathLen = 0;
        uint16_t dims[4] = {};  // smallW, smallH, largeW, largeH
        if (fread(&pathLen, sizeof(pathLen), 1, f) != 1 || pathLen == 0 || pathLen > 1024) break;
        std::string iconPath(pathLen, '\0');
        if (fread(&iconPath[0], 1, pathLen, f) != pathLen) break;
        if (fread(dims, sizeof(uint16_t), 4, f) != 4) break;
        if (dims[0] == 0 || dims[1] == 0 || dims[2] == 0 || dims[3] == 0 ||
            dims[0] > 256 || dims[1] > 256 || dims[2] > 256 || dims[3] > 256) break;
        IconLoader::Icon ic;
        ic.small.w = dims[0];
        ic.small.h = dims[1];
        ic.small.pixels.resize(static_cast<size_t>(dims[0]) * dims[1] * 4);
        ic.large.w = dims[2];
        ic.large.h = dims[3];
        ic.large.pixels.resize(static_cast<size_t>(dims[2]) * dims[3] * 4);
        if (fread(ic.small.pixels.data(), 1, ic.small.pixels.size(), f) != ic.small.pixels.size()) break;
        if (fread(ic.large.pixels.data(), 1, ic.large.pixels.size(), f) != ic.large.pixels.size()) break;
        cache[std::move(iconPath)] = std::move(ic);
        loaded++;
    }
    fclose(f);
    if (loaded > 0) {
        logMsg("[icons] loaded %zu cached icon(s) from icons.cache", loaded);
        return true;
    }
    return false;
}

void saveIconDiskCache(const std::string& launcherDir, const std::unordered_map<std::string, IconLoader::Icon>& cache) {
    uint32_t count = 0;
    for (const auto& kv : cache) {
        if (kv.second.small.valid() && kv.second.large.valid() && kv.first.size() <= 1024) {
            if (++count >= kIconCacheMaxEntries) break;
        }
    }
    if (count == 0) return;
    const std::string finalPath = launcherDir + "/icons.cache";
    const std::string tmpPath = finalPath + ".tmp";
    FILE* f = fopen(tmpPath.c_str(), "wb");
    if (!f) return;
    bool ok = (fwrite(kIconCacheMagic, 1, 8, f) == 8 && fwrite(&count, sizeof(count), 1, f) == 1);
    uint32_t written = 0;
    for (const auto& kv : cache) {
        if (!ok || written >= count) break;
        if (!kv.second.small.valid() || !kv.second.large.valid() || kv.first.size() > 1024) continue;
        uint32_t pathLen = static_cast<uint32_t>(kv.first.size());
        uint16_t dims[4] = {
            static_cast<uint16_t>(kv.second.small.w),
            static_cast<uint16_t>(kv.second.small.h),
            static_cast<uint16_t>(kv.second.large.w),
            static_cast<uint16_t>(kv.second.large.h),
        };
        const size_t smallBytes = static_cast<size_t>(dims[0]) * dims[1] * 4;
        const size_t largeBytes = static_cast<size_t>(dims[2]) * dims[3] * 4;
        ok = (fwrite(&pathLen, sizeof(pathLen), 1, f) == 1 &&
              fwrite(kv.first.data(), 1, pathLen, f) == pathLen &&
              fwrite(dims, sizeof(uint16_t), 4, f) == 4 &&
              fwrite(kv.second.small.pixels.data(), 1, smallBytes, f) == smallBytes &&
              fwrite(kv.second.large.pixels.data(), 1, largeBytes, f) == largeBytes);
        written++;
    }
    if (ok) {
        if (fflush(f) != 0) ok = false;
        else fsync(fileno(f));
    }
    fclose(f);
    if (ok) {
        remove(finalPath.c_str());
        if (rename(tmpPath.c_str(), finalPath.c_str()) == 0) {
            logMsg("[icons] saved %u cached icon(s) to icons.cache", written);
            return;
        }
    }
    remove(tmpPath.c_str());
}

} // namespace

// ============================================================================
// Updates from GitHub. At every start a background thread asks GitHub for the latest release of the
// project (api.github.com, fixed repository); the launcher never waits for it. A newer release is offered
// in a dialog and nothing is downloaded without A. An update:
//  1. downloads the release zip to <launcher>/update/, only over HTTPS and only from github.com,
//     api.github.com or *.githubusercontent.com (each redirect is checked before it is followed);
//  2. checks the download's size and SHA-256 against what the GitHub API reported;
//  3. unpacks the launcher and engines/ to update/staging/, where every file must pass its CRC check;
//  4. only then replaces the launcher and engine files (games, saves, settings and logs are never touched),
//     removes update/ and restarts the launcher.
// curl uses the console's SSL service, so certificates are checked against the Switch's own trusted roots.
// ============================================================================
// The version the update check compares with. A test build pretends to be older so the latest release is
// offered: make EXTRA_CXXFLAGS='-DSW2_UPDATE_TEST_VERSION=\"0.3.10\"'
#ifdef SW2_UPDATE_TEST_VERSION
#define SW2_UPDATE_SELF_VERSION SW2_UPDATE_TEST_VERSION
#else
#define SW2_UPDATE_SELF_VERSION SW2RPGMGL_VERSION
#endif

class Updater {
public:
    enum State { Idle, Checking, UpToDate, CheckFailed, Available, Downloading, Verifying, Unpacking, Installing,
                 Done, Failed, Cancelled };

    explicit Updater(std::string launcherDir) : dir_(std::move(launcherDir)) {}

    // Put back any "<nro>.old" left behind if power failed in the middle of replacing an engine or the launcher.
    static void recoverOldFiles(const std::string& launcherDir) {
        auto checkDir = [](const std::string& d) {
            for (const std::string& name : listDirNames(d)) {
                if (name.size() <= 4 || name.compare(name.size() - 4, 4, ".old") != 0) continue;
                const std::string oldPath = d + "/" + name;
                const std::string target = d + "/" + name.substr(0, name.size() - 4);
                if (!isRegularFile(oldPath)) continue;
                if (!isRegularFile(target)) {
                    if (rename(oldPath.c_str(), target.c_str()) == 0) {
                        logMsg("[update] restored %s from .old (interrupted update)", target.c_str());
                    }
                } else {
                    remove(oldPath.c_str());
                }
            }
        };
        checkDir(launcherDir);
        checkDir(launcherDir + "/engines");
    }

    void startCheck() { check_ = std::thread([this]() { runCheck(); }); }
    // "Check for updates" in the launcher menu: a new check once the last one has finished
    bool recheck() {
        const int s = state_;
        if (s != UpToDate && s != CheckFailed) return false;
        if (check_.joinable()) check_.join();
        startCheck();
        return true;
    }

    // A on the dialog: download and install (also after a failed or cancelled try)
    void startUpdate() {
        const int s = state_;
        if (s != Available && s != Failed && s != Cancelled) return;
        if (work_.joinable()) work_.join();
        cancel_ = false;
        done_ = 0;
        unpackDone_ = 0;
        unpackTotal_ = 0;
        installStarted_ = false;
        state_ = Downloading;
        work_ = std::thread([this]() { runUpdate(); });
    }
    void cancel() { cancel_ = true; }  // only the download can be cancelled
    void acknowledge() {               // after a failed or cancelled try: offered again
        const int s = state_;
        if (s == Failed || s == Cancelled) state_ = Available;
    }
    void stop() {
        stop_ = true;
        cancel_ = true;
        if (check_.joinable()) check_.join();
        if (work_.joinable()) work_.join();  // an install in progress finishes first (renames only)
        if (curlReady_) curl_global_cleanup();
        if (netReady_) socketExit();
    }

    int state() const { return state_; }
    uint64_t downloaded() const { return done_; }
    uint64_t size() const { return size_; }
    int unpackDone() const { return unpackDone_; }
    int unpackTotal() const { return unpackTotal_; }
    bool installStarted() const { return installStarted_; }
    std::string tag() { std::lock_guard<std::mutex> l(mu_); return tag_; }
    std::string error() { std::lock_guard<std::mutex> l(mu_); return err_; }
    std::vector<std::string> notes() { std::lock_guard<std::mutex> l(mu_); return notes_; }

private:
    static constexpr const char* kApi = "https://api.github.com/repos/TEXI0N/SW2RPGMGL/releases/latest";

    struct Sink {
        Updater* self;
        FILE* file;
        std::string* text;
        bool counts;  // the release download: progress shown
    };

    static size_t onData(char* p, size_t size, size_t n, void* user) {
        Sink* s = static_cast<Sink*>(user);
        const size_t len = size * n;
        if (s->file) return fwrite(p, 1, len, s->file);
        if (s->text->size() + len > 2 * 1024 * 1024) return 0;  // a release description is far smaller
        s->text->append(p, len);
        return len;
    }
    static int onProgress(void* user, curl_off_t, curl_off_t now, curl_off_t, curl_off_t) {
        Sink* s = static_cast<Sink*>(user);
        if (s->counts && now > 0) s->self->done_ = static_cast<uint64_t>(now);
        return (s->self->cancel_ || s->self->stop_) ? 1 : 0;
    }

    // https only, no user / port, and only GitHub's own hosts
    static bool allowedUrl(const std::string& url, std::string* host) {
        const std::string scheme = "https://";
        if (url.compare(0, scheme.size(), scheme) != 0) return false;
        const size_t end = url.find_first_of("/?#", scheme.size());
        std::string h = url.substr(scheme.size(), end == std::string::npos ? std::string::npos : end - scheme.size());
        for (char& c : h) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (host) *host = h;
        if (h.empty() || h.find_first_of("@:") != std::string::npos) return false;
        const std::string gh = ".githubusercontent.com";
        return h == "github.com" || h == "api.github.com" ||
               (h.size() > gh.size() && h.compare(h.size() - gh.size(), gh.size(), gh) == 0);
    }

    // GET with redirects followed one by one, each checked with allowedUrl
    // filePath: the body goes to that file (opened anew for each hop), else to text
    bool transfer(const std::string& url, const std::string* filePath, std::string* text, bool counts, std::string* err) {
        std::string cur = url;
        for (int hop = 0; hop < 8; hop++) {
            std::string host;
            if (!allowedUrl(cur, &host)) {
                *err = "refused address (" + (host.empty() ? cur.substr(0, 60) : host) + ")";
                return false;
            }
            FILE* file = nullptr;
            if (filePath && !(file = fopen(filePath->c_str(), "wb"))) {
                *err = "cannot create " + *filePath;
                return false;
            }
            if (text) text->clear();
            done_ = 0;
            Sink sink {this, file, text, counts};
            char errBuf[CURL_ERROR_SIZE] = {0};
            CURL* c = curl_easy_init();
            if (!c) {
                if (file) fclose(file);
                *err = "curl_easy_init failed";
                return false;
            }
            struct curl_slist* headers = nullptr;
            if (host == "api.github.com") headers = curl_slist_append(headers, "Accept: application/vnd.github+json");
            curl_easy_setopt(c, CURLOPT_URL, cur.c_str());
            curl_easy_setopt(c, CURLOPT_PROTOCOLS, static_cast<long>(CURLPROTO_HTTPS));
            curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 0L);
            curl_easy_setopt(c, CURLOPT_USERAGENT, "SW2RPGMGL/" SW2RPGMGL_VERSION);
            if (headers) curl_easy_setopt(c, CURLOPT_HTTPHEADER, headers);
            curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 15L);
            curl_easy_setopt(c, CURLOPT_LOW_SPEED_LIMIT, 512L);  // stalled for 30 s: give up
            curl_easy_setopt(c, CURLOPT_LOW_SPEED_TIME, 30L);
            curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, &Updater::onData);
            curl_easy_setopt(c, CURLOPT_WRITEDATA, &sink);
            curl_easy_setopt(c, CURLOPT_NOPROGRESS, 0L);
            curl_easy_setopt(c, CURLOPT_XFERINFOFUNCTION, &Updater::onProgress);
            curl_easy_setopt(c, CURLOPT_XFERINFODATA, &sink);
            curl_easy_setopt(c, CURLOPT_ERRORBUFFER, errBuf);
            const CURLcode res = curl_easy_perform(c);
            long http = 0;
            curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &http);
            char* redirect = nullptr;
            curl_easy_getinfo(c, CURLINFO_REDIRECT_URL, &redirect);
            const std::string next = redirect ? redirect : "";
            curl_slist_free_all(headers);
            curl_easy_cleanup(c);
            const bool writeOk = !file || fclose(file) == 0;
            if (res == CURLE_OK && !writeOk) {
                *err = "cannot write the download (SD card full?)";
                return false;
            }
            if (res != CURLE_OK) {
                *err = (cancel_ || stop_) ? "cancelled"
                                          : std::string("network error: ") + (errBuf[0] ? errBuf : curl_easy_strerror(res));
                return false;
            }
            if (http >= 300 && http < 400 && !next.empty()) {
                logMsg("[update] redirect -> %s", next.substr(0, next.find('?')).c_str());
                cur = next;
                continue;
            }
            if (http != 200) {
                *err = "server answered HTTP " + std::to_string(http);
                return false;
            }
            return true;
        }
        *err = "too many redirects";
        return false;
    }

    // The string or number value of "key" at or after `from`, unescaped (GitHub's JSON, flat lookups only)
    static std::string jsonValue(const std::string& j, const char* key, size_t from, size_t* at = nullptr) {
        const std::string pat = std::string("\"") + key + "\":";
        const size_t k = j.find(pat, from);
        if (k == std::string::npos) return "";
        size_t i = k + pat.size();
        while (i < j.size() && (j[i] == ' ' || j[i] == '\n' || j[i] == '\r' || j[i] == '\t')) i++;
        if (at) *at = k;
        std::string v;
        if (i < j.size() && j[i] == '"') {
            for (i++; i < j.size() && j[i] != '"'; i++) {
                if (j[i] != '\\' || i + 1 >= j.size()) {
                    v += j[i];
                    continue;
                }
                const char e = j[++i];
                if (e == 'n') v += '\n';
                else if (e == 't') v += ' ';
                else if (e == 'r') {}
                else if (e == 'u' && i + 4 < j.size()) {  // \uXXXX: ASCII only, other characters become '?'
                    const unsigned long cp = std::strtoul(j.substr(i + 1, 4).c_str(), nullptr, 16);
                    v += (cp >= 0x20 && cp < 0x7f) ? static_cast<char>(cp) : '?';
                    i += 4;
                } else v += e;
            }
        } else {
            while (i < j.size() && j[i] != ',' && j[i] != '}' && j[i] != '\n') v += j[i++];
        }
        return v;
    }

    // -1 / 0 / 1 for "v0.3.13" against "0.3.12" (numbers compared part by part)
    static int compareVersions(const std::string& a, const std::string& b) {
        auto parts = [](const std::string& s) {
            std::vector<long> v;
            long cur = -1;
            for (char c : s) {
                if (c >= '0' && c <= '9') cur = (cur < 0 ? 0 : cur) * 10 + (c - '0');
                else if (cur >= 0) { v.push_back(cur); cur = -1; }
            }
            if (cur >= 0) v.push_back(cur);
            return v;
        };
        const std::vector<long> x = parts(a), y = parts(b);
        for (size_t i = 0; i < std::max(x.size(), y.size()); i++) {
            const long p = i < x.size() ? x[i] : 0, q = i < y.size() ? y[i] : 0;
            if (p != q) return p < q ? -1 : 1;
        }
        return 0;
    }

    // The release notes as short lines for the dialog: section titles and bullets, without the install text
    static std::vector<std::string> noteLines(const std::string& body) {
        std::vector<std::string> out;
        std::istringstream in(body);
        std::string line;
        bool skip = false;
        while (std::getline(in, line) && out.size() < 14) {
            if (line.rfind("## ", 0) == 0) {
                const std::string title = line.substr(3);
                skip = title.find("nstall") != std::string::npos;
                if (!skip) out.push_back(title);
                continue;
            }
            if (skip || line.rfind("- ", 0) != 0) continue;
            std::string t;
            for (size_t i = 2; i < line.size(); i++) {
                if (line[i] == '*' || line[i] == '`') continue;
                t += line[i];
            }
            out.push_back("\xE2\x80\xA2  " + t);
        }
        return out;
    }

    static void mkdirs(const std::string& path) {
        for (size_t i = 0; (i = path.find('/', i + 1)) != std::string::npos;) mkdir(path.substr(0, i).c_str(), 0777);
        mkdir(path.c_str(), 0777);
    }
    static void removeTree(const std::string& path) {
        if (DIR* d = opendir(path.c_str())) {
            while (struct dirent* e = readdir(d)) {
                const std::string name = e->d_name;
                if (name == "." || name == "..") continue;
                const std::string p = path + "/" + name;
                struct stat st {};
                if (stat(p.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) removeTree(p);
                else remove(p.c_str());
            }
            closedir(d);
            rmdir(path.c_str());
        }
    }
    // a path inside the zip that stays inside the launcher folder
    static bool safeRelPath(const std::string& rel) {
        return !rel.empty() && rel[0] != '/' && rel.find("..") == std::string::npos &&
               rel.find_first_of("\\:") == std::string::npos;
    }

    bool sha256File(const std::string& path, std::string* hex) {
        FILE* f = fopen(path.c_str(), "rb");
        if (!f) return false;
        Sha256Context ctx;
        sha256ContextCreate(&ctx);
        std::vector<uint8_t> buf(1 << 20);
        size_t n;
        while ((n = fread(buf.data(), 1, buf.size(), f)) > 0) sha256ContextUpdate(&ctx, buf.data(), n);
        fclose(f);
        uint8_t out[SHA256_HASH_SIZE];
        sha256ContextGetHash(&ctx, out);
        static const char* digits = "0123456789abcdef";
        hex->clear();
        for (uint8_t b : out) {
            *hex += digits[b >> 4];
            *hex += digits[b & 15];
        }
        return true;
    }

    void fail(const std::string& msg) {
        {
            std::lock_guard<std::mutex> l(mu_);
            err_ = msg;
        }
        logMsg("[update] failed: %s", msg.c_str());
        removeTree(dir_ + "/update");
        state_ = Failed;
    }

    void runCheck() {
        removeTree(dir_ + "/update");  // the remains of an interrupted update
        state_ = Checking;
        const double t0 = nowMs();
        if (!netReady_) {  // once: a check from the menu runs again on the same set-up
            const Result rc = socketInitializeDefault();
            if (R_FAILED(rc)) {
                logMsg("[update] no network: socketInitializeDefault -> 0x%x", rc);
                state_ = CheckFailed;
                return;
            }
            netReady_ = true;
        }
        if (!curlReady_) {
            if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) {
                logMsg("[update] curl_global_init failed");
                state_ = CheckFailed;
                return;
            }
            curlReady_ = true;
        }
        std::string body, err;
        if (!transfer(kApi, nullptr, &body, false, &err)) {
            logMsg("[update] check failed after %.0f ms: %s", nowMs() - t0, err.c_str());
            state_ = CheckFailed;
            return;
        }
        const std::string tag = jsonValue(body, "tag_name", 0);
        const int cmp = compareVersions(tag, SW2_UPDATE_SELF_VERSION);
        logMsg("[update] latest release %s, this launcher %s%s (%.0f ms)", tag.c_str(), SW2_UPDATE_SELF_VERSION,
#ifdef SW2_UPDATE_TEST_VERSION
               " (update test build)",
#else
               "",
#endif
               nowMs() - t0);
        if (tag.empty() || cmp <= 0) {
            state_ = UpToDate;
            return;
        }
        // the release zip: SW2RPGMGL-<tag>-switch2.zip, with its size and SHA-256
        const std::string want = "SW2RPGMGL-" + tag + "-switch2.zip";
        size_t from = body.find("\"assets\"");
        while (from != std::string::npos) {
            size_t nameAt = 0, urlAt = 0;
            const std::string name = jsonValue(body, "name", from, &nameAt);
            if (name.empty()) break;
            const std::string url = jsonValue(body, "browser_download_url", nameAt, &urlAt);
            if (url.empty()) break;
            from = urlAt + 1;
            if (name != want) continue;
            const uint64_t sz = std::strtoull(jsonValue(body, "size", nameAt).c_str(), nullptr, 10);
            std::string digest = jsonValue(body, "digest", nameAt);
            if (digest.rfind("sha256:", 0) != 0 || digest.size() != 7 + 64 || sz == 0 || !allowedUrl(url, nullptr)) {
                logMsg("[update] %s has no usable size / SHA-256 / address: not offered", want.c_str());
                state_ = CheckFailed;
                return;
            }
            {
                std::lock_guard<std::mutex> l(mu_);
                tag_ = tag;
                url_ = url;
                sha256_ = digest.substr(7);
                for (char& ch : sha256_) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
                notes_ = noteLines(jsonValue(body, "body", 0));
            }
            size_ = sz;
            logMsg("[update] %s available: %s, %llu bytes", tag.c_str(), want.c_str(), (unsigned long long)sz);
            state_ = Available;
            return;
        }
        logMsg("[update] %s has no file %s: not offered", tag.c_str(), want.c_str());
        state_ = CheckFailed;
    }

    void runUpdate() {
        std::string url, sha, tag;
        {
            std::lock_guard<std::mutex> l(mu_);
            url = url_;
            sha = sha256_;
            tag = tag_;
            err_.clear();
        }
        const std::string upd = dir_ + "/update";
        const std::string zip = upd + "/download.zip";
        const std::string staging = upd + "/staging";
        removeTree(upd);
        mkdirs(upd);
        logMsg("[update] installing %s", tag.c_str());

        // room for the zip and its unpacked files
        struct statvfs vs {};
        if (statvfs("sdmc:/", &vs) == 0) {
            const uint64_t freeBytes = static_cast<uint64_t>(vs.f_bavail) * vs.f_frsize;
            const uint64_t need = size_ * 4;
            if (freeBytes < need) {
                fail("not enough free space on the SD card (" + std::to_string(need >> 20) + " MB needed, " +
                     std::to_string(freeBytes >> 20) + " MB free)");
                return;
            }
        }

        // 1. download
        std::string err;
        const bool ok = transfer(url, &zip, nullptr, true, &err);
        if (!ok) {
            if (cancel_ || stop_) {
                logMsg("[update] download cancelled");
                removeTree(upd);
                state_ = Cancelled;
            } else {
                fail(err);
            }
            return;
        }

        // 2. size and SHA-256 from the GitHub API
        state_ = Verifying;
        struct stat st {};
        if (stat(zip.c_str(), &st) != 0 || static_cast<uint64_t>(st.st_size) != size_) {
            fail("the download is incomplete");
            return;
        }
        std::string hex;
        if (!sha256File(zip, &hex) || hex != sha) {
            fail("the download is damaged (SHA-256 does not match)");
            return;
        }

        // 3. unpack the launcher and engines/, every file CRC-checked
        state_ = Unpacking;
        const std::string prefix = "sd-ready/switch/SW2RPGMGL/";
        auto wanted = [&](const std::string& name, std::string* rel) {
            if (name.compare(0, prefix.size(), prefix) != 0) return false;
            *rel = name.substr(prefix.size());
            return !rel->empty() && rel->back() != '/' && safeRelPath(*rel) &&
                   (*rel == "SW2RPGMGL.nro" || rel->compare(0, 8, "engines/") == 0);
        };
        unzFile z = unzOpen64(zip.c_str());
        if (!z) {
            fail("the download is not a zip file");
            return;
        }
        char name[512];
        unz_file_info64 info {};
        std::string rel;
        int total = 0;
        for (int r = unzGoToFirstFile(z); r == UNZ_OK; r = unzGoToNextFile(z)) {
            if (unzGetCurrentFileInfo64(z, &info, name, sizeof(name), nullptr, 0, nullptr, 0) == UNZ_OK &&
                wanted(name, &rel)) {
                total++;
            }
        }
        unpackTotal_ = total;
        std::vector<std::string> files;
        std::vector<char> buf(256 * 1024);
        for (int r = unzGoToFirstFile(z); r == UNZ_OK; r = unzGoToNextFile(z)) {
            if (stop_) {
                unzClose(z);
                fail("stopped");
                return;
            }
            if (unzGetCurrentFileInfo64(z, &info, name, sizeof(name), nullptr, 0, nullptr, 0) != UNZ_OK) continue;
            if (!wanted(name, &rel)) continue;
            const std::string out = staging + "/" + rel;
            mkdirs(out.substr(0, out.rfind('/')));
            FILE* of = fopen(out.c_str(), "wb");
            if (!of || unzOpenCurrentFile(z) != UNZ_OK) {
                if (of) fclose(of);
                unzClose(z);
                fail("cannot unpack " + rel);
                return;
            }
            int n;
            bool writeOk = true;
            while ((n = unzReadCurrentFile(z, buf.data(), static_cast<unsigned>(buf.size()))) > 0) {
                if (fwrite(buf.data(), 1, static_cast<size_t>(n), of) != static_cast<size_t>(n)) writeOk = false;
            }
            if (fflush(of) != 0) writeOk = false;
            if (fileno(of) >= 0 && fsync(fileno(of)) != 0) writeOk = false;
            if (fclose(of) != 0) writeOk = false;
            const int closeRc = unzCloseCurrentFile(z);  // UNZ_CRCERROR: the file's CRC does not match
            if (n < 0 || !writeOk || closeRc != UNZ_OK) {
                unzClose(z);
                fail(closeRc == UNZ_CRCERROR ? rel + " is damaged (CRC does not match)" : "cannot unpack " + rel);
                return;
            }
            files.push_back(rel);
            unpackDone_ = static_cast<int>(files.size());
        }
        unzClose(z);
        if (std::find(files.begin(), files.end(), "SW2RPGMGL.nro") == files.end() || files.size() < 2) {
            fail("the download has no launcher or engines");
            return;
        }

        // 4. replace: engines first, the launcher last. Keep each previous file as "<file>.old" until the new
        //    file is renamed into place, so a power cut mid-swap never leaves a missing launcher or engine.
        state_ = Installing;
        installStarted_ = true;
        std::stable_partition(files.begin(), files.end(), [](const std::string& p) { return p != "SW2RPGMGL.nro"; });
        for (const std::string& p : files) {
            const std::string target = dir_ + "/" + p;
            const std::string old = target + ".old";
            mkdirs(target.substr(0, target.rfind('/')));
            remove(old.c_str());
            const bool hadTarget = isRegularFile(target);
            if (hadTarget && rename(target.c_str(), old.c_str()) != 0) {
                fail("cannot back up " + p + " (errno " + std::to_string(errno) + ")");
                return;
            }
            if (rename((staging + "/" + p).c_str(), target.c_str()) != 0) {
                const int errNo = errno;
                if (hadTarget) rename(old.c_str(), target.c_str());
                fail("cannot replace " + p + " (errno " + std::to_string(errNo) + ")");
                return;
            }
            if (hadTarget) remove(old.c_str());
            logMsg("[update] replaced %s", p.c_str());
        }
        removeTree(upd);
        logMsg("[update] %s installed (%zu files)", tag.c_str(), files.size());
        state_ = Done;
    }

    const std::string dir_;
    std::mutex mu_;
    std::string tag_, url_, sha256_, err_;
    std::vector<std::string> notes_;
    std::atomic<int> state_{Idle};
    std::atomic<uint64_t> size_{0}, done_{0};
    std::atomic<int> unpackDone_{0}, unpackTotal_{0};
    std::atomic<bool> installStarted_{false}, cancel_{false}, stop_{false};
    bool netReady_ = false, curlReady_ = false;
    std::thread check_, work_;  // last: started after the members they use
};

// ---- Packed games: <Game>.sw2zip (or <Game>.part1.sw2zip, .part2...) in games/, made by make-ftp-safe-pack.bat ----
// One big file moves over FTP far faster than thousands of small ones. The launcher unpacks it into games/<Game>/:
// first into games/<Game>.unpacking/, renamed to games/<Game>/ only when every part is unpacked, then the archives
// are deleted. An interrupted run leaves the archives, so the next start does it again.
// Free space on the SD card, from the file system itself (the same number the Switch's settings show); statvfs as
// a fallback. -1 when neither answers.
static int64_t sdFreeBytes() {
    if (FsFileSystem* fs = fsdevGetDeviceFileSystem("sdmc")) {
        s64 free = 0;
        if (R_SUCCEEDED(fsFsGetFreeSpace(fs, "/", &free)) && free >= 0) return free;
    }
    struct statvfs vs {};
    if (statvfs("sdmc:/", &vs) == 0) return static_cast<int64_t>(vs.f_bavail) * static_cast<int64_t>(vs.f_frsize);
    return -1;
}
// What unpacking a game takes on the card: every file and folder fills whole clusters (exFAT on a big card: 128 KB),
// so many small files need much more than their sizes add up to. Counted with a 128 KB cluster, plus a reserve the
// card always keeps: a completely full SD card can hang the console.
static constexpr uint64_t kUnpackReserve = 256ull << 20;
static uint64_t unpackNeed(uint64_t bytes, uint64_t entries) { return bytes + entries * (128ull << 10) + kUnpackReserve; }

class GameUnpacker {
public:
    enum State { Idle, Running, Done };
    using Pack = PackedGame;

    static std::vector<Pack> find(const std::string& launcherDir) { return findPackedGames(launcherDir); }

    // Left over from an interrupted run: games/<Game>.unpacking, and games/<Game>.sw2old (the saves of a game that was
    // played from its archive: see run())
    static void removeLeftovers(const std::string& launcherDir) {
        const std::string dir = launcherDir + "/games";
        for (const auto& e : listDirEntries(dir)) {
            if (e.isDir && e.name.size() > 7 && e.name.compare(e.name.size() - 7, 7, ".sw2old") == 0) {
                const std::string old = dir + "/" + e.name, game = old.substr(0, old.size() - 7);
                if (isDir(game)) {
                    logMsg("[unpack] removing %s", e.name.c_str());
                    removeTree(old);
                } else {
                    logMsg("[unpack] %s back in place", e.name.c_str());
                    rename(old.c_str(), game.c_str());
                }
                continue;
            }
            const std::string suffix = ".unpacking";
            if (e.isDir && e.name.size() > suffix.size() &&
                e.name.compare(e.name.size() - suffix.size(), suffix.size(), suffix) == 0) {
                logMsg("[unpack] removing the unfinished %s", e.name.c_str());
                removeTree(dir + "/" + e.name);
            }
        }
    }

    void start(const std::string& launcherDir, std::vector<Pack> packs) {
        if (state_ == Running) return;
        if (work_.joinable()) work_.join();
        packs_ = std::move(packs);
        cancel_ = false;
        gameIndex_ = 0;
        filesDone_ = filesTotal_ = 0;
        bytesDone_ = bytesTotal_ = 0;
        okCount_ = 0;
        {
            std::lock_guard<std::mutex> l(mu_);
            current_.clear();
            errors_.clear();
        }
        state_ = Running;
        work_ = std::thread([this, launcherDir]() { run(launcherDir); });
    }
    void cancel() { cancel_ = true; }
    void finish() {  // after Done was shown
        if (work_.joinable()) work_.join();
        state_ = Idle;
    }
    void stop() {
        cancel_ = true;
        if (work_.joinable()) work_.join();
    }

    int state() const { return state_; }
    int gameIndex() const { return gameIndex_; }
    int gameCount() const { return static_cast<int>(packs_.size()); }
    int okCount() const { return okCount_; }
    uint64_t filesDone() const { return filesDone_; }
    uint64_t filesTotal() const { return filesTotal_; }
    uint64_t bytesDone() const { return bytesDone_; }
    uint64_t bytesTotal() const { return bytesTotal_; }
    bool cancelled() const { return cancel_; }
    std::string current() { std::lock_guard<std::mutex> l(mu_); return current_; }
    std::vector<std::string> errors() { std::lock_guard<std::mutex> l(mu_); return errors_; }

private:
    static void mkdirs(const std::string& path) {
        for (size_t i = 0; (i = path.find('/', i + 1)) != std::string::npos;) mkdir(path.substr(0, i).c_str(), 0777);
        mkdir(path.c_str(), 0777);
    }
    static void removeTree(const std::string& path) {
        if (DIR* d = opendir(path.c_str())) {
            while (struct dirent* e = readdir(d)) {
                const std::string name = e->d_name;
                if (name == "." || name == "..") continue;
                const std::string p = path + "/" + name;
                struct stat st {};
                if (stat(p.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) removeTree(p);
                else remove(p.c_str());
            }
            closedir(d);
            rmdir(path.c_str());
        }
    }
    // "Game/www/img/a.png" -> "www/img/a.png": the archive's top folder is dropped (the game folder is named after
    // the archive). Empty, "." and ".." parts, absolute paths, ':' and '\' are refused.
    static bool relPathOf(const std::string& entry, std::string* rel) {
        const size_t slash = entry.find('/');
        if (slash == std::string::npos) return false;
        *rel = entry.substr(slash + 1);
        if (rel->empty() || (*rel)[0] == '/' || rel->find_first_of("\\:") != std::string::npos) return false;
        size_t start = 0;
        while (start <= rel->size()) {
            size_t end = rel->find('/', start);
            if (end == std::string::npos) end = rel->size();
            const std::string part = rel->substr(start, end - start);
            if (part == "." || part == ".." || (part.empty() && end != rel->size())) return false;
            start = end + 1;
        }
        return true;
    }
    static bool copyFile(const std::string& from, const std::string& to) {
        FILE* a = fopen(from.c_str(), "rb");
        if (!a) return false;
        remove(to.c_str());
        FILE* b = fopen(to.c_str(), "wb");
        bool ok = b != nullptr;
        std::vector<char> buf(256 * 1024);
        size_t n;
        while (ok && (n = fread(buf.data(), 1, buf.size(), a)) > 0) ok = fwrite(buf.data(), 1, n, b) == n;
        if (ferror(a)) ok = false;
        fclose(a);
        if (b && fclose(b) != 0) ok = false;
        return ok;
    }
    // The saves and changes of a game that was played from its archive, into the unpacked copy. Copied, not moved:
    // the originals stay until the unpacked game is in place.
    static bool copyOwnFiles(const std::string& from, const std::string& to, bool top = true) {
        for (const auto& e : listDirEntries(from)) {
            if (top && (e.name == sw2zip::kMarker || e.name == sw2zip::kDeleted)) continue;
            const std::string a = from + "/" + e.name, b = to + "/" + e.name;
            if (e.isDir) {
                mkdir(b.c_str(), 0777);
                if (!copyOwnFiles(a, b, false)) return false;
            } else if (!copyFile(a, b)) {
                return false;
            }
        }
        return true;
    }
    void addError(const std::string& e) {
        logMsg("[unpack] %s", e.c_str());
        std::lock_guard<std::mutex> l(mu_);
        errors_.push_back(e);
    }

    // Files are written by kWorkers threads at once: most of the time per file goes into creating it on the card,
    // not into its bytes, and these waits overlap. Every folder is made before the workers start; each worker reads
    // the archive through its own handles.
    static constexpr int kWorkers = 3;
    struct Entry {
        unz64_file_pos pos {};
        std::string rel;
    };

    // One archive part into tmp. False on an error, a cancel, or when the SD card gets close to full.
    bool unpackPart(const Pack& pack, const std::string& part, const std::string& tmp, std::atomic<uint64_t>& files,
                    std::atomic<uint64_t>& bytes) {
        const std::string partName = part.substr(part.rfind('/') + 1);
        std::vector<Entry> entries;
        {
            unzFile z = unzOpen64(part.c_str());
            if (!z) {
                addError(pack.name + ": " + partName + " is not a zip file");
                return false;
            }
            std::set<std::string> madeDirs;
            char name[1024];
            unz_file_info64 info {};
            for (int r = unzGoToFirstFile(z); r == UNZ_OK && !cancel_; r = unzGoToNextFile(z)) {
                if (unzGetCurrentFileInfo64(z, &info, name, sizeof(name), nullptr, 0, nullptr, 0) != UNZ_OK) {
                    addError(pack.name + ": cannot read the archive");
                    unzClose(z);
                    return false;
                }
                std::string rel;
                if (!relPathOf(name, &rel)) {
                    const std::string nm = name;
                    const size_t sl = nm.find('/');
                    if (sl != std::string::npos && sl + 1 < nm.size()) logMsg("[unpack] skipped unsafe path %s", name);
                    filesDone_ += 1;
                    continue;
                }
                const bool isFolder = rel.back() == '/';
                const std::string out = tmp + "/" + (isFolder ? rel.substr(0, rel.size() - 1) : rel);
                const std::string parent = isFolder ? out : out.substr(0, out.rfind('/'));
                if (madeDirs.insert(parent).second) mkdirs(parent);
                if (isFolder) {
                    filesDone_ += 1;
                    continue;
                }
                Entry e;
                unzGetFilePos64(z, &e.pos);
                e.rel = std::move(rel);
                entries.push_back(std::move(e));
            }
            unzClose(z);
        }
        if (cancel_) return false;

        std::atomic<size_t> next{0};
        std::atomic<bool> failed{false};
        std::atomic<uint64_t> sinceCheck{0};
        std::mutex checkMu;
        auto worker = [&]() {
            unzFile z = unzOpen64(part.c_str());
            FsFile zin {};
            bool zinOpen = false;
            {
                char zpath[FS_MAX_PATH];
                FsFileSystem* zfs = nullptr;
                if (fsdevTranslatePath(part.c_str(), &zfs, zpath) != -1 && zfs &&
                    R_SUCCEEDED(fsFsOpenFile(zfs, zpath, FsOpenMode_Read, &zin))) {
                    zinOpen = true;
                }
            }
            if (!z) {
                if (zinOpen) fsFileClose(&zin);
                if (!failed.exchange(true)) addError(pack.name + ": " + partName + " is not a zip file");
                return;
            }
            std::vector<char> buf(1 << 20);
            unz_file_info64 info {};
            for (;;) {
                const size_t idx = next.fetch_add(1);
                if (idx >= entries.size() || failed || cancel_) break;
                Entry& e = entries[idx];
                if (unzGoToFilePos64(z, &e.pos) != UNZ_OK ||
                    unzGetCurrentFileInfo64(z, &info, nullptr, 0, nullptr, 0, nullptr, 0) != UNZ_OK) {
                    if (!failed.exchange(true)) addError(pack.name + ": cannot read the archive");
                    break;
                }
                const std::string& rel = e.rel;
                const std::string out = tmp + "/" + rel;
                // the file is created at its final size and written natively (no growing it write by write);
                // stored entries are copied straight from the archive in big blocks, CRC checked here
                if (unzOpenCurrentFile(z) != UNZ_OK) {
                    if (!failed.exchange(true)) addError(pack.name + ": cannot read " + rel);
                    break;
                }
                char opath[FS_MAX_PATH];
                FsFileSystem* ofs = nullptr;
                FsFile of {};
                const s64 fileSize = static_cast<s64>(info.uncompressed_size);
                bool created = fsdevTranslatePath(out.c_str(), &ofs, opath) != -1 && ofs &&
                               R_SUCCEEDED(fsFsCreateFile(ofs, opath, fileSize, 0)) &&
                               R_SUCCEEDED(fsFsOpenFile(ofs, opath, FsOpenMode_Write, &of));
                if (!created) {
                    unzCloseCurrentFile(z);
                    if (!failed.exchange(true)) addError(pack.name + ": cannot write " + rel + " (SD card full?)");
                    break;
                }
                bool writeOk = true, readOk = true, crcOk = true;
                s64 pos = 0;
                if (info.compression_method == 0 && zinOpen && info.compressed_size == info.uncompressed_size) {
                    const s64 base = static_cast<s64>(unzGetCurrentFileZStreamPos64(z));
                    uLong crc = crc32(0L, Z_NULL, 0);
                    while (pos < fileSize && writeOk && readOk) {
                        const u64 want = static_cast<u64>(std::min<s64>(fileSize - pos, static_cast<s64>(buf.size())));
                        u64 got = 0;
                        readOk = R_SUCCEEDED(fsFileRead(&zin, base + pos, buf.data(), want, FsReadOption_None, &got)) &&
                                 got == want;
                        if (!readOk) break;
                        crc = crc32(crc, reinterpret_cast<const Bytef*>(buf.data()), static_cast<uInt>(got));
                        writeOk = R_SUCCEEDED(fsFileWrite(&of, pos, buf.data(), got, FsWriteOption_None));
                        pos += static_cast<s64>(got);
                        bytes += got;
                        bytesDone_ += got;
                    }
                    crcOk = crc == info.crc;
                    unzCloseCurrentFile(z);  // nothing read through minizip: no CRC check there
                } else {  // compressed (not from make-ftp-safe-pack): minizip inflates
                    int n;
                    while (writeOk && (n = unzReadCurrentFile(z, buf.data(), static_cast<unsigned>(buf.size()))) > 0) {
                        if (R_FAILED(fsFileWrite(&of, pos, buf.data(), static_cast<u64>(n), FsWriteOption_None))) writeOk = false;
                        pos += n;
                        bytes += static_cast<uint64_t>(n);
                        bytesDone_ += static_cast<uint64_t>(n);
                    }
                    if (writeOk && n < 0) readOk = false;
                    const int closeRc = unzCloseCurrentFile(z);
                    crcOk = !writeOk || closeRc != UNZ_CRCERROR;
                }
                fsFileClose(&of);
                if (!readOk || !writeOk || !crcOk || pos != fileSize) {
                    if (!failed.exchange(true)) {
                        addError(pack.name + ": " + rel + (!crcOk || !readOk ? " is damaged (copy the archive again)"
                                                                              : " could not be unpacked (SD card full?)"));
                    }
                    break;
                }
                files += 1;
                filesDone_ += 1;
                // Stop well before the card is full: every 64 MB, one worker asks for the free space
                if (sinceCheck.fetch_add(static_cast<uint64_t>(fileSize) + (128ull << 10)) >= (64ull << 20) &&
                    checkMu.try_lock()) {
                    sinceCheck = 0;
                    const int64_t freeNow = sdFreeBytes();
                    checkMu.unlock();
                    if (freeNow >= 0 && static_cast<uint64_t>(freeNow) < kUnpackReserve) {
                        if (!failed.exchange(true)) {
                            addError(pack.name + ": the SD card is almost full (" + std::to_string(freeNow >> 20) +
                                     " MB free), stopped; make room and unpack it again");
                        }
                        break;
                    }
                }
            }
            unzClose(z);
            if (zinOpen) fsFileClose(&zin);
        };
        const int n = static_cast<int>(std::min<size_t>(kWorkers, std::max<size_t>(1, entries.size())));
        std::vector<std::thread> pool;
        for (int t = 1; t < n; t++) pool.emplace_back(worker);
        worker();
        for (auto& t : pool) t.join();
        return !failed && !cancel_;
    }

    void run(const std::string& launcherDir) {
        const std::string gamesDir = launcherDir + "/games";
        // totals first (central directories only: quick), so one bar covers every game
        std::vector<uint64_t> gameBytes(packs_.size(), 0), gameEntries(packs_.size(), 0);
        for (size_t i = 0; i < packs_.size(); i++) {
            for (const std::string& part : packs_[i].parts) {
                unzFile z = unzOpen64(part.c_str());
                if (!z) continue;
                unz_file_info64 info {};
                for (int r = unzGoToFirstFile(z); r == UNZ_OK; r = unzGoToNextFile(z)) {
                    if (unzGetCurrentFileInfo64(z, &info, nullptr, 0, nullptr, 0, nullptr, 0) != UNZ_OK) continue;
                    gameBytes[i] += info.uncompressed_size;
                    gameEntries[i] += 1;
                    filesTotal_ += 1;
                }
                unzClose(z);
            }
            bytesTotal_ += gameBytes[i];
        }

        for (size_t i = 0; i < packs_.size() && !cancel_; i++) {
            const Pack& pack = packs_[i];
            gameIndex_ = static_cast<int>(i);
            {
                std::lock_guard<std::mutex> l(mu_);
                current_ = pack.name;
            }
            const std::string target = gamesDir + "/" + pack.name;
            const std::string tmp = target + ".unpacking";
            const bool played = isRegularFile(target + "/" + sw2zip::kMarker);  // only its saves and changes are in there
            if (isDir(target) && !played) {
                addError(pack.name + ": a folder with this name already exists (delete it first)");
                continue;
            }
            const int64_t freeNow = sdFreeBytes();
            const uint64_t need = unpackNeed(gameBytes[i], gameEntries[i]);
            if (freeNow >= 0 && static_cast<uint64_t>(freeNow) < need) {
                addError(pack.name + ": not enough free space (" + std::to_string(need >> 20) + " MB needed, " +
                         std::to_string(freeNow >> 20) + " MB free)");
                continue;
            }
            removeTree(tmp);
            mkdirs(tmp);
            const uint64_t t0 = armGetSystemTick();
            std::atomic<uint64_t> files{0}, bytes{0};
            bool ok = true;
            for (size_t p = 0; p < pack.parts.size() && ok && !cancel_; p++) {
                ok = unpackPart(pack, pack.parts[p], tmp, files, bytes);
            }
            const double secs = static_cast<double>(armTicksToNs(armGetSystemTick() - t0)) / 1e9;
            if (cancel_ || !ok) {
                removeTree(tmp);
                logMsg("[unpack] %s: %s after %.1f s; archives kept", pack.name.c_str(), cancel_ ? "cancelled" : "failed", secs);
                continue;
            }
            const std::string old = target + ".sw2old";
            if (played) {
                std::istringstream gone(readTextFile(target + "/" + sw2zip::kDeleted, 16 * 1024 * 1024));
                for (std::string rel; std::getline(gone, rel);) {
                    const std::string p = tmp + "/" + rel;
                    if (!rel.empty() && remove(p.c_str()) != 0) rmdir(p.c_str());
                }
                if (!copyOwnFiles(target, tmp) || rename(target.c_str(), old.c_str()) != 0) {
                    addError(pack.name + ": its saves could not be copied (SD card full?); nothing was changed");
                    removeTree(tmp);
                    continue;
                }
            }
            if (rename(tmp.c_str(), target.c_str()) != 0) {
                if (played) rename(old.c_str(), target.c_str());
                addError(pack.name + ": cannot rename the unpacked folder (errno " + std::to_string(errno) + ")");
                removeTree(tmp);
                continue;
            }
            for (const std::string& part : pack.parts) {
                if (remove(part.c_str()) != 0) addError(part.substr(part.rfind('/') + 1) + " could not be deleted: delete it yourself");
            }
            if (played) removeTree(old);
            okCount_ += 1;
            logMsg("[unpack] %s: %llu files, %.0f MB in %.1f s (%.0f files/s, %.1f MB/s, %d at once)", pack.name.c_str(),
                   (unsigned long long)files.load(), static_cast<double>(bytes.load()) / 1048576.0, secs,
                   secs > 0 ? static_cast<double>(files.load()) / secs : 0.0,
                   secs > 0 ? static_cast<double>(bytes.load()) / 1048576.0 / secs : 0.0, kWorkers);
        }
        {
            std::lock_guard<std::mutex> l(mu_);
            current_.clear();
        }
        state_ = Done;
    }

    std::vector<Pack> packs_;
    std::thread work_;
    std::mutex mu_;
    std::string current_;
    std::vector<std::string> errors_;
    std::atomic<int> state_{Idle};
    std::atomic<bool> cancel_{false};
    std::atomic<int> gameIndex_{0};
    std::atomic<int> okCount_{0};
    std::atomic<uint64_t> filesDone_{0}, filesTotal_{0}, bytesDone_{0}, bytesTotal_{0};
};

// Deleting a game from the menu (X): its folder in games/ (with everything in it, its saves too) or, for a packed
// game, its archive files. On its own thread: a big game has thousands of files. Only paths inside games/ are
// accepted.
class GameDeleter {
public:
    enum State { Idle, Running, Done };
    // keep: what stays of the folders among the paths (archives always go)
    bool start(const std::string& launcherDir, const std::vector<std::string>& paths, const std::string& title,
               gamedelete::Keep keep) {
        if (state_ == Running) return false;
        if (work_.joinable()) work_.join();
        const std::string games = launcherDir + "/games/";
        for (const std::string& p : paths) {
            // inside games/, and no ".." part (names that only start with "." or ".." are fine)
            bool inside = p.size() > games.size() && p.compare(0, games.size(), games) == 0;
            for (size_t a = games.size(); inside && a < p.size();) {
                size_t b = p.find('/', a);
                if (b == std::string::npos) b = p.size();
                const std::string part = p.substr(a, b - a);
                if (part.empty() || part == "." || part == "..") inside = false;
                a = b + 1;
            }
            if (!inside) {
                logMsg("[delete] refused: %s is not inside %s", p.c_str(), games.c_str());
                return false;
            }
        }
        paths_ = paths;
        title_ = title;
        count_.files = 0;
        count_.failed = 0;
        kept_ = false;
        askedToKeep_ = keep != gamedelete::Keep::Nothing;
        state_ = Running;
        work_ = std::thread([this, keep, games]() {
            const uint64_t t0 = armGetSystemTick();
            for (const std::string& p : paths_) {
                struct stat st {};
                if (stat(p.c_str(), &st) != 0) continue;
                if (!S_ISDIR(st.st_mode)) {
                    if (remove(p.c_str()) == 0) count_.files += 1;
                    else count_.failed += 1;
                } else if (!gamedelete::removeTree(p, keep, count_) && keep != gamedelete::Keep::Nothing) {
                    kept_ = true;
                    // the marker of a folder with saves only: a .sw2zip of this name copied later uses them
                    if (p.find('/', games.size()) == std::string::npos) {
                        if (FILE* f = fopen((p + "/" + sw2zip::kMarker).c_str(), "ab")) fclose(f);
                    }
                }
            }
            for (const std::string& p : paths_) {
                struct stat st {};
                if (stat(p.c_str(), &st) == 0 && !(kept_ && S_ISDIR(st.st_mode))) count_.failed += 1;  // still there
            }
            logMsg("[delete] '%s': %llu files removed in %.1f s%s%s", title_.c_str(), (unsigned long long)count_.files.load(),
                   static_cast<double>(armTicksToNs(armGetSystemTick() - t0)) / 1e9,
                   kept_ ? ", saves kept" : keep == gamedelete::Keep::Nothing ? ", everything" : ", no saves found to keep", count_.failed ? " (some could not be removed)" : "");
            state_ = Done;
        });
        return true;
    }
    void finish() {
        if (work_.joinable()) work_.join();
        state_ = Idle;
    }
    int state() const { return state_; }
    uint64_t files() const { return count_.files; }
    bool failed() const { return count_.failed > 0; }
    bool askedToKeep() const { return askedToKeep_; }
    bool kept() const { return kept_; }  // saves were there and stayed
    const std::string& title() const { return title_; }
    ~GameDeleter() {
        if (work_.joinable()) work_.join();
    }

private:
    std::vector<std::string> paths_;
    std::string title_;
    std::thread work_;
    std::atomic<int> state_{Idle};
    std::atomic<bool> kept_{false};
    bool askedToKeep_ = false;
    gamedelete::Count count_;
};

int main(int argc, char* argv[]) {
    sw2zip::install();  // before any file is opened (sw2_zipfs.h)
    g_bootTicks = armGetSystemTick();

    std::string selfNro = (argc > 0 && argv[0] && argv[0][0])
        ? normalizeSdmcPath(argv[0])
        : "sdmc:/switch/SW2RPGMGL/SW2RPGMGL.nro";
    std::string launcherDir = dirNameOf(selfNro);

    std::string logDir = launcherDir + "/log";
    mkdir(logDir.c_str(), 0777);
    g_logFile = fopen((logDir + "/launcher.log").c_str(), "wb");
    logMsg("=== SW2RPGMGL v" SW2RPGMGL_VERSION " (Native libounce UI — launcher.log) ===");
    logMsg("selfNro: %s", selfNro.c_str());
    logMsg("launcherDir: %s", launcherDir.c_str());
    Updater::recoverOldFiles(launcherDir);
    Updater updater(launcherDir);  // asks GitHub for a newer release on its own thread; never waited for
    updater.startCheck();
    // Games in a .sw2zip are played from it; the X menu unpacks one or all of them
    GameUnpacker::removeLeftovers(launcherDir);
    GameUnpacker unpacker;
    GameDeleter deleter;
    bool delOpen = false;
    bool delRescan = false;          // a full scan is needed after the delete
    std::string delId;               // the game asked about
    std::vector<std::string> delPaths;
    std::string delWhat;             // folder / archive names shown in the dialog
    std::vector<GameUnpacker::Pack> unpPacks;
    bool unpOpen = false;
    std::string unpLaunchId;  // the one game unpacked with A (selected afterwards; "" when unpacking all)

    // Initialize Switch 2 input (controllers + touchscreen)
    padConfigureInput(1, HidNpadStyleSet_NpadStandard);
    PadState pad;
    padInitializeDefault(&pad);
    hidInitializeTouchScreen();

    // Initialize Switch 2 built-in system shared font
    Result plRc = plInitialize(PlServiceType_User);
    PlFontData stdFont {};
    FontRenderer font;
    if (R_SUCCEEDED(plRc) && R_SUCCEEDED(plGetSharedFontByType(&stdFont, PlSharedFontType_Standard))) {
        if (!font.init(stdFont)) {
            logMsg("[font] FreeType init failed");
        } else {
            logMsg("[font] Loaded Switch 2 Standard shared font (%zu bytes)", stdFont.size);
        }
    } else {
        logMsg("[font] plInitialize/plGetSharedFontByType failed: 0x%x", plRc);
    }

    // Initialize Switch 2 1280x720 linear framebuffer
    NWindow* win = nwindowGetDefault();
    Framebuffer fb {};
    Result fbRc = framebufferCreate(&fb, win, SCREEN_W, SCREEN_H, PIXEL_FORMAT_RGBA_8888, 2);
    if (R_SUCCEEDED(fbRc)) {
        fbRc = framebufferMakeLinear(&fb);
    }
    if (R_FAILED(fbRc)) {
        logMsg("[fb] Framebuffer init failed: 0x%x", fbRc);
        font.shutdown();
        if (R_SUCCEEDED(plRc)) plExit();
        if (g_logFile) fclose(g_logFile);
        return 1;
    }

    // Discover games & engines
    LauncherState state = loadLauncherState(launcherDir);
    std::map<std::string, GameHistory> history = loadGameHistory(launcherDir);
    std::vector<GameEntry> allGames;  // every game found
    // The last scan right away; the SD card is scanned again on its own thread (applied in the main loop).
    const bool fromCache = loadGameCache(launcherDir, allGames);
    if (!fromCache) {
        allGames = discoverGames(launcherDir);
        saveGameCache(launcherDir, allGames);
    }
    std::vector<GameEntry> scannedGames;
    IconLoader iconLoader;                                        // decodes game icons off the drawing thread
    std::unordered_map<std::string, IconLoader::Icon> iconCache;  // finished icons, by icon file path
    bool iconCacheDirty = false;
    loadIconDiskCache(launcherDir, iconCache);
    std::atomic<bool> scanDone{false};
    std::thread scanThread;
    if (fromCache) {
        scanThread = std::thread([&launcherDir, &scannedGames, &scanDone]() {
            scannedGames = discoverGames(launcherDir);
            scanDone = true;
        });
    }
    applyGameHistory(launcherDir, history, allGames);
    sortGames(allGames, state.sort);
    std::vector<GameEntry> games;  // the list on screen: allGames without hidden ones, unless they are shown
    bool showHidden = false;
    std::string mvEnginePath = findMvEngineNro(launcherDir);
    std::string mzEnginePath = findMzEngineNro(launcherDir);
    std::string mkxpzEnginePath = findMkxpzEngineNro(launcherDir);
    std::string wolfEnginePath = findWolfEngineNro(launcherDir);
    std::string easyrpgEnginePath = findEasyRpgEngineNro(launcherDir);
    logMsg("[engines] mv=%s", mvEnginePath.empty() ? "(missing)" : mvEnginePath.c_str());
    logMsg("[engines] mz=%s", mzEnginePath.empty() ? "(missing)" : mzEnginePath.c_str());
    logMsg("[engines] mkxpz=%s", mkxpzEnginePath.empty() ? "(missing)" : mkxpzEnginePath.c_str());
    logMsg("[engines] wolf=%s", wolfEnginePath.empty() ? "(missing)" : wolfEnginePath.c_str());
    logMsg("[engines] easyrpg=%s", easyrpgEnginePath.empty() ? "(missing)" : easyrpgEnginePath.c_str());

    int selected = 0;
    int scrollTop = 0;

    constexpr int headerH = 92;
    constexpr int footerH = 56;
    constexpr int padX = 44;
    constexpr int contentY = headerH + 16;
    constexpr int contentH = SCREEN_H - headerH - footerH - 32; // 540
    // Menu and settings windows stay between the top edge and the footer bar (it is drawn over them): with many rows
    // the rows get lower.
    static constexpr int dialogTop = 14, dialogBottom = SCREEN_H - footerH - 8;
    auto dialogRowH = [](int want, int rows, int extra) {
        return std::min(want, (dialogBottom - dialogTop - extra) / std::max(1, rows));
    };
    auto dialogY = [](int boxH) {
        return std::max(dialogTop, std::min(std::max(20, (SCREEN_H - boxH) / 2 - 10), dialogBottom - boxH));
    };
    constexpr int rowH = 80;
    constexpr int rowGap = 10;
    constexpr int visibleRows = (contentH + rowGap) / (rowH + rowGap); // 6

    auto hiddenCount = [&]() {
        int n = 0;
        for (const auto& g : allGames) n += g.hidden ? 1 : 0;
        return n;
    };
    std::string search;  // what the list is searched for ("" = no search); not kept
    auto inView = [&](const GameEntry& g, EngineFilter f) {
        return (showHidden || !g.hidden) && engineFilterMatches(f, g.engine) &&
               (search.empty() || searchMatches(search, g.title, g.folderName));
    };
    auto filterHasGames = [&](EngineFilter f) {
        for (const auto& g : allGames) if (inView(g, f)) return true;
        return false;
    };
    // Rebuilds the list on screen and selects keepId, or the next game after it when it is not on screen.
    auto rebuildView = [&](const std::string& keepId) {
        for (auto& g : games) {  // keep icons already decoded
            if (!g.iconAttempted) continue;
            for (auto& a : allGames) {
                if (a.id == g.id && !a.iconAttempted) {
                    a.iconAttempted = true;
                    a.iconSmall = std::move(g.iconSmall);
                    a.iconLarge = std::move(g.iconLarge);
                    break;
                }
            }
        }
        if (!showHidden && !allGames.empty() && hiddenCount() == static_cast<int>(allGames.size())) showHidden = true;  // never an empty list
        if (!search.empty() && !filterHasGames(state.filter)) search.clear();
        if (state.filter != EngineFilter::All && !filterHasGames(state.filter)) state.filter = EngineFilter::All;
        games.clear();
        selected = 0;
        bool found = false;
        for (const auto& a : allGames) {
            if (!found && a.id == keepId) {
                found = true;
                selected = static_cast<int>(games.size());
            }
            if (inView(a, state.filter)) games.push_back(a);
        }
        if (selected >= static_cast<int>(games.size())) selected = std::max(0, static_cast<int>(games.size()) - 1);
        scrollTop = selected >= visibleRows ? std::max(0, selected - visibleRows / 2) : 0;
    };
    auto selectedId = [&]() -> std::string {
        return (!games.empty() && selected >= 0 && selected < static_cast<int>(games.size())) ? games[selected].id : "";
    };
    rebuildView(state.lastGameId);

    std::string statusBanner;
    double statusBannerUntil = 0.0;
    auto showToast = [&](const std::string& msg, double durationMs = 2600.0) {
        statusBanner = msg;
        statusBannerUntil = nowMs() + durationMs;
    };

    // Launch target state (set when user launches a game)
    bool shouldLaunch = false;
    std::string nextLoadPath;
    std::string nextLoadArgs;

    auto packOf = [](const GameEntry& g) {
        PackedGame pg;
        pg.name = g.folderName;
        pg.parts = g.packParts;
        pg.archiveBytes = g.packBytes;
        return pg;
    };
    auto canUnpack = [](const GameEntry& g) {
        return !g.packParts.empty() && (g.engine != GameEngine::Packed || g.unsupportedWhy.empty());
    };
    auto askUnpack = [&](const GameEntry& g) {
        if (unpacker.state() != GameUnpacker::Idle) return;
        unpPacks = {packOf(g)};
        unpLaunchId = g.id;
        unpOpen = true;
    };
    auto tryLaunchSelected = [&]() {
        if (games.empty() || selected < 0 || selected >= static_cast<int>(games.size())) return;
        GameEntry& g = games[selected];
        if (g.engine == GameEngine::Unsupported) {
            showToast("Not supported: " + g.unsupportedWhy, 3500.0);
            return;
        }
        if (g.engine == GameEngine::Packed) {  // unpacked (asked); A starts it afterwards
            if (!g.unsupportedWhy.empty()) {
                showToast("This archive is " + g.unsupportedWhy, 3500.0);
                return;
            }
            askUnpack(g);
            return;
        }
        if (!g.packParts.empty() && !sw2zip::makeFolder(launcherDir + "/games/" + g.folderName)) {
            showToast("Cannot make games/" + g.folderName + "/ for the saves (SD card full?)", 4000.0);
            return;
        }
        state.lastGameId = g.id;
        g_store.st = state;
        g.lastPlayed = static_cast<long long>(time(nullptr));
        history[g.id].lastPlayed = g.lastPlayed;
        if (history[g.id].firstSeen == 0) history[g.id].firstSeen = g.firstSeen;
        saveGameHistory(launcherDir, history);

        if (g.engine == GameEngine::MV) {
            mvEnginePath = findMvEngineNro(launcherDir);
            if (mvEnginePath.empty()) {
                showToast("Missing engines/mv-engine-switch2.nro!", 4000.0);
                logMsg("[launch] ERROR: mv-engine-switch2.nro not found");
                return;
            }
            nextLoadPath = mvEnginePath;
            // nx.js resolves argv[1] ending in .nro as its own romfs entrypoint, while passing
            // argv[2]=gameDir and argv[3]=returnNro to Switch.argv in JavaScript.
            nextLoadArgs = "\"" + mvEnginePath + "\" \"" + mvEnginePath + "\" \"" +
                           g.gameDir + "\" \"" + selfNro + "\"";
            shouldLaunch = true;
            logMsg("[launch] MV '%s' (JIT %s) -> %s", g.title.c_str(), syncEngineJit(launcherDir, gameJitOn(g.gameDir)) ? "on" : "off",
                   nextLoadArgs.c_str());
        } else if (g.engine == GameEngine::MZ) {
            mzEnginePath = findMzEngineNro(launcherDir);
            if (mzEnginePath.empty()) {
                showToast("Missing engines/mz-engine-switch2.nro!", 4000.0);
                logMsg("[launch] ERROR: mz-engine-switch2.nro not found");
                return;
            }
            nextLoadPath = mzEnginePath;
            nextLoadArgs = "\"" + mzEnginePath + "\" \"" + mzEnginePath + "\" \"" +
                           g.gameDir + "\" \"" + selfNro + "\"";
            shouldLaunch = true;
            logMsg("[launch] MZ '%s' (JIT %s) -> %s", g.title.c_str(), syncEngineJit(launcherDir, gameJitOn(g.gameDir)) ? "on" : "off",
                   nextLoadArgs.c_str());
        } else if (g.engine == GameEngine::EasyRPG) {
            easyrpgEnginePath = findEasyRpgEngineNro(launcherDir);
            if (easyrpgEnginePath.empty()) {
                showToast("Missing engines/easyrpg-switch2.nro!", 4000.0);
                logMsg("[launch] ERROR: easyrpg-switch2.nro not found");
                return;
            }
            nextLoadPath = easyrpgEnginePath;
            nextLoadArgs = "\"" + easyrpgEnginePath + "\" \"" + g.gameDir + "\" \"" + selfNro + "\"";
            shouldLaunch = true;
            logMsg("[launch] 2000/2003 '%s' -> %s", g.title.c_str(), nextLoadArgs.c_str());
        } else if (g.engine == GameEngine::Wolf) {
            wolfEnginePath = findWolfEngineNro(launcherDir);
            if (wolfEnginePath.empty()) {
                showToast("Missing engines/wolf-engine-switch2.nro!", 4000.0);
                logMsg("[launch] ERROR: wolf-engine-switch2.nro not found");
                return;
            }
            nextLoadPath = wolfEnginePath;
            nextLoadArgs = "\"" + wolfEnginePath + "\" \"" + g.gameDir + "\" \"" + selfNro + "\"";
            shouldLaunch = true;
            logMsg("[launch] WOLF '%s' -> %s", g.title.c_str(), nextLoadArgs.c_str());
        } else {
            mkxpzEnginePath = findMkxpzEngineNro(launcherDir);
            if (mkxpzEnginePath.empty()) {
                showToast("Missing engines/mkxp-z-switch2.nro!", 4000.0);
                logMsg("[launch] ERROR: mkxp-z-switch2.nro not found");
                return;
            }
            nextLoadPath = mkxpzEnginePath;
            nextLoadArgs = "\"" + mkxpzEnginePath + "\" \"" + g.gameDir + "\" \"" + selfNro + "\"";
            shouldLaunch = true;
            logMsg("[launch] RGSS '%s' -> %s", g.title.c_str(), nextLoadArgs.c_str());
        }
    };

    auto stopScan = [&]() {
        if (scanThread.joinable()) {
            g_cancelScan = true;
            scanThread.join();
            g_cancelScan = false;
        }
        scanDone = false;
    };
    // An archive has to be closed before it is unpacked or deleted (a rescan follows both)
    auto closeArchivesOf = [&](const std::string& folderName) { sw2zip::unmount(launcherDir + "/games/" + folderName); };
    auto rescan = [&]() {
        stopScan();  // a background scan still running is redone here
        iconLoader.clear();  // an icon file may have been replaced
        iconCache.clear();
        iconCacheDirty = false;
        remove((launcherDir + "/icons.cache").c_str());
        std::string prevId = selectedId();
        games.clear();
        allGames = discoverGames(launcherDir);
        saveGameCache(launcherDir, allGames);
        applyGameHistory(launcherDir, history, allGames);
        sortGames(allGames, state.sort);
        mvEnginePath = findMvEngineNro(launcherDir);
        mzEnginePath = findMzEngineNro(launcherDir);
        mkxpzEnginePath = findMkxpzEngineNro(launcherDir);
        wolfEnginePath = findWolfEngineNro(launcherDir);
        easyrpgEnginePath = findEasyRpgEngineNro(launcherDir);
        rebuildView(prevId);
        char buf[96];
        snprintf(buf, sizeof(buf), "Rescanned SD card: %zu game%s found",
                 allGames.size(), allGames.size() == 1 ? "" : "s");
        showToast(buf, 2200.0);
    };

    auto cycleSort = [&]() {
        std::string prevId = selectedId();
        state.sort = static_cast<SortMode>((static_cast<int>(state.sort) + 1) % kSortModeCount);
        sortGames(allGames, state.sort);
        rebuildView(prevId);
        scrollTop = std::max(0, selected - visibleRows / 2);
        saveLauncherState(launcherDir, state);
        logMsg("[sort] %s", sortModeKey(state.sort));
        showToast(std::string("Sorted by: ") + sortModeLabel(state.sort), 1600.0);
    };

    // Left / Right on the list: the next engine that has games
    auto cycleFilter = [&](int d) {
        const std::string prevId = selectedId();
        int f = static_cast<int>(state.filter);
        for (int k = 0; k < kEngineFilterCount; k++) {
            f = (f + d + kEngineFilterCount) % kEngineFilterCount;
            if (f == 0 || filterHasGames(static_cast<EngineFilter>(f))) break;
        }
        state.filter = static_cast<EngineFilter>(f);
        rebuildView(prevId);
        saveLauncherState(launcherDir, state);
        logMsg("[filter] %s: %zu game(s)", engineFilterKey(state.filter), games.size());
    };

    // The Switch's keyboard; false when it was cancelled or is not available
    auto askText = [&](const char* header, const char* guide, const std::string& initial, std::string& text) {
        SwkbdConfig kbd;
        if (R_FAILED(swkbdCreate(&kbd, 0))) {
            showToast("The keyboard is not available here", 2500.0);
            return false;
        }
        swkbdConfigMakePresetDefault(&kbd);
        swkbdConfigSetHeaderText(&kbd, header);
        swkbdConfigSetGuideText(&kbd, guide);
        swkbdConfigSetInitialText(&kbd, initial.c_str());
        swkbdConfigSetStringLenMax(&kbd, 120);
        char out[512] = {0};
        const Result rc = swkbdShow(&kbd, out, sizeof(out));
        swkbdClose(&kbd);
        if (R_FAILED(rc)) return false;
        text = out;
        while (!text.empty() && std::isspace(static_cast<unsigned char>(text.back()))) text.pop_back();
        size_t lead = 0;
        while (lead < text.size() && std::isspace(static_cast<unsigned char>(text[lead]))) lead++;
        text = text.substr(lead);
        return true;
    };
    auto clearSearch = [&]() {
        if (search.empty()) return;
        search.clear();
        rebuildView(selectedId());
    };
    auto askSearch = [&]() {
        std::string text;
        if (!askText("Search games", "Game or folder name", search, text)) return;
        if (text.empty()) {
            clearSearch();
            return;
        }
        size_t shown = 0, hidden = 0;
        for (const auto& g : allGames) {
            if (searchMatches(text, g.title, g.folderName)) (g.hidden && !showHidden ? hidden : shown)++;
        }
        logMsg("[search] '%s': %zu game(s), %zu hidden", text.c_str(), shown, hidden);
        if (shown == 0) {  // the list stays as it is
            showToast(hidden ? "Only hidden games match. ZL shows them." : "No game found: " + text, 3000.0);
            return;
        }
        const std::string prevId = selectedId();
        search = text;
        state.filter = EngineFilter::All;  // searches all engines; Left / Right narrows it down
        rebuildView(prevId);
    };

    auto toggleFavorite = [&]() {
        const std::string id = selectedId();
        for (auto& a : allGames) {
            if (id.empty() || a.id != id) continue;
            a.favorite = !a.favorite;
            history[id].favorite = a.favorite;
            if (history[id].firstSeen == 0) history[id].firstSeen = a.firstSeen;
            saveGameHistory(launcherDir, history);
            logMsg("[favorite] %s '%s'", a.favorite ? "added" : "removed", a.title.c_str());
            showToast((a.favorite ? "Added to favorites: " : "Removed from favorites: ") + a.title, 2200.0);
            sortGames(allGames, state.sort);  // `a` is another game after this
            rebuildView(id);
            return;
        }
    };

    auto toggleHidden = [&]() {
        const std::string id = selectedId();
        if (id.empty()) return;
        bool nowHidden = false;
        std::string title;
        for (auto& a : allGames) {
            if (a.id == id) {
                a.hidden = !a.hidden;
                nowHidden = a.hidden;
                title = a.title;
                history[id].hidden = a.hidden;
                if (history[id].firstSeen == 0) history[id].firstSeen = a.firstSeen;
                break;
            }
        }
        saveGameHistory(launcherDir, history);
        // a game just hidden leaves the list (the next one gets selected); with hidden games shown it stays, dimmed
        std::string keep = id;
        if (nowHidden && !showHidden && selected + 1 < static_cast<int>(games.size())) keep = games[selected + 1].id;
        else if (nowHidden && !showHidden && selected > 0) keep = games[selected - 1].id;
        rebuildView(keep);
        logMsg("[hide] %s '%s'", nowHidden ? "hidden" : "shown", title.c_str());
        showToast(std::string(nowHidden ? "Hidden: " : "Unhidden: ") + title +
                      (nowHidden && !showHidden ? "   (ZL shows hidden games)" : ""),
                  2200.0);
    };
    // ---- per-game settings screen ----
    bool settingsOpen = false;
    // Update dialog: offered once when the background check finds a newer release; afterwards from the menu (X)
    bool updOpen = false;
    bool updOffered = false;
    double updDoneAt = 0;
    bool updManual = false;  // "Check for updates" in the menu: its result is shown
    int updScroll = 0;       // first release-notes line shown in the update dialog
    int updScrollMax = 0;    // set when the dialog is drawn
    bool updWasShown = false;
    int updHoldDir = 0;
    double updHoldNext = 0.0;
    int updDragY = -1;
    int updDragAccum = 0;
    // Launcher menu (X): game settings, favorite, hide, hidden games, search, engine filter, sort, rescan, update check, exit
    enum MenuItem { MenuSettings, MenuFavorite, MenuHide, MenuUnpack, MenuDelete, MenuShowHidden, MenuSearch, MenuFilter, MenuSort, MenuLog, MenuRescan,
                    MenuUnpackAll, MenuUpdate, MenuExit, MenuCount };
    // Log detail for all games (a game's own Log setting wins): "log" in <launcherDir>/sw2rpgmgl.json, read by
    // every engine when the game's sw2rpgmgl.json has none
    bool logAllAdvanced = false;
    {
        const GameCfgFile c = loadGameCfg(launcherDir);
        const JVal* lv = jsonGet(c.root, "log");
        logAllAdvanced = lv && lv->type == JVal::Str && lv->s == "advanced";
    }
    auto toggleLogAll = [&]() {
        GameCfgFile c = loadGameCfg(launcherDir);
        if (!c.ok) {
            showToast("switch/SW2RPGMGL/sw2rpgmgl.json is not valid JSON: not changed", 3000.0);
            return;
        }
        if (logAllAdvanced) jsonRemove(c.root, "log");
        else jsonSet(c.root, "log", jStr("advanced"));
        if (!saveGameCfg(launcherDir, c)) {
            showToast("Could not save the log setting", 2600.0);
            return;
        }
        logAllAdvanced = !logAllAdvanced;
        logMsg("[settings] log for all games: %s", logAllAdvanced ? "advanced" : "basic");
    };
    syncEngineJit(launcherDir, true);
    {  // before 0.5.2 the JIT was one setting for all games: now it is in each game's settings
        GameCfgFile c = loadGameCfg(launcherDir);
        const JVal* jv = c.ok ? jsonGet(c.root, "jit") : nullptr;
        if (jv) {
            const bool wasOff = jv->type == JVal::Str && jv->s == "off";
            jsonRemove(c.root, "jit");
            if (saveGameCfg(launcherDir, c)) {
                logMsg("[settings] the JIT setting for all games is gone (it was %s): now per game, on by default", wasOff ? "off" : "on");
                if (wasOff) showToast("The JIT is on again. Turn it off per game: ZR > Advanced", 7000.0);
            }
        }
    }
    {  // left behind by an engine that crashed (wolf-engine/src/crash_log.h)
        const std::string note = launcherDir + "/log/crashed.txt";
        if (FILE* f = fopen(note.c_str(), "rb")) {
            char buf[256] {};
            const size_t n = fread(buf, 1, sizeof(buf) - 1, f);
            fclose(f);
            remove(note.c_str());
            std::string what(buf, n);
            while (!what.empty() && (what.back() == '\n' || what.back() == '\r')) what.pop_back();
            if (!what.empty()) {
                logMsg("[crash] %s", what.c_str());
                showToast(what, 9000.0);
            }
        }
    }
    bool menuOpen = false;
    bool menuExit = false;
    int menuSel = 0;
    int menuHoldDir = 0;
    double menuHoldNext = 0.0;
    std::vector<Rect> menuRowRects;
    Rect menuBoxRect {};
    bool menuPrevTouch = false;
    int menuTouchX = 0, menuTouchY = 0;
    std::string settingsId;
    GameCfgFile settingsCfg;
    std::vector<SettingDef> settingsDefs;
    int settingsSel = 0;
    int settingsPage = 0;  // 0: game settings, 1: controls, 2: advanced
    std::vector<Rect> settingsRowRects;
    Rect settingsBoxRect {};
    Rect settingsCloseRect {};
    bool settingsPrevTouch = false;
    int settingsTouchX = 0, settingsTouchY = 0;
    int settingsHoldDir = 0;
    double settingsHoldNext = 0.0;

    auto findGame = [&](std::vector<GameEntry>& v, const std::string& id) -> GameEntry* {
        for (auto& g : v) if (g.id == id) return &g;
        return nullptr;
    };
    auto openSettings = [&]() {
        const std::string id = selectedId();
        GameEntry* g = findGame(allGames, id);
        if (!g) return;
        if (g->engine == GameEngine::Packed) {
            showToast("Unpack the game first: A unpacks it", 3000.0);
            return;
        }
        if (g->engine == GameEngine::Unsupported) {
            showToast("Not supported: " + g->unsupportedWhy, 3500.0);
            return;
        }
        GameCfgFile c = loadGameCfg(g->gameDir);
        if (!c.ok) {
            showToast(std::string(kGameCfgName) + " has an error. Fix or delete it on a PC.", 4000.0);
            logMsg("[settings] cannot read the settings file of '%s'", g->title.c_str());
            return;
        }
        settingsCfg = std::move(c);
        settingsId = id;
        settingsDefs = settingDefsFor(g->engine);
        settingsSel = 0;
        settingsPage = 0;
        settingsPrevTouch = false;
        settingsOpen = true;
    };
    // Writes the file and shows the new name in the list.
    auto commitSettings = [&]() {
        GameEntry* g = findGame(allGames, settingsId);
        if (!g) return;
        if (!saveGameCfg(g->gameDir, settingsCfg)) {
            showToast("Could not save the settings (SD card read-only?)", 3000.0);
            logMsg("[settings] save failed: %s", g->gameDir.c_str());
            return;
        }
        const JVal* t = jsonGet(settingsCfg.root, "title");
        const std::string title = (t && t->type == JVal::Str && !t->s.empty()) ? t->s : g->baseTitle;
        if (title != g->title) {
            g->title = title;
            if (GameEntry* v = findGame(games, settingsId)) v->title = title;
            sortGames(allGames, state.sort);
            rebuildView(settingsId);
        }
        static std::string lastSavedDir;
        if (lastSavedDir != g->gameDir) {
            lastSavedDir = g->gameDir;
            logMsg("[settings] saved %s/%s", g->gameDir.c_str(), kGameCfgName);
        }
    };
    // Controls page: Buttons <-> Keyboard (L / R or the first row)
    auto toggleControlsView = [&]() {
        g_ctlView ^= 1;
        const int sel = settingsSel;
        settingsDefs = controlDefs();
        settingsSel = sel;
    };
    auto changeSetting = [&](int dir) {
        if (settingsSel < 0 || settingsSel >= static_cast<int>(settingsDefs.size())) return;
        const SettingDef& d = settingsDefs[static_cast<size_t>(settingsSel)];
        if (d.kind == SettingDef::ControlsView) {
            toggleControlsView();
            return;
        }
        if (d.kind == SettingDef::Button) {
            std::vector<std::string> opts;
            std::string cur;
            if (g_ctlView == 1) {
                // no key, then the keys
                opts.push_back("");
                for (int k = 0; k < kKeyCount; k++) opts.push_back(kKeyNames[k]);
                cur = keyTarget(settingsCfg.root, d.key);
            } else {
                // the button's own name (the Minus tap: the game's own Minus), the others, then "None"
                if (d.key == "Minus") opts.push_back("");
                for (int k = 0; k < kBtnCount; k++) opts.push_back(kBtnNames[k]);
                opts.push_back("None");
                cur = buttonTarget(settingsCfg.root, d.key);
                if (cur.empty() && d.key != "Minus") cur = d.key;
            }
            int idx = 0;
            for (size_t k = 0; k < opts.size(); k++) if (opts[k] == cur) idx = static_cast<int>(k);
            const int n = static_cast<int>(opts.size());
            idx = (idx + dir + n) % n;
            if (g_ctlView == 1) {
                setControlEntry(settingsCfg.root, "keys", d.key, opts[static_cast<size_t>(idx)]);
            } else {
                setControlEntry(settingsCfg.root, "keys", d.key, "");  // a button takes the key away
                setControlEntry(settingsCfg.root, "buttons", d.key, opts[static_cast<size_t>(idx)]);
            }
            commitSettings();
            return;
        }
        if (d.kind != SettingDef::Choice) return;
        const int n = static_cast<int>(d.choices.size());
        int c = currentChoice(settingsCfg.root, d);
        c = (std::max(0, c) + dir + n) % n;
        const SettingChoice& ch = d.choices[static_cast<size_t>(c)];
        if (!ch.json) {
            jsonRemove(settingsCfg.root, d.key);
        } else {
            JVal v;
            if (ch.isBool) { v.type = JVal::Bool; v.b = strcmp(ch.json, "true") == 0; }
            else { v.type = JVal::Str; v.s = ch.json; }
            jsonSet(settingsCfg.root, d.key, std::move(v));
        }
        commitSettings();
    };
    auto editName = [&]() {
        GameEntry* g = findGame(allGames, settingsId);
        if (!g) return;
        const JVal* t = jsonGet(settingsCfg.root, "title");
        const std::string cur = (t && t->type == JVal::Str) ? t->s : g->title;
        std::string name;
        if (!askText("Game name", "Leave empty for the default name", cur, name)) return;
        if (name.empty() || name == g->baseTitle) {
            jsonRemove(settingsCfg.root, "title");
        } else {
            JVal v;
            v.type = JVal::Str;
            v.s = name;
            jsonSet(settingsCfg.root, "title", std::move(v));
        }
        commitSettings();
    };
    auto activateSetting = [&]() {
        if (settingsSel < 0 || settingsSel >= static_cast<int>(settingsDefs.size())) return;
        const SettingDef& d = settingsDefs[static_cast<size_t>(settingsSel)];
        if (d.kind == SettingDef::Text) editName();
        else if (d.kind == SettingDef::Choice || d.kind == SettingDef::Button ||
                 d.kind == SettingDef::ControlsView) changeSetting(1);
        else if (d.kind == SettingDef::Controls) {
            settingsPage = 1;
            g_ctlView = 0;
            settingsDefs = controlDefs();
            settingsSel = 0;
        } else if (d.kind == SettingDef::Advanced) {
            const GameEntry* g = findGame(allGames, settingsId);
            settingsPage = 2;
            settingsDefs = advancedDefs(g ? g->engine : GameEngine::MV, g ? g->gameDir : std::string());
            settingsSel = 0;
        } else if (settingsPage == 2) {
            resetAdvanced(settingsCfg.root);
            commitSettings();
            showToast("Advanced settings reset to default", 1800.0);
        } else if (settingsPage == 1) {
            if (g_ctlView == 0) jsonRemove(settingsCfg.root, "buttons");
            jsonRemove(settingsCfg.root, "keys");
            commitSettings();
            showToast(g_ctlView == 0 ? "Controls reset to default" : "Keys reset to default", 1800.0);
        } else {
            // only the settings this screen shows; other entries (e.g. skipPlugins) stay
            for (const auto& x : settingsDefs) if (!x.key.empty()) jsonRemove(settingsCfg.root, x.key);
            jsonRemove(settingsCfg.root, "buttons");
            jsonRemove(settingsCfg.root, "keys");
            resetAdvanced(settingsCfg.root);
            commitSettings();
            showToast("Settings reset to default", 1800.0);
        }
    };
    // B / Close: from the controls or the advanced page back to the game settings, from there out
    auto backSettings = [&]() {
        if (settingsPage != 0) {
            GameEntry* g = findGame(allGames, settingsId);
            const SettingDef::Kind from = settingsPage == 1 ? SettingDef::Controls : SettingDef::Advanced;
            settingsPage = 0;
            settingsDefs = settingDefsFor(g ? g->engine : GameEngine::MV);
            settingsSel = 0;
            for (size_t k = 0; k < settingsDefs.size(); k++) {
                if (settingsDefs[k].kind == from) settingsSel = static_cast<int>(k);
            }
        } else {
            settingsOpen = false;
        }
    };
    auto resetSetting = [&]() {
        if (settingsSel < 0 || settingsSel >= static_cast<int>(settingsDefs.size())) return;
        const SettingDef& d = settingsDefs[static_cast<size_t>(settingsSel)];
        if (d.kind == SettingDef::Button) {
            // Controller view: back to plain default (no other button, no key); Keyboard view: no key
            if (controlEntry(settingsCfg.root, "keys", d.key).empty() &&
                (g_ctlView == 1 || controlEntry(settingsCfg.root, "buttons", d.key).empty())) return;
            setControlEntry(settingsCfg.root, "keys", d.key, "");
            if (g_ctlView == 0) setControlEntry(settingsCfg.root, "buttons", d.key, "");
            commitSettings();
            return;
        }
        if (d.kind == SettingDef::Controls) {
            if (!jsonGet(settingsCfg.root, "buttons") && !jsonGet(settingsCfg.root, "keys")) return;
            jsonRemove(settingsCfg.root, "buttons");
            jsonRemove(settingsCfg.root, "keys");
            commitSettings();
            return;
        }
        if (d.kind == SettingDef::Advanced) {
            if (changedAdvancedCount(settingsCfg.root) == 0) return;
            resetAdvanced(settingsCfg.root);
            commitSettings();
            return;
        }
        if (d.key.empty() || !jsonGet(settingsCfg.root, d.key)) return;
        jsonRemove(settingsCfg.root, d.key);
        commitSettings();
    };

    auto toggleShowHidden = [&]() {
        const int n = hiddenCount();
        if (n == 0 && !showHidden) {
            showToast("No hidden games. Press (-) to hide the selected game.", 2200.0);
            return;
        }
        showHidden = !showHidden;
        rebuildView(selectedId());
        char buf[96];
        snprintf(buf, sizeof(buf), showHidden ? "Showing %d hidden game%s" : "Hiding %d game%s", n, n == 1 ? "" : "s");
        showToast(buf, 1600.0);
    };

    // Input state
    bool prevUp = false, prevDown = false;
    int holdDir = 0;
    double holdNextMs = 0.0;
    bool prevTouchDown = false;
    int touchStartX = 0, touchStartY = 0;
    int lastTouchX = 0, lastTouchY = 0;
    int touchPrevY = 0;
    float touchScrollAccum = 0.0f;
    bool touchDragged = false;
    bool touchStartedInList = false;
    bool touchOnScrollbar = false;

    std::vector<std::pair<int, Rect>> cardRects;
    Rect playBtnRect {};
    Rect rescanBtnRect {};
    Rect sortBtnRect {};
    Rect filterBtnRect {};
    Rect favBtnRect {};
    Rect hideBtnRect {};
    Rect settingsBtnRect {};
    Rect countRect {};
    Canvas canvas;

    constexpr int gap = 24;
    constexpr int totalW = SCREEN_W - padX * 2;
    constexpr int listW = (totalW * 62) / 100;
    constexpr int detailW = totalW - listW - gap;
    constexpr int detailX = padX + listW + gap;
    constexpr int trackX = padX + listW + 6;
    constexpr int trackW = 6;
    int dirtyFrames = 3;
    bool prevToastActive = false;

    while (appletMainLoop()) {
        bool frameChanged = false;
        // the background scan finished: take it when it found something different
        if (scanThread.joinable() && scanDone) {
            frameChanged = true;
            scanThread.join();
            scanDone = false;
            if (!sameGames(allGames, scannedGames)) {
                std::string prevId = selectedId();
                allGames = std::move(scannedGames);
                applyGameHistory(launcherDir, history, allGames);
                sortGames(allGames, state.sort);
                rebuildView(prevId);
                logMsg("[games] list updated from the SD card scan");
                saveGameCache(launcherDir, allGames);  // only when it changed: launcher.json is not rewritten
            }
        }
        padUpdate(&pad);
        u64 kDown = padGetButtonsDown(&pad);
        u64 kHeld = padGetButtons(&pad);
        HidAnalogStickState stickL = padGetStickPos(&pad, 0);

        bool unpRescan = false;
        if (delOpen) {
            const int ds = deleter.state();
            if (ds == GameDeleter::Idle) {
                if (kDown & (HidNpadButton_Y | HidNpadButton_X)) {  // Y: everything, X: not the saves
                    const bool keepSaves = !(kDown & HidNpadButton_Y);
                    delRescan = scanThread.joinable();  // that scan is stopped here: done again afterwards
                    gamedelete::Keep keep = keepSaves ? gamedelete::Keep::Saves : gamedelete::Keep::Nothing;
                    stopScan();
                    for (const auto& g : allGames) {
                        if (g.id != delId || g.packParts.empty()) continue;
                        closeArchivesOf(g.folderName);
                        if (keepSaves) keep = gamedelete::Keep::OwnFiles;
                    }
                    std::string title;
                    for (const auto& g : allGames) if (g.id == delId) title = g.title;
                    if (!deleter.start(launcherDir, delPaths, title, keep)) {
                        delOpen = false;
                        rescan();  // its archive is open again
                        showToast("This game's folder is not inside games/: not deleted", 3200.0);
                    }
                } else if (kDown & (HidNpadButton_B | HidNpadButton_A | HidNpadButton_Plus)) {
                    delOpen = false;  // A does not delete: only Y and X do
                }
            } else if (ds == GameDeleter::Done) {
                const bool failed = deleter.failed(), kept = deleter.kept();
                const std::string title = deleter.title();
                deleter.finish();
                delOpen = false;
                // the next game in the list gets selected
                std::string keep;
                if (selected + 1 < static_cast<int>(games.size())) keep = games[selected + 1].id;
                else if (selected > 0) keep = games[selected - 1].id;
                if (failed || delRescan) {
                    rescan();
                } else {
                    allGames.erase(std::remove_if(allGames.begin(), allGames.end(), [&](const GameEntry& g) { return g.id == delId; }),
                                   allGames.end());
                    saveGameCache(launcherDir, allGames);
                    rebuildView("");
                }
                if (!keep.empty()) rebuildView(keep);
                showToast(failed ? "Deleted " + title + " (some files could not be removed)" : "Deleted: " + title + (kept ? "   (saves kept)" : deleter.askedToKeep() ? "   (it had no saves)" : ""), 2600.0);
            }
            frameChanged = true;
            kDown = 0;  // nothing else gets input while the dialog is open
            kHeld = 0;
            stickL = HidAnalogStickState {};
        }
        if (unpOpen && !updOpen) {
            const int us = unpacker.state();
            if (us == GameUnpacker::Idle) {
                if (kDown & HidNpadButton_A) {
                    stopScan();
                    for (const auto& p : unpPacks) closeArchivesOf(p.name);
                    unpacker.start(launcherDir, unpPacks);
                } else if (kDown & (HidNpadButton_B | HidNpadButton_Plus)) {
                    unpOpen = false;
                    unpLaunchId.clear();
                }
            } else if (us == GameUnpacker::Running) {
                if (kDown & HidNpadButton_B) unpacker.cancel();
            } else if (!unpLaunchId.empty() && unpacker.okCount() == 1 && unpacker.errors().empty()) {
                // one game unpacked with A: closed right away, the game stays selected
                unpacker.finish();
                unpOpen = false;
                unpRescan = true;
            } else if (kDown & (HidNpadButton_A | HidNpadButton_B)) {  // Done: results shown
                unpacker.finish();
                unpOpen = false;
                unpLaunchId.clear();
                unpRescan = true;
            }
            frameChanged = true;
            kDown = 0;  // nothing else gets input while the dialog is open
            kHeld = 0;
            stickL = HidAnalogStickState {};
        }
        if (unpRescan) {
            rescan();  // keeps the selection: a packed game becomes the unpacked one (same id)
            if (!unpLaunchId.empty()) {
                if (!games.empty() && games[selected].packParts.empty() &&
                    (selectedId() == unpLaunchId || selectedId().rfind(unpLaunchId + "/", 0) == 0)) {
                    showToast("Unpacked: " + games[selected].title + "   (A starts it)", 3000.0);
                } else {
                    showToast("The unpacked game was not found as a game in games/", 4000.0);
                }
                unpLaunchId.clear();
            }
        }

        const int updState = updater.state();
        if (updState == Updater::Available && !updOffered && !settingsOpen && !unpOpen) {
            updOffered = true;
            // the popup once per version: one left for later only gets the footer note
            if (updater.tag() != state.updateDismissed) updOpen = true;
            else logMsg("[update] %s was left for later: footer note only", state.updateDismissed.c_str());
        }
        const bool updWasOpen = updOpen;
        if (updOpen) {
            if (updState == Updater::Available) {
                // release notes longer than the dialog: Up/Down or a finger drag scrolls them
                const bool nUp = (kHeld & HidNpadButton_Up) || (stickL.y > 16000);
                const bool nDown = (kHeld & HidNpadButton_Down) || (stickL.y < -16000);
                const int nDir = nUp ? -1 : (nDown ? 1 : 0);
                const double nNow = nowMs();
                if (nDir != 0 && (nDir != updHoldDir || nNow >= updHoldNext)) {
                    updScroll = std::clamp(updScroll + nDir, 0, updScrollMax);
                    updHoldNext = nNow + (nDir != updHoldDir ? 320.0 : 90.0);
                }
                updHoldDir = nDir;
                HidTouchScreenState dts {};
                if (hidGetTouchScreenStates(&dts, 1) > 0 && dts.count > 0) {
                    const int ty = static_cast<int>(dts.touches[0].y);
                    if (updDragY >= 0) {
                        updDragAccum += updDragY - ty;
                        while (updDragAccum >= 24) { updScroll = std::min(updScroll + 1, updScrollMax); updDragAccum -= 24; }
                        while (updDragAccum <= -24) { updScroll = std::max(updScroll - 1, 0); updDragAccum += 24; }
                    }
                    updDragY = ty;
                } else {
                    updDragY = -1;
                    updDragAccum = 0;
                }
                if (kDown & HidNpadButton_A) {
                    updater.startUpdate();
                } else if (kDown & (HidNpadButton_B | HidNpadButton_Plus)) {
                    updOpen = false;
                    const std::string tag = updater.tag();
                    if (state.updateDismissed != tag) {  // remembered in launcher.json: no popup for it next time
                        state.updateDismissed = tag;
                        saveLauncherState(launcherDir, state);
                    }
                }
            } else if (updState == Updater::Downloading) {
                if (kDown & HidNpadButton_B) updater.cancel();
            } else if (updState == Updater::Failed || updState == Updater::Cancelled) {
                if (kDown & (HidNpadButton_A | HidNpadButton_B)) {
                    updater.acknowledge();
                    updOpen = false;
                }
            } else if (updState == Updater::Done) {
                if (updDoneAt == 0) {
                    updDoneAt = nowMs();
                } else if (nowMs() - updDoneAt > 1500) {  // "Restarting..." shown, then the new launcher
                    shouldLaunch = true;
                    nextLoadPath = selfNro;
                    nextLoadArgs = "\"" + selfNro + "\"";
                    logMsg("[update] restarting %s", selfNro.c_str());
                    break;
                }
            } else if (updState != Updater::Verifying && updState != Updater::Unpacking &&
                       updState != Updater::Installing) {
                updOpen = false;
            }
            frameChanged = true;  // progress is drawn every frame
            kDown = 0;            // the list and the settings get no input while the dialog is open
            kHeld = 0;
            stickL = HidAnalogStickState {};
        }

        if (updManual) {
            const int st = updater.state();
            if (st == Updater::Available) {
                updManual = false;
                updOffered = true;
                updOpen = true;
                menuOpen = false;
                frameChanged = true;
            } else if (st == Updater::UpToDate) {
                updManual = false;
                showToast(std::string("SW2RPGMGL v") + SW2_UPDATE_SELF_VERSION + " is up to date", 2600.0);
                frameChanged = true;
            } else if (st == Updater::CheckFailed) {
                updManual = false;
                showToast("Could not check for updates: no internet connection?", 3200.0);
                frameChanged = true;
            }
        }

        const bool menuWasOpen = menuOpen;
        if (menuOpen) {
            const bool hasGame = !games.empty();
            auto enabled = [&](int i) {
                if (i == MenuUnpack) return hasGame && canUnpack(games[selected]);
                return hasGame || (i != MenuSettings && i != MenuFavorite && i != MenuHide && i != MenuDelete);
            };
            auto step = [&](int d) {
                for (int k = 0; k < MenuCount; k++) {
                    menuSel = (menuSel + d + MenuCount) % MenuCount;
                    if (enabled(menuSel)) break;
                }
            };
            auto change = [&](int d) {  // Left / Right on a setting row
                if (menuSel == MenuShowHidden) {
                    toggleShowHidden();
                } else if (menuSel == MenuFilter) {
                    cycleFilter(d);
                } else if (menuSel == MenuLog) {
                    toggleLogAll();
                } else if (menuSel == MenuSort) {
                    if (d < 0) {  // backwards: three steps forward
                        for (int k = 0; k < kSortModeCount - 1; k++) cycleSort();
                    } else {
                        cycleSort();
                    }
                }
            };
            auto activate = [&]() {
                if (!enabled(menuSel)) return;
                switch (menuSel) {
                    case MenuSettings: menuOpen = false; openSettings(); break;
                    case MenuFavorite: menuOpen = false; toggleFavorite(); break;
                    case MenuHide: menuOpen = false; toggleHidden(); break;
                    case MenuUnpack: menuOpen = false; askUnpack(games[selected]); break;
                    case MenuDelete: {
                        const GameEntry& g = games[selected];
                        delPaths.clear();
                        delWhat.clear();
                        if (!g.packParts.empty()) {  // the archives, and the folder with the saves (when there is one)
                            delPaths = g.packParts;
                            delPaths.push_back(launcherDir + "/games/" + g.folderName);
                            for (const auto& part : g.packParts) {
                                delWhat += (delWhat.empty() ? "" : ", ") + part.substr(part.rfind('/') + 1);
                            }
                        } else {
                            delPaths.push_back(g.gameDir);
                            delWhat = "games/" + g.folderName + "/";
                        }
                        delId = g.id;
                        menuOpen = false;
                        delOpen = true;
                        break;
                    }
                    case MenuShowHidden:
                    case MenuFilter:
                    case MenuLog:
                    case MenuSort: change(1); break;
                    case MenuSearch: menuOpen = false; askSearch(); break;
                    case MenuRescan: menuOpen = false; rescan(); break;
                    case MenuUnpackAll: {
                        std::vector<PackedGame> packs;
                        for (const auto& g : allGames) {
                            if (!g.packParts.empty() && (g.engine != GameEngine::Packed || g.unsupportedWhy.empty())) packs.push_back(packOf(g));
                        }
                        if (packs.empty()) {
                            showToast("No packed games (.sw2zip) in games/", 2600.0);
                        } else if (unpacker.state() == GameUnpacker::Idle) {
                            menuOpen = false;
                            unpPacks = std::move(packs);
                            unpLaunchId.clear();
                            unpOpen = true;
                        }
                        break;
                    }
                    case MenuUpdate: {
                        const int st = updater.state();
                        if (st == Updater::Available) {
                            menuOpen = false;
                            updOpen = true;
                        } else if (updater.recheck()) {
                            updManual = true;
                            showToast("Checking for updates\xE2\x80\xA6", 8000.0);
                        } else if (st == Updater::Checking || st == Updater::Idle) {
                            updManual = true;  // the check at start is still running: its result is shown
                            showToast("Checking for updates\xE2\x80\xA6", 8000.0);
                        }
                        break;
                    }
                    case MenuExit: menuExit = true; break;
                }
            };
            if (!enabled(menuSel)) step(1);
            const bool mUp = (kHeld & HidNpadButton_Up) || (stickL.y > 16000);
            const bool mDown = (kHeld & HidNpadButton_Down) || (stickL.y < -16000);
            const int mDir = mUp ? -1 : (mDown ? 1 : 0);
            const double mNow = nowMs();
            if (mDir != 0 && (mDir != menuHoldDir || mNow >= menuHoldNext)) {
                step(mDir);
                menuHoldNext = mNow + (mDir != menuHoldDir ? 320.0 : 110.0);
            }
            menuHoldDir = mDir;
            if (kDown & (HidNpadButton_Left | HidNpadButton_StickLLeft)) change(-1);
            if (kDown & (HidNpadButton_Right | HidNpadButton_StickLRight)) change(1);
            if (kDown & HidNpadButton_A) activate();
            if (kDown & (HidNpadButton_B | HidNpadButton_X)) menuOpen = false;

            HidTouchScreenState mts {};
            const bool mTouch = hidGetTouchScreenStates(&mts, 1) > 0 && mts.count > 0;
            if (mTouch) {
                menuTouchX = static_cast<int>(mts.touches[0].x);
                menuTouchY = static_cast<int>(mts.touches[0].y);
            } else if (menuPrevTouch) {  // tap on release
                if (!menuBoxRect.contains(menuTouchX, menuTouchY)) {
                    menuOpen = false;
                } else {
                    for (size_t k = 0; k < menuRowRects.size(); k++) {
                        if (menuRowRects[k].contains(menuTouchX, menuTouchY) && enabled(static_cast<int>(k))) {
                            menuSel = static_cast<int>(k);
                            activate();
                            break;
                        }
                    }
                }
            }
            if (kDown != 0 || kHeld != 0 || std::abs(stickL.x) > 12000 || std::abs(stickL.y) > 12000 || mTouch ||
                menuPrevTouch) {
                frameChanged = true;
            }
            menuPrevTouch = mTouch;
            kDown = 0;  // nothing below gets this frame's input (a menu item may have opened the settings)
            kHeld = 0;
            stickL = HidAnalogStickState {};
        }
        if (menuExit) {
            logMsg("[exit] launcher menu -> exiting to hbmenu");
            break;
        }

        const bool settingsWasOpen = settingsOpen;
        if (settingsOpen) {
            const int n = static_cast<int>(settingsDefs.size());
            const bool sUp = (kHeld & HidNpadButton_Up) || (stickL.y > 16000);
            const bool sDown = (kHeld & HidNpadButton_Down) || (stickL.y < -16000);
            const int sDir = sUp ? -1 : (sDown ? 1 : 0);
            const double now = nowMs();
            if (sDir != 0 && (sDir != settingsHoldDir || now >= settingsHoldNext)) {
                settingsSel = (settingsSel + sDir + n) % n;
                settingsHoldNext = now + (sDir != settingsHoldDir ? 320.0 : 110.0);
            }
            settingsHoldDir = sDir;
            if (kDown & (HidNpadButton_Left | HidNpadButton_StickLLeft)) changeSetting(-1);
            if (kDown & (HidNpadButton_Right | HidNpadButton_StickLRight)) changeSetting(1);
            if (kDown & HidNpadButton_A) activateSetting();
            if (kDown & HidNpadButton_X) resetSetting();
            if (kDown & HidNpadButton_B) backSettings();
            if (settingsPage == 1 && (kDown & (HidNpadButton_L | HidNpadButton_R))) toggleControlsView();
            if (kDown & (HidNpadButton_ZR | HidNpadButton_Plus)) settingsOpen = false;

            HidTouchScreenState ts {};
            const bool sTouch = hidGetTouchScreenStates(&ts, 1) > 0 && ts.count > 0;
            if (sTouch) {
                settingsTouchX = static_cast<int>(ts.touches[0].x);
                settingsTouchY = static_cast<int>(ts.touches[0].y);
            } else if (settingsPrevTouch) {  // tap on release
                if (settingsCloseRect.contains(settingsTouchX, settingsTouchY)) {
                    backSettings();
                } else if (!settingsBoxRect.contains(settingsTouchX, settingsTouchY)) {
                    settingsOpen = false;
                } else {
                    for (size_t k = 0; k < settingsRowRects.size(); k++) {
                        if (settingsRowRects[k].contains(settingsTouchX, settingsTouchY)) {
                            settingsSel = static_cast<int>(k);
                            activateSetting();
                            break;
                        }
                    }
                }
            }
            if (kDown != 0 || kHeld != 0 || std::abs(stickL.x) > 12000 || std::abs(stickL.y) > 12000 ||
                sTouch || settingsPrevTouch) {
                frameChanged = true;
            }
            settingsPrevTouch = sTouch;
        }
        if (settingsWasOpen) {  // the list below gets no input while the settings are open
            kDown = 0;
            kHeld = 0;
            stickL = HidAnalogStickState {};
        }

        bool up = (kHeld & HidNpadButton_Up) || (stickL.y > 16000);
        bool down = (kHeld & HidNpadButton_Down) || (stickL.y < -16000);
        double tNow = nowMs();
        bool movedByPad = false;

        int dir = up ? -1 : (down ? 1 : 0);
        if (dir != 0) {
            if (dir != holdDir || (!prevUp && !prevDown)) {
                if (!games.empty()) {
                    selected = (selected + dir + static_cast<int>(games.size())) % static_cast<int>(games.size());
                    movedByPad = true;
                }
                holdDir = dir;
                holdNextMs = tNow + 320.0;
            } else if (tNow >= holdNextMs) {
                if (!games.empty()) {
                    selected = (selected + dir + static_cast<int>(games.size())) % static_cast<int>(games.size());
                    movedByPad = true;
                }
                holdNextMs = tNow + 95.0;
            }
        } else {
            holdDir = 0;
        }
        prevUp = up;
        prevDown = down;

        if ((kDown & HidNpadButton_L) && !games.empty()) {
            selected = std::max(0, selected - visibleRows);
            movedByPad = true;
        }
        if ((kDown & HidNpadButton_R) && !games.empty()) {
            selected = std::min(static_cast<int>(games.size()) - 1, selected + visibleRows);
            movedByPad = true;
        }
        if (kDown & HidNpadButton_X) {
            menuOpen = true;
            menuSel = games.empty() ? MenuRescan : MenuSettings;
            menuHoldDir = 0;
            menuPrevTouch = false;
            frameChanged = true;
        }
        if ((kDown & HidNpadButton_Y) && !games.empty()) {
            cycleSort();
        }
        // the D-Pad only: the stick scrolls the list and is easily pushed sideways
        if ((kDown & (HidNpadButton_Left | HidNpadButton_Right)) && !games.empty()) {
            cycleFilter(kDown & HidNpadButton_Left ? -1 : 1);
        }
        if ((kDown & HidNpadButton_StickL) && !allGames.empty()) {
            askSearch();
            frameChanged = true;
        }
        if (kDown & HidNpadButton_B) {
            clearSearch();
        }
        if ((kDown & HidNpadButton_StickR) && !games.empty()) {
            toggleFavorite();
        }
        if ((kDown & HidNpadButton_Minus) && !games.empty()) {
            toggleHidden();
        }
        if ((kDown & HidNpadButton_ZL) && !allGames.empty()) {
            toggleShowHidden();
        }
        if ((kDown & HidNpadButton_ZR) && !games.empty()) {
            openSettings();
        }
        if (kDown & HidNpadButton_Plus) {
            logMsg("[exit] user pressed Plus (+) -> exiting to hbmenu");
            break;
        }
        if ((kDown & HidNpadButton_A) && !games.empty()) {
            tryLaunchSelected();
            if (shouldLaunch) break;
        }

        int maxScroll = std::max(0, static_cast<int>(games.size()) - visibleRows);

        // Touchscreen tap + drag-to-scroll + scrollbar drag handling
        HidTouchScreenState touchState {};
        bool touchDown = false;
        int curTouchX = lastTouchX;
        int curTouchY = lastTouchY;
        if (!settingsWasOpen && !updWasOpen && !menuWasOpen && !menuOpen && !delOpen && !unpOpen &&
            hidGetTouchScreenStates(&touchState, 1) > 0 && touchState.count > 0) {
            touchDown = true;
            curTouchX = static_cast<int>(touchState.touches[0].x);
            curTouchY = static_cast<int>(touchState.touches[0].y);
        }

        if (touchDown && !prevTouchDown) {
            // Finger down
            touchStartX = curTouchX;
            touchStartY = curTouchY;
            touchPrevY = curTouchY;
            touchScrollAccum = 0.0f;
            touchDragged = false;
            touchOnScrollbar = (!games.empty() && maxScroll > 0 &&
                                curTouchX >= trackX - 12 && curTouchX <= trackX + trackW + 14 &&
                                curTouchY >= contentY && curTouchY <= contentY + contentH);
            touchStartedInList = (!games.empty() && !touchOnScrollbar &&
                                  curTouchX >= padX && curTouchX <= padX + listW &&
                                  curTouchY >= contentY && curTouchY <= contentY + contentH);
            if (touchOnScrollbar) {
                float frac = std::clamp(static_cast<float>(curTouchY - contentY) / std::max(1, contentH), 0.0f, 1.0f);
                scrollTop = std::clamp(static_cast<int>(std::round(frac * maxScroll)), 0, maxScroll);
                touchDragged = true;
            }
        } else if (touchDown && prevTouchDown) {
            // Finger held / dragging
            int totalDy = curTouchY - touchStartY;
            int totalDx = curTouchX - touchStartX;
            if (std::abs(totalDy) > 14 || std::abs(totalDx) > 20) {
                touchDragged = true;
            }
            if (touchOnScrollbar && maxScroll > 0) {
                float frac = std::clamp(static_cast<float>(curTouchY - contentY) / std::max(1, contentH), 0.0f, 1.0f);
                scrollTop = std::clamp(static_cast<int>(std::round(frac * maxScroll)), 0, maxScroll);
            } else if (touchStartedInList && touchDragged && maxScroll > 0) {
                int stepDy = curTouchY - touchPrevY;
                touchScrollAccum -= static_cast<float>(stepDy);
                constexpr float rowStepPx = static_cast<float>(rowH + rowGap);
                while (touchScrollAccum >= rowStepPx) {
                    if (scrollTop < maxScroll) scrollTop++;
                    touchScrollAccum -= rowStepPx;
                }
                while (touchScrollAccum <= -rowStepPx) {
                    if (scrollTop > 0) scrollTop--;
                    touchScrollAccum += rowStepPx;
                }
            }
            touchPrevY = curTouchY;
        } else if (!touchDown && prevTouchDown) {
            // Finger lifted: process tap only if it wasn't a scroll drag
            if (!touchDragged) {
                if (games.empty() && rescanBtnRect.contains(lastTouchX, lastTouchY)) {
                    rescan();
                } else if (!games.empty() && sortBtnRect.contains(lastTouchX, lastTouchY)) {
                    cycleSort();
                } else if (!games.empty() && filterBtnRect.contains(lastTouchX, lastTouchY)) {
                    cycleFilter(1);
                } else if (!games.empty() && favBtnRect.contains(lastTouchX, lastTouchY)) {
                    toggleFavorite();
                } else if (!games.empty() && hideBtnRect.contains(lastTouchX, lastTouchY)) {
                    toggleHidden();
                } else if (!games.empty() && settingsBtnRect.contains(lastTouchX, lastTouchY)) {
                    openSettings();
                } else if (!allGames.empty() && countRect.contains(lastTouchX, lastTouchY)) {
                    toggleShowHidden();
                } else if (!games.empty() && playBtnRect.contains(lastTouchX, lastTouchY)) {
                    tryLaunchSelected();
                    if (shouldLaunch) break;
                } else {
                    for (const auto& [idx, r] : cardRects) {
                        if (r.contains(lastTouchX, lastTouchY)) {
                            if (idx == selected) {
                                tryLaunchSelected();
                                if (shouldLaunch) break;
                            } else {
                                selected = idx;
                            }
                            break;
                        }
                    }
                    if (shouldLaunch) break;
                }
            }
            touchStartedInList = false;
            touchOnScrollbar = false;
            touchDragged = false;
            touchScrollAccum = 0.0f;
        }
        lastTouchX = curTouchX;
        lastTouchY = curTouchY;
        prevTouchDown = touchDown;

        // Clamp scrollTop; only auto-follow `selected` when navigated by gamepad/buttons
        if (scrollTop < 0) scrollTop = 0;
        if (scrollTop > maxScroll) scrollTop = maxScroll;
        if (movedByPad) {
            if (selected < scrollTop) scrollTop = selected;
            if (selected >= scrollTop + visibleRows) scrollTop = std::max(0, selected - visibleRows + 1);
        }

        // Visible game icons are decoded on the icon thread; finished ones are attached here
        if (iconLoader.collect(iconCache)) iconCacheDirty = true;
        int endIdx = std::min(static_cast<int>(games.size()), scrollTop + visibleRows);
        for (int i = scrollTop; i < endIdx; i++) {
            GameEntry& g = games[i];
            if (g.iconAttempted || g.iconPath.empty()) continue;
            auto it = iconCache.find(g.iconPath);
            if (it == iconCache.end()) {
                iconLoader.request(g.iconPath);
                continue;
            }
            g.iconAttempted = true;
            g.iconSmall = it->second.small;
            g.iconLarge = it->second.large;
            frameChanged = true;
        }

        const bool toastActive = !statusBanner.empty() && nowMs() < statusBannerUntil;
        if (toastActive != prevToastActive) {
            prevToastActive = toastActive;
            frameChanged = true;
        }
        if (frameChanged || (settingsOpen != settingsWasOpen) || (menuOpen != menuWasOpen) || kDown != 0 || kHeld != 0 ||
            std::abs(stickL.x) > 12000 || std::abs(stickL.y) > 12000 ||
            touchDown || prevTouchDown || scanThread.joinable()) {
            dirtyFrames = 3;
        }
        if (dirtyFrames <= 0) {
            svcSleepThread(16000000ULL);
            continue;
        }
        dirtyFrames--;

        // Render frame to 1280x720 linear framebuffer
        u32 stride = 0;
        u32* fbBuf = reinterpret_cast<u32*>(framebufferBegin(&fb, &stride));
        if (!fbBuf) continue;
        canvas.bind(fbBuf, SCREEN_W, SCREEN_H, static_cast<int>(stride));

        // Background
        canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x0d1018));

        // Header bar
        canvas.fillRect(0, 0, SCREEN_W, headerH, hexColor(0x141926));
        canvas.fillRect(0, headerH - 2, SCREEN_W, 2, hexColor(0x5c7cfa));

        font.drawText(canvas, "SW2RPGMGL v" SW2RPGMGL_VERSION, padX, 18, 28, hexColor(0xf1f5ff));
        font.drawText(canvas, "RPG Maker & WOLF RPG launcher for Switch 2",
                      padX, 56, 15, hexColor(0x8b98b8));

        char countBuf[320];
        const int nHidden = hiddenCount();
        if (!search.empty()) {
            snprintf(countBuf, sizeof(countBuf), "Search: %s  \xE2\x80\xA2  %zu of %zu Games", font.truncate(search, 17, 300).c_str(),
                     games.size(), allGames.size());
        } else if (state.filter != EngineFilter::All) {
            snprintf(countBuf, sizeof(countBuf), "%zu of %zu Games", games.size(), allGames.size());
        } else if (nHidden == 0) {
            snprintf(countBuf, sizeof(countBuf), "%zu Game%s Found", allGames.size(), allGames.size() == 1 ? "" : "s");
        } else if (showHidden) {
            snprintf(countBuf, sizeof(countBuf), "%zu Games  \xE2\x80\xA2  %d hidden shown (ZL)", allGames.size(), nHidden);
        } else {
            snprintf(countBuf, sizeof(countBuf), "%zu Game%s  \xE2\x80\xA2  %d hidden (ZL)", games.size(),
                     games.size() == 1 ? "" : "s", nHidden);
        }
        font.drawText(canvas, countBuf, SCREEN_W - padX, 24, 17, hexColor(0x9db4ff), FontRenderer::Align::Right);
        countRect = nHidden > 0 || showHidden ? Rect{SCREEN_W - padX - 330, 8, 330, 34} : Rect{};
        cardRects.clear();
        playBtnRect = {};
        rescanBtnRect = {};
        sortBtnRect = {};
        filterBtnRect = {};
        favBtnRect = {};
        hideBtnRect = {};
        settingsBtnRect = {};
        if (games.empty()) {
            font.drawText(canvas, font.truncate(launcherDir, 13, 460), SCREEN_W - padX, 54, 13,
                          hexColor(0x6f7d9d), FontRenderer::Align::Right);
        } else {
            const std::string sortText = std::string("Y  Sort: ") + sortModeLabel(state.sort);
            const int sw = 250, sh = 28;
            sortBtnRect = {SCREEN_W - padX - sw, 48, sw, sh};
            canvas.drawRoundedRect(sortBtnRect.x, sortBtnRect.y, sw, sh, 8, hexColor(0x1e2740), 1, hexColor(0x3a4a78));
            const bool filtered = state.filter != EngineFilter::All;
            filterBtnRect = {sortBtnRect.x - 10 - sw, 48, sw, sh};
            canvas.drawRoundedRect(filterBtnRect.x, filterBtnRect.y, sw, sh, 8, hexColor(filtered ? 0x2b3a68 : 0x1e2740), 1,
                                   hexColor(filtered ? 0x6c8cff : 0x3a4a78));
            font.drawText(canvas, std::string("<  Engine: ") + engineFilterLabel(state.filter) + "  >", filterBtnRect.x + sw / 2,
                          filterBtnRect.y + sh / 2, 14, hexColor(filtered ? 0xffffff : 0xc9d6ff), FontRenderer::Align::Center, true);
            font.drawText(canvas, sortText, sortBtnRect.x + sw / 2, sortBtnRect.y + sh / 2, 14, hexColor(0xc9d6ff),
                          FontRenderer::Align::Center, true);
        }

        if (games.empty()) {
            // Empty-state setup guide
            int boxW = 880;
            int boxH = 440;
            int bx = (SCREEN_W - boxW) / 2;
            int by = contentY + (contentH - boxH) / 2;
            canvas.drawRoundedRect(bx, by, boxW, boxH, 14, hexColor(0x151b2b), 2, hexColor(0x2d3958));
            font.drawText(canvas, "No RPG Maker Games Found", bx + 32, by + 28, 26, hexColor(0xffd166));
            font.drawText(canvas, "Copy any PC RPG Maker MV (www/) or VX Ace (Game.ini) game into a subfolder here:",
                          bx + 32, by + 70, 16, hexColor(0xc5d0ea));

            int codeY = by + 108;
            int codeH = 228;
            canvas.drawRoundedRect(bx + 32, codeY, boxW - 64, codeH, 8, hexColor(0x0c1019));
            std::vector<std::string> lines = {
                launcherDir + "/",
                "  |-- SW2RPGMGL.nro",
                "  |-- engines/  (mv-engine-switch2.nro, mkxp-z-switch2.nro)",
                "  |-- RPGVXAce/ (optional shared VX Ace RTP)",
                "  +-- games/",
                "      |-- my-mv-game/www/index.html",
                "      +-- my-vxace-game/Game.ini"
            };
            for (size_t i = 0; i < lines.size(); i++) {
                font.drawText(canvas, font.truncate(lines[i], 15, boxW - 100),
                              bx + 50, codeY + 14 + static_cast<int>(i) * 29, 15, hexColor(0x9ec5ff));
            }

            rescanBtnRect = {bx + 32, by + boxH - 68, 210, 44};
            canvas.drawRoundedRect(rescanBtnRect.x, rescanBtnRect.y, rescanBtnRect.w, rescanBtnRect.h,
                                   8, hexColor(0x334678));
            font.drawText(canvas, "X   Rescan SD Card",
                          rescanBtnRect.x + rescanBtnRect.w / 2, rescanBtnRect.y + rescanBtnRect.h / 2,
                          17, hexColor(0xffffff), FontRenderer::Align::Center, true);
        } else {
            // Two-column layout: left 6-row scrollable list (~62%) + right details panel (~36%)
            for (int i = scrollTop; i < endIdx; i++) {
                const GameEntry& g = games[i];
                int rowIdx = i - scrollTop;
                int cy = contentY + rowIdx * (rowH + rowGap);
                bool isSel = (i == selected);

                cardRects.push_back({i, {padX, cy, listW, rowH}});
                canvas.drawRoundedRect(padX, cy, listW, rowH, 12,
                                       isSel ? hexColor(0x1f2942) : (g.hidden ? hexColor(0x0f121b) : hexColor(0x141926)),
                                       isSel ? 3 : 1,
                                       isSel ? hexColor(0x6c8cff) : hexColor(0x232c43));

                if (isSel) {
                    canvas.drawRoundedRect(padX + 5, cy + 12, 5, rowH - 24, 2, hexColor(0x6c8cff));
                }

                // 56x56 icon or monogram
                int iconSize = 56;
                int ix = padX + 18;
                int iy = cy + (rowH - iconSize) / 2;
                if (g.iconSmall.valid()) {
                    canvas.blitImageRounded(g.iconSmall, ix, iy, 8);
                } else {
                    auto [bg, fg] = pickMonogramColors(g.folderName);
                    canvas.drawRoundedRect(ix, iy, iconSize, iconSize, 8, bg);
                    font.drawText(canvas, makeInitials(g.title, g.engine),
                                  ix + iconSize / 2, iy + iconSize / 2, 22, fg,
                                  FontRenderer::Align::Center, true);
                }

                // Engine badge pill
                std::string badge = engineBadgeLabel(g.engine);
                int badgeW = badge.size() > 4 ? 72 : (badge.size() == 4 ? 58 : 46);
                int badgeH = 24;
                int badgeX = padX + listW - badgeW - 16;
                int badgeY = cy + 13;
                auto [badgeBg, badgeFg] = engineBadgeColor(g.engine);
                canvas.drawRoundedRect(badgeX, badgeY, badgeW, badgeH, 6, badgeBg);
                font.drawText(canvas, badge, badgeX + badgeW / 2, badgeY + badgeH / 2, 12,
                              badgeFg, FontRenderer::Align::Center, true);
                if (g.hidden) {
                    const int hw = 66, hx = padX + listW - hw - 16;  // right edge as the engine badge
                    canvas.drawRoundedRect(hx, badgeY + badgeH + 8, hw, 22, 6, hexColor(0x3a2f45));
                    font.drawText(canvas, "HIDDEN", hx + hw / 2, badgeY + badgeH + 19, 11, hexColor(0xd8b8ff),
                                  FontRenderer::Align::Center, true);
                }

                // Title & metadata line
                int textX = ix + iconSize + 16;
                int textMaxW = badgeX - textX - 12;
                int titleX = textX;
                if (g.favorite) {
                    const std::string star = "\xE2\x98\x85 ";
                    font.drawText(canvas, star, titleX, cy + 13, 20, hexColor(0xffd166));
                    titleX += font.measureWidth(star, 20);
                }
                font.drawText(canvas, font.truncate(g.title, 20, textMaxW - (titleX - textX)), titleX, cy + 13, 20,
                              isSel ? hexColor(0xffffff) : (g.hidden ? hexColor(0x7d879f) : hexColor(0xdce4f7)));

                char metaBuf[256];
                if (g.engine == GameEngine::Unsupported) {
                    snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   not supported: %s", g.folderName.c_str(),
                             g.unsupportedWhy.c_str());
                } else if (g.engine == GameEngine::Packed) {
                    snprintf(metaBuf, sizeof(metaBuf), "%s.sw2zip   \xE2\x80\xA2   %.1f GB   \xE2\x80\xA2   %s",
                             g.folderName.c_str(), static_cast<double>(g.packBytes) / (1024.0 * 1024.0 * 1024.0),
                             g.unsupportedWhy.empty() ? "has to be unpacked" : g.unsupportedWhy.c_str());
                } else if (g.engine == GameEngine::MV || g.engine == GameEngine::MZ) {
                    if (g.saveCount > 0) {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   %d save%s   \xE2\x80\xA2   %d plugin%s",
                                 g.folderName.c_str(), g.saveCount, g.saveCount == 1 ? "" : "s",
                                 g.pluginCount, g.pluginCount == 1 ? "" : "s");
                    } else {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   no saves yet   \xE2\x80\xA2   %d plugin%s",
                                 g.folderName.c_str(), g.pluginCount, g.pluginCount == 1 ? "" : "s");
                    }
                } else if (g.engine == GameEngine::Wolf) {
                    if (g.saveCount > 0) {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   %d save%s   \xE2\x80\xA2   woditor arm64",
                                 g.folderName.c_str(), g.saveCount, g.saveCount == 1 ? "" : "s");
                    } else {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   no saves yet   \xE2\x80\xA2   woditor arm64",
                                 g.folderName.c_str());
                    }
                } else if (g.engine == GameEngine::EasyRPG) {
                    if (g.saveCount > 0) {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   %d save%s   \xE2\x80\xA2   EasyRPG",
                                 g.folderName.c_str(), g.saveCount, g.saveCount == 1 ? "" : "s");
                    } else {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   no saves yet   \xE2\x80\xA2   EasyRPG",
                                 g.folderName.c_str());
                    }
                } else {
                    if (g.saveCount > 0) {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   %d save%s   \xE2\x80\xA2   mkxp-z runtime",
                                 g.folderName.c_str(), g.saveCount, g.saveCount == 1 ? "" : "s");
                    } else {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   no saves yet   \xE2\x80\xA2   mkxp-z runtime",
                                 g.folderName.c_str());
                    }
                }
                if (!g.packParts.empty() && g.engine != GameEngine::Packed) {  // "<Game>/ ..." -> "<Game>.sw2zip ..."
                    const std::string rest = std::string(metaBuf).substr(std::min(strlen(metaBuf), g.folderName.size() + 1));
                    snprintf(metaBuf, sizeof(metaBuf), "%s.sw2zip%s", g.folderName.c_str(), rest.c_str());
                }
                font.drawText(canvas, font.truncate(metaBuf, 14, listW - (textX - padX) - (g.hidden ? 94 : 20)),
                              textX, cy + 46, 14, isSel ? hexColor(0x9eb4e8) : hexColor(0x73809e));
            }

            // Scrollbar (also touch-draggable)
            if (static_cast<int>(games.size()) > visibleRows) {
                int trackH = contentH;
                canvas.fillRect(trackX, contentY, trackW, trackH, hexColor(0x1d2436));
                int thumbH = std::max(32, (visibleRows * trackH) / static_cast<int>(games.size()));
                int maxSc = std::max(1, static_cast<int>(games.size()) - visibleRows);
                int thumbY = contentY + (scrollTop * (trackH - thumbH)) / maxSc;
                canvas.fillRect(trackX, thumbY, trackW, thumbH,
                                touchOnScrollbar ? hexColor(0x8aa4ff) : hexColor(0x5c7cfa));
            }

            // Right details panel
            if (selected >= 0 && selected < static_cast<int>(games.size())) {
                const GameEntry& sel = games[selected];
                canvas.drawRoundedRect(detailX, contentY, detailW, contentH, 14,
                                       hexColor(0x141926), 2, hexColor(0x252f49));

                int bigIcon = 112;
                int bix = detailX + (detailW - bigIcon) / 2;
                int biy = contentY + 26;
                if (sel.iconLarge.valid()) {
                    canvas.blitImageRounded(sel.iconLarge, bix, biy, 14);
                } else {
                    auto [bg, fg] = pickMonogramColors(sel.folderName);
                    canvas.drawRoundedRect(bix, biy, bigIcon, bigIcon, 14, bg);
                    font.drawText(canvas, makeInitials(sel.title, sel.engine),
                                  bix + bigIcon / 2, biy + bigIcon / 2, 42, fg,
                                  FontRenderer::Align::Center, true);
                }

                int dPad = 24;
                int dMaxW = detailW - dPad * 2;
                font.drawText(canvas, font.truncate(sel.title, 21, dMaxW),
                              detailX + detailW / 2, biy + bigIcon + 18, 21, hexColor(0xffffff),
                              FontRenderer::Align::Center);
                font.drawText(canvas, font.truncate(sel.packParts.empty() ? "Folder: " + sel.folderName + "/" : "Plays from: " + sel.folderName + ".sw2zip", 14, dMaxW),
                              detailX + detailW / 2, biy + bigIcon + 50, 14, hexColor(0x8294be),
                              FontRenderer::Align::Center);

                bool engineReady = (sel.engine == GameEngine::Unsupported) ? false
                    : (sel.engine == GameEngine::Packed) ? true
                    : (sel.engine == GameEngine::MV)
                    ? !mvEnginePath.empty()
                    : (sel.engine == GameEngine::MZ)
                        ? !mzEnginePath.empty()
                        : (sel.engine == GameEngine::Wolf)
                            ? !wolfEnginePath.empty()
                            : (sel.engine == GameEngine::EasyRPG)
                                ? !easyrpgEnginePath.empty()
                                : !mkxpzEnginePath.empty();

                char savesStr[48], pluginsStr[48];
                snprintf(savesStr, sizeof(savesStr), "%d save file%s", sel.saveCount, sel.saveCount == 1 ? "" : "s");
                snprintf(pluginsStr, sizeof(pluginsStr), "%d enabled", sel.pluginCount);

                std::vector<std::pair<std::string, std::string>> rows;
                if (sel.engine == GameEngine::Unsupported) {
                    rows = {
                        {"Status", "Not supported"},
                        {"Why", "Compiled game code (game.bin)"},
                        {"Engine", "NW.js, code as a V8 snapshot"},
                    };
                } else if (sel.engine == GameEngine::Packed) {
                    char sizeStr[64];
                    snprintf(sizeStr, sizeof(sizeStr), "%.1f GB in %zu archive%s",
                             static_cast<double>(sel.packBytes) / (1024.0 * 1024.0 * 1024.0), sel.packParts.size(),
                             sel.packParts.size() == 1 ? "" : "s");
                    rows = {
                        {"Status", "Packed (.sw2zip)"},
                        {"Size", sizeStr},
                        {"Start", sel.unsupportedWhy.empty() ? "A unpacks it, then starts it" : "Not possible: archive not complete"},
                        {"All at once", "X menu: Unpack All Packed Games"},
                    };
                } else if (sel.engine == GameEngine::MV) {
                    rows = {
                        {"Engine", engineFullLabel(sel.engine)},
                        {"Runtime", engineReady ? "mv-engine-switch2.nro ready" : "Missing mv-engine-switch2.nro!"},
                        {"Saves", savesStr},
                        {"Plugins", pluginsStr},
                        {"Assets", sel.encrypted ? "Encrypted (.rpgmvp/.rpgmvo)" : "Unencrypted"},
                    };
                } else if (sel.engine == GameEngine::MZ) {
                    rows = {
                        {"Engine", engineFullLabel(sel.engine)},
                        {"Runtime", engineReady ? "mz-engine-switch2.nro ready" : "Missing mz-engine-switch2.nro!"},
                        {"Saves", savesStr},
                        {"Plugins", pluginsStr},
                        {"Assets", sel.encrypted ? "Encrypted (.png_/.ogg_)" : "Unencrypted"},
                    };
                } else if (sel.engine == GameEngine::EasyRPG) {
                    rows = {
                        {"Engine", engineFullLabel(sel.engine)},
                        {"Runtime", engineReady ? "easyrpg-switch2.nro ready" : "Missing easyrpg-switch2.nro!"},
                        {"Saves", savesStr},
                        {"Save Path", sel.folderName + "/"},
                    };
                } else if (sel.engine == GameEngine::Wolf) {
                    rows = {
                        {"Engine", engineFullLabel(sel.engine)},
                        {"Runtime", engineReady ? "wolf-engine-switch2.nro ready" : "Missing wolf-engine-switch2.nro!"},
                        {"Saves", savesStr},
                        {"Archive", sel.encrypted ? "Packed (.wolf)" : "Unpacked Data/"},
                        {"Save Path", sel.folderName + "/Save/"},
                    };
                } else {
                    rows = {
                        {"Engine", engineFullLabel(sel.engine)},
                        {"Runtime", engineReady ? "mkxp-z-switch2.nro ready" : "Missing mkxp-z-switch2.nro!"},
                        {"Saves", savesStr},
                        {"Archive", sel.encrypted ? "Encrypted (.rgss3a/.rgss)" : "Unpacked Data/"},
                        {"Save Path", sel.folderName + "/"},
                    };
                }

                rows.push_back({"Last Played", formatPlayDate(sel.lastPlayed)});

                int infoStartY = biy + bigIcon + 86;
                for (size_t r = 0; r < rows.size(); r++) {
                    int ry = infoStartY + static_cast<int>(r) * 30;
                    font.drawText(canvas, rows[r].first, detailX + dPad, ry, 14, hexColor(0x6f7e9e));
                    Color valCol = hexColor(0xd3ddf5);
                    if (rows[r].first == "Runtime") {
                        valCol = engineReady ? hexColor(0x7ee7a8) : hexColor(0xff6b7a);
                    }
                    font.drawText(canvas, font.truncate(rows[r].second, 14, (dMaxW * 68) / 100),
                                  detailX + detailW - dPad, ry, 14, valCol, FontRenderer::Align::Right);
                }

                // Favorite, hide / unhide, settings
                const int thirdW = (detailW - dPad * 2 - 16) / 3;
                const int btnY = contentY + contentH - 116;
                favBtnRect = {detailX + dPad, btnY, thirdW, 34};
                hideBtnRect = {detailX + dPad + thirdW + 8, btnY, thirdW, 34};
                settingsBtnRect = {detailX + dPad + (thirdW + 8) * 2, btnY, thirdW, 34};
                auto smallBtn = [&](const Rect& br, const char* text, Color col) {
                    canvas.drawRoundedRect(br.x, br.y, br.w, br.h, 8, hexColor(0x1a2133), 1, hexColor(0x2f3a58));
                    font.drawText(canvas, text, br.x + br.w / 2, br.y + br.h / 2, 14, col, FontRenderer::Align::Center, true);
                };
                smallBtn(favBtnRect, "R3  Favorite", sel.favorite ? hexColor(0xffd166) : hexColor(0xaab6d6));
                smallBtn(hideBtnRect, sel.hidden ? "(-)  Unhide" : "(-)  Hide", hexColor(0xaab6d6));
                smallBtn(settingsBtnRect, "ZR  Settings", hexColor(0xaab6d6));

                // Launch button
                playBtnRect = {detailX + dPad, contentY + contentH - 74, detailW - dPad * 2, 50};
                canvas.drawRoundedRect(playBtnRect.x, playBtnRect.y, playBtnRect.w, playBtnRect.h,
                                       10, engineReady ? hexColor(0x4c6ef5) : hexColor(0x4a3040));
                font.drawText(canvas, sel.engine == GameEngine::Packed ? (sel.unsupportedWhy.empty() ? "A   Unpack" : "Not Complete")
                                     : sel.engine == GameEngine::Unsupported ? "Not Supported"
                                     : engineReady ? "A   Launch Game" : "Engine NRO Missing",
                              playBtnRect.x + playBtnRect.w / 2, playBtnRect.y + playBtnRect.h / 2,
                              20, hexColor(0xffffff), FontRenderer::Align::Center, true);
            }
        }

        // Transient toast banner
        settingsRowRects.clear();
        settingsBoxRect = {};
        settingsCloseRect = {};
        if (settingsOpen) {
            GameEntry* sg = findGame(allGames, settingsId);
            canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x05070c, 200));
            const int rowHS = dialogRowH(settingsPage == 1 ? 36 : 44, static_cast<int>(settingsDefs.size()), 170);
            const int boxW = 760;
            const int boxH = 150 + static_cast<int>(settingsDefs.size()) * rowHS + 20;
            const int bx = (SCREEN_W - boxW) / 2;
            const int by = dialogY(boxH);
            settingsBoxRect = {bx, by, boxW, boxH};
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0x5c7cfa));
            font.drawText(canvas,
                          settingsPage == 0 ? "Game Settings"
                          : settingsPage == 2 ? "Advanced Settings"
                                            : (g_ctlView == 0 ? "Controls - Controller" : "Controls - Keyboard"),
                          bx + 28, by + 22, 24, hexColor(0xffffff));
            if (sg) {
                font.drawText(canvas, font.truncate(sg->title, 16, boxW - 180), bx + 28, by + 58, 16, hexColor(0x9db4ff));
                font.drawText(canvas,
                              settingsPage == 1
                                  ? std::string(g_ctlView == 0
                                                    ? "What each button does. Holding (-) always opens the Quick Menu."
                                                    : "A keyboard key the button presses instead.")
                                  : settingsPage == 2
                                  ? std::string("Rarely needed. The defaults fit almost every game.")
                                  : font.truncate(sg->folderName + "/" + kGameCfgName, 13, boxW - 56),
                              bx + 28, by + 84, 13, hexColor(0x6f7e9e));
            }
            settingsCloseRect = {bx + boxW - 118, by + 18, 96, 34};
            canvas.drawRoundedRect(settingsCloseRect.x, settingsCloseRect.y, settingsCloseRect.w, settingsCloseRect.h, 8,
                                   hexColor(0x1e2740), 1, hexColor(0x3a4a78));
            font.drawText(canvas, settingsPage != 0 ? "B  Back" : "B  Close", settingsCloseRect.x + settingsCloseRect.w / 2,
                          settingsCloseRect.y + settingsCloseRect.h / 2, 14, hexColor(0xc9d6ff),
                          FontRenderer::Align::Center, true);
            for (size_t k = 0; k < settingsDefs.size(); k++) {
                const SettingDef& d = settingsDefs[k];
                const int ry = by + 116 + static_cast<int>(k) * rowHS;
                const Rect rr {bx + 20, ry, boxW - 40, rowHS - 6};
                settingsRowRects.push_back(rr);
                const bool on = static_cast<int>(k) == settingsSel;
                canvas.drawRoundedRect(rr.x, rr.y, rr.w, rr.h, 8, on ? hexColor(0x1f2942) : hexColor(0x171d2c),
                                       on ? 2 : 1, on ? hexColor(0x6c8cff) : hexColor(0x232c43));
                const int cy = rr.y + rr.h / 2;
                if (d.kind == SettingDef::ResetAll) {
                    font.drawText(canvas, d.label, rr.x + rr.w / 2, cy, 15, hexColor(0xffb4be),
                                  FontRenderer::Align::Center, true);
                    continue;
                }
                font.drawText(canvas, d.label, rr.x + 16, cy, 15, hexColor(0x8b98b8), FontRenderer::Align::Left, true);
                bool isSet = !d.key.empty() && jsonGet(settingsCfg.root, d.key) != nullptr;
                if (d.kind == SettingDef::Button) {
                    isSet = !keyTarget(settingsCfg.root, d.key).empty() ||
                            (g_ctlView == 0 && !buttonTarget(settingsCfg.root, d.key).empty());
                }
                if (d.kind == SettingDef::ControlsView) isSet = true;
                if (d.kind == SettingDef::Controls) isSet = changedButtonCount(settingsCfg.root) > 0;
                if (d.kind == SettingDef::Advanced) isSet = changedAdvancedCount(settingsCfg.root) > 0;
                std::string val = settingValueText(settingsCfg.root, d, sg ? sg->baseTitle : "");
                if ((d.kind == SettingDef::Choice || d.kind == SettingDef::Button || d.kind == SettingDef::ControlsView) && on) {
                    val = "<  " + val + "  >";
                }
                font.drawText(canvas, font.truncate(val, 15, rr.w - 200), rr.x + rr.w - 16, cy, 15,
                              isSet ? hexColor(0xffffff) : hexColor(0x9aa8c7), FontRenderer::Align::Right, true);
            }
            font.drawText(canvas,
                          settingsPage == 1
                              ? "L/R: Controller / Keyboard   \xE2\x80\xA2   Left/Right or A: Change   \xE2\x80\xA2   X: Default   "
                                "\xE2\x80\xA2   B: Back"
                              : settingsPage == 2
                              ? "Up/Down: Select   \xE2\x80\xA2   Left/Right or A: Change   \xE2\x80\xA2   X: Default   "
                                "\xE2\x80\xA2   B: Back"
                              : "Up/Down: Select   \xE2\x80\xA2   Left/Right or A: Change   \xE2\x80\xA2   A on Name: Keyboard   "
                                "\xE2\x80\xA2   X: Default",
                          SCREEN_W / 2, by + boxH - 22, 13, hexColor(0x6f7e9e), FontRenderer::Align::Center, true);
        }

        menuRowRects.clear();
        menuBoxRect = {};
        if (menuOpen) {
            const bool hasGame = !games.empty();
            canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x05070c, 200));
            const int rowHM = dialogRowH(48, MenuCount, 164);
            const int boxW = 640;
            const int boxH = 120 + MenuCount * rowHM + 44;
            const int bx = (SCREEN_W - boxW) / 2;
            const int by = dialogY(boxH);
            menuBoxRect = {bx, by, boxW, boxH};
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0x5c7cfa));
            font.drawText(canvas, "Menu", bx + 28, by + 22, 24, hexColor(0xffffff));
            char ver[48];
            snprintf(ver, sizeof(ver), "SW2RPGMGL v%s", SW2_UPDATE_SELF_VERSION);
            font.drawText(canvas, ver, bx + boxW - 28, by + 34, 14, hexColor(0x6f7e9e), FontRenderer::Align::Right, true);
            const std::string gameTitle = hasGame ? games[selected].title : std::string("No game selected");
            font.drawText(canvas, font.truncate(gameTitle, 16, boxW - 56), bx + 28, by + 62, 16, hexColor(0x9db4ff));
            const int ust = updater.state();
            for (int k = 0; k < MenuCount; k++) {
                const int ry = by + 104 + k * rowHM;
                const Rect rr {bx + 20, ry, boxW - 40, rowHM - 6};
                menuRowRects.push_back(rr);
                const bool on = k == menuSel;
                const bool en = k == MenuUnpack ? hasGame && canUnpack(games[selected])
                                                : hasGame || (k != MenuSettings && k != MenuFavorite && k != MenuHide && k != MenuDelete);
                canvas.drawRoundedRect(rr.x, rr.y, rr.w, rr.h, 8, on ? hexColor(0x1f2942) : hexColor(0x171d2c),
                                       on ? 2 : 1, on ? hexColor(0x6c8cff) : hexColor(0x232c43));
                std::string label, value;
                switch (k) {
                    case MenuSettings: label = "Game Settings"; value = "ZR"; break;
                    case MenuFavorite:
                        label = hasGame && games[selected].favorite ? "Remove From Favorites" : "Add to Favorites";
                        value = "R3";
                        break;
                    case MenuHide:
                        label = hasGame && games[selected].hidden ? "Unhide This Game" : "Hide This Game";
                        value = "(-)";
                        break;
                    case MenuUnpack: label = "Unpack This Game"; value = en ? ".sw2zip" : ""; break;
                    case MenuDelete: label = "Delete This Game"; break;
                    case MenuShowHidden: label = "Show Hidden Games"; value = showHidden ? "On" : "Off"; break;
                    case MenuSort: label = "Sort By"; value = sortModeLabel(state.sort); break;
                    case MenuSearch: label = "Search"; value = search.empty() ? "L3" : font.truncate(search, 15, 300); break;
                    case MenuFilter: label = "Show Engine"; value = engineFilterLabel(state.filter); break;
                    case MenuLog: label = "Log (All Games)"; value = logAllAdvanced ? "Advanced" : "Basic"; break;
                    case MenuRescan: label = "Rescan SD Card"; break;
                    case MenuUnpackAll: {
                        label = "Unpack All Packed Games";
                        int n = 0;
                        for (const auto& g : allGames) n += canUnpack(g) ? 1 : 0;
                        value = n ? std::to_string(n) : "None";
                        break;
                    }
                    case MenuUpdate:
                        label = "Check for Updates";
                        if (ust == Updater::Checking || ust == Updater::Idle) value = "Checking\xE2\x80\xA6";
                        else if (ust == Updater::UpToDate) value = "Up to date";
                        else if (ust == Updater::CheckFailed) value = "No connection";
                        else if (ust == Updater::Available) value = updater.tag() + " available";
                        break;
                    case MenuExit: label = "Back to Homebrew Menu"; value = "+"; break;
                }
                const int cy = rr.y + rr.h / 2;
                font.drawText(canvas, label, rr.x + 16, cy, 16, en ? hexColor(0xe5edff) : hexColor(0x4a556e),
                              FontRenderer::Align::Left, true);
                if (!value.empty()) {
                    const bool setting = k == MenuShowHidden || k == MenuFilter || k == MenuSort || k == MenuLog;
                    if (setting && on) value = "<  " + value + "  >";
                    const Color vc = !en ? hexColor(0x3a4560)
                                        : setting ? hexColor(0xffffff)
                                        : (k == MenuUpdate && ust == Updater::Available) ? hexColor(0x7ee2b8)
                                        : hexColor(0x6f7e9e);
                    font.drawText(canvas, value, rr.x + rr.w - 16, cy, 15, vc, FontRenderer::Align::Right, true);
                }
            }
            font.drawText(canvas,
                          "Up/Down: Select   \xE2\x80\xA2   A: Choose   \xE2\x80\xA2   Left/Right: Change   \xE2\x80\xA2   B: Close",
                          SCREEN_W / 2, by + boxH - 24, 13, hexColor(0x6f7e9e), FontRenderer::Align::Center, true);
        }

        if (updOpen) {
            const int st = updater.state();
            const std::string tag = updater.tag();
            canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x05070c, 200));
            const int boxW = 840, boxH = 480;
            const int bx = (SCREEN_W - boxW) / 2, by = (SCREEN_H - boxH) / 2;
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0x5c7cfa));
            auto bar = [&](int y, double frac) {
                const int bw = boxW - 96;
                frac = std::max(0.0, std::min(1.0, frac));
                canvas.drawRoundedRect(bx + 48, y, bw, 18, 9, hexColor(0x1e2740), 1, hexColor(0x3a4a78));
                if (frac > 0) canvas.drawRoundedRect(bx + 48, y, std::max(18, static_cast<int>(bw * frac)), 18, 9, hexColor(0x5c7cfa));
            };
            std::string title, sub, sub2, hint;
            char buf[200];
            const double mb = static_cast<double>(updater.size()) / (1024.0 * 1024.0);
            switch (st) {
                case Updater::Available:
                    title = "Update available: SW2RPGMGL " + tag;
                    snprintf(buf, sizeof(buf), "You have v%s  \xE2\x80\xA2  download %.0f MB", SW2_UPDATE_SELF_VERSION, mb);
                    sub = buf;
                    hint = "A: Download and install   \xE2\x80\xA2   B: Later";
                    break;
                case Updater::Downloading:
                    title = "Downloading " + tag + "\xE2\x80\xA6";
                    snprintf(buf, sizeof(buf), "%.1f / %.1f MB", static_cast<double>(updater.downloaded()) / (1024.0 * 1024.0), mb);
                    sub = buf;
                    hint = "B: Cancel";
                    break;
                case Updater::Verifying:
                    title = "Checking the download\xE2\x80\xA6";
                    hint = "Please wait";
                    break;
                case Updater::Unpacking:
                    title = "Unpacking and checking the files\xE2\x80\xA6";
                    snprintf(buf, sizeof(buf), "%d / %d files", updater.unpackDone(), updater.unpackTotal());
                    sub = buf;
                    hint = "Please wait";
                    break;
                case Updater::Installing:
                    title = "Installing " + tag + "\xE2\x80\xA6";
                    hint = "Please wait \xE2\x80\x93 don't turn off the Switch";
                    break;
                case Updater::Done:
                    title = "Updated to " + tag;
                    sub = "Restarting the launcher\xE2\x80\xA6";
                    break;
                case Updater::Cancelled:
                    title = "Download cancelled";
                    sub = "Nothing was changed.";
                    hint = "A / B: Close";
                    break;
                default:  // Failed
                    title = "Update failed";
                    sub = updater.error();
                    sub2 = updater.installStarted()
                               ? "Some files were already replaced: if a game doesn't start, install the release zip by hand."
                               : "Nothing was changed.";
                    hint = "A / B: Close";
                    break;
            }
            font.drawText(canvas, font.truncate(title, 24, boxW - 64), bx + 32, by + 26, 24, hexColor(0xffffff));
            if (!sub.empty()) font.drawText(canvas, font.truncate(sub, 16, boxW - 64), bx + 32, by + 66, 16, hexColor(0x9db4ff));
            if (!sub2.empty()) font.drawText(canvas, font.truncate(sub2, 14, boxW - 64), bx + 32, by + 96, 14, hexColor(0x8b98b8));
            if (!updWasShown) updScroll = 0;  // the dialog starts at the top of the notes each time
            bool notesScroll = false;
            if (st == Updater::Available) {
                // the notes as drawn lines: headings, and bullets wrapped after the dot
                struct NoteLine { std::string text; bool heading; bool dot; int h; };
                std::vector<NoteLine> lines;
                const std::string dot = "\xE2\x80\xA2  ";
                const int x0 = bx + 44, indent = font.measureWidth(dot, 14), maxW = boxW - 88 - indent;
                for (const std::string& ln : updater.notes()) {
                    if (ln.rfind(dot, 0) != 0) {
                        lines.push_back({font.truncate(ln, 16, boxW - 80), true, false, 28});
                        continue;
                    }
                    std::string rest = ln.substr(dot.size());
                    bool first = true;
                    while (!rest.empty()) {
                        std::string lineText;
                        size_t used = 0;
                        while (used < rest.size()) {
                            size_t next = rest.find(' ', used + 1);
                            if (next == std::string::npos) next = rest.size();
                            if (!lineText.empty() && font.measureWidth(rest.substr(0, next), 14) > maxW) break;
                            lineText = rest.substr(0, next);
                            used = next;
                        }
                        rest = used < rest.size() ? rest.substr(used + 1) : std::string();
                        lines.push_back({font.truncate(lineText, 14, maxW), false, first, 24});
                        first = false;
                    }
                    if (!lines.empty()) lines.back().h += 4;  // a little space between bullets
                }
                const int top = by + 112;
                const int yMax = by + boxH - 70;  // above the button hint
                // the first start line from which the last line is still drawn (a line is drawn when its top <= yMax)
                const int n = static_cast<int>(lines.size());
                int below = 0;  // height of the lines from start to the second-to-last one
                for (int i = 0; i + 1 < n; i++) below += lines[i].h;
                int firstFit = 0;
                while (firstFit + 1 < n && top + below > yMax) below -= lines[firstFit++].h;
                updScrollMax = firstFit;
                updScroll = std::clamp(updScroll, 0, updScrollMax);
                notesScroll = updScrollMax > 0;
                int y = top;
                for (size_t i = static_cast<size_t>(updScroll); i < lines.size(); i++) {
                    if (y > yMax) break;
                    const NoteLine& nl = lines[i];
                    if (nl.heading) {
                        font.drawText(canvas, nl.text, bx + 32, y, 16, hexColor(0xc9d6ff));
                    } else {
                        if (nl.dot) font.drawText(canvas, dot, x0, y, 14, hexColor(0x9aa8c7));
                        font.drawText(canvas, nl.text, x0 + indent, y, 14, hexColor(0x9aa8c7));
                    }
                    y += nl.h;
                }
                if (notesScroll) {  // more above / below
                    if (updScroll > 0) {
                        font.drawText(canvas, "\xE2\x96\xB2", bx + boxW - 32, top, 14, hexColor(0x6f7e9e),
                                      FontRenderer::Align::Right);
                    }
                    if (updScroll < updScrollMax) {
                        font.drawText(canvas, "\xE2\x96\xBC", bx + boxW - 32, yMax, 14, hexColor(0x6f7e9e),
                                      FontRenderer::Align::Right);
                    }
                    hint = "Up/Down: Scroll   \xE2\x80\xA2   " + hint;
                }
            } else if (st == Updater::Downloading) {
                bar(by + 140, updater.size() ? static_cast<double>(updater.downloaded()) / static_cast<double>(updater.size()) : 0);
            } else if (st == Updater::Unpacking) {
                bar(by + 140, updater.unpackTotal() ? static_cast<double>(updater.unpackDone()) / updater.unpackTotal() : 0);
            } else if (st == Updater::Verifying || st == Updater::Installing || st == Updater::Done) {
                bar(by + 140, 1.0);
            }
            if (!hint.empty()) {
                font.drawText(canvas, hint, SCREEN_W / 2, by + boxH - 30, 15, hexColor(0x9aa8c7), FontRenderer::Align::Center, true);
            }
        }
        updWasShown = updOpen;

        if (delOpen) {
            canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x05070c, 200));
            const int boxW = 760, boxH = 280;
            const int bx = (SCREEN_W - boxW) / 2, by = (SCREEN_H - boxH) / 2;
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0xe0566e));
            std::string title, hint;
            for (const auto& g : allGames) if (g.id == delId) title = g.title;
            if (deleter.state() == GameDeleter::Idle) {
                font.drawText(canvas, font.truncate("Delete " + title + "?", 24, boxW - 64), bx + 32, by + 26, 24,
                              hexColor(0xffffff));
                font.drawText(canvas, font.truncate(delWhat, 16, boxW - 64), bx + 32, by + 70, 16, hexColor(0x9db4ff));
                font.drawText(canvas, "X   Delete the game, keep its saves and settings", bx + 32, by + 112, 17, hexColor(0xe5edff));
                font.drawText(canvas, "Y   Delete everything, its saves too", bx + 32, by + 144, 17, hexColor(0xffb3c1));
                font.drawText(canvas, "This cannot be undone.", bx + 32, by + 184, 15, hexColor(0x9aa8c7));
                hint = "X: Keep saves   \xE2\x80\xA2   Y: Delete everything   \xE2\x80\xA2   B: Cancel";
            } else {
                font.drawText(canvas, font.truncate("Deleting " + title + "\xE2\x80\xA6", 24, boxW - 64), bx + 32, by + 26, 24,
                              hexColor(0xffffff));
                char buf[96];
                snprintf(buf, sizeof(buf), "%llu files removed", (unsigned long long)deleter.files());
                font.drawText(canvas, buf, bx + 32, by + 70, 16, hexColor(0x9db4ff));
                hint = "Please wait";
            }
            font.drawText(canvas, hint, SCREEN_W / 2, by + boxH - 30, 15, hexColor(0x9aa8c7), FontRenderer::Align::Center, true);
        }

        if (unpOpen && !updOpen) {
            const int us = unpacker.state();
            canvas.fillRect(0, 0, SCREEN_W, SCREEN_H, hexColor(0x05070c, 200));
            const int boxW = 840, boxH = 400;
            const int bx = (SCREEN_W - boxW) / 2, by = (SCREEN_H - boxH) / 2;
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0x5c7cfa));
            const double MB = 1024.0 * 1024.0;
            std::string title, sub, sub2, hint;
            bool sub2Warn = false;
            char buf[200];
            std::vector<std::string> errs;
            if (us == GameUnpacker::Idle) {
                uint64_t total = 0;
                size_t parts = 0;
                for (const auto& p : unpPacks) {
                    total += p.archiveBytes;
                    parts += p.parts.size();
                }
                if (!unpLaunchId.empty()) {
                    title = "Unpack " + unpPacks.front().name + "?";
                    snprintf(buf, sizeof(buf), "%.1f GB in %zu archive%s",
                             static_cast<double>(total) / (MB * 1024.0), parts, parts == 1 ? "" : "s");
                    hint = "A: Unpack   \xE2\x80\xA2   B: Cancel";
                } else {
                    snprintf(buf, sizeof(buf), "Unpack %zu packed game%s?", unpPacks.size(), unpPacks.size() == 1 ? "" : "s");
                    title = buf;
                    snprintf(buf, sizeof(buf), "%.1f GB in %zu archive%s", static_cast<double>(total) / (MB * 1024.0), parts,
                             parts == 1 ? "" : "s");
                    hint = "A: Unpack all   \xE2\x80\xA2   B: Cancel";
                }
                sub = buf;
                // Space: an archive is deleted only after its game is unpacked, so each game needs its full size free
                // (plus cluster overhead, checked per game before it starts, and a reserve that is never used)
                const int64_t freeNow = sdFreeBytes();
                uint64_t largest = 0;
                for (const auto& p : unpPacks) largest = std::max<uint64_t>(largest, p.archiveBytes);
                if (freeNow >= 0 && static_cast<uint64_t>(freeNow) < largest + kUnpackReserve) {
                    snprintf(buf, sizeof(buf), "Not enough free space: %.1f GB free on the SD card, at least %.1f GB needed.",
                             static_cast<double>(freeNow) / (MB * 1024.0),
                             static_cast<double>(largest + kUnpackReserve) / (MB * 1024.0));
                    sub2 = buf;
                    sub2Warn = true;
                } else if (freeNow >= 0) {
                    snprintf(buf, sizeof(buf), "%.1f GB free. Each archive is deleted as soon as its game is unpacked.",
                             static_cast<double>(freeNow) / (MB * 1024.0));
                    sub2 = buf;
                } else {
                    sub2 = "Large games can take a few minutes. Each archive is deleted as soon as its game is unpacked.";
                }
            } else if (us == GameUnpacker::Running) {
                snprintf(buf, sizeof(buf), "Unpacking %d / %d: ", unpacker.gameIndex() + 1, unpacker.gameCount());
                title = buf + unpacker.current();
                snprintf(buf, sizeof(buf), "%llu / %llu files   \xE2\x80\xA2   %.0f / %.0f MB",
                         (unsigned long long)unpacker.filesDone(), (unsigned long long)unpacker.filesTotal(),
                         static_cast<double>(unpacker.bytesDone()) / MB, static_cast<double>(unpacker.bytesTotal()) / MB);
                sub = buf;
                hint = unpacker.cancelled() ? "Stopping after this file\xE2\x80\xA6" : "B: Cancel (the archives are kept)";
            } else {
                errs = unpacker.errors();
                snprintf(buf, sizeof(buf), "%d of %d game%s unpacked", unpacker.okCount(), unpacker.gameCount(),
                         unpacker.gameCount() == 1 ? "" : "s");
                title = unpacker.cancelled() ? std::string("Cancelled: ") + buf : buf;
                if (errs.empty() && !unpacker.cancelled()) sub = "The games are in the list now.";
                hint = "A / B: Close";
            }
            font.drawText(canvas, font.truncate(title, 24, boxW - 64), bx + 32, by + 26, 24, hexColor(0xffffff));
            if (!sub.empty()) font.drawText(canvas, font.truncate(sub, 16, boxW - 64), bx + 32, by + 66, 16, hexColor(0x9db4ff));
            if (!sub2.empty()) {
                font.drawText(canvas, font.truncate(sub2, 14, boxW - 64), bx + 32, by + 96, 14,
                              hexColor(sub2Warn ? 0xffb3c1 : 0x8b98b8));
            }
            if (us == GameUnpacker::Running) {
                const int bw = boxW - 96;
                const double frac = unpacker.bytesTotal()
                    ? std::min(1.0, static_cast<double>(unpacker.bytesDone()) / static_cast<double>(unpacker.bytesTotal())) : 0.0;
                canvas.drawRoundedRect(bx + 48, by + 140, bw, 18, 9, hexColor(0x1e2740), 1, hexColor(0x3a4a78));
                if (frac > 0) canvas.drawRoundedRect(bx + 48, by + 140, std::max(18, static_cast<int>(bw * frac)), 18, 9, hexColor(0x5c7cfa));
            }
            for (size_t i = 0; i < errs.size() && i < 6; i++) {
                font.drawText(canvas, font.truncate(errs[i], 14, boxW - 64), bx + 32, by + 110 + static_cast<int>(i) * 28, 14,
                              hexColor(0xffb3c1));
            }
            font.drawText(canvas, hint, SCREEN_W / 2, by + boxH - 30, 15, hexColor(0x9aa8c7), FontRenderer::Align::Center, true);
        }

        if (!statusBanner.empty() && tNow < statusBannerUntil) {
            int toastW = 540;
            int toastH = 36;
            int tx = (SCREEN_W - toastW) / 2;
            int ty = SCREEN_H - footerH - toastH - 10;
            canvas.drawRoundedRect(tx, ty, toastW, toastH, 8, hexColor(0x1e2c4e, 240), 1, hexColor(0x5c7cfa));
            font.drawText(canvas, font.truncate(statusBanner, 14, toastW - 24),
                          tx + toastW / 2, ty + toastH / 2, 14, hexColor(0xe5edff),
                          FontRenderer::Align::Center, true);
        }

        // Footer bar
        int footerY = SCREEN_H - footerH;
        canvas.fillRect(0, footerY, SCREEN_W, footerH, hexColor(0x121622));
        canvas.fillRect(0, footerY, SCREEN_W, 1, hexColor(0x232b40));

        const char* legend = games.empty()
            ? "X: Menu   \xE2\x80\xA2   +: Exit to hbmenu"
            : !search.empty()
            ? "B: Clear Search  \xE2\x80\xA2  L3: Search Again  \xE2\x80\xA2  X: Menu  \xE2\x80\xA2  Left/Right: Engine  \xE2\x80\xA2  +: Exit"
            : "X: Menu  \xE2\x80\xA2  L3: Search  \xE2\x80\xA2  Left/Right: Engine  \xE2\x80\xA2  ZL: Hidden Games  \xE2\x80\xA2  +: Exit";
        font.drawText(canvas, font.truncate(legend, 15, SCREEN_W - padX * 2 - 240), padX, footerY + footerH / 2, 15,
                      hexColor(0x9aa8c7), FontRenderer::Align::Left, true);
        if (updater.state() == Updater::Available && !updOpen) {  // a newer release: installed from the menu (X)
            const std::string note = "Update " + updater.tag() + " available";
            font.drawText(canvas, note, SCREEN_W - padX, footerY + footerH / 2, 15, hexColor(0x7ee2b8),
                          FontRenderer::Align::Right, true);
        } else {
            font.drawText(canvas, "In-Game Menu: Hold (-)", SCREEN_W - padX, footerY + footerH / 2, 15,
                          hexColor(0x6f7e9e), FontRenderer::Align::Right, true);
        }

        framebufferEnd(&fb);
    }

    if (scanThread.joinable()) {  // launching or closing: a running scan stops at the next folder
        g_cancelScan = true;
        scanThread.join();
    }
    // Stop icon worker BEFORE closing g_logFile (worker can log broken JPEGs via logMsg).
    iconLoader.stop();
    if (iconLoader.collect(iconCache)) iconCacheDirty = true;
    if (iconCacheDirty) saveIconDiskCache(launcherDir, iconCache);
    updater.stop();
    unpacker.stop();  // a running unpack stops after its current file; the archives stay
    sw2zip::closeArchives();

    // Clean Switch 2 teardown before exiting or chain-loading engine NRO
    framebufferClose(&fb);
    nwindowReleaseVi2Layer(win);
    font.shutdown();
    if (R_SUCCEEDED(plRc)) plExit();

    if (shouldLaunch && !nextLoadPath.empty()) {
        if (envHasNextLoad()) {
            Result rc = envSetNextLoad(nextLoadPath.c_str(), nextLoadArgs.c_str());
            logMsg("[handoff] envSetNextLoad(%s) -> 0x%x", nextLoadPath.c_str(), rc);
        } else {
            logMsg("[handoff] ERROR: envHasNextLoad() is false!");
        }
    }

    {
        std::lock_guard<std::mutex> lock(g_logMutex);
        if (g_logFile) {
            fclose(g_logFile);
            g_logFile = nullptr;
        }
    }
    return 0;
}
