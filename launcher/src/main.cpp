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

#include "exe_icon.h"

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
#define SW2RPGMGL_VERSION "0.3.10"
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

std::vector<std::string> listDirNames(const std::string& dir) {
    std::vector<std::string> names;
    DIR* d = opendir(dir.c_str());
    if (!d) return names;
    while (struct dirent* ent = readdir(d)) {
        if (ent->d_name[0] == '\0') continue;
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        names.emplace_back(ent->d_name);
    }
    closedir(d);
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

// Small JSON value: enough to edit the settings file while keeping everything else in it as it was.
struct JVal {
    enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
    bool b = false;
    std::string s;  // string, or the text of a number
    std::vector<JVal> arr;
    std::vector<std::pair<std::string, JVal>> obj;
};

struct JParser {
    const std::string& t;
    size_t i = 0;
    void ws() {
        while (i < t.size() && (t[i] == ' ' || t[i] == '\t' || t[i] == '\n' || t[i] == '\r')) i++;
    }
    bool lit(const char* w) {
        size_t n = strlen(w);
        if (t.compare(i, n, w) == 0) { i += n; return true; }
        return false;
    }
    bool hex4(unsigned& cp) {
        if (i + 4 > t.size()) return false;
        cp = 0;
        for (int k = 0; k < 4; k++) {
            char c = t[i++];
            cp <<= 4;
            if (c >= '0' && c <= '9') cp |= static_cast<unsigned>(c - '0');
            else if (c >= 'a' && c <= 'f') cp |= static_cast<unsigned>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') cp |= static_cast<unsigned>(c - 'A' + 10);
            else return false;
        }
        return true;
    }
    static void putUtf8(std::string& o, unsigned cp) {
        if (cp < 0x80) o.push_back(static_cast<char>(cp));
        else if (cp < 0x800) { o.push_back(static_cast<char>(0xC0 | (cp >> 6))); o.push_back(static_cast<char>(0x80 | (cp & 0x3F))); }
        else if (cp < 0x10000) {
            o.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            o.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    bool str(std::string& o) {
        if (i >= t.size() || t[i] != '"') return false;
        i++;
        while (i < t.size()) {
            char c = t[i++];
            if (c == '"') return true;
            if (c != '\\') { o.push_back(c); continue; }
            if (i >= t.size()) return false;
            char e = t[i++];
            switch (e) {
                case '"': case '\\': case '/': o.push_back(e); break;
                case 'b': o.push_back('\b'); break;
                case 'f': o.push_back('\f'); break;
                case 'n': o.push_back('\n'); break;
                case 'r': o.push_back('\r'); break;
                case 't': o.push_back('\t'); break;
                case 'u': {
                    unsigned cp = 0;
                    if (!hex4(cp)) return false;
                    if (cp >= 0xD800 && cp < 0xDC00 && t.compare(i, 2, "\\u") == 0) {
                        i += 2;
                        unsigned lo = 0;
                        if (!hex4(lo)) return false;
                        if (lo >= 0xDC00 && lo < 0xE000) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    }
                    putUtf8(o, cp);
                    break;
                }
                default: return false;
            }
        }
        return false;
    }
    bool val(JVal& v, int depth = 0) {
        if (depth > 32) return false;
        ws();
        if (i >= t.size()) return false;
        const char c = t[i];
        if (c == '{') {
            v.type = JVal::Obj;
            i++;
            ws();
            if (i < t.size() && t[i] == '}') { i++; return true; }
            for (;;) {
                ws();
                std::string k;
                if (!str(k)) return false;
                ws();
                if (i >= t.size() || t[i] != ':') return false;
                i++;
                JVal x;
                if (!val(x, depth + 1)) return false;
                v.obj.emplace_back(std::move(k), std::move(x));
                ws();
                if (i < t.size() && t[i] == ',') { i++; continue; }
                if (i < t.size() && t[i] == '}') { i++; return true; }
                return false;
            }
        }
        if (c == '[') {
            v.type = JVal::Arr;
            i++;
            ws();
            if (i < t.size() && t[i] == ']') { i++; return true; }
            for (;;) {
                JVal x;
                if (!val(x, depth + 1)) return false;
                v.arr.push_back(std::move(x));
                ws();
                if (i < t.size() && t[i] == ',') { i++; continue; }
                if (i < t.size() && t[i] == ']') { i++; return true; }
                return false;
            }
        }
        if (c == '"') { v.type = JVal::Str; return str(v.s); }
        if (lit("true")) { v.type = JVal::Bool; v.b = true; return true; }
        if (lit("false")) { v.type = JVal::Bool; v.b = false; return true; }
        if (lit("null")) { v.type = JVal::Null; return true; }
        const size_t st = i;
        while (i < t.size() && (std::isdigit(static_cast<unsigned char>(t[i])) || t[i] == '+' || t[i] == '-' ||
                                t[i] == '.' || t[i] == 'e' || t[i] == 'E')) {
            i++;
        }
        if (i == st) return false;
        v.type = JVal::Num;
        v.s = t.substr(st, i - st);
        return true;
    }
};

bool parseJson(const std::string& text, JVal& out) {
    JParser p{text};
    if (text.compare(0, 3, "\xEF\xBB\xBF") == 0) p.i = 3;
    p.ws();
    if (p.i >= text.size()) { out = JVal{}; out.type = JVal::Obj; return true; }  // empty file
    if (!p.val(out)) return false;
    p.ws();
    return p.i == text.size();
}

void jsonEscape(std::string& o, const std::string& s) {
    o += '"';
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += static_cast<char>(c); }
        else if (c == '\n') o += "\\n";
        else if (c == '\r') o += "\\r";
        else if (c == '\t') o += "\\t";
        else if (c < 0x20) { char b[8]; snprintf(b, sizeof(b), "\\u%04x", c); o += b; }
        else o += static_cast<char>(c);
    }
    o += '"';
}

void jsonWrite(std::string& o, const JVal& v, int ind) {
    switch (v.type) {
        case JVal::Null: o += "null"; break;
        case JVal::Bool: o += v.b ? "true" : "false"; break;
        case JVal::Num: o += v.s; break;
        case JVal::Str: jsonEscape(o, v.s); break;
        case JVal::Arr: {
            if (v.arr.empty()) { o += "[]"; break; }
            bool flat = true;
            for (const auto& x : v.arr) flat = flat && x.type != JVal::Arr && x.type != JVal::Obj;
            if (flat) {
                o += '[';
                for (size_t k = 0; k < v.arr.size(); k++) { if (k) o += ", "; jsonWrite(o, v.arr[k], ind); }
                o += ']';
                break;
            }
            o += "[\n";
            for (size_t k = 0; k < v.arr.size(); k++) {
                o.append(static_cast<size_t>(ind + 2), ' ');
                jsonWrite(o, v.arr[k], ind + 2);
                if (k + 1 < v.arr.size()) o += ',';
                o += '\n';
            }
            o.append(static_cast<size_t>(ind), ' ');
            o += ']';
            break;
        }
        case JVal::Obj: {
            if (v.obj.empty()) { o += "{}"; break; }
            o += "{\n";
            for (size_t k = 0; k < v.obj.size(); k++) {
                o.append(static_cast<size_t>(ind + 2), ' ');
                jsonEscape(o, v.obj[k].first);
                o += ": ";
                jsonWrite(o, v.obj[k].second, ind + 2);
                if (k + 1 < v.obj.size()) o += ',';
                o += '\n';
            }
            o.append(static_cast<size_t>(ind), ' ');
            o += '}';
            break;
        }
    }
}

const JVal* jsonGet(const JVal& o, const std::string& key) {
    for (const auto& [k, v] : o.obj) if (k == key) return &v;
    return nullptr;
}
void jsonSet(JVal& o, const std::string& key, JVal v) {
    for (auto& [k, x] : o.obj) if (k == key) { x = std::move(v); return; }
    o.obj.emplace_back(key, std::move(v));
}
void jsonRemove(JVal& o, const std::string& key) {
    for (size_t k = 0; k < o.obj.size(); k++) {
        if (o.obj[k].first == key) { o.obj.erase(o.obj.begin() + static_cast<long>(k)); return; }
    }
}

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
enum class GameEngine { MV, MZ, VXAce, VX, XP, Wolf };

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
    std::string baseTitle;     // the name without the one set in sw2rpgmgl.json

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
    if (iniInfo.valid || hasRgssAssets) {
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

    // 4. WOLF RPG Editor: Data.wolf, Data/*.wolf, or Data/BasicData/Game.dat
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

void scanGamesRoot(const std::string& rootDir, const std::string& idPrefix, std::vector<GameEntry>& games) {
    if (!isDir(rootDir)) return;
    for (const auto& name : listDirNames(rootDir)) {
        if (g_cancelScan) return;
        if (name.empty() || name[0] == '.') continue;
        std::string lower = toLower(name);
        if (IGNORED_DIRS.count(lower)) continue;
        if (endsWithIgnoreCase(lower, ".nro") || endsWithIgnoreCase(lower, ".ini") ||
            endsWithIgnoreCase(lower, ".log") || endsWithIgnoreCase(lower, ".json") ||
            endsWithIgnoreCase(lower, ".txt") || endsWithIgnoreCase(lower, ".md")) {
            continue;
        }
        std::string dir = rootDir + "/" + name;
        if (!isDir(dir)) continue;

        std::string fullId = idPrefix.empty() ? name : (idPrefix + "/" + name);
        GameEntry g;
        if (tryInspectFolder(fullId, name, dir, g)) {
            logMsg("[games] + '%s' [%s] (%s)", g.title.c_str(), engineBadgeLabel(g.engine), g.gameDir.c_str());
            games.push_back(std::move(g));
            continue;
        }
        // Check 1 level deeper for nested unzip folders
        for (const auto& sub : listDirNames(dir)) {
            if (g_cancelScan) return;
            if (sub.empty() || sub[0] == '.' || IGNORED_DIRS.count(toLower(sub))) continue;
            std::string subDir = dir + "/" + sub;
            if (!isDir(subDir)) continue;
            GameEntry nested;
            if (tryInspectFolder(fullId + "/" + sub, name, subDir, nested)) {
                logMsg("[games] + '%s' [%s] (nested: %s)", nested.title.c_str(),
                       engineBadgeLabel(nested.engine), nested.gameDir.c_str());
                games.push_back(std::move(nested));
            }
        }
    }
}

std::vector<GameEntry> discoverGames(const std::string& launcherDir) {
    std::vector<GameEntry> games;
    // Primary location: <launcherDir>/games/
    scanGamesRoot(launcherDir + "/games", "games", games);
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
            o.folderName != g.folderName)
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

struct LauncherState {
    std::string lastGameId;
    SortMode sort = SortMode::Name;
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
//   "lastGameId": "games/X", "sortMode": "name",
//   "games": { "games/X": { "firstSeen": 1733000000, "lastPlayed": 0, "hidden": false,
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
    return c;
}

void writeLauncherStore(const std::string& launcherDir) {
    JVal root;
    root.type = JVal::Obj;
    jsonSet(root, "lastGameId", jStr(g_store.st.lastGameId));
    jsonSet(root, "sortMode", jStr(sortModeKey(g_store.st.sort)));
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
        const std::string sm = jGetStr(root, "sortMode");
        for (int i = 0; i < kSortModeCount; i++) {
            if (sm == sortModeKey(static_cast<SortMode>(i))) g_store.st.sort = static_cast<SortMode>(i);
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
                    if (engVal < 0 || engVal > static_cast<int>(GameEngine::Wolf)) continue;
                    g.engine = static_cast<GameEngine>(engVal);
                    g.gameDir = jGetStr(*d, "dir");
                    g.wwwRoot = jGetStr(*d, "www");
                    g.saveDir = jGetStr(*d, "saveDir");
                    g.iconPath = jGetStr(*d, "icon");
                    g.pluginCount = static_cast<int>(jGetNum(*d, "plugins"));
                    g.saveCount = static_cast<int>(jGetNum(*d, "saves"));
                    g.encrypted = jGetBool(*d, "encrypted");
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
    games = g_store.cache;
    logMsg("[games] %zu game(s) from launcher.json; scanning the SD card in the background", games.size());
    return true;
}

void saveGameCache(const std::string& launcherDir, const std::vector<GameEntry>& games) {
    loadLauncherStore(launcherDir);
    g_store.cache.clear();
    for (const auto& g : games) g_store.cache.push_back(scanDetailsOnly(g));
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
            if (stat(g.gameDir.c_str(), &st) == 0 && st.st_mtime > 946684800 && st.st_mtime <= now) {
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
    }
    if (changed) saveGameHistory(launcherDir, hist);
}

void sortGames(std::vector<GameEntry>& games, SortMode mode) {
    auto byName = [](const GameEntry& a, const GameEntry& b) { return toLower(a.title) < toLower(b.title); };
    std::stable_sort(games.begin(), games.end(), [&](const GameEntry& a, const GameEntry& b) {
        switch (mode) {
            case SortMode::LastPlayed:
                // played games newest first, then the ones never played by name
                if (a.lastPlayed != b.lastPlayed) return a.lastPlayed > b.lastPlayed;
                break;
            case SortMode::Added:
                if (a.firstSeen != b.firstSeen) return a.firstSeen > b.firstSeen;
                break;
            case SortMode::Engine:
                if (a.engine != b.engine) return static_cast<int>(a.engine) < static_cast<int>(b.engine);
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
    enum Kind { Text, Choice, ResetAll, Controls, Button, ControlsView } kind = Choice;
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

std::vector<SettingDef> settingDefsFor(GameEngine e) {
    std::vector<SettingDef> d;
    d.push_back({SettingDef::Text, "Name", "title", {}});
    d.push_back({SettingDef::Controls, "Controls", "", {}});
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
        // Not shown any more (the defaults fit every game so far), still read from sw2rpgmgl.json:
        // "audioFormat" (auto / ogg / m4a), MV "fastMenu" (true / false), MV "live2dUpdateRate" (auto / half / full)
        // Window text drawn at 2x (loader/src/hires-text.ts)
        d.push_back({SettingDef::Choice, "Sharp Text", "sharpText",
                     {{nullptr, "Default (On)", false}, {"true", "On", true}, {"false", "Off", true}}});
        // A stick as a mouse pointer (loader/src/stick-mouse.ts; also in the Quick Menu)
        d.push_back({SettingDef::Choice, "Input", "input",
                     {{nullptr, "Default (Gamepad)", false}, {"gamepad", "Gamepad", false},
                      {"mouse", "Mouse (Right Stick)", false}, {"mouse-left", "Mouse (Left Stick)", false},
                      {"mouse-joycon", "Mouse (Joy-Con)", false}}});
        d.push_back({SettingDef::Choice, "Mouse Pointer", "pointer",
                     {{nullptr, "Default (Shown)", false}, {"shown", "Shown", false}, {"hidden", "Hidden", false}}});
    }
    if (e == GameEngine::VXAce || e == GameEngine::VX || e == GameEngine::XP) {
        // Scaling filter (also in the Quick Menu): scripts/patch-mkxpz-switch2.py, patch_quickmenu_scaling_filter
        d.push_back({SettingDef::Choice, "Scaling Filter", "filterMode",
                     {{nullptr, "Default (Sharp)", false}, {"sharp", "Sharp", false}, {"bilinear", "Smooth", false},
                      {"nearest", "Crisp", false}, {"bicubic", "Bicubic", false}, {"lanczos", "Lanczos3", false},
                      {"xbrz", "xBRZ", false}}});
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
    // Log detail for this game's engine log (from the next start): Basic or Advanced
    d.push_back({SettingDef::Choice, "Log", "log",
                 {{nullptr, "Basic", false}, {"advanced", "Advanced", false}}});
    d.push_back({SettingDef::ResetAll, "Reset All to Default", "", {}});
    return d;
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
    if (d.kind == SettingDef::Controls) {
        const int n = changedButtonCount(root);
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

    // Moves the finished icons into `cache` (by path).
    void collect(std::unordered_map<std::string, Icon>& cache) {
        std::lock_guard<std::mutex> lock(m_);
        for (auto& d : done_) cache[d.first] = std::move(d.second);
        done_.clear();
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

} // namespace

int main(int argc, char* argv[]) {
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
    logMsg("[engines] mv=%s", mvEnginePath.empty() ? "(missing)" : mvEnginePath.c_str());
    logMsg("[engines] mz=%s", mzEnginePath.empty() ? "(missing)" : mzEnginePath.c_str());
    logMsg("[engines] mkxpz=%s", mkxpzEnginePath.empty() ? "(missing)" : mkxpzEnginePath.c_str());
    logMsg("[engines] wolf=%s", wolfEnginePath.empty() ? "(missing)" : wolfEnginePath.c_str());

    int selected = 0;
    int scrollTop = 0;

    constexpr int headerH = 92;
    constexpr int footerH = 56;
    constexpr int padX = 44;
    constexpr int contentY = headerH + 16;
    constexpr int contentH = SCREEN_H - headerH - footerH - 32; // 540
    constexpr int rowH = 80;
    constexpr int rowGap = 10;
    constexpr int visibleRows = (contentH + rowGap) / (rowH + rowGap); // 6

    auto hiddenCount = [&]() {
        int n = 0;
        for (const auto& g : allGames) n += g.hidden ? 1 : 0;
        return n;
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
        games.clear();
        selected = 0;
        bool found = false;
        for (const auto& a : allGames) {
            if (!found && a.id == keepId) {
                found = true;
                selected = static_cast<int>(games.size());
            }
            if (showHidden || !a.hidden) games.push_back(a);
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

    auto tryLaunchSelected = [&]() {
        if (games.empty() || selected < 0 || selected >= static_cast<int>(games.size())) return;
        GameEntry& g = games[selected];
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
            logMsg("[launch] MV '%s' -> %s", g.title.c_str(), nextLoadArgs.c_str());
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
            logMsg("[launch] MZ '%s' -> %s", g.title.c_str(), nextLoadArgs.c_str());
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

    auto rescan = [&]() {
        if (scanThread.joinable()) {  // a background scan still running: stop it, it is redone here
            g_cancelScan = true;
            scanThread.join();
            g_cancelScan = false;
        }
        scanDone = false;
        iconLoader.clear();  // an icon file may have been replaced
        iconCache.clear();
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
    std::string settingsId;
    GameCfgFile settingsCfg;
    std::vector<SettingDef> settingsDefs;
    int settingsSel = 0;
    int settingsPage = 0;  // 0: game settings, 1: controls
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
        SwkbdConfig kbd;
        if (R_FAILED(swkbdCreate(&kbd, 0))) {
            showToast("The keyboard is not available here", 2500.0);
            return;
        }
        swkbdConfigMakePresetDefault(&kbd);
        swkbdConfigSetHeaderText(&kbd, "Game name");
        swkbdConfigSetGuideText(&kbd, "Leave empty for the default name");
        swkbdConfigSetInitialText(&kbd, cur.c_str());
        swkbdConfigSetStringLenMax(&kbd, 120);
        char out[512] = {0};
        const Result rc = swkbdShow(&kbd, out, sizeof(out));
        swkbdClose(&kbd);
        if (R_FAILED(rc)) return;  // cancelled
        std::string name = out;
        while (!name.empty() && std::isspace(static_cast<unsigned char>(name.back()))) name.pop_back();
        size_t lead = 0;
        while (lead < name.size() && std::isspace(static_cast<unsigned char>(name[lead]))) lead++;
        name = name.substr(lead);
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
            commitSettings();
            showToast("Settings reset to default", 1800.0);
        }
    };
    // B / Close: from the controls back to the game settings, from there out
    auto backSettings = [&]() {
        if (settingsPage == 1) {
            GameEntry* g = findGame(allGames, settingsId);
            settingsPage = 0;
            settingsDefs = settingDefsFor(g ? g->engine : GameEngine::MV);
            settingsSel = 0;
            for (size_t k = 0; k < settingsDefs.size(); k++) {
                if (settingsDefs[k].kind == SettingDef::Controls) settingsSel = static_cast<int>(k);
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
            rescan();
            movedByPad = true;
        }
        if ((kDown & HidNpadButton_Y) && !games.empty()) {
            cycleSort();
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
        if (!settingsWasOpen && hidGetTouchScreenStates(&touchState, 1) > 0 && touchState.count > 0) {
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
        iconLoader.collect(iconCache);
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
        if (frameChanged || (settingsOpen != settingsWasOpen) || kDown != 0 || kHeld != 0 ||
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
        font.drawText(canvas, "Switch 2 RPG Maker & WOLF RPG Launcher (MV / MZ / VX Ace / WOLF)  \xE2\x80\xA2  Native Switch 2 UI",
                      padX, 56, 15, hexColor(0x8b98b8));

        char countBuf[96];
        const int nHidden = hiddenCount();
        if (nHidden == 0) {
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
                    const int hw = 66;
                    canvas.drawRoundedRect(badgeX, badgeY + badgeH + 8, hw, 22, 6, hexColor(0x3a2f45));
                    font.drawText(canvas, "HIDDEN", badgeX + hw / 2, badgeY + badgeH + 19, 11, hexColor(0xd8b8ff),
                                  FontRenderer::Align::Center, true);
                }

                // Title & metadata line
                int textX = ix + iconSize + 16;
                int textMaxW = badgeX - textX - 12;
                font.drawText(canvas, font.truncate(g.title, 20, textMaxW), textX, cy + 13, 20,
                              isSel ? hexColor(0xffffff) : (g.hidden ? hexColor(0x7d879f) : hexColor(0xdce4f7)));

                char metaBuf[256];
                if (g.engine == GameEngine::MV || g.engine == GameEngine::MZ) {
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
                } else {
                    if (g.saveCount > 0) {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   %d save%s   \xE2\x80\xA2   mkxp-z runtime",
                                 g.folderName.c_str(), g.saveCount, g.saveCount == 1 ? "" : "s");
                    } else {
                        snprintf(metaBuf, sizeof(metaBuf), "%s/   \xE2\x80\xA2   no saves yet   \xE2\x80\xA2   mkxp-z runtime",
                                 g.folderName.c_str());
                    }
                }
                font.drawText(canvas, font.truncate(metaBuf, 14, listW - (textX - padX) - 20),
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
                font.drawText(canvas, font.truncate("Folder: " + sel.folderName + "/", 14, dMaxW),
                              detailX + detailW / 2, biy + bigIcon + 50, 14, hexColor(0x8294be),
                              FontRenderer::Align::Center);

                bool engineReady = (sel.engine == GameEngine::MV)
                    ? !mvEnginePath.empty()
                    : (sel.engine == GameEngine::MZ)
                        ? !mzEnginePath.empty()
                        : (sel.engine == GameEngine::Wolf)
                            ? !wolfEnginePath.empty()
                            : !mkxpzEnginePath.empty();

                char savesStr[48], pluginsStr[48];
                snprintf(savesStr, sizeof(savesStr), "%d save file%s", sel.saveCount, sel.saveCount == 1 ? "" : "s");
                snprintf(pluginsStr, sizeof(pluginsStr), "%d enabled", sel.pluginCount);

                std::vector<std::pair<std::string, std::string>> rows;
                if (sel.engine == GameEngine::MV) {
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

                // Hide / unhide button
                const int halfW = (detailW - dPad * 2 - 10) / 2;
                hideBtnRect = {detailX + dPad, contentY + contentH - 116, halfW, 34};
                settingsBtnRect = {detailX + dPad + halfW + 10, contentY + contentH - 116, halfW, 34};
                canvas.drawRoundedRect(hideBtnRect.x, hideBtnRect.y, hideBtnRect.w, hideBtnRect.h, 8,
                                       hexColor(0x1a2133), 1, hexColor(0x2f3a58));
                font.drawText(canvas, sel.hidden ? "(-)  Unhide" : "(-)  Hide",
                              hideBtnRect.x + hideBtnRect.w / 2, hideBtnRect.y + hideBtnRect.h / 2, 15,
                              hexColor(0xaab6d6), FontRenderer::Align::Center, true);
                canvas.drawRoundedRect(settingsBtnRect.x, settingsBtnRect.y, settingsBtnRect.w, settingsBtnRect.h, 8,
                                       hexColor(0x1a2133), 1, hexColor(0x2f3a58));
                font.drawText(canvas, "ZR  Settings", settingsBtnRect.x + settingsBtnRect.w / 2,
                              settingsBtnRect.y + settingsBtnRect.h / 2, 15, hexColor(0xaab6d6),
                              FontRenderer::Align::Center, true);

                // Launch button
                playBtnRect = {detailX + dPad, contentY + contentH - 74, detailW - dPad * 2, 50};
                canvas.drawRoundedRect(playBtnRect.x, playBtnRect.y, playBtnRect.w, playBtnRect.h,
                                       10, engineReady ? hexColor(0x4c6ef5) : hexColor(0x4a3040));
                font.drawText(canvas, engineReady ? "A   Launch Game" : "Engine NRO Missing",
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
            const int rowHS = settingsPage == 1 ? 36 : 44;
            const int boxW = 760;
            const int boxH = 150 + static_cast<int>(settingsDefs.size()) * rowHS + 20;
            const int bx = (SCREEN_W - boxW) / 2;
            const int by = std::max(20, (SCREEN_H - boxH) / 2 - 10);
            settingsBoxRect = {bx, by, boxW, boxH};
            canvas.drawRoundedRect(bx, by, boxW, boxH, 16, hexColor(0x141926), 2, hexColor(0x5c7cfa));
            font.drawText(canvas,
                          settingsPage == 0 ? "Game Settings"
                                            : (g_ctlView == 0 ? "Controls - Controller" : "Controls - Keyboard"),
                          bx + 28, by + 22, 24, hexColor(0xffffff));
            if (sg) {
                font.drawText(canvas, font.truncate(sg->title, 16, boxW - 180), bx + 28, by + 58, 16, hexColor(0x9db4ff));
                font.drawText(canvas,
                              settingsPage == 1
                                  ? std::string(g_ctlView == 0
                                                    ? "What each button does. Holding (-) always opens the Quick Menu."
                                                    : "A keyboard key the button presses instead.")
                                  : font.truncate(sg->folderName + "/" + kGameCfgName, 13, boxW - 56),
                              bx + 28, by + 84, 13, hexColor(0x6f7e9e));
            }
            settingsCloseRect = {bx + boxW - 118, by + 18, 96, 34};
            canvas.drawRoundedRect(settingsCloseRect.x, settingsCloseRect.y, settingsCloseRect.w, settingsCloseRect.h, 8,
                                   hexColor(0x1e2740), 1, hexColor(0x3a4a78));
            font.drawText(canvas, settingsPage == 1 ? "B  Back" : "B  Close", settingsCloseRect.x + settingsCloseRect.w / 2,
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
                              : "Up/Down: Select   \xE2\x80\xA2   Left/Right or A: Change   \xE2\x80\xA2   A on Name: Keyboard   "
                                "\xE2\x80\xA2   X: Default",
                          SCREEN_W / 2, by + boxH - 22, 13, hexColor(0x6f7e9e), FontRenderer::Align::Center, true);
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
            ? "X: Rescan SD Card   \xE2\x80\xA2   +: Exit to hbmenu"
            : "D-Pad: Browse  \xE2\x80\xA2  A: Launch  \xE2\x80\xA2  Y: Sort  \xE2\x80\xA2  (-): Hide  \xE2\x80\xA2  ZL: Hidden  \xE2\x80\xA2  ZR: Settings  \xE2\x80\xA2  X: Rescan  \xE2\x80\xA2  +: Exit";
        font.drawText(canvas, legend, padX, footerY + footerH / 2, 15,
                      hexColor(0x9aa8c7), FontRenderer::Align::Left, true);
        font.drawText(canvas, "In-game Quick Menu: Minus (-)", SCREEN_W - padX, footerY + footerH / 2, 15,
                      hexColor(0x6f7e9e), FontRenderer::Align::Right, true);

        framebufferEnd(&fb);
    }

    if (scanThread.joinable()) {  // launching or closing: a running scan stops at the next folder
        g_cancelScan = true;
        scanThread.join();
    }
    // Stop icon worker BEFORE closing g_logFile (worker can log broken JPEGs via logMsg).
    iconLoader.stop();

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
