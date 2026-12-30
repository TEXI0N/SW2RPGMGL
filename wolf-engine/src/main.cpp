/**
 * SW2RPGMGL — Native Switch 2 WOLF RPG Editor Engine (wolf-engine-switch2.nro)
 *
 * Runs BrowserWoditor (woditor.wasm ahead-of-time compiled to ARM64 C via wasm2c)
 * natively on Nintendo Switch 2 (kaiHEN / libounce + OunceVK GLES3 + OpenAL Soft),
 * mounting .wolf archives directly in memory via WolfVfs (zero SD extraction),
 * with custom font registration, Switch 2 Software Keyboard, gamepad/touch, and Quick Menu.
 */
#include <switch.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>

#ifndef AL_LIBTYPE_STATIC
#define AL_LIBTYPE_STATIC
#endif

// LANG exposed to BrowserWoditor (Emscripten derives it from navigator.language in a browser)
#ifndef WOLF_ENV_LANG
#define WOLF_ENV_LANG "ja_JP.UTF-8"
#endif
#include <AL/al.h>
#include <AL/alc.h>

#include <ft2build.h>
#include FT_FREETYPE_H

#include "woditor_wasm.h"
#include "wolf_archive.h"
#include "wolf_gamepad.h"
#include "sw2_json.h"
#ifdef __SWITCH__
#define SW2ZIP_AUTOMOUNT  // a game in a .sw2zip: mounted before main()
#include "sw2_zipfs.h"
#endif

#include <algorithm>
#include <cctype>
#include <cmath>
#include <csetjmp>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <dirent.h>
#include <fcntl.h>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <unordered_map>
#include <vector>

struct w2c_env { int dummy; };
struct w2c_wasi__snapshot__preview1 { int dummy; };

#ifndef SW2RPGMGL_VERSION
#define SW2RPGMGL_VERSION "0.5.2"
#endif
#include "crash_log.h"

namespace {

constexpr int SCREEN_W = 1280;
constexpr int SCREEN_H = 720;

enum JumpKind : int {
  JMP_NONE = 0,
  JMP_CXA = 1,
  JMP_LONGJMP = 2,
  JMP_MAIN_LOOP_UNWIND = 3,
  JMP_EXIT = 4,
};

FILE* g_logFile = nullptr;
uint64_t g_bootTicks = 0;

std::string g_selfNro;
std::string g_launcherDir;
std::string g_gameDir;
std::string g_returnNro;
std::string g_projectId = "wolfgame";
std::string g_windowTitle = "WOLF RPG Editor";

wolf::WolfVfs g_vfs;

w2c_woditor g_inst {};
w2c_env g_env {};
w2c_wasi__snapshot__preview1 g_wasi {};
bool g_wasmReady = false;

u32 g_mainLoopFn = 0;
bool g_mainLoopPaused = false;
bool g_shouldExit = false;
bool g_returnToLauncher = false;
std::string g_crashReason;   // the game stopped on an error: shown on screen before the engine closes
bool g_gameShown = false;    // the game has drawn its first picture
std::string g_lastGameMsg;   // the last message of the game's own runtime
bool g_expectReset = false;  // Soft Reset from the Quick Menu (F12): the next game reset is not a Quit

constexpr int MAX_JMP_DEPTH = 128;
jmp_buf g_jmpStack[MAX_JMP_DEPTH];
int g_jmpDepth = 0;
jmp_buf g_topJmp;
bool g_hasTopJmp = false;

u32 g_excLast = 0;
std::vector<u32> g_excCaught;
u32 g_uncaughtExcCount = 0;

double nowMs() {
  uint64_t dt = armGetSystemTick() - g_bootTicks;
  return static_cast<double>(armTicksToNs(dt)) / 1e6;
}

// Log detail, set per game in the launcher ("log": "advanced" in sw2rpgmgl.json). Basic writes the summary,
// problems and key events; Advanced writes everything.
bool g_logAdvanced = false;

// True when a log line belongs in the Basic log.
bool isBasicLogLine(const char* msg) {
  std::string low(msg);
  for (auto& c : low) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
  static const char* const kProblem[] = {"error", "fail", "fatal", "warning", "abort", "trap", "exception",
                                         "missing", "not found", "invalid", "crash"};
  for (const char* w : kProblem)
    if (low.find(w) != std::string::npos) return true;
  static const char* const kBasic[] = {"===", "gameTitle:", "gameDir:", "[buttons]", "[input]", "[exit]",
                                       "[handoff]", "[shutdown]", "[boot]", "[proc_exit]", "[gameMsg]", "[log]"};
  for (const char* t : kBasic)
    if (strncmp(msg, t, strlen(t)) == 0) return true;
  return false;
}

void logMsg(const char* fmt, ...) {
  if (!g_logFile) return;
  char buf[2048];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  if (!g_logAdvanced && !isBasicLogLine(buf)) return;
  fprintf(g_logFile, "[%7.1fms] %s\n", nowMs(), buf);
  fflush(g_logFile);
}

// The game cannot go on: remember why (the first reason counts), the main loop then shows it.
void setCrashReason(const std::string& why) {
  if (g_crashReason.empty()) g_crashReason = why;
}

[[noreturn]] void unwindOrJump(JumpKind kind) {
  if (kind == JMP_MAIN_LOOP_UNWIND || kind == JMP_EXIT) {
    g_jmpDepth = 0;
    if (g_hasTopJmp) longjmp(g_topJmp, kind);
    std::abort();
  }
  if (g_jmpDepth > 0) {
    longjmp(g_jmpStack[--g_jmpDepth], kind);
  }
  if (g_hasTopJmp) {
    longjmp(g_topJmp, kind);
  }
  std::abort();
}

[[noreturn]] void failGame(const char* why) {
  logMsg("[error] %s", why);
  setCrashReason(why);
  unwindOrJump(JMP_EXIT);
}

// ============================================================================
// Wasm Linear Memory Helpers
// ============================================================================
inline uint8_t* wasmMem() { return g_inst.w2c_memory.data; }
inline uint8_t* wasmPtr(u32 off) { return g_inst.w2c_memory.data + off; }

std::string wasmCStr(u32 ptr) {
  if (!ptr || !g_inst.w2c_memory.data || ptr >= g_inst.w2c_memory.size) return {};
  const char* s = reinterpret_cast<const char*>(g_inst.w2c_memory.data + ptr);
  size_t maxLen = static_cast<size_t>(g_inst.w2c_memory.size - ptr);
  return std::string(s, strnlen(s, maxLen));
}

u32 writeWasmCStr(const std::string& s, u32 ptr, u32 maxBytes) {
  if (!ptr || maxBytes == 0 || !g_inst.w2c_memory.data ||
      static_cast<uint64_t>(ptr) + static_cast<uint64_t>(maxBytes) > g_inst.w2c_memory.size) return 0;
  size_t copyLen = std::min<size_t>(s.size(), maxBytes - 1);
  if (copyLen > 0) memcpy(wasmPtr(ptr), s.data(), copyLen);
  wasmMem()[ptr + copyLen] = 0;
  return static_cast<u32>(copyLen);
}

// Whether [ptr, ptr + n) lies in the wasm memory: a bad pointer from the game is ignored instead of writing
// outside it (the host side has no bounds checks of its own)
inline bool wasmRange(u32 ptr, uint64_t n) {
  return g_inst.w2c_memory.data && static_cast<uint64_t>(ptr) + n <= g_inst.w2c_memory.size;
}
inline void writeWasmU16(u32 ptr, uint16_t v) { if (wasmRange(ptr, 2)) memcpy(wasmPtr(ptr), &v, 2); }
inline void writeWasmU32(u32 ptr, uint32_t v) { if (wasmRange(ptr, 4)) memcpy(wasmPtr(ptr), &v, 4); }
inline void writeWasmI32(u32 ptr, int32_t v) { if (wasmRange(ptr, 4)) memcpy(wasmPtr(ptr), &v, 4); }
inline void writeWasmU64(u32 ptr, uint64_t v) { if (wasmRange(ptr, 8)) memcpy(wasmPtr(ptr), &v, 8); }
inline void writeWasmI64(u32 ptr, int64_t v) { if (wasmRange(ptr, 8)) memcpy(wasmPtr(ptr), &v, 8); }
inline void writeWasmF64(u32 ptr, double v) { if (wasmRange(ptr, 8)) memcpy(wasmPtr(ptr), &v, 8); }
inline uint32_t readWasmU32(u32 ptr) {
  uint32_t v = 0;
  if (wasmRange(ptr, 4)) memcpy(&v, wasmPtr(ptr), 4);
  return v;
}

std::unordered_map<std::string, u32> g_staticStrCache;
u32 staticWasmStr(const char* s) {
  if (!s) s = "";
  std::string key(s);
  auto it = g_staticStrCache.find(key);
  if (it != g_staticStrCache.end()) return it->second;
  u32 len = static_cast<u32>(key.size() + 1);
  u32 p = w2c_woditor_malloc(&g_inst, len);
  if (p && wasmRange(p, len)) memcpy(wasmPtr(p), key.c_str(), len);
  g_staticStrCache[key] = p;
  return p;
}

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

std::string normalizeSdmcPath(std::string raw) {
  for (char& c : raw) if (c == '\\') c = '/';
  raw = trim(raw);
  while (raw.size() > 1 && raw.back() == '/') raw.pop_back();
  if (raw.empty()) return {};
  if (raw[0] == '/') return "sdmc:" + raw;
  return raw;
}

std::string dirNameOf(const std::string& p) {
  size_t pos = p.rfind('/');
  if (pos == std::string::npos || pos <= 5) return "sdmc:/switch/SW2RPGMGL";
  return p.substr(0, pos);
}

void mkdirsHost(const std::string& path) {
  if (path.empty()) return;
  struct stat st {};
  if (stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) return;
  std::string cur;
  for (char c : path) {
    cur.push_back(c);
    if (c == '/' && cur.size() > 1 && cur != "sdmc:/") {
      std::string sub = cur.substr(0, cur.size() - 1);
      if (!sub.empty() && sub.back() != ':') mkdir(sub.c_str(), 0777);
    }
  }
  if (cur.back() != ':') mkdir(cur.c_str(), 0777);
}

std::string urlDecode(const std::string& s) {
  std::string out;
  out.reserve(s.size());
  for (size_t i = 0; i < s.size(); i++) {
    if (s[i] == '%' && i + 2 < s.size()) {
      unsigned int v = 0;
      if (sscanf(s.c_str() + i + 1, "%2x", &v) == 1) {
        out.push_back(static_cast<char>(v));
        i += 2;
        continue;
      }
    }
    out.push_back(s[i]);
  }
  return out;
}

// ============================================================================
// Virtual Path Resolution & Open Descriptor Table
// ============================================================================
std::string g_cwd = "/";

std::string normalizeVPath(const std::string& rawIn) {
  std::string p = rawIn;
  for (char& c : p) if (c == '\\') c = '/';
  if (p.empty() || p[0] != '/') {
    std::string base = (g_cwd == "/") ? "" : g_cwd;
    p = base + "/" + p;
  }
  std::vector<std::string> parts;
  size_t i = 0;
  while (i < p.size()) {
    size_t j = p.find('/', i);
    if (j == std::string::npos) j = p.size();
    std::string seg = p.substr(i, j - i);
    if (!seg.empty() && seg != ".") {
      if (seg == "..") {
        if (!parts.empty()) parts.pop_back();
      } else {
        parts.push_back(std::move(seg));
      }
    }
    i = j + 1;
  }
  std::string out = "/";
  for (size_t k = 0; k < parts.size(); k++) {
    if (k > 0) out.push_back('/');
    out += parts[k];
  }
  return out;
}

struct OpenFd {
  std::string normVPath;
  bool isDir = false;
  bool writable = false;
  bool dirty = false;
  bool persist = false;  // a save on the card: written when closed, not on every write
  int64_t pos = 0;
  std::shared_ptr<std::vector<uint8_t>> roBuf;
  std::vector<uint8_t> rwBuf;
  std::vector<wolf::VfsDirEntry> dirEntries;
};

int g_nextFd = 10;
std::set<std::string> g_seenWrites;
std::unordered_map<int, OpenFd> g_fds;

std::string resolveAtVPath(s32 dirfd, u32 pathPtr) {
  std::string raw = wasmCStr(pathPtr);
  if (raw.empty()) {
    auto it = g_fds.find(dirfd);
    return (it != g_fds.end()) ? it->second.normVPath : normalizeVPath(".");
  }
  if (raw[0] == '/' || dirfd == -100 || g_fds.find(dirfd) == g_fds.end()) {
    return normalizeVPath(raw);
  }
  const std::string& base = g_fds[dirfd].normVPath;
  return normalizeVPath((base == "/" ? "" : base) + "/" + raw);
}

void writeVfsStatToWasm(u32 bufPtr, const wolf::VfsStat& st) {
  if (!wasmRange(bufPtr, 96)) return;
  memset(wasmPtr(bufPtr), 0, 96);
  uint32_t mode = st.isDir ? 0040777u : 0100666u;
  writeWasmU32(bufPtr + 0, st.dev);
  writeWasmU32(bufPtr + 4, mode);
  writeWasmU32(bufPtr + 8, 1);
  writeWasmI64(bufPtr + 24, static_cast<int64_t>(st.size));
  writeWasmI32(bufPtr + 32, 4096);
  writeWasmI32(bufPtr + 36, static_cast<int32_t>((st.size + 511) / 512));
  writeWasmI64(bufPtr + 40, st.mtime);
  writeWasmI64(bufPtr + 56, st.mtime);
  writeWasmI64(bufPtr + 72, st.mtime);
  writeWasmU64(bufPtr + 88, st.ino);
}

// ============================================================================
// EGL / OpenGL ES 3.0 Offscreen Game FBO + Overlay UI Renderer
// ============================================================================
EGLDisplay g_eglDpy = EGL_NO_DISPLAY;
EGLSurface g_eglSurf = EGL_NO_SURFACE;
EGLContext g_eglCtx = EGL_NO_CONTEXT;
int g_screenW = SCREEN_W;
int g_screenH = SCREEN_H;

int g_gameW = 640;
int g_gameH = 480;
GLuint g_gameFbo = 0;
GLuint g_gameColorTex = 0;
GLuint g_gameDepthRbo = 0;
int g_fboTexW = 0;
int g_fboTexH = 0;

GLuint g_wasmFbo = 0;
GLuint g_wasmArrayBuf = 0;
GLuint g_wasmElemBuf = 0;
bool g_gameFrameDirty = false;

enum class ScaleMode { Fit = 0, IntegerPixel = 1, Stretch = 2 };
ScaleMode g_scaleMode = ScaleMode::Fit;
// Sharp: every game pixel is enlarged to a whole number of screen pixels first, then scaled down smoothly, so
// pixels keep their shape and an equal size (640x480 is 2.25x on a 1080p screen).
enum class FilterMode { Sharp = 0, Smooth = 1, Crisp = 2 };
FilterMode g_filterMode = FilterMode::Sharp;
GLuint g_sharpFbo = 0, g_sharpTex = 0;
int g_sharpW = 0, g_sharpH = 0;
bool g_showPerfHud = false;
bool g_quickMenuOpen = false;
int g_quickMenuSel = 0;
// Hold Minus (-) this long to open the Quick Menu (a hint bar fills while holding). A short tap
// is gamepad button 8 in gamepad mode and does nothing in keyboard mode.
constexpr double MINUS_HOLD_MS = 500.0;
constexpr double MINUS_HINT_DELAY_MS = 200.0;
double g_minusDownMs = -1.0;
bool g_minusHoldFired = false;
float g_minusHoldProgress = 0.0f;
int g_minusTapFrames = 0;  // gamepad mode: a short tap presses gamepad button 8 for a few frames

// Keyboard: buttons press the usual PC WOLF keys. Gamepad: the game sees a real gamepad instead (never
// both at once, or every press would count twice). Saved per game.
// Mouse modes: a stick moves a mouse pointer (games made for mouse and keyboard); the game sees no gamepad
// (some show "controller not supported" when one is there).
//   Right stick: R left click, ZL right click, ZR fast/precise, R3 shows/hides the pointer
//   Left stick:  L left click, ZR right click, ZL fast/precise, L3 shows/hides the pointer
// MouseJoyCon: the Joy-Con 2 mouse sensor moves the pointer (libounce Nmouse)
enum class InputMode { Keyboard = 0, Gamepad = 1, Mouse = 2, MouseLeft = 3, MouseJoyCon = 4 };
bool isMouseMode(int m) { return m == 2 || m == 3 || m == 4; }
InputMode g_inputMode = InputMode::Keyboard;
bool g_cursorHidden = false;  // mouse modes: the game draws its own pointer ("pointer": "hidden")
// Once the game has seen the gamepad it stays connected (neutral in keyboard mode): the runtime keeps the
// last state of a gamepad that disappears, which would leave buttons stuck.
bool g_gamepadExposed = false;
bool g_gamepadReadLogged = false;
wolfpad::State g_gamepad;
u64 g_suppressedButtons = 0;  // held while the Quick Menu closed; ignored until released

struct ViewRect { int x = 160, y = 0, w = 960, h = 720; };
ViewRect g_lastViewRect;

GLuint g_uiProg = 0, g_uiVao = 0, g_uiVbo = 0, g_uiTex = 0;
std::vector<uint32_t> g_uiPixels;
int g_uiTexW = 0, g_uiTexH = 0;

struct CachedGlyph {
  int w = 0, h = 0, left = 0, top = 0, advance = 0;
  std::vector<uint8_t> alpha;
};

class OverlayFont {
public:
  FT_Library ft = nullptr;
  FT_Face face = nullptr;
  int curSize = 0;
  std::unordered_map<uint64_t, CachedGlyph> cache;

  bool initFromSharedFont(const PlFontData& fd) {
    if (FT_Init_FreeType(&ft) != 0) return false;
    if (FT_New_Memory_Face(ft, reinterpret_cast<const FT_Byte*>(fd.address),
                           static_cast<FT_Long>(fd.size), 0, &face) != 0) {
      FT_Done_FreeType(ft); ft = nullptr; return false;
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
      i += 2; return cp;
    }
    if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) {
      uint32_t cp = ((c & 0x0F) << 12) | ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 6) |
                    (static_cast<unsigned char>(s[i + 2]) & 0x3F);
      i += 3; return cp;
    }
    if ((c & 0xF8) == 0xF0 && i + 3 < s.size()) {
      uint32_t cp = ((c & 0x07) << 18) | ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 12) |
                    ((static_cast<unsigned char>(s[i + 2]) & 0x3F) << 6) |
                    (static_cast<unsigned char>(s[i + 3]) & 0x3F);
      i += 4; return cp;
    }
    i++; return '?';
  }

  const CachedGlyph& glyph(uint32_t cp, int px) {
    uint64_t key = (static_cast<uint64_t>(cp) << 16) | static_cast<uint64_t>(px & 0xFFFF);
    auto it = cache.find(key);
    if (it != cache.end()) return it->second;
    CachedGlyph g;
    if (face) {
      if (curSize != px) { FT_Set_Pixel_Sizes(face, 0, px); curSize = px; }
      FT_UInt gi = FT_Get_Char_Index(face, cp);
      if (gi == 0 && cp != ' ') gi = FT_Get_Char_Index(face, '?');
      if (FT_Load_Glyph(face, gi, FT_LOAD_RENDER) == 0) {
        FT_GlyphSlot s = face->glyph;
        g.w = s->bitmap.width; g.h = s->bitmap.rows;
        g.left = s->bitmap_left; g.top = s->bitmap_top;
        g.advance = static_cast<int>(s->advance.x >> 6);
        if (g.w > 0 && g.h > 0 && s->bitmap.buffer) {
          g.alpha.resize(static_cast<size_t>(g.w * g.h));
          for (int r = 0; r < g.h; r++) {
            memcpy(&g.alpha[r * g.w], s->bitmap.buffer + r * s->bitmap.pitch, static_cast<size_t>(g.w));
          }
        }
      }
    }
    if (cache.size() > 2048) cache.clear();
    return cache.emplace(key, std::move(g)).first->second;
  }

  int measure(const std::string& t, int px) {
    int w = 0; size_t i = 0;
    while (i < t.size()) w += glyph(nextUtf8(t, i), px).advance;
    return w;
  }

  void draw(uint32_t* buf, int bw, int bh, const std::string& t, int x, int y, int px,
            uint32_t rgbaHex, int align = 0) {
    if (t.empty() || !face) return;
    int penX = x;
    if (align == 1) penX -= measure(t, px) / 2;
    else if (align == 2) penX -= measure(t, px);
    int baseY = y + static_cast<int>(px * 0.82f);
    uint8_t cr = (rgbaHex >> 24) & 0xFF, cg = (rgbaHex >> 16) & 0xFF;
    uint8_t cb = (rgbaHex >> 8) & 0xFF, ca = rgbaHex & 0xFF;
    size_t i = 0;
    while (i < t.size()) {
      const CachedGlyph& g = glyph(nextUtf8(t, i), px);
      int gx0 = penX + g.left, gy0 = baseY - g.top;
      for (int r = 0; r < g.h; r++) {
        int py = gy0 + r;
        if (py < 0 || py >= bh) continue;
        for (int c = 0; c < g.w; c++) {
          int pxC = gx0 + c;
          if (pxC < 0 || pxC >= bw) continue;
          uint8_t a = static_cast<uint8_t>((g.alpha[r * g.w + c] * ca + 127) / 255);
          if (!a) continue;
          uint32_t& dst = buf[py * bw + pxC];
          uint8_t dr = dst & 0xFF, dg = (dst >> 8) & 0xFF, db = (dst >> 16) & 0xFF, da = (dst >> 24) & 0xFF;
          uint32_t inv = 255 - a;
          uint8_t nr = static_cast<uint8_t>((cr * a + dr * inv + 127) / 255);
          uint8_t ng = static_cast<uint8_t>((cg * a + dg * inv + 127) / 255);
          uint8_t nb = static_cast<uint8_t>((cb * a + db * inv + 127) / 255);
          uint8_t na = static_cast<uint8_t>(a + (da * inv + 127) / 255);
          dst = (static_cast<uint32_t>(na) << 24) | (static_cast<uint32_t>(nb) << 16) |
                (static_cast<uint32_t>(ng) << 8) | nr;
        }
      }
      penX += g.advance;
    }
  }
};

OverlayFont g_font;

void fillOverlayRect(uint32_t* buf, int bw, int bh, int x, int y, int w, int h, uint32_t rgbaHex) {
  int x0 = std::max(0, x), y0 = std::max(0, y);
  int x1 = std::min(bw, x + w), y1 = std::min(bh, y + h);
  if (x0 >= x1 || y0 >= y1) return;
  uint8_t cr = (rgbaHex >> 24) & 0xFF, cg = (rgbaHex >> 16) & 0xFF;
  uint8_t cb = (rgbaHex >> 8) & 0xFF, ca = rgbaHex & 0xFF;
  uint32_t packed = (static_cast<uint32_t>(ca) << 24) | (static_cast<uint32_t>(cb) << 16) |
                    (static_cast<uint32_t>(cg) << 8) | cr;
  for (int py = y0; py < y1; py++) {
    uint32_t* row = buf + py * bw + x0;
    if (ca == 255) {
      for (int px = x0; px < x1; px++) *row++ = packed;
    } else {
      uint32_t inv = 255 - ca;
      for (int px = x0; px < x1; px++) {
        uint32_t d = *row;
        uint8_t dr = d & 0xFF, dg = (d >> 8) & 0xFF, db = (d >> 16) & 0xFF, da = (d >> 24) & 0xFF;
        uint8_t nr = static_cast<uint8_t>((cr * ca + dr * inv + 127) / 255);
        uint8_t ng = static_cast<uint8_t>((cg * ca + dg * inv + 127) / 255);
        uint8_t nb = static_cast<uint8_t>((cb * ca + db * inv + 127) / 255);
        uint8_t na = static_cast<uint8_t>(ca + (da * inv + 127) / 255);
        *row++ = (static_cast<uint32_t>(na) << 24) | (static_cast<uint32_t>(nb) << 16) |
                 (static_cast<uint32_t>(ng) << 8) | nr;
      }
    }
  }
}

void ensureGameFbo(int w, int h) {
  if (w <= 0) w = 640;
  if (h <= 0) h = 480;
  g_gameW = w;
  g_gameH = h;
  if (g_gameFbo && g_fboTexW == w && g_fboTexH == h) return;

  GLint prevTex = 0, prevRbo = 0;
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex);
  glGetIntegerv(GL_RENDERBUFFER_BINDING, &prevRbo);

  if (!g_gameFbo) glGenFramebuffers(1, &g_gameFbo);
  if (!g_gameColorTex) glGenTextures(1, &g_gameColorTex);
  if (!g_gameDepthRbo) glGenRenderbuffers(1, &g_gameDepthRbo);

  glBindTexture(GL_TEXTURE_2D, g_gameColorTex);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);

  glBindRenderbuffer(GL_RENDERBUFFER, g_gameDepthRbo);
  glRenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, w, h);

  glBindFramebuffer(GL_FRAMEBUFFER, g_gameFbo);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, g_gameColorTex, 0);
  glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_STENCIL_ATTACHMENT, GL_RENDERBUFFER, g_gameDepthRbo);

  glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);

  g_fboTexW = w;
  g_fboTexH = h;

  glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex));
  glBindRenderbuffer(GL_RENDERBUFFER, static_cast<GLuint>(prevRbo));
  glBindFramebuffer(GL_FRAMEBUFFER, g_wasmFbo ? g_wasmFbo : g_gameFbo);
  logMsg("[gl] Game offscreen FBO ready: %dx%d (fbo=%u tex=%u)", w, h, g_gameFbo, g_gameColorTex);
}

bool initUiOverlayGl() {
  const char* vsSrc =
      "#version 300 es\n"
      "layout(location=0) in vec2 aPos;\n"
      "layout(location=1) in vec2 aUv;\n"
      "out vec2 vUv;\n"
      "void main() { vUv = aUv; gl_Position = vec4(aPos, 0.0, 1.0); }\n";
  const char* fsSrc =
      "#version 300 es\n"
      "precision mediump float;\n"
      "in vec2 vUv;\n"
      "uniform sampler2D uTex;\n"
      "out vec4 oCol;\n"
      "void main() { oCol = texture(uTex, vUv); }\n";

  auto compile = [](GLenum type, const char* src) -> GLuint {
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, nullptr);
    glCompileShader(s);
    return s;
  };
  GLuint vs = compile(GL_VERTEX_SHADER, vsSrc);
  GLuint fs = compile(GL_FRAGMENT_SHADER, fsSrc);
  g_uiProg = glCreateProgram();
  glAttachShader(g_uiProg, vs);
  glAttachShader(g_uiProg, fs);
  glLinkProgram(g_uiProg);
  glDeleteShader(vs);
  glDeleteShader(fs);

  glGenVertexArrays(1, &g_uiVao);
  glGenBuffers(1, &g_uiVbo);
  glGenTextures(1, &g_uiTex);

  glBindVertexArray(g_uiVao);
  glBindBuffer(GL_ARRAY_BUFFER, g_uiVbo);
  const float verts[] = {
      -1.0f,  1.0f, 0.0f, 0.0f,
      -1.0f, -1.0f, 0.0f, 1.0f,
       1.0f,  1.0f, 1.0f, 0.0f,
       1.0f, -1.0f, 1.0f, 1.0f,
  };
  glBufferData(GL_ARRAY_BUFFER, sizeof(verts), verts, GL_DYNAMIC_DRAW);
  glEnableVertexAttribArray(0);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 4 * sizeof(float), reinterpret_cast<const void*>(0));
  glEnableVertexAttribArray(1);
  glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 4 * sizeof(float), reinterpret_cast<const void*>(2 * sizeof(float)));
  glBindVertexArray(0);
  glBindBuffer(GL_ARRAY_BUFFER, 0);

  glBindTexture(GL_TEXTURE_2D, g_uiTex);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  glBindTexture(GL_TEXTURE_2D, 0);
  return true;
}

bool initEglSwitch2() {
  NWindow* win = nwindowGetDefault();
  nwindowSetDimensions(win, 1920, 1080);  // the system's default is 1280x720
  g_eglDpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
  if (!g_eglDpy) return false;
  if (!eglInitialize(g_eglDpy, nullptr, nullptr)) return false;
  eglBindAPI(EGL_OPENGL_ES_API);

  EGLConfig cfg {};
  EGLint numCfg = 0;
  const EGLint attrs[] = {
      EGL_RENDERABLE_TYPE, 0x0040,
      EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
      EGL_DEPTH_SIZE, 24, EGL_STENCIL_SIZE, 8,
      EGL_NONE,
  };
  eglChooseConfig(g_eglDpy, attrs, &cfg, 1, &numCfg);
  if (!numCfg) return false;

  g_eglSurf = eglCreateWindowSurface(g_eglDpy, cfg, win, nullptr);
  if (!g_eglSurf) return false;

  const EGLint ctxAttrs[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
  g_eglCtx = eglCreateContext(g_eglDpy, cfg, EGL_NO_CONTEXT, ctxAttrs);
  if (!g_eglCtx) return false;
  if (eglMakeCurrent(g_eglDpy, g_eglSurf, g_eglSurf, g_eglCtx) != EGL_TRUE) return false;
  eglSwapInterval(g_eglDpy, 1);

  GLint vp[4] = {0, 0, 0, 0};
  glGetIntegerv(GL_VIEWPORT, vp);
  if (vp[2] > 0 && vp[3] > 0) { g_screenW = vp[2]; g_screenH = vp[3]; }
  initUiOverlayGl();
  ensureGameFbo(640, 480);
  logMsg("[egl] OunceVK ES3 ready: %dx%d (%s)", g_screenW, g_screenH,
         reinterpret_cast<const char*>(glGetString(GL_VERSION)));
  return true;
}

void shutdownEgl() {
  if (g_eglDpy != EGL_NO_DISPLAY) {
    eglMakeCurrent(g_eglDpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    if (g_eglCtx != EGL_NO_CONTEXT) eglDestroyContext(g_eglDpy, g_eglCtx);
    if (g_eglSurf != EGL_NO_SURFACE) eglDestroySurface(g_eglDpy, g_eglSurf);
    eglTerminate(g_eglDpy);
    g_eglDpy = EGL_NO_DISPLAY;
  }
}

// pixels: w x h RGBA (default: g_uiPixels). If customTex != 0, binds it without re-uploading.
void drawOverlayBuffer(int w, int h, float x0Ndc, float y0Ndc, float x1Ndc, float y1Ndc,
                       const uint32_t* pixels = nullptr, GLuint customTex = 0) {
  if (!customTex && !pixels) pixels = g_uiPixels.data();
  GLint prevProg = 0, prevArrBuf = 0, prevActTex = 0, prevTex2d = 0, prevVp[4] {};
  GLboolean wasBlend = glIsEnabled(GL_BLEND);
  GLboolean wasDepth = glIsEnabled(GL_DEPTH_TEST);
  GLboolean wasCull = glIsEnabled(GL_CULL_FACE);
  GLboolean wasScissor = glIsEnabled(GL_SCISSOR_TEST);
  GLint blendSrcRgb = 0, blendDstRgb = 0, blendSrcA = 0, blendDstA = 0;
  glGetIntegerv(GL_CURRENT_PROGRAM, &prevProg);
  glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &prevArrBuf);
  glGetIntegerv(GL_ACTIVE_TEXTURE, &prevActTex);
  glActiveTexture(GL_TEXTURE0);
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex2d);
  glGetIntegerv(GL_VIEWPORT, prevVp);
  glGetIntegerv(GL_BLEND_SRC_RGB, &blendSrcRgb);
  glGetIntegerv(GL_BLEND_DST_RGB, &blendDstRgb);
  glGetIntegerv(GL_BLEND_SRC_ALPHA, &blendSrcA);
  glGetIntegerv(GL_BLEND_DST_ALPHA, &blendDstA);

  glViewport(0, 0, g_screenW, g_screenH);
  glDisable(GL_DEPTH_TEST);
  glDisable(GL_CULL_FACE);
  glDisable(GL_SCISSOR_TEST);
  glEnable(GL_BLEND);
  glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);

  if (customTex != 0) {
    glBindTexture(GL_TEXTURE_2D, customTex);
  } else {
    glBindTexture(GL_TEXTURE_2D, g_uiTex);
    if (g_uiTexW != w || g_uiTexH != h) {
      glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
      g_uiTexW = w; g_uiTexH = h;
    } else {
      glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
    }
  }

  const float verts[] = {
      x0Ndc, y1Ndc, 0.0f, 0.0f,
      x0Ndc, y0Ndc, 0.0f, 1.0f,
      x1Ndc, y1Ndc, 1.0f, 0.0f,
      x1Ndc, y0Ndc, 1.0f, 1.0f,
  };
  glUseProgram(g_uiProg);
  glBindVertexArray(g_uiVao);
  glBindBuffer(GL_ARRAY_BUFFER, g_uiVbo);
  glBufferSubData(GL_ARRAY_BUFFER, 0, sizeof(verts), verts);
  glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
  glBindVertexArray(0);

  glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex2d));
  glActiveTexture(static_cast<GLenum>(prevActTex));
  glBindBuffer(GL_ARRAY_BUFFER, static_cast<GLuint>(prevArrBuf));
  glUseProgram(static_cast<GLuint>(prevProg));
  glBlendFuncSeparate(blendSrcRgb, blendDstRgb, blendSrcA, blendDstA);
  if (!wasBlend) glDisable(GL_BLEND);
  if (wasDepth) glEnable(GL_DEPTH_TEST);
  if (wasCull) glEnable(GL_CULL_FACE);
  if (wasScissor) glEnable(GL_SCISSOR_TEST);
  glViewport(prevVp[0], prevVp[1], prevVp[2], prevVp[3]);
}

// Truncate to maxChars code points with a trailing "…" (matches the MV/MZ splash clipping)
std::string clipUtf8(const std::string& s, size_t maxChars) {
  size_t i = 0, n = 0, cut = std::string::npos;
  while (i < s.size()) {
    if (n == maxChars - 1) cut = i;
    if (++n > maxChars) return s.substr(0, cut) + "\xE2\x80\xA6";
    unsigned char c = static_cast<unsigned char>(s[i]);
    i += (c < 0x80) ? 1 : ((c & 0xE0) == 0xC0) ? 2 : ((c & 0xF0) == 0xE0) ? 3 : 4;
  }
  return s;
}

std::string g_loadingTitle;  // game folder name (WOLF games have no title until Game.dat is parsed)

// Same layout, sizes and colours as the SW2RPGMGL MV/MZ splash (loader/src/main.ts drawSplash)
// and the mkxp-z loading screen: title, engine line, full-width bar, status, detail, Quick Menu hint.
void renderBootLoadingFrame(float pct, const std::string& statusText, const std::string& detail = "") {
  if (g_eglDpy == EGL_NO_DISPLAY) return;
  g_uiPixels.assign(static_cast<size_t>(SCREEN_W * SCREEN_H), 0xFF18100Du);
  uint32_t* px = g_uiPixels.data();
  fillOverlayRect(px, SCREEN_W, SCREEN_H, 0, 0, SCREEN_W, SCREEN_H, 0x0D1018FFu);

  const int margin = 72;
  const std::string title = g_loadingTitle.empty() ? std::string("Loading...") : clipUtf8(g_loadingTitle, 36);
  g_font.draw(px, SCREEN_W, SCREEN_H, title, margin, 76, 40, 0xF1F5FFFFu);
  g_font.draw(px, SCREEN_W, SCREEN_H,
              "SW2RPGMGL  \xE2\x80\xA2  WOLF RPG Editor (BrowserWoditor / wasm2c AArch64)",
              margin, 130, 20, 0x6C8CFFFFu);

  const int barX = margin, barY = 204, barW = SCREEN_W - margin * 2, barH = 18;
  fillOverlayRect(px, SCREEN_W, SCREEN_H, barX, barY, barW, barH, 0x1E2638FFu);
  int fillW = static_cast<int>(std::lround(std::clamp(pct, 0.0f, 1.0f) * barW));
  if (fillW > 0) fillOverlayRect(px, SCREEN_W, SCREEN_H, barX, barY, fillW, barH, 0x5C7CFAFFu);

  g_font.draw(px, SCREEN_W, SCREEN_H, statusText, margin, 242, 24, 0xFFFFFFFFu);
  if (!detail.empty()) g_font.draw(px, SCREEN_W, SCREEN_H, clipUtf8(detail, 110), margin, 288, 18, 0xA8B5D1FFu);
  g_font.draw(px, SCREEN_W, SCREEN_H,
              "+: Cancel   \xE2\x80\xA2   Hold Minus (-) in-game for Display, Filter, HUD, Game Select & Exit",
              margin, SCREEN_H - 54, 16, 0x73809EFFu);

  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glClearColor(0.05f, 0.06f, 0.09f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  drawOverlayBuffer(SCREEN_W, SCREEN_H, -1.0f, -1.0f, 1.0f, 1.0f);
  eglSwapBuffers(g_eglDpy, g_eglSurf);
  glBindFramebuffer(GL_FRAMEBUFFER, g_wasmFbo ? g_wasmFbo : g_gameFbo);
}

// The game stopped on an error: say so instead of just closing. Any of A / B / + or a touch closes it.
void drawCrashScreen() {
  g_uiPixels.assign(static_cast<size_t>(SCREEN_W * SCREEN_H), 0xFF18100Du);
  uint32_t* px = g_uiPixels.data();
  fillOverlayRect(px, SCREEN_W, SCREEN_H, 0, 0, SCREEN_W, SCREEN_H, 0x0D1018FFu);
  const int margin = 72;
  g_font.draw(px, SCREEN_W, SCREEN_H, clipUtf8(g_loadingTitle, 36), margin, 76, 40, 0xF1F5FFFFu);
  g_font.draw(px, SCREEN_W, SCREEN_H, "SW2RPGMGL v" SW2RPGMGL_VERSION "  \xE2\x80\xA2  WOLF RPG Editor",
              margin, 130, 20, 0x6C8CFFFFu);
  fillOverlayRect(px, SCREEN_W, SCREEN_H, margin, 204, SCREEN_W - margin * 2, 4, 0xE0566BFFu);
  g_font.draw(px, SCREEN_W, SCREEN_H, g_gameShown ? "The game stopped because of an error" : "The game could not start",
              margin, 232, 28, 0xFFFFFFFFu);
  int y = 292;
  auto line = [&](const std::string& text, uint32_t color) {
    if (text.empty()) return;
    g_font.draw(px, SCREEN_W, SCREEN_H, clipUtf8(text, 100), margin, y, 20, color);
    y += 36;
  };
  line(g_crashReason, 0xFFB4BEFFu);
  if (!g_gameShown && !g_vfs.unreadableArchives().empty()) {
    std::string names;
    for (const auto& n : g_vfs.unreadableArchives()) names += (names.empty() ? "" : ", ") + n;
    line("Not readable (unknown protection, or damaged): " + names, 0xFFB4BEFFu);
  }
  if (!g_lastGameMsg.empty() && g_lastGameMsg.compare(0, 8, "warning:") != 0) line("Last message: " + g_lastGameMsg, 0xA8B5D1FFu);
  y += 20;
  line("Saves already written to the SD card are kept.", 0xA8B5D1FFu);
  line("Details: " + g_launcherDir + "/log/wolf.log", 0xA8B5D1FFu);
  g_font.draw(px, SCREEN_W, SCREEN_H, g_returnNro.empty() ? "A: Close" : "A: Back to the game list",
              margin, SCREEN_H - 64, 20, 0xFFFFFFFFu);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
  glDisable(GL_SCISSOR_TEST);
  glDisable(GL_STENCIL_TEST);
  glClearColor(0.05f, 0.06f, 0.09f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  drawOverlayBuffer(SCREEN_W, SCREEN_H, -1.0f, -1.0f, 1.0f, 1.0f);
  eglSwapBuffers(g_eglDpy, g_eglSurf);
}

double g_fpsLastMs = 0.0;
int g_fpsFrames = 0;
float g_fpsValue = 60.0f;

ViewRect computeDestViewport() {
  if (g_scaleMode == ScaleMode::Stretch || g_gameW <= 0 || g_gameH <= 0) {
    return {0, 0, g_screenW, g_screenH};
  }
  if (g_scaleMode == ScaleMode::IntegerPixel) {
    int mult = std::min(g_screenW / g_gameW, g_screenH / g_gameH);
    if (mult >= 1) {
      int dw = g_gameW * mult, dh = g_gameH * mult;
      return {(g_screenW - dw) / 2, (g_screenH - dh) / 2, dw, dh};
    }
  }
  float sc = std::min(static_cast<float>(g_screenW) / g_gameW,
                      static_cast<float>(g_screenH) / g_gameH);
  int dw = std::max(1, static_cast<int>(std::round(g_gameW * sc)));
  int dh = std::max(1, static_cast<int>(std::round(g_gameH * sc)));
  return {(g_screenW - dw) / 2, (g_screenH - dh) / 2, dw, dh};
}

// The enlarged copy for the Sharp filter (kept until the sizes change). False when it is not possible.
bool ensureSharpFbo(const ViewRect& vr) {
  const int kx = std::max(1, (vr.w + g_gameW - 1) / g_gameW);
  const int ky = std::max(1, (vr.h + g_gameH - 1) / g_gameH);
  const int w = g_gameW * kx, h = g_gameH * ky;
  if (w > 4096 || h > 4096) return false;
  if (g_sharpFbo && g_sharpW == w && g_sharpH == h) return true;
  GLint prevTex = 0, prevDraw = 0, prevRead = 0;
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex);
  glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &prevDraw);
  glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &prevRead);
  if (!g_sharpFbo) glGenFramebuffers(1, &g_sharpFbo);
  if (!g_sharpTex) glGenTextures(1, &g_sharpTex);
  glBindTexture(GL_TEXTURE_2D, g_sharpTex);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glBindFramebuffer(GL_FRAMEBUFFER, g_sharpFbo);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, g_sharpTex, 0);
  const bool ok = glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
  g_sharpW = w;
  g_sharpH = h;
  glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex));
  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, static_cast<GLuint>(prevDraw));
  glBindFramebuffer(GL_READ_FRAMEBUFFER, static_cast<GLuint>(prevRead));
  logMsg("[gl] Sharp filter: %dx%d -> %dx%d -> %dx%d%s", g_gameW, g_gameH, w, h, vr.w, vr.h,
         ok ? "" : " (not available)");
  if (!ok) g_filterMode = FilterMode::Smooth;
  return ok;
}

constexpr int QUICK_MENU_COUNT = 10;
constexpr int QUICK_MENU_VOLUME = 3;  // the row with < >
constexpr int QUICK_MENU_W = 560;
constexpr int QUICK_MENU_H = 600;
extern int g_volume;
// Controls page: one row per button, then "Reset" and "Back"
constexpr int CONTROLS_ROW_H = 36;
int g_quickMenuPage = 0;  // 0: main, 1: controls
int g_controlsSel = 0;
int g_controlsView = 0;  // Controls page: 0 = Buttons, 1 = Keyboard
int controlsRowCount();
std::string controlsRowText(int row);

// ---- Performance HUD: Off / Basic / Pro, the same look as in the MV and MZ engines, at screen resolution ----
int g_hudMode = 0;  // 0 off, 1 basic, 2 pro
float g_frameHist[48] = {};
int g_frameHistHead = 0;
double g_lastPresentMs = 0.0;
std::vector<uint32_t> g_hudPixels;
int g_hudW = 0, g_hudH = 0;
std::string g_hudKey;

const char* hudModeLabel() { return g_hudMode == 2 ? "PRO" : (g_hudMode == 1 ? "BASIC" : "OFF"); }

uint32_t hudFpsColor(float fps) { return fps >= 55 ? 0x5EF29DFFu : (fps >= 40 ? 0xFFD166FFu : 0xFF6B6BFFu); }
uint32_t hudBarColor(float ms) { return ms <= 18.5f ? 0x5EF29DFFu : (ms <= 28.0f ? 0xFFD166FFu : 0xFF6B6BFFu); }

void drawPerfHud(const ViewRect& vr, double nowMsValue) {
  const float k = g_screenH / 720.0f;  // screen pixels per 720p unit (the HUD is laid out for 1280x720)
  auto P = [k](float v) { return static_cast<int>(std::lround(v * k)); };
  const char* dm = g_scaleMode == ScaleMode::Fit ? "FIT" : (g_scaleMode == ScaleMode::IntegerPixel ? "INTEGER" : "STRETCH");
  const char* fl = g_filterMode == FilterMode::Sharp ? "SHARP" : (g_filterMode == FilterMode::Smooth ? "SMOOTH" : "CRISP");
  char key[96];
  snprintf(key, sizeof(key), "%d|%.0f|%s|%s|%lld", g_hudMode, g_fpsValue, dm, fl,
           g_hudMode == 2 ? static_cast<long long>(nowMsValue / 250.0) : 0LL);
  auto textMid = [&](const std::string& s, float x, float midY, float px, uint32_t col) {
    const int p = P(px);
    g_font.draw(g_hudPixels.data(), g_hudW, g_hudH, s, P(x), P(midY) - static_cast<int>(p * 0.56f), p, col, 0);
  };
  if (key != g_hudKey) {
    g_hudKey = key;
    char buf[160];
    if (g_hudMode == 1) {
      snprintf(buf, sizeof(buf), "%.0f FPS", g_fpsValue);
      const float boxW = strlen(buf) * 10.0f + 28.0f;
      g_hudW = P(boxW);
      g_hudH = P(28);
      g_hudPixels.assign(static_cast<size_t>(g_hudW * g_hudH), 0);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, 0, g_hudW, g_hudH, 0x0A0E18B8u);
      const int b = std::max(1, P(1));
      const uint32_t edge = 0x6C8CFF8Cu;
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, 0, g_hudW, b, edge);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, g_hudH - b, g_hudW, b, edge);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, b, b, g_hudH - 2 * b, edge);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, g_hudW - b, b, b, g_hudH - 2 * b, edge);
      textMid(buf, 8, 14, 16, 0xF0F4FFFFu);
    } else {
      const float boxW = 412, headerH = 26, lineH = 17, graphH = 32;
      const float boxH = 10 + headerH + 1 * lineH + graphH + 8;
      g_hudW = P(boxW);
      g_hudH = P(boxH);
      g_hudPixels.assign(static_cast<size_t>(g_hudW * g_hudH), 0);
      const uint32_t accent = 0x6C8CFFFFu;
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, 0, g_hudW, g_hudH, 0x0A0E18D1u);
      const int b = std::max(1, P(1.5f));
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, 0, g_hudW, b, accent);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, g_hudH - b, g_hudW, b, accent);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, g_hudW - b, 0, b, g_hudH, accent);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, 0, 0, P(4), g_hudH, accent);
      // header: FPS (green / yellow / red), frame time, engine
      snprintf(buf, sizeof(buf), "%.1f FPS", g_fpsValue);
      textMid(buf, 12, 18, 18, hudFpsColor(g_fpsValue));
      snprintf(buf, sizeof(buf), "(%.1fms)  \xE2\x80\xA2  WOLF GLES", g_fpsValue > 0 ? 1000.0f / g_fpsValue : 16.7f);
      textMid(buf, 12 + 86, 18, 13, 0xE6EEFFFFu);
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, P(12), P(headerH + 4), P(boxW - 24), std::max(1, P(1)),
                      0xFFFFFF1Fu);
      snprintf(buf, sizeof(buf), "%dx%d \xE2\x86\x92 %dx%d (%s/%s)", g_gameW, g_gameH, vr.w, vr.h, dm, fl);
      textMid(buf, 12, headerH + 14, 12, 0xB7C6E6FFu);
      // frame times of the last 48 frames (0..40 ms), with the 16.7 ms line
      const float gx = 12, gy = headerH + 14 + lineH - 4, gw = boxW - 24;
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, P(gx), P(gy), P(gw), P(graphH), 0xFFFFFF0Fu);
      const float maxMs = 40.0f;
      fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, P(gx), P(gy + graphH - (16.67f / maxMs) * graphH), P(gw),
                      std::max(1, P(1)), 0x5EF29D59u);
      const float step = (gw - 2) / 48.0f;
      for (int i = 0; i < 48; i++) {
        const float ms = g_frameHist[(g_frameHistHead + i) % 48];
        if (ms <= 0) continue;
        const float h = std::max(1.0f, std::min(graphH - 2, (ms / maxMs) * (graphH - 2)));
        fillOverlayRect(g_hudPixels.data(), g_hudW, g_hudH, P(gx + 1 + i * step), P(gy + graphH - 1 - h),
                        std::max(1, P(step) - 1), std::max(1, P(h)), hudBarColor(ms));
      }
      const int labelPx = P(10);
      g_font.draw(g_hudPixels.data(), g_hudW, g_hudH, "16.7ms", P(gx + gw - 36), P(gy + 2), labelPx, 0xC8D7F5B8u, 0);
    }
  }
  const float px0 = std::round(10 * k), py0 = std::round(10 * k);
  drawOverlayBuffer(g_hudW, g_hudH, -1.0f + 2.0f * px0 / g_screenW, 1.0f - 2.0f * (py0 + g_hudH) / g_screenH,
                    -1.0f + 2.0f * (px0 + g_hudW) / g_screenW, 1.0f - 2.0f * py0 / g_screenH, g_hudPixels.data());
}

// Many WOLF games draw only black while they load their title data. Until the game shows something, keep
// the loading screen up instead of black frames (at most 20 s).
double g_holdStartMs = 0.0;

bool gameFboHasContent() {
  if (!g_gameFbo || g_gameW <= 0 || g_gameH <= 0) return false;
  static std::vector<uint8_t> row;
  row.resize(static_cast<size_t>(g_gameW) * 4);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_gameFbo);
  for (int k = 1; k <= 3; k++) {
    glReadPixels(0, g_gameH * k / 4, g_gameW, 1, GL_RGBA, GL_UNSIGNED_BYTE, row.data());
    for (int x = 0; x < g_gameW; x++) {
      const uint8_t* q = &row[static_cast<size_t>(x) * 4];
      if (q[0] > 12 || q[1] > 12 || q[2] > 12) return true;
    }
  }
  return false;
}

void drawMouseCursor(const ViewRect& vr);

void presentGameAndOverlay() {
  if (g_eglDpy == EGL_NO_DISPLAY) return;

  if (!g_gameShown && !g_quickMenuOpen) {
    const double now = nowMs();
    if (g_holdStartMs == 0.0) g_holdStartMs = now;
    if (gameFboHasContent() || now - g_holdStartMs > 20000.0) {
      g_gameShown = true;
      logMsg("[boot] first game picture after %.0f ms", now - g_holdStartMs);
    } else {
      GLboolean sc = glIsEnabled(GL_SCISSOR_TEST);
      if (sc) glDisable(GL_SCISSOR_TEST);
      renderBootLoadingFrame(1.0f, "Starting game\xE2\x80\xA6");
      if (sc) glEnable(GL_SCISSOR_TEST);
      g_gameFrameDirty = false;
      return;
    }
  }

  g_fpsFrames++;
  double t = nowMs();
  if (g_lastPresentMs > 0.0) {
    g_frameHist[g_frameHistHead] = static_cast<float>(t - g_lastPresentMs);
    g_frameHistHead = (g_frameHistHead + 1) % 48;
  }
  g_lastPresentMs = t;
  if (g_fpsLastMs == 0.0) g_fpsLastMs = t;
  else if (t - g_fpsLastMs >= 500.0) {
    g_fpsValue = static_cast<float>(g_fpsFrames * 1000.0 / (t - g_fpsLastMs));
    g_fpsFrames = 0;
    g_fpsLastMs = t;
  }

  GLboolean wasScissor = glIsEnabled(GL_SCISSOR_TEST);
  if (wasScissor) glDisable(GL_SCISSOR_TEST);

  ViewRect vr = computeDestViewport();
  g_lastViewRect = vr;
  int glY0 = g_screenH - (vr.y + vr.h);
  int glY1 = g_screenH - vr.y;

  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
  if (vr.x != 0 || vr.y != 0 || vr.w != g_screenW || vr.h != g_screenH) {
    glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
  }

  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_gameFbo);
  const bool whole = vr.w % g_gameW == 0 && vr.h % g_gameH == 0;
  const FilterMode fm = (whole || g_scaleMode == ScaleMode::IntegerPixel) ? FilterMode::Crisp : g_filterMode;
  if (fm == FilterMode::Sharp && ensureSharpFbo(vr)) {
    glBindFramebuffer(GL_READ_FRAMEBUFFER, g_gameFbo);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, g_sharpFbo);
    glBlitFramebuffer(0, 0, g_gameW, g_gameH, 0, 0, g_sharpW, g_sharpH, GL_COLOR_BUFFER_BIT, GL_NEAREST);
    glBindFramebuffer(GL_READ_FRAMEBUFFER, g_sharpFbo);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
    glBlitFramebuffer(0, 0, g_sharpW, g_sharpH, vr.x, glY0, vr.x + vr.w, glY1, GL_COLOR_BUFFER_BIT, GL_LINEAR);
  } else {
    glBlitFramebuffer(0, 0, g_gameW, g_gameH, vr.x, glY0, vr.x + vr.w, glY1, GL_COLOR_BUFFER_BIT,
                      fm == FilterMode::Crisp ? GL_NEAREST : GL_LINEAR);
  }

  if (g_hudMode != 0 && !g_quickMenuOpen) drawPerfHud(vr, t);
  if (isMouseMode(static_cast<int>(g_inputMode)) && !g_quickMenuOpen) drawMouseCursor(vr);

  if (!g_quickMenuOpen && g_minusHoldProgress > 0.0f) {
    int hw = 300, hh = 46;
    g_uiPixels.assign(static_cast<size_t>(hw * hh), 0);
    fillOverlayRect(g_uiPixels.data(), hw, hh, 0, 0, hw, hh, 0x000000B8u);
    g_font.draw(g_uiPixels.data(), hw, hh, "Hold (-) for Quick Menu", hw / 2, 6, 16, 0xF0F0F0FFu, 1);
    fillOverlayRect(g_uiPixels.data(), hw, hh, 14, 30, hw - 28, 8, 0x464646FFu);
    int fillW = static_cast<int>((hw - 28) * g_minusHoldProgress);
    if (fillW > 0) fillOverlayRect(g_uiPixels.data(), hw, hh, 14, 30, fillW, 8, 0xF0B5FFFFu);
    float px0 = static_cast<float>((SCREEN_W - hw) / 2);
    float py0 = static_cast<float>(SCREEN_H - hh - 28);
    float x0 = -1.0f + 2.0f * (px0 / SCREEN_W);
    float x1 = -1.0f + 2.0f * ((px0 + hw) / SCREEN_W);
    float y1 = 1.0f - 2.0f * (py0 / SCREEN_H);
    float y0 = 1.0f - 2.0f * ((py0 + hh) / SCREEN_H);
    drawOverlayBuffer(hw, hh, x0, y0, x1, y1);
  }

  if (g_quickMenuOpen) {
    g_uiPixels.assign(static_cast<size_t>(SCREEN_W * SCREEN_H), 0);
    fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, 0, 0, SCREEN_W, SCREEN_H, 0x070A12B8u);

    if (g_quickMenuPage == 1) {
      const int rows = controlsRowCount();
      const int mw = QUICK_MENU_W, mh = 74 + rows * CONTROLS_ROW_H + 50;
      const int mx = (SCREEN_W - mw) / 2, my = (SCREEN_H - mh) / 2;
      fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx - 2, my - 2, mw + 4, mh + 4, 0x5C7CFAFFu);
      fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx, my, mw, mh, 0x141A29FAu);
      g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, g_controlsView == 0 ? "Controls - Controller" : "Controls - Keyboard",
                  mx + 28, my + 20, 23, 0xFFFFFFFFu, 0);
      g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, "(-) always opens this menu", mx + mw - 28, my + 24, 15,
                  0x8FA6D8FFu, 2);
      fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx + 24, my + 58, mw - 48, 1, 0x2A3654FFu);
      for (int i = 0; i < rows; i++) {
        const int ry = my + 70 + i * CONTROLS_ROW_H;
        const bool sel = i == g_controlsSel;
        fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx + 24, ry, mw - 48, CONTROLS_ROW_H - 4,
                        sel ? 0x35539EFFu : 0x1C2438FFu);
        g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, controlsRowText(i).c_str(), mx + 42, ry + 7, 17,
                    sel ? 0xFFFFFFFFu : 0xD2DCF2FFu, 0);
      }
      g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H,
                  "L/R: Controller / Keyboard  \xE2\x80\xA2  Left/Right: Change  \xE2\x80\xA2  X: Default  \xE2\x80\xA2  B: Back",
                  mx + mw / 2, my + mh - 32, 14, 0x7D90B8FFu, 1);
      drawOverlayBuffer(SCREEN_W, SCREEN_H, -1.0f, -1.0f, 1.0f, 1.0f);
      eglSwapBuffers(g_eglDpy, g_eglSurf);
      g_gameFrameDirty = false;
      if (wasScissor) glEnable(GL_SCISSOR_TEST);
      glBindFramebuffer(GL_FRAMEBUFFER, g_wasmFbo ? g_wasmFbo : g_gameFbo);
      return;
    }

    int mw = QUICK_MENU_W, mh = QUICK_MENU_H;
    int mx = (SCREEN_W - mw) / 2, my = (SCREEN_H - mh) / 2;
    fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx - 2, my - 2, mw + 4, mh + 4, 0x5C7CFAFFu);
    fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx, my, mw, mh, 0x141A29FAu);

    // "<game> - Switch 2 (WOLF)", as in the other engines' Quick Menus (the folder name; at most 30 characters)
    std::string name = g_gameDir.substr(g_gameDir.rfind('/') + 1);
    {
      size_t chars = 0, cut = std::string::npos;
      for (size_t i = 0; i < name.size(); i++) {
        if ((static_cast<unsigned char>(name[i]) & 0xC0) != 0x80 && ++chars == 31) { cut = i; break; }
      }
      if (cut != std::string::npos) name = name.substr(0, cut) + "...";
    }
    const std::string title = name + " - Switch 2 (WOLF)";
    g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, title.c_str(), mx + 28, my + 20, 23, 0xFFFFFFFFu, 0);
    fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx + 24, my + 58, mw - 48, 1, 0x2A3654FFu);

    const char* scaleLabel = (g_scaleMode == ScaleMode::Fit)
        ? "Display Mode: Fit Aspect"
        : (g_scaleMode == ScaleMode::IntegerPixel ? "Display Mode: Integer Pixel" : "Display Mode: Stretch 16:9");
    const char* filtLabel = g_filterMode == FilterMode::Sharp ? "Scaling Filter: Sharp"
        : (g_filterMode == FilterMode::Smooth ? "Scaling Filter: Smooth (Bilinear)" : "Scaling Filter: Crisp (Nearest)");
    const char* inputLabel = g_inputMode == InputMode::Gamepad ? "Input: Gamepad"
        : g_inputMode == InputMode::Mouse ? "Input: Mouse (Right Stick)"
        : g_inputMode == InputMode::MouseLeft ? "Input: Mouse (Left Stick)"
        : g_inputMode == InputMode::MouseJoyCon ? "Input: Mouse (Joy-Con)" : "Input: Keyboard";
    const std::string hudLabelText = std::string("Performance HUD: ") + hudModeLabel();
    const char* hudLabel = hudLabelText.c_str();
    const std::string volume = g_volume ? std::to_string(g_volume) + "%" : std::string("Off");
    const std::string volumeText =
        "Volume: " + (g_quickMenuSel == QUICK_MENU_VOLUME ? "<  " + volume + "  >" : volume);

    // Same order as in the other engines (executeQuickMenuAction uses these indices)
    const char* items[QUICK_MENU_COUNT] = {
        "Resume Game",
        scaleLabel,
        filtLabel,
        volumeText.c_str(),
        inputLabel,
        "Controls...",
        hudLabel,
        "Soft Reset (Title Screen)",
        g_returnNro.empty() ? "Return to Game Select (N/A)" : "Return to Game Select",
        "Exit to hbmenu (kaiHEN)",
    };

    for (int i = 0; i < QUICK_MENU_COUNT; i++) {
      int ry = my + 74 + i * 48;
      bool sel = (i == g_quickMenuSel);
      fillOverlayRect(g_uiPixels.data(), SCREEN_W, SCREEN_H, mx + 24, ry, mw - 48, 40,
                      sel ? 0x35539EFFu : 0x1C2438FFu);
      g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, items[i], mx + 42, ry + 9, 18,
                  sel ? 0xFFFFFFFFu : 0xD2DCF2FFu, 0);
    }

    char foot[160];
    if (g_quickMenuSel == QUICK_MENU_VOLUME)
      snprintf(foot, sizeof(foot), "Left / Right: Volume  \xE2\x80\xA2  A: Mute  \xE2\x80\xA2  B / Minus: Resume");
    else
      snprintf(foot, sizeof(foot), "A: Confirm  \xE2\x80\xA2  B / Minus: Resume  \xE2\x80\xA2  %.0f FPS  \xE2\x80\xA2  Native %dx%d",
               g_fpsValue, g_gameW, g_gameH);
    g_font.draw(g_uiPixels.data(), SCREEN_W, SCREEN_H, foot, mx + mw / 2, my + mh - 32, 14, 0x7D90B8FFu, 1);

    drawOverlayBuffer(SCREEN_W, SCREEN_H, -1.0f, -1.0f, 1.0f, 1.0f);
  }

  eglSwapBuffers(g_eglDpy, g_eglSurf);
  g_gameFrameDirty = false;

  if (wasScissor) glEnable(GL_SCISSOR_TEST);
  glBindFramebuffer(GL_FRAMEBUFFER, g_wasmFbo ? g_wasmFbo : g_gameFbo);
}

// ============================================================================
// OpenAL Soft Device & Context State
// ============================================================================
ALCdevice* g_alDev = nullptr;
ALCcontext* g_alCtx = nullptr;

void initOpenAlHost() {
  g_alDev = alcOpenDevice(nullptr);
  if (g_alDev) {
    g_alCtx = alcCreateContext(g_alDev, nullptr);
    if (g_alCtx) alcMakeContextCurrent(g_alCtx);
    logMsg("[audio] OpenAL initialized (%s)", alcGetString(g_alDev, ALC_DEVICE_SPECIFIER));
  } else {
    logMsg("[audio] WARNING: alcOpenDevice returned null");
  }
}

void shutdownOpenAlHost() {
  if (g_alCtx) {
    alcMakeContextCurrent(nullptr);
    alcDestroyContext(g_alCtx);
    g_alCtx = nullptr;
  }
  if (g_alDev) {
    alcCloseDevice(g_alDev);
    g_alDev = nullptr;
  }
}

// ============================================================================
// Switch 2 Input -> Emscripten Keyboard / Mouse / Touch + Software Keyboard
// ============================================================================
PadState g_pads[8] {};
bool g_padsInited = false;

void initSwitchPads() {
  padConfigureInput(8, HidNpadStyleSet_NpadStandard | HidNpadStyleTag_NpadGc);
  padInitializeDefault(&g_pads[0]);
  for (int i = 1; i < 8; i++) {
    padInitialize(&g_pads[i], static_cast<HidNpadIdType>(HidNpadIdType_No1 + i));
  }
  hidInitializeTouchScreen();
  g_padsInited = true;
}

struct RegisteredCb { u32 fn = 0; u32 userData = 0; };
std::vector<RegisteredCb> g_keyDownCbs, g_keyUpCbs;
std::vector<RegisteredCb> g_mouseDownCbs, g_mouseMoveCbs, g_mouseUpCbs;
std::vector<RegisteredCb> g_touchStartCbs, g_touchMoveCbs, g_touchEndCbs;

u32 g_keyEventBuf = 0, g_mouseEventBuf = 0, g_touchEventBuf = 0;

void emitKeyEvent(bool down, int keyCode, const char* key, const char* code, bool shift, bool ctrl) {
  if (!g_wasmReady) return;
  auto& list = down ? g_keyDownCbs : g_keyUpCbs;
  if (list.empty()) return;
  if (!g_keyEventBuf) g_keyEventBuf = w2c_woditor_malloc(&g_inst, 160);
  if (!g_keyEventBuf) return;

  memset(wasmPtr(g_keyEventBuf), 0, 160);
  writeWasmF64(g_keyEventBuf + 0, nowMs());
  wasmMem()[g_keyEventBuf + 12] = ctrl ? 1 : 0;
  wasmMem()[g_keyEventBuf + 13] = shift ? 1 : 0;
  writeWasmI32(g_keyEventBuf + 24, keyCode);
  writeWasmI32(g_keyEventBuf + 28, keyCode);
  writeWasmCStr(key, g_keyEventBuf + 32, 32);
  writeWasmCStr(code, g_keyEventBuf + 64, 32);

  u32 evType = down ? 2u : 3u;
  for (const auto& cb : list) {
    if (cb.fn) w2c_woditor_dynCall_iiii(&g_inst, cb.fn, evType, g_keyEventBuf, cb.userData);
  }
}

// button: 0 left, 2 right (the one that changed); mouseOnly: no touch events (the mouse pointer of Mouse mode)
void emitPointerEvent(int type, int gx, int gy, bool buttonsDown, int button = 0, bool mouseOnly = false,
                      int buttonsMask = -1) {
  if (!g_wasmReady) return;
  std::vector<RegisteredCb>* mList = nullptr;
  u32 mType = 0;
  if (type == 0) { mList = &g_mouseDownCbs; mType = 5; }
  else if (type == 1) { mList = &g_mouseMoveCbs; mType = 8; }
  else { mList = &g_mouseUpCbs; mType = 6; }

  if (mList && !mList->empty()) {
    if (!g_mouseEventBuf) g_mouseEventBuf = w2c_woditor_malloc(&g_inst, 64);
    if (g_mouseEventBuf) {
      memset(wasmPtr(g_mouseEventBuf), 0, 64);
      writeWasmF64(g_mouseEventBuf + 0, nowMs());
      writeWasmI32(g_mouseEventBuf + 8, gx);
      writeWasmI32(g_mouseEventBuf + 12, gy);
      writeWasmI32(g_mouseEventBuf + 16, gx);
      writeWasmI32(g_mouseEventBuf + 20, gy);
      writeWasmU16(g_mouseEventBuf + 28, static_cast<uint16_t>(button));
      writeWasmU16(g_mouseEventBuf + 30, static_cast<uint16_t>(buttonsMask >= 0 ? buttonsMask : (buttonsDown ? 1 : 0)));
      writeWasmI32(g_mouseEventBuf + 40, gx);
      writeWasmI32(g_mouseEventBuf + 44, gy);
      for (const auto& cb : *mList) {
        if (cb.fn) w2c_woditor_dynCall_iiii(&g_inst, cb.fn, mType, g_mouseEventBuf, cb.userData);
      }
    }
  }

  if (mouseOnly) return;
  std::vector<RegisteredCb>* tList = nullptr;
  u32 tType = 0;
  if (type == 0) { tList = &g_touchStartCbs; tType = 22; }
  else if (type == 1) { tList = &g_touchMoveCbs; tType = 24; }
  else { tList = &g_touchEndCbs; tType = 23; }

  if (tList && !tList->empty()) {
    if (!g_touchEventBuf) g_touchEventBuf = w2c_woditor_malloc(&g_inst, 1552);
    if (g_touchEventBuf) {
      memset(wasmPtr(g_touchEventBuf), 0, 1552);
      writeWasmF64(g_touchEventBuf + 0, nowMs());
      writeWasmI32(g_touchEventBuf + 8, 1);
      u32 t0 = g_touchEventBuf + 16;
      writeWasmI32(t0 + 0, 0);
      writeWasmI32(t0 + 4, gx);
      writeWasmI32(t0 + 8, gy);
      writeWasmI32(t0 + 12, gx);
      writeWasmI32(t0 + 16, gy);
      writeWasmI32(t0 + 20, gx);
      writeWasmI32(t0 + 24, gy);
      wasmMem()[t0 + 28] = 1;
      wasmMem()[t0 + 29] = buttonsDown ? 1 : 0;
      writeWasmI32(t0 + 32, gx);
      writeWasmI32(t0 + 36, gy);
      for (const auto& cb : *tList) {
        if (cb.fn) w2c_woditor_dynCall_iiii(&g_inst, cb.fn, tType, g_touchEventBuf, cb.userData);
      }
    }
  }
}

struct KeyBindState {
  int keyCode;
  const char* key;
  const char* code;
  bool wasHeld;
};

KeyBindState g_keyBinds[] = {
    {38, "ArrowUp",    "ArrowUp",      false},
    {40, "ArrowDown",  "ArrowDown",    false},
    {37, "ArrowLeft",  "ArrowLeft",    false},
    {39, "ArrowRight", "ArrowRight",   false},
    {90, "z",          "KeyZ",         false},
    {88, "x",          "KeyX",         false},
    {67, "c",          "KeyC",         false},
    {16, "Shift",      "ShiftLeft",    false},
    {65, "a",          "KeyA",         false},
    {83, "s",          "KeyS",         false},
    {17, "Control",    "ControlLeft",  false},
    {13, "Enter",      "Enter",        false},
    {27, "Escape",     "Escape",       false},
};

bool g_prevTouchDown = false;
int g_lastGameTouchX = 0, g_lastGameTouchY = 0;

// ---- Mouse modes: stick pointer (game coordinates), buttons per stick (see InputMode) ----
float g_cursorX = -1.0f, g_cursorY = -1.0f;
bool g_cursorLeft = false, g_cursorRight = false;
bool g_cursorPrecise = false;  // the speed button: slow pointer for small targets
u64 g_cursorPrevHeld = 0;

int cursorButtonsMask() { return (g_cursorLeft ? 1 : 0) | (g_cursorRight ? 2 : 0); }

void releaseMouseButtons() {
  const int x = static_cast<int>(g_cursorX), y = static_cast<int>(g_cursorY);
  if (g_cursorLeft) { g_cursorLeft = false; emitPointerEvent(2, x, y, false, 0, true, cursorButtonsMask()); }
  if (g_cursorRight) { g_cursorRight = false; emitPointerEvent(2, x, y, false, 2, true, cursorButtonsMask()); }
}

void saveInputMode();

// ---- Joy-Con 2 mouse (libounce Nmouse): the merged pointer of either Joy-Con (sensor side down on a surface) or a
// USB mouse. Its range is the game size, so samples are game coordinates. Opened on first use. ----
struct {
  bool tried = false, open = false, haveHandle = false;
  HidNmouseHandle handle {};
  s32 w = 0, h = 0;
  u64 lastSample = 0;
  u64 nextTry = 0;
} g_nmouse;

// The newest sensor position (game coordinates), or false (no sensor / Joy-Con / sample yet).
bool readJoyConMouse(int gw, int gh, int& x, int& y, int& fresh) {
  if (!g_nmouse.tried) {
    g_nmouse.tried = true;
    const Result rc = hidInitializeNmouse(nullptr, 0, gw, gh, HidNmousePointerType_Default);
    g_nmouse.open = R_SUCCEEDED(rc);
    if (g_nmouse.open) {
      g_nmouse.w = gw;
      g_nmouse.h = gh;
      hidSetMergedNmouseSourceTypes(HidNmouseType_JoyLeft | HidNmouseType_JoyRight | HidNmouseType_StandardMouse);
      logMsg("[input] Joy-Con mouse: ready");
    } else {
      logMsg("[input] Joy-Con mouse: could not start (0x%x)", rc);
    }
  }
  if (!g_nmouse.open) return false;
  if ((gw != g_nmouse.w || gh != g_nmouse.h) && R_SUCCEEDED(hidSetNmousePointerRanges(gw, gh))) {
    g_nmouse.w = gw;
    g_nmouse.h = gh;
  }
  if (!g_nmouse.haveHandle) {
    // no Joy-Con mouse (Joy-Cons attached, or none): look again at most once a second, the lookup is slow
    const u64 now = armGetSystemTick();
    if (now < g_nmouse.nextTry) return false;
    g_nmouse.nextTry = now + armNsToTicks(1000000000ULL);
    Result rc = hidGetMergedNmouseHandle(&g_nmouse.handle);
    if (R_FAILED(rc)) {
      HidNmouseHandle first[1];
      s32 n = 0;
      if (R_SUCCEEDED(hidGetAllNmouseHandles(first, 1, &n)) && n > 0) {
        g_nmouse.handle = first[0];
        rc = 0;
      }
    }
    if (R_FAILED(rc)) return false;
    g_nmouse.haveHandle = true;
    hidEnableNmousePointer(g_nmouse.handle, true);
    hidSetNmousePointerPosition(g_nmouse.handle, gw / 2, gh / 2);
  }
  HidNmouseState st[16];
  size_t n = 0;
  const Result rc = hidGetNmouseStates(g_nmouse.handle, st, 16, &n);
  if (rc == HID_NMOUSE_RESULT_INVALID_HANDLE) g_nmouse.haveHandle = false;  // the Joy-Con went away
  if (R_FAILED(rc) || n == 0) return false;
  x = std::clamp(st[0].x, 0, gw - 1);
  y = std::clamp(st[0].y, 0, gh - 1);
  fresh = 0;
  for (size_t i = 0; i < n && st[i].sampling_number > g_nmouse.lastSample; i++) fresh++;  // newest first
  g_nmouse.lastSample = st[0].sampling_number;
  return true;
}

// The sensor pointer trails the hand by the Joy-Con's report interval plus the frames the picture takes to reach the
// screen (and, with the game's own cursor, the game's frame). Like PC cursors it goes a little ahead along its current
// motion (kPredictMs); when the hand stops, the speed falls to 0 and it settles on the real position. The first
// seconds of movement are measured once for the log (sensor samples / s against frames / s).
// The Joy-Con sends ~200 samples / s, so the lag left is the picture's way to the screen; more lead than this
// overshot when the hand stopped (33 and 20 ms did, tested on the Switch). The lead is at most kPredictMax of the
// game's width / height; slower than kPredictMinSpeed (game pixels / ms, aiming at a button) gets none.
constexpr float kPredictMs = 12.0f;
constexpr float kPredictMax = 0.025f;
constexpr float kPredictMinSpeed = 0.15f;
struct {
  float px = -1.0f, py = -1.0f, vx = 0.0f, vy = 0.0f;
  double t = 0.0;
} g_jcMotion;

void predictJoyCon(int rx, int ry, int fresh, int gw, int gh, float& outX, float& outY) {
  auto& m = g_jcMotion;
  const double now = armTicksToNs(armGetSystemTick()) / 1e6;
  if (m.px < 0.0f || now - m.t > 250.0) {
    m.vx = m.vy = 0.0f;
  } else if (fresh > 0) {
    const float dt = static_cast<float>(std::max(1.0, now - m.t));
    const float vx = (rx - m.px) / dt, vy = (ry - m.py) / dt;
    // slowing down (or turning) takes effect at once, speeding up is smoothed: no overshoot when the hand stops
    if (std::hypot(vx, vy) < std::hypot(m.vx, m.vy) || vx * m.vx + vy * m.vy < 0.0f) {
      m.vx = vx;
      m.vy = vy;
    } else {
      m.vx = 0.5f * m.vx + 0.5f * vx;
      m.vy = 0.5f * m.vy + 0.5f * vy;
    }
  } else {
    m.vx = m.vy = 0.0f;  // no new sample at ~200 / s: the hand is not moving
  }
  if (m.px < 0.0f || fresh > 0) {
    m.px = static_cast<float>(rx);
    m.py = static_cast<float>(ry);
    m.t = now;
  }
  const bool slow = std::hypot(m.vx, m.vy) < kPredictMinSpeed;
  auto lead = [slow](float v, int size) {
    return slow ? 0.0f : std::clamp(v * kPredictMs, -size * kPredictMax, size * kPredictMax);
  };
  outX = std::clamp(rx + lead(m.vx, gw), 0.0f, static_cast<float>(gw - 1));
  outY = std::clamp(ry + lead(m.vy, gh), 0.0f, static_cast<float>(gh - 1));
}

// leftStick: the left stick mode (L / ZR / ZL / L3) instead of the right one (R / ZL / ZR / R3);
// joycon: the Joy-Con mouse sensor moves the pointer (L / R click, ZL / ZR right-click, L3 / R3 hide)
void updateMouseCursor(const HidAnalogStickState& r, u64 held, bool leftStick, bool joycon = false) {
  if (g_gameW <= 0 || g_gameH <= 0) return;
  const u64 clickBtn = joycon ? (HidNpadButton_L | HidNpadButton_R) : leftStick ? HidNpadButton_L : HidNpadButton_R;
  const u64 rightBtn = joycon ? (HidNpadButton_ZL | HidNpadButton_ZR) : leftStick ? HidNpadButton_ZR : HidNpadButton_ZL;
  const u64 speedBtn = joycon ? u64{0} : static_cast<u64>(leftStick ? HidNpadButton_ZL : HidNpadButton_ZR);
  const u64 hideBtn = joycon ? (HidNpadButton_StickL | HidNpadButton_StickR)
                             : leftStick ? HidNpadButton_StickL : HidNpadButton_StickR;
  const u64 pressed = held & ~g_cursorPrevHeld;
  g_cursorPrevHeld = held;
  if (pressed & speedBtn) {
    g_cursorPrecise = !g_cursorPrecise;
    logMsg("[input] pointer speed: %s", g_cursorPrecise ? "precise" : "normal");
  }
  if (pressed & hideBtn) {
    g_cursorHidden = !g_cursorHidden;
    g_gameFrameDirty = true;
    saveInputMode();
    logMsg("[input] pointer %s", g_cursorHidden ? "hidden" : "shown");
  }
  if (g_cursorX < 0.0f) { g_cursorX = g_gameW * 0.5f; g_cursorY = g_gameH * 0.5f; }
  const float fx = r.x / 32767.0f, fy = -r.y / 32767.0f;
  const float mag = joycon ? 0.0f : std::sqrt(fx * fx + fy * fy);
  const float dz = 0.15f;
  bool moved = false;
  int jx = 0, jy = 0, fresh = 0;
  if (joycon && readJoyConMouse(g_gameW, g_gameH, jx, jy, fresh)) {
    float px = 0.0f, py = 0.0f;
    predictJoyCon(jx, jy, fresh, g_gameW, g_gameH, px, py);
    moved = static_cast<int>(px) != static_cast<int>(g_cursorX) || static_cast<int>(py) != static_cast<int>(g_cursorY);
    g_cursorX = px;
    g_cursorY = py;
  } else if (mag > dz) {
    // slow near the centre for aiming, fast at full tilt (about 0.7 s across the screen)
    const float t = std::min(1.0f, (mag - dz) / (1.0f - dz));
    const float speed = (0.12f + 0.88f * t * t) * std::max(g_gameW, g_gameH) / 42.0f * (g_cursorPrecise ? 0.3f : 1.0f);
    const float nx = std::clamp(g_cursorX + fx / mag * speed, 0.0f, static_cast<float>(g_gameW - 1));
    const float ny = std::clamp(g_cursorY + fy / mag * speed, 0.0f, static_cast<float>(g_gameH - 1));
    moved = static_cast<int>(nx) != static_cast<int>(g_cursorX) || static_cast<int>(ny) != static_cast<int>(g_cursorY);
    g_cursorX = nx;
    g_cursorY = ny;
  }
  const int x = static_cast<int>(g_cursorX), y = static_cast<int>(g_cursorY);
  if (moved) {
    emitPointerEvent(1, x, y, g_cursorLeft || g_cursorRight, 0, true, cursorButtonsMask());
    g_gameFrameDirty = true;
  }
  const bool left = (held & clickBtn) != 0, right = (held & rightBtn) != 0;
  if (left != g_cursorLeft) {
    g_cursorLeft = left;
    emitPointerEvent(left ? 0 : 2, x, y, left, 0, true, cursorButtonsMask());
  }
  if (right != g_cursorRight) {
    g_cursorRight = right;
    emitPointerEvent(right ? 0 : 2, x, y, right, 2, true, cursorButtonsMask());
  }
}

// An arrow pointer at the cursor, drawn over the game picture (screen pixels, 1280x720 space).
void drawMouseCursor(const ViewRect& vr) {
  constexpr int CW = 14, CH = 21;
  static std::vector<uint32_t> px;
  if (px.empty()) {
    px.assign(CW * CH, 0);
    // inside: the arrow (tip at 0,0); edge: a dark outline around it
    auto inside = [](int x, int y) {
      if (y < 0 || x < 0) return false;
      if (y <= 15 && x <= y * 10 / 15 && !(y >= 12 && x > 15 - y + 6)) return true; // head
      return y >= 11 && y <= 19 && x >= 4 + (y - 11) / 2 && x <= 6 + (y - 11) / 2;   // tail
    };
    for (int y = 0; y < CH; y++) {
      for (int x = 0; x < CW; x++) {
        if (inside(x, y)) { px[y * CW + x] = 0xFFFFFFFFu; continue; }
        bool edge = false;
        for (int dy = -1; dy <= 1 && !edge; dy++)
          for (int dx = -1; dx <= 1 && !edge; dx++) edge = inside(x + dx, y + dy);
        if (edge) px[y * CW + x] = 0xFF000000u;
      }
    }
  }
  static GLuint cursorTex = 0;
  if (!cursorTex) {
    glGenTextures(1, &cursorTex);
    GLint prevTex = 0;
    glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex);
    glBindTexture(GL_TEXTURE_2D, cursorTex);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, CW, CH, 0, GL_RGBA, GL_UNSIGNED_BYTE, px.data());
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex));
  }
  if (g_cursorHidden || g_cursorX < 0.0f || g_gameW <= 0 || g_gameH <= 0) return;
  const float sx = (vr.x + g_cursorX * vr.w / g_gameW) * SCREEN_W / static_cast<float>(g_screenW);
  const float sy = (vr.y + g_cursorY * vr.h / g_gameH) * SCREEN_H / static_cast<float>(g_screenH);
  const float x0 = -1.0f + 2.0f * (sx / SCREEN_W), x1 = -1.0f + 2.0f * ((sx + CW) / SCREEN_W);
  const float y1 = 1.0f - 2.0f * (sy / SCREEN_H), y0 = 1.0f - 2.0f * ((sy + CH) / SCREEN_H);
  drawOverlayBuffer(CW, CH, x0, y0, x1, y1, nullptr, cursorTex);
}
int g_pendingF12ReleaseFrames = 0;

void updateCustomKeys(u64 held, bool minusPulse);

void releaseAllHeldKeys() {
  updateCustomKeys(0, false);
  for (auto& kb : g_keyBinds) {
    if (kb.wasHeld) {
      kb.wasHeld = false;
      emitKeyEvent(false, kb.keyCode, kb.key, kb.code, false, false);
    }
  }
}

// Earlier versions kept the input mode in <launcher>/config/wolf/<project>-<hash>.ini; it now lives in the game's
// sw2rpgmgl.json ("input": "gamepad", like the launcher's game settings), the old file is moved over once.
std::string legacyInputConfigPath() {
  uint32_t h = 2166136261u;
  for (unsigned char c : g_gameDir) h = (h ^ c) * 16777619u;
  char buf[16];
  snprintf(buf, sizeof(buf), "-%08x.ini", static_cast<unsigned>(h));
  return g_launcherDir + "/config/wolf/" + g_projectId + buf;
}

bool readGameSettings(const std::string& gameDir, sw2json::JVal& root, std::string& source);
bool writeGameSettings(sw2json::JVal& root, const std::string& source, const char* tag);
void saveInputMode();

const char* inputModeName(InputMode m) {
  return m == InputMode::Gamepad ? "gamepad" : m == InputMode::Mouse ? "mouse"
      : m == InputMode::MouseLeft ? "mouse-left" : m == InputMode::MouseJoyCon ? "mouse-joycon" : "keyboard";
}

void loadInputMode() {
  sw2json::JVal root;
  std::string source;
  const sw2json::JVal* v = readGameSettings(g_gameDir, root, source) ? sw2json::jsonGet(root, "input") : nullptr;
  if (v && v->type == sw2json::JVal::Str) {
    if (v->s == "gamepad") g_inputMode = InputMode::Gamepad;
    else if (v->s == "mouse") g_inputMode = InputMode::Mouse;
    else if (v->s == "mouse-left") g_inputMode = InputMode::MouseLeft;
    else if (v->s == "mouse-joycon") g_inputMode = InputMode::MouseJoyCon;
  } else {
    const std::string legacy = legacyInputConfigPath();
    FILE* f = fopen(legacy.c_str(), "rb");
    if (f) {
      char buf[64] {};
      size_t n = fread(buf, 1, sizeof(buf) - 1, f);
      buf[n] = 0;
      fclose(f);
      if (strstr(buf, "input=gamepad")) g_inputMode = InputMode::Gamepad;
      if (g_inputMode == InputMode::Gamepad) saveInputMode();
      remove(legacy.c_str());
      rmdir((g_launcherDir + "/config/wolf").c_str()); // only when empty
      rmdir((g_launcherDir + "/config").c_str());
    }
  }
  const sw2json::JVal* pv = sw2json::jsonGet(root, "pointer");
  g_cursorHidden = pv && pv->type == sw2json::JVal::Str && pv->s == "hidden";
  g_gamepadExposed = g_inputMode == InputMode::Gamepad;
  logMsg("[input] mode: %s%s", inputModeName(g_inputMode),
         isMouseMode(static_cast<int>(g_inputMode)) && g_cursorHidden ? " (pointer hidden)" : "");
}

// "input": "gamepad" / "mouse" in the game's sw2rpgmgl.json; keyboard is the default and is not written.
void saveInputMode() {
  sw2json::JVal root;
  std::string source;
  if (!readGameSettings(g_gameDir, root, source)) {
    logMsg("[input] %s is not valid JSON; not saved", source.c_str());
    return;
  }
  if (g_inputMode != InputMode::Keyboard) {
    sw2json::JVal v;
    v.type = sw2json::JVal::Str;
    v.s = inputModeName(g_inputMode);
    sw2json::jsonSet(root, "input", std::move(v));
  } else {
    sw2json::jsonRemove(root, "input");
  }
  if (g_cursorHidden) {
    sw2json::JVal v;
    v.type = sw2json::JVal::Str;
    v.s = "hidden";
    sw2json::jsonSet(root, "pointer", std::move(v));
  } else {
    sw2json::jsonRemove(root, "pointer");
  }
  writeGameSettings(root, source, "[input]");
}

// Shows drawCrashScreen until a button is pressed, then goes back to the game list.
void showCrashScreen() {
  logMsg("[error] shown on screen: %s", g_crashReason.c_str());
  g_returnToLauncher = !g_returnNro.empty();
  if (g_eglDpy == EGL_NO_DISPLAY || !g_padsInited) return;
  const double since = nowMs();
  bool touchBefore = true;
  while (appletMainLoop()) {
    drawCrashScreen();  // waits for the next frame
    u64 down = 0;
    for (auto& pad : g_pads) {
      padUpdate(&pad);
      down |= padGetButtonsDown(&pad);
    }
    HidTouchScreenState ts {};
    const bool touch = hidGetTouchScreenStates(&ts, 1) > 0 && ts.count > 0;
    const bool tapped = touch && !touchBefore;
    touchBefore = touch;
    // buttons hammered in the game must not close it before it was seen
    if (nowMs() - since > 700.0 &&
        (tapped || (down & (HidNpadButton_A | HidNpadButton_B | HidNpadButton_Plus)))) break;
  }
}

// ---- Volume of all sound (Quick Menu), "volume" in the game's sw2rpgmgl.json: 0-100, 100 is not written ----
int g_volume = 100;
int g_volumeBeforeMute = 100;
bool g_volumeChanged = false;

void applyVolume() {
  // squared: loudness is heard that way, so 50 sounds about half as loud
  if (g_alCtx) alListenerf(AL_GAIN, (g_volume / 100.0f) * (g_volume / 100.0f));
}

void loadVolume() {
  sw2json::JVal root;
  std::string source;
  const sw2json::JVal* v = readGameSettings(g_gameDir, root, source) ? sw2json::jsonGet(root, "volume") : nullptr;
  if (v && v->type == sw2json::JVal::Num) g_volume = std::clamp(atoi(v->s.c_str()), 0, 100);
  if (g_volume != 100) logMsg("[audio] volume: %d%%", g_volume);
  applyVolume();
}

void changeVolume(int dir) {
  g_volume = std::clamp((dir > 0 ? g_volume / 10 + 1 : (g_volume + 9) / 10 - 1) * 10, 0, 100);
  g_volumeChanged = true;
  applyVolume();
}

void toggleMute() {
  if (g_volume > 0) g_volumeBeforeMute = g_volume;
  g_volume = g_volume > 0 ? 0 : g_volumeBeforeMute;
  g_volumeChanged = true;
  applyVolume();
}

// Written when the row is left, not on every step.
void saveVolume() {
  if (!g_volumeChanged) return;
  g_volumeChanged = false;
  sw2json::JVal root;
  std::string source;
  if (!readGameSettings(g_gameDir, root, source)) {
    logMsg("[audio] %s is not valid JSON; volume not saved", source.c_str());
    return;
  }
  if (g_volume != 100) {
    sw2json::JVal v;
    v.type = sw2json::JVal::Num;
    v.s = std::to_string(g_volume);
    sw2json::jsonSet(root, "volume", std::move(v));
  } else {
    sw2json::jsonRemove(root, "volume");
  }
  writeGameSettings(root, source, "[audio]");
  logMsg("[audio] volume -> %d%%", g_volume);
}

void toggleInputMode() {
  releaseAllHeldKeys();
  g_gamepad = {};
  g_minusTapFrames = 0;
  releaseMouseButtons();
  // Keyboard -> Gamepad -> Mouse (right stick) -> Mouse (left stick) -> Mouse (Joy-Con) -> Keyboard
  g_inputMode = g_inputMode == InputMode::Keyboard ? InputMode::Gamepad
      : g_inputMode == InputMode::Gamepad ? InputMode::Mouse
      : g_inputMode == InputMode::Mouse ? InputMode::MouseLeft
      : g_inputMode == InputMode::MouseLeft ? InputMode::MouseJoyCon : InputMode::Keyboard;
  if (g_inputMode == InputMode::Gamepad) g_gamepadExposed = true;
  const char* name = inputModeName(g_inputMode);
  saveInputMode();
  logMsg("[input] switched to %s", name);
}

void executeQuickMenuAction(int idx) {
  if (idx != QUICK_MENU_VOLUME) saveVolume();
  switch (idx) {
    case 0: g_quickMenuOpen = false; break;
    case 1: g_scaleMode = static_cast<ScaleMode>((static_cast<int>(g_scaleMode) + 1) % 3); break;
    case 2: g_filterMode = static_cast<FilterMode>((static_cast<int>(g_filterMode) + 1) % 3); break;
    case QUICK_MENU_VOLUME: toggleMute(); break;
    case 4: toggleInputMode(); break;
    case 5:
      g_quickMenuPage = 1;
      g_controlsSel = 0;
      break;
    case 6:
      g_hudMode = (g_hudMode + 1) % 3;
      g_showPerfHud = g_hudMode != 0;
      g_hudKey.clear();
      break;
    case 7:
      g_quickMenuOpen = false;
      emitKeyEvent(true, 123, "F12", "F12", false, false);
      g_pendingF12ReleaseFrames = 3;
      g_expectReset = true;
      break;
    case 8:
      if (!g_returnNro.empty()) {
        g_returnToLauncher = true;
        g_shouldExit = true;
        g_quickMenuOpen = false;
      }
      break;
    case 9:
      g_returnToLauncher = false;
      g_shouldExit = true;
      g_quickMenuOpen = false;
      break;
  }
}

// ---- Per-game controls (launcher game settings / Quick Menu), saved in the game's sw2rpgmgl.json ----
// "buttons": {"A": "B", "ZL": "None", "Minus": "X"}: each listed button does what the named one does ("None":
//   nothing); "Minus" is the short tap of Minus (holding Minus always opens the Quick Menu).
// "keys": {"L": "Q", "Minus": "F5"}: the button presses that keyboard key instead (in both input modes).
struct ButtonMapEntry {
  const char* name;
  u64 bit;
};
const ButtonMapEntry kButtonMapEntries[] = {
    {"A", HidNpadButton_A},      {"B", HidNpadButton_B},          {"X", HidNpadButton_X},
    {"Y", HidNpadButton_Y},      {"L", HidNpadButton_L},          {"R", HidNpadButton_R},
    {"ZL", HidNpadButton_ZL},    {"ZR", HidNpadButton_ZR},        {"Plus", HidNpadButton_Plus},
    {"LStick", HidNpadButton_StickL}, {"RStick", HidNpadButton_StickR},
};
constexpr int kButtonMapCount = sizeof(kButtonMapEntries) / sizeof(kButtonMapEntries[0]);
constexpr int kMinusSrc = kButtonMapCount;  // the short tap of Minus, after the buttons
constexpr int kSourceCount = kButtonMapCount + 1;
int g_buttonMap[kButtonMapCount];  // index of the button it acts as, -1 = nothing
int g_minusMap = -2;               // the Minus tap: -2 the game's own Minus, -1 nothing, else a button
std::string g_buttonKey[kSourceCount];  // keyboard key a source presses instead ("" = none)
int g_minusPulseFrames = 0;
std::map<std::string, bool> g_customKeyDown;

int buttonMapIndex(const std::string& n) {
  for (int i = 0; i < kButtonMapCount; i++) if (n == kButtonMapEntries[i].name) return i;
  return -2;
}
int sourceIndex(const std::string& n) { return n == "Minus" ? kMinusSrc : buttonMapIndex(n); }
const char* sourceName(int i) { return i == kMinusSrc ? "Minus" : kButtonMapEntries[i].name; }

const char* const kButtonMapLabels[] = {"A", "B", "X", "Y", "L", "R", "ZL", "ZR", "+", "L3", "R3", "- (tap)"};

// Keyboard keys a button can press (the same list in all engines and in the launcher)
const std::vector<std::string>& keyNames() {
  static std::vector<std::string> names;
  if (names.empty()) {
    for (const char* n : {"Enter", "Escape", "Space", "Shift", "Ctrl", "Alt", "Tab", "Backspace", "Up", "Down", "Left",
                          "Right", "PageUp", "PageDown", "Home", "End", "Insert", "Delete"}) {
      names.push_back(n);
    }
    for (char c = 'A'; c <= 'Z'; c++) names.push_back(std::string(1, c));
    for (char c = '0'; c <= '9'; c++) names.push_back(std::string(1, c));
    for (int f = 1; f <= 12; f++) names.push_back("F" + std::to_string(f));
  }
  return names;
}

// keyCode, key and code of a key name, as a browser reports them
bool keyInfo(const std::string& n, int& keyCode, std::string& key, std::string& code) {
  static const struct { const char* name; int keyCode; const char* key; const char* code; } kSpecial[] = {
      {"Enter", 13, "Enter", "Enter"},     {"Escape", 27, "Escape", "Escape"}, {"Space", 32, " ", "Space"},
      {"Shift", 16, "Shift", "ShiftLeft"}, {"Ctrl", 17, "Control", "ControlLeft"}, {"Alt", 18, "Alt", "AltLeft"},
      {"Tab", 9, "Tab", "Tab"},            {"Backspace", 8, "Backspace", "Backspace"},
      {"Up", 38, "ArrowUp", "ArrowUp"},    {"Down", 40, "ArrowDown", "ArrowDown"},
      {"Left", 37, "ArrowLeft", "ArrowLeft"}, {"Right", 39, "ArrowRight", "ArrowRight"},
      {"PageUp", 33, "PageUp", "PageUp"},  {"PageDown", 34, "PageDown", "PageDown"}, {"Home", 36, "Home", "Home"},
      {"End", 35, "End", "End"},           {"Insert", 45, "Insert", "Insert"}, {"Delete", 46, "Delete", "Delete"},
  };
  for (const auto& e : kSpecial) {
    if (n == e.name) { keyCode = e.keyCode; key = e.key; code = e.code; return true; }
  }
  if (n.size() == 1 && n[0] >= 'A' && n[0] <= 'Z') {
    keyCode = n[0]; key = std::string(1, static_cast<char>(n[0] - 'A' + 'a')); code = "Key" + n; return true;
  }
  if (n.size() == 1 && n[0] >= '0' && n[0] <= '9') { keyCode = n[0]; key = n; code = "Digit" + n; return true; }
  if (n.size() >= 2 && n[0] == 'F') {
    const int f = atoi(n.c_str() + 1);
    if (f >= 1 && f <= 12 && n == "F" + std::to_string(f)) { keyCode = 111 + f; key = n; code = n; return true; }
  }
  return false;
}

std::string describeControls() {
  std::string desc;
  auto add = [&](const std::string& part) { desc += (desc.empty() ? "" : ", ") + part; };
  for (int k = 0; k < kButtonMapCount; k++) {
    if (g_buttonMap[k] != k) {
      add(std::string(kButtonMapEntries[k].name) + "->" +
          (g_buttonMap[k] < 0 ? "None" : kButtonMapEntries[g_buttonMap[k]].name));
    }
  }
  if (g_minusMap != -2) add(std::string("Minus->") + (g_minusMap < 0 ? "None" : kButtonMapEntries[g_minusMap].name));
  for (int k = 0; k < kSourceCount; k++) {
    if (!g_buttonKey[k].empty()) add(std::string(sourceName(k)) + "->key " + g_buttonKey[k]);
  }
  return desc;
}

// Reads the game's settings file; false when it is there but is not a JSON object (it is then never written).
bool readGameSettings(const std::string& gameDir, sw2json::JVal& root, std::string& source) {
  root = sw2json::JVal{};
  root.type = sw2json::JVal::Obj;
  source.clear();
  for (const char* name : {"/sw2rpgmgl.json", "/mv-loader.json"}) {
    FILE* fp = fopen((gameDir + name).c_str(), "rb");
    if (!fp) continue;
    std::string text;
    char buf[4096];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), fp)) > 0 && text.size() < 256 * 1024) text.append(buf, n);
    fclose(fp);
    source = gameDir + name;
    sw2json::JVal v;
    if (!sw2json::parseJson(text, v) || v.type != sw2json::JVal::Obj) return false;
    root = std::move(v);
    return true;
  }
  return true;
}

void loadButtonMap(const std::string& gameDir) {
  for (int i = 0; i < kButtonMapCount; i++) g_buttonMap[i] = i;
  g_minusMap = -2;
  for (auto& k : g_buttonKey) k.clear();
  sw2json::JVal root;
  std::string source;
  if (!readGameSettings(gameDir, root, source)) {
    logMsg("[buttons] %s is not valid JSON; buttons not changed", source.c_str());
    return;
  }
  const sw2json::JVal* b = sw2json::jsonGet(root, "buttons");
  if (b && b->type == sw2json::JVal::Obj) {
    for (const auto& [key, val] : b->obj) {
      if (val.type != sw2json::JVal::Str) continue;
      const int p = sourceIndex(key);
      const int l = val.s == "None" ? -1 : buttonMapIndex(val.s);
      if (p < 0 || l == -2) continue;
      if (p == kMinusSrc) g_minusMap = l;
      else g_buttonMap[p] = l;
    }
  }
  const sw2json::JVal* keys = sw2json::jsonGet(root, "keys");
  if (keys && keys->type == sw2json::JVal::Obj) {
    for (const auto& [key, val] : keys->obj) {
      int kc = 0;
      std::string k, c;
      const int p = sourceIndex(key);
      if (p < 0 || val.type != sw2json::JVal::Str || !keyInfo(val.s, kc, k, c)) continue;
      g_buttonKey[p] = val.s;
    }
  }
  const std::string desc = describeControls();
  if (!desc.empty()) logMsg("[buttons] per-game controls: %s", desc.c_str());
}

// Writes the current controls into the game's sw2rpgmgl.json, keeping the rest of it.
void saveButtonMap() {
  sw2json::JVal root;
  std::string source;
  if (!readGameSettings(g_gameDir, root, source)) {
    logMsg("[buttons] %s is not valid JSON; not saved", source.c_str());
    return;
  }
  auto str = [](const std::string& v) {
    sw2json::JVal j;
    j.type = sw2json::JVal::Str;
    j.s = v;
    return j;
  };
  sw2json::JVal buttons, keys;
  buttons.type = keys.type = sw2json::JVal::Obj;
  for (int k = 0; k < kButtonMapCount; k++) {
    if (g_buttonMap[k] == k) continue;
    sw2json::jsonSet(buttons, kButtonMapEntries[k].name,
                     str(g_buttonMap[k] < 0 ? "None" : kButtonMapEntries[g_buttonMap[k]].name));
  }
  if (g_minusMap != -2) sw2json::jsonSet(buttons, "Minus", str(g_minusMap < 0 ? "None" : kButtonMapEntries[g_minusMap].name));
  for (int k = 0; k < kSourceCount; k++) {
    if (!g_buttonKey[k].empty()) sw2json::jsonSet(keys, sourceName(k), str(g_buttonKey[k]));
  }
  if (buttons.obj.empty()) sw2json::jsonRemove(root, "buttons");
  else sw2json::jsonSet(root, "buttons", std::move(buttons));
  if (keys.obj.empty()) sw2json::jsonRemove(root, "keys");
  else sw2json::jsonSet(root, "keys", std::move(keys));
  if (!writeGameSettings(root, source, "[buttons]")) return;
  logMsg("[buttons] saved: %s", describeControls().empty() ? "default" : describeControls().c_str());
}

// Writes the game's sw2rpgmgl.json (removed when empty; an old mv-loader.json it was read from goes away).
bool writeGameSettings(sw2json::JVal& root, const std::string& source, const char* tag) {
  const std::string path = g_gameDir + "/sw2rpgmgl.json";
  const std::string oldPath = g_gameDir + "/mv-loader.json";
  if (root.obj.empty()) {
    remove(path.c_str());
  } else {
    std::string out;
    sw2json::jsonWrite(out, root, 0);
    out += '\n';
    const std::string tmp = path + ".tmp";
    FILE* fp = fopen(tmp.c_str(), "wb");
    if (!fp) { logMsg("%s could not write %s", tag, path.c_str()); return false; }
    bool ok = fwrite(out.data(), 1, out.size(), fp) == out.size();
    ok = fclose(fp) == 0 && ok;
    if (!ok) { remove(tmp.c_str()); logMsg("%s could not write %s", tag, path.c_str()); return false; }
    remove(path.c_str());
    rename(tmp.c_str(), path.c_str());
  }
  if (source == oldPath) remove(oldPath.c_str());
  return true;
}

// Controls page: two views (L / R or the first row): 0 = Buttons, 1 = Keyboard.
// Rows: the view, one per source (11 buttons and the Minus tap), Reset, Back.
int controlsRowCount() { return 1 + kSourceCount + 2; }

std::string controlsRowText(int row) {
  const bool sel = row == g_controlsSel;
  auto arrows = [sel](const std::string& v) { return sel ? "<  " + v + "  >" : v; };
  if (row == 0) return "View:   " + arrows(g_controlsView == 0 ? "Controller" : "Keyboard");
  if (row == kSourceCount + 1) return g_controlsView == 0 ? "Reset All to Default" : "Reset Keys to Default";
  if (row == kSourceCount + 2) return "Back";
  const int src = row - 1;
  std::string v;
  if (g_controlsView == 1) {
    v = g_buttonKey[src].empty() ? "Default (button)" : g_buttonKey[src];
  } else if (!g_buttonKey[src].empty()) {
    v = "Key " + g_buttonKey[src];
  } else if (src == kMinusSrc) {
    v = g_minusMap == -2 ? "Default (game)" : (g_minusMap < 0 ? "Nothing" : kButtonMapLabels[g_minusMap]);
  } else {
    const int t = g_buttonMap[src];
    v = t == src ? "Default" : (t < 0 ? "Nothing" : kButtonMapLabels[t]);
  }
  return std::string(kButtonMapLabels[src]) + ":   " + arrows(v);
}

void changeControl(int dir) {
  const int src = g_controlsSel - 1;
  if (src < 0 || src >= kSourceCount) return;
  if (g_controlsView == 0) {
    g_buttonKey[src].clear();  // choosing a button takes the key away
    if (src == kMinusSrc) {
      // the game's own Minus (0), the buttons (1..n), nothing (n + 1)
      int pos = g_minusMap == -2 ? 0 : (g_minusMap < 0 ? kButtonMapCount + 1 : g_minusMap + 1);
      pos = (pos + dir + kButtonMapCount + 2) % (kButtonMapCount + 2);
      g_minusMap = pos == 0 ? -2 : (pos == kButtonMapCount + 1 ? -1 : pos - 1);
    } else {
      // the button itself, the others, then "Nothing" (-1, stored at index kButtonMapCount)
      int idx = g_buttonMap[src] < 0 ? kButtonMapCount : g_buttonMap[src];
      idx = (idx + dir + kButtonMapCount + 1) % (kButtonMapCount + 1);
      g_buttonMap[src] = idx == kButtonMapCount ? -1 : idx;
    }
  } else {
    const auto& names = keyNames();
    const int n = static_cast<int>(names.size());
    int pos = 0;  // 0 = no key
    for (int i = 0; i < n; i++) if (names[i] == g_buttonKey[src]) pos = i + 1;
    pos = (pos + dir + n + 1) % (n + 1);
    g_buttonKey[src] = pos == 0 ? "" : names[pos - 1];
  }
  saveButtonMap();
}

// Controls page input (real buttons); B or "Back" returns to the main page.
void controlsPageInput(u64 down, bool tapped, int tx, int ty) {
  const int rows = controlsRowCount();
  const int mh = 74 + rows * CONTROLS_ROW_H + 50;
  const int mx = (SCREEN_W - QUICK_MENU_W) / 2, my = (SCREEN_H - mh) / 2;
  bool activate = false;
  if (tapped) {
    for (int i = 0; i < rows; i++) {
      const int ry = my + 70 + i * CONTROLS_ROW_H;
      if (tx >= mx + 24 && tx <= mx + QUICK_MENU_W - 24 && ty >= ry && ty < ry + CONTROLS_ROW_H) {
        g_controlsSel = i;
        activate = true;
      }
    }
  }
  if (down & HidNpadButton_B) { g_quickMenuPage = 0; return; }
  if (down & (HidNpadButton_L | HidNpadButton_R)) { g_controlsView ^= 1; return; }
  if (down & (HidNpadButton_Up | HidNpadButton_StickLUp)) g_controlsSel = (g_controlsSel + rows - 1) % rows;
  if (down & (HidNpadButton_Down | HidNpadButton_StickLDown)) g_controlsSel = (g_controlsSel + 1) % rows;
  const bool left = (down & (HidNpadButton_Left | HidNpadButton_StickLLeft)) != 0;
  const bool right = (down & (HidNpadButton_Right | HidNpadButton_StickLRight)) != 0;
  const bool a = (down & HidNpadButton_A) != 0 || activate;
  if (g_controlsSel == 0) {
    if (left || right || a) g_controlsView ^= 1;
    return;
  }
  if (left) changeControl(-1);
  if (right) changeControl(1);
  const int src = g_controlsSel - 1;
  if ((down & HidNpadButton_X) && src < kSourceCount) {
    // Controller view: back to plain default (no other button, no key); Keyboard view: no key
    g_buttonKey[src].clear();
    if (g_controlsView == 0) {
      if (src == kMinusSrc) g_minusMap = -2;
      else g_buttonMap[src] = src;
    }
    saveButtonMap();
  }
  if (a) {
    if (src == kSourceCount) {
      for (auto& k : g_buttonKey) k.clear();
      if (g_controlsView == 0) {
        for (int k = 0; k < kButtonMapCount; k++) g_buttonMap[k] = k;
        g_minusMap = -2;
      }
      saveButtonMap();
    } else if (src == kSourceCount + 1) {
      g_quickMenuPage = 0;
    } else {
      changeControl(1);
    }
  }
}

u64 applyButtonMap(u64 bits) {
  u64 out = bits;
  for (int i = 0; i < kButtonMapCount; i++) out &= ~kButtonMapEntries[i].bit;
  for (int p = 0; p < kButtonMapCount; p++) {
    if ((bits & kButtonMapEntries[p].bit) && g_buttonMap[p] >= 0) out |= kButtonMapEntries[g_buttonMap[p]].bit;
  }
  return out;
}

// Presses / releases the keyboard keys of the buttons that have one (`held`: the real buttons).
void updateCustomKeys(u64 held, bool minusPulse) {
  bool anyBound = !g_buttonKey[kMinusSrc].empty() || !g_customKeyDown.empty();
  if (!anyBound) {
    for (int k = 0; k < kButtonMapCount; k++) {
      if (!g_buttonKey[k].empty()) { anyBound = true; break; }
    }
    if (!anyBound) return;
  }
  std::map<std::string, bool> want;
  for (int k = 0; k < kButtonMapCount; k++) {
    if (!g_buttonKey[k].empty()) want[g_buttonKey[k]] = want[g_buttonKey[k]] || (held & kButtonMapEntries[k].bit);
  }
  if (!g_buttonKey[kMinusSrc].empty()) want[g_buttonKey[kMinusSrc]] = want[g_buttonKey[kMinusSrc]] || minusPulse;
  for (auto& [name, was] : g_customKeyDown) {
    if (!want.count(name)) want[name] = false;
  }
  for (const auto& [name, now] : want) {
    bool& was = g_customKeyDown[name];
    if (was == now) continue;
    was = now;
    int kc = 0;
    std::string key, code;
    if (keyInfo(name, kc, key, code)) emitKeyEvent(now, kc, key.c_str(), code.c_str(), false, false);
  }
}

void pollSwitchInput() {
  if (!g_padsInited) return;
  if (!g_quickMenuOpen) saveVolume();  // closed with Minus
  u64 kDown = 0, kHeld = 0;
  HidAnalogStickState stickL {0, 0}, stickR {0, 0};
  for (int i = 0; i < 8; i++) {
    padUpdate(&g_pads[i]);
    kDown |= padGetButtonsDown(&g_pads[i]);
    kHeld |= padGetButtons(&g_pads[i]);
    HidAnalogStickState s = padGetStickPos(&g_pads[i], 0);
    if (std::abs(s.x) > std::abs(stickL.x)) stickL.x = s.x;
    if (std::abs(s.y) > std::abs(stickL.y)) stickL.y = s.y;
    s = padGetStickPos(&g_pads[i], 1);
    if (std::abs(s.x) > std::abs(stickR.x)) stickR.x = s.x;
    if (std::abs(s.y) > std::abs(stickR.y)) stickR.y = s.y;
  }
  const u64 rawDown = kDown;  // the Quick Menu uses the real buttons, so a map can never lock it
  const u64 rawHeld = kHeld;
  // + on the loading screen (until the game shows its first picture): back to the game list. A + still held
  // from the launcher is not a cancel: the first 300 ms are ignored.
  {
    static double firstPollMs = 0.0;
    const double nowPoll = nowMs();
    if (firstPollMs == 0.0) firstPollMs = nowPoll;
    if (!g_gameShown && !g_quickMenuOpen && (rawDown & HidNpadButton_Plus) && nowPoll - firstPollMs > 300.0) {
      logMsg("[boot] + pressed on the loading screen: back to the game list");
      g_returnToLauncher = !g_returnNro.empty();
      g_shouldExit = true;
      return;
    }
  }
  u64 keyed = 0;  // buttons that press a keyboard key instead
  for (int k = 0; k < kButtonMapCount; k++) if (!g_buttonKey[k].empty()) keyed |= kButtonMapEntries[k].bit;
  kDown = applyButtonMap(kDown & ~keyed);
  kHeld = applyButtonMap(kHeld & ~keyed);
  // the short tap of Minus, mapped to a button or a key: pressed for a few polls
  const bool minusPulse = g_minusPulseFrames > 0 && !g_quickMenuOpen;
  if (minusPulse) {
    g_minusPulseFrames--;
    if (g_buttonKey[kMinusSrc].empty() && g_minusMap >= 0) kHeld |= kButtonMapEntries[g_minusMap].bit;
  }
  // Neutral unless this poll reaches the gamepad branch at the end (Quick Menu closed, gamepad mode).
  g_gamepad = {};
  if (g_quickMenuOpen) g_suppressedButtons = kHeld;
  else g_suppressedButtons &= kHeld;

  if (g_pendingF12ReleaseFrames > 0 && --g_pendingF12ReleaseFrames == 0) {
    emitKeyEvent(false, 123, "F12", "F12", false, false);
  }

  const bool minusHeld = (kHeld & HidNpadButton_Minus) != 0;
  if (g_quickMenuOpen) {
    // Inside the menu a press closes it right away; that press never starts a new hold.
    if (kDown & HidNpadButton_Minus) {
      g_quickMenuOpen = false;
      g_minusHoldFired = true;
      g_minusHoldProgress = 0.0f;
      return;
    }
  } else {
    const double tNow = nowMs();
    if (kDown & HidNpadButton_Minus) {
      g_minusDownMs = tNow;
      g_minusHoldFired = false;
    }
    if (!minusHeld) {
      if (g_minusDownMs >= 0.0 && !g_minusHoldFired) {
        if (g_minusMap != -2 || !g_buttonKey[kMinusSrc].empty()) g_minusPulseFrames = 3;
        else if (g_inputMode == InputMode::Gamepad) g_minusTapFrames = 3;
      }
      if (g_minusHoldProgress > 0.0f) g_gameFrameDirty = true;  // repaint once to clear the hint
      g_minusDownMs = -1.0;
      g_minusHoldProgress = 0.0f;
    } else if (g_minusDownMs >= 0.0 && !g_minusHoldFired) {
      const double held = tNow - g_minusDownMs;
      // The hint appears after MINUS_HINT_DELAY_MS and fills from empty to full until the menu opens.
      g_minusHoldProgress = held >= MINUS_HINT_DELAY_MS
          ? static_cast<float>(std::min(1.0, (held - MINUS_HINT_DELAY_MS) / (MINUS_HOLD_MS - MINUS_HINT_DELAY_MS)))
          : 0.0f;
      if (g_minusHoldProgress > 0.0f) g_gameFrameDirty = true;
      if (held >= MINUS_HOLD_MS) {
        g_minusHoldFired = true;
        g_minusHoldProgress = 0.0f;
        g_quickMenuOpen = true;
        g_quickMenuSel = 0;
        g_quickMenuPage = 0;
        releaseAllHeldKeys();
        return;
      }
    }
  }

  HidTouchScreenState ts {};
  bool touchDown = (hidGetTouchScreenStates(&ts, 1) > 0 && ts.count > 0);
  int tx = touchDown ? static_cast<int>(ts.touches[0].x) : 0;
  int ty = touchDown ? static_cast<int>(ts.touches[0].y) : 0;

  if (g_quickMenuOpen) {
    if (g_quickMenuPage == 1) {
      controlsPageInput(rawDown, touchDown && !g_prevTouchDown, tx, ty);
      g_prevTouchDown = touchDown;
      return;
    }
    if (rawDown & HidNpadButton_B) { saveVolume(); g_quickMenuOpen = false; return; }
    if (g_quickMenuSel == QUICK_MENU_VOLUME) {
      if (rawDown & (HidNpadButton_Left | HidNpadButton_StickLLeft)) changeVolume(-1);
      if (rawDown & (HidNpadButton_Right | HidNpadButton_StickLRight)) changeVolume(1);
      if (rawDown & (HidNpadButton_Up | HidNpadButton_StickLUp | HidNpadButton_Down | HidNpadButton_StickLDown)) saveVolume();
    }
    if (rawDown & (HidNpadButton_Up | HidNpadButton_StickLUp)) {
      g_quickMenuSel = (g_quickMenuSel + QUICK_MENU_COUNT - 1) % QUICK_MENU_COUNT;
    }
    if (rawDown & (HidNpadButton_Down | HidNpadButton_StickLDown)) {
      g_quickMenuSel = (g_quickMenuSel + 1) % QUICK_MENU_COUNT;
    }
    if (rawDown & HidNpadButton_A) { executeQuickMenuAction(g_quickMenuSel); return; }
    if (touchDown && !g_prevTouchDown) {
      int mw = QUICK_MENU_W, mh = QUICK_MENU_H;
      int mx = (SCREEN_W - mw) / 2, my = (SCREEN_H - mh) / 2;
      for (int i = 0; i < QUICK_MENU_COUNT; i++) {
        int ry = my + 74 + i * 48;
        if (tx >= mx + 24 && tx <= mx + mw - 24 && ty >= ry && ty <= ry + 40) {
          g_quickMenuSel = i;
          if (i == QUICK_MENU_VOLUME) changeVolume(tx < mx + mw / 2 ? -1 : 1);  // left half: quieter
          else executeQuickMenuAction(i);
          break;
        }
      }
    }
    g_prevTouchDown = touchDown;
    return;
  }

  kHeld &= ~g_suppressedButtons;  // the press that closed the Quick Menu must not reach the game
  updateCustomKeys(rawHeld & ~g_suppressedButtons, minusPulse);
  if (g_inputMode == InputMode::Gamepad) {
    static constexpr struct { u64 npad; int button; } MAP[] = {
        {HidNpadButton_A, wolfpad::BTN_A}, {HidNpadButton_B, wolfpad::BTN_B},
        {HidNpadButton_X, wolfpad::BTN_X}, {HidNpadButton_Y, wolfpad::BTN_Y},
        {HidNpadButton_L, wolfpad::BTN_L}, {HidNpadButton_R, wolfpad::BTN_R},
        {HidNpadButton_ZL, wolfpad::BTN_ZL}, {HidNpadButton_ZR, wolfpad::BTN_ZR},
        {HidNpadButton_Plus, wolfpad::BTN_PLUS},
        {HidNpadButton_StickL, wolfpad::BTN_LSTICK}, {HidNpadButton_StickR, wolfpad::BTN_RSTICK},
        {HidNpadButton_Up, wolfpad::BTN_UP}, {HidNpadButton_Down, wolfpad::BTN_DOWN},
        {HidNpadButton_Left, wolfpad::BTN_LEFT}, {HidNpadButton_Right, wolfpad::BTN_RIGHT},
    };
    for (const auto& m : MAP) {
      if (kHeld & m.npad) g_gamepad.buttons |= 1u << m.button;
    }
    if (g_minusTapFrames > 0) {
      g_minusTapFrames--;
      g_gamepad.buttons |= 1u << wolfpad::BTN_MINUS;
    }
    wolfpad::stickToAxes(stickL.x, stickL.y, g_gamepad.axes[0], g_gamepad.axes[1]);
    wolfpad::stickToAxes(stickR.x, stickR.y, g_gamepad.axes[2], g_gamepad.axes[3]);
    kHeld = 0;  // no emulated keys in gamepad mode
    stickL = {0, 0};
  }

  if (isMouseMode(static_cast<int>(g_inputMode))) {
    const bool leftStick = g_inputMode == InputMode::MouseLeft;
    const bool joycon = g_inputMode == InputMode::MouseJoyCon;
    updateMouseCursor(leftStick ? stickL : stickR, kHeld, leftStick, joycon);
    // the pointer's buttons are not keyboard keys
    kHeld &= ~static_cast<u64>(HidNpadButton_ZR | HidNpadButton_ZL | HidNpadButton_StickL | HidNpadButton_StickR |
                               (joycon ? (HidNpadButton_L | HidNpadButton_R)
                                       : leftStick ? HidNpadButton_L : HidNpadButton_R));
    if (leftStick) stickL = {0, 0};  // the left stick moves the pointer, not the arrow keys
  }

  bool nowHeld[13] = {
      ((kHeld & HidNpadButton_Up) != 0) || (stickL.y > 14000),
      ((kHeld & HidNpadButton_Down) != 0) || (stickL.y < -14000),
      ((kHeld & HidNpadButton_Left) != 0) || (stickL.x < -14000),
      ((kHeld & HidNpadButton_Right) != 0) || (stickL.x > 14000),
      (kHeld & HidNpadButton_A) != 0,
      (kHeld & HidNpadButton_B) != 0,
      (kHeld & HidNpadButton_X) != 0,
      (kHeld & HidNpadButton_Y) != 0,
      (kHeld & HidNpadButton_L) != 0,
      (kHeld & HidNpadButton_R) != 0,
      (kHeld & HidNpadButton_ZL) != 0,
      (kHeld & HidNpadButton_ZR) != 0,
      (kHeld & HidNpadButton_Plus) != 0,
  };

  bool shiftHeld = nowHeld[7], ctrlHeld = nowHeld[10];
  for (int i = 0; i < 13; i++) {
    if (nowHeld[i] != g_keyBinds[i].wasHeld) {
      g_keyBinds[i].wasHeld = nowHeld[i];
      emitKeyEvent(nowHeld[i], g_keyBinds[i].keyCode, g_keyBinds[i].key, g_keyBinds[i].code,
                   shiftHeld, ctrlHeld);
    }
  }

  if (touchDown) {
    const ViewRect& vr = g_lastViewRect;
    tx = tx * g_screenW / SCREEN_W;  // touch positions are in 1280x720
    ty = ty * g_screenH / SCREEN_H;
    int gx = std::clamp((tx - vr.x) * g_gameW / std::max(1, vr.w), 0, std::max(0, g_gameW - 1));
    int gy = std::clamp((ty - vr.y) * g_gameH / std::max(1, vr.h), 0, std::max(0, g_gameH - 1));
    g_lastGameTouchX = gx; g_lastGameTouchY = gy;
    emitPointerEvent(g_prevTouchDown ? 1 : 0, gx, gy, true);
  } else if (g_prevTouchDown) {
    emitPointerEvent(2, g_lastGameTouchX, g_lastGameTouchY, false);
  }
  g_prevTouchDown = touchDown;
}

u32 g_textInputMaxLen = 32;
u32 g_textInputState = 0;
std::string g_textInputValue;

} // namespace

extern "C" void wolf_on_wasm_trap(wasm_rt_trap_t code) {
  logMsg("[TRAP] wasm_rt_trap(%d): %s", static_cast<int>(code), wasm_rt_strerror(code));
  setCrashReason(std::string("Error in the game program: ") + wasm_rt_strerror(code));
  g_shouldExit = true;
  g_jmpDepth = 0;
  if (g_hasTopJmp) longjmp(g_topJmp, JMP_EXIT);
}

// ============================================================================
// Emscripten Host Imports ('env' & 'wasi_snapshot_preview1')
// ============================================================================
extern "C" {

void w2c_env_0x5F_asyncjs_0x5FinitializeJS(struct w2c_env*) {
  g_vfs.ensureDir("/Save");
  g_vfs.ensureDir("/data0/" + g_projectId + "-Save");
}

void w2c_env_0x5F_asyncjs_0x5FsyncFS(struct w2c_env*, u32 syncFrom) {
  logMsg("[syncFS] syncFrom=%u", syncFrom);
  if (syncFrom == 0) {
    g_vfs.syncWorkingSavesToDisk();
  }
}

u32 w2c_env_0x5F_asyncjs_0x5FtestFileChangedJS(struct w2c_env*, u32 urlPtr, u32 pathPtr) {
  wolf::VfsStat st {};
  if (g_vfs.statPath(normalizeVPath(wasmCStr(pathPtr)), st)) return 0;
  std::string u = urlDecode(wasmCStr(urlPtr));
  while (!u.empty() && (u[0] == '.' || u[0] == '/')) u.erase(0, 1);
  if (g_vfs.statPath(normalizeVPath("/" + u), st)) return 0;
  return 1;
}

u32 w2c_env_emscripten_async_wget2_data(struct w2c_env*, u32 urlP, u32, u32,
                                        u32 arg, u32 freeBuf, u32 onload, u32 onerror, u32) {
  std::string url = urlDecode(wasmCStr(urlP));
  while (!url.empty() && (url[0] == '.' || url[0] == '/')) url.erase(0, 1);
  auto bytes = g_vfs.readFile(normalizeVPath("/" + url));
  if (bytes) {
    u32 sz = static_cast<u32>(bytes->size());
    u32 buf = w2c_woditor_malloc(&g_inst, sz ? sz : 1u);
    if (!buf || (sz > 0 && !wasmRange(buf, sz))) {
      logMsg("[wget2] OOM allocating %u bytes for %s", sz, url.c_str());
      if (buf) w2c_woditor_free(&g_inst, buf);
      if (onerror) w2c_woditor_dynCall_viiii(&g_inst, onerror, 1, arg, 500, 0);
      return 1;
    }
    if (sz > 0) memcpy(wasmPtr(buf), bytes->data(), sz);
    if (onload) w2c_woditor_dynCall_viiii(&g_inst, onload, 1, arg, buf, sz);
    if (freeBuf && buf) w2c_woditor_free(&g_inst, buf);
  } else {
    logMsg("[wget2] 404: %s", url.c_str());
    if (onerror) w2c_woditor_dynCall_viiii(&g_inst, onerror, 1, arg, 404, 0);
  }
  return 1;
}

void w2c_env_wget2StartJS(struct w2c_env*, u32) {}
void w2c_env_wget2ProgressJS(struct w2c_env*, u32, u32, u32) {}
void w2c_env_wget2ErrorJS(struct w2c_env*, u32 code) { logMsg("[wget2Error] %u", code); }

void w2c_env_getProjectId(struct w2c_env*, u32 ptr, u32 sz) { writeWasmCStr(g_projectId, ptr, sz); }
void w2c_env_getLocationJS(struct w2c_env*, u32 ptr, u32 sz) { writeWasmCStr("http://localhost/index.html", ptr, sz); }
f64 w2c_env_getScreenRateJS(struct w2c_env*) { return 1.0; }

void w2c_env_setGameSizeJS(struct w2c_env*, u32 w, u32 h) {
  logMsg("[woditor] setGameSizeJS(%u, %u)", w, h);
  ensureGameFbo(static_cast<int>(w), static_cast<int>(h));
}

void w2c_env_setWindowTextJS(struct w2c_env*, u32 ptr) {
  std::string title = wasmCStr(ptr);
  if (title.empty()) return;
  g_windowTitle = title;
  if (!g_mainLoopFn) {
    int filled = 0;
    size_t pos = 0;
    while ((pos = title.find("\xE2\x96\xA0", pos)) != std::string::npos) {
      filled++;
      pos += 3;
    }
    if (filled > 0) {
      renderBootLoadingFrame(0.45f + 0.13f * std::min(4, filled), "Initializing WOLF RPG engine\xE2\x80\xA6",
                             "Loading game data (step " + std::to_string(std::min(4, filled)) + "/4)");
    }
  }
}

void w2c_env_passGameMessageJS(struct w2c_env*, u32 ptr) {
  g_lastGameMsg = wasmCStr(ptr);
  logMsg("[gameMsg] %s", g_lastGameMsg.c_str());
}
void w2c_env_playMidiFile(struct w2c_env*, u32, u32, u32, u32) {}
void w2c_env_stopMidiFile(struct w2c_env*) {}
void w2c_env_setVolumeMidiFile(struct w2c_env*, f32) {}

void w2c_env_makeTextInputJS(struct w2c_env*, u32 maxLen) {
  g_textInputMaxLen = std::clamp<u32>(maxLen ? maxLen : 32u, 1u, 256u);
}
void w2c_env_setTextInputJS(struct w2c_env*, u32 bufPtr) { g_textInputValue = wasmCStr(bufPtr); }
void w2c_env_startTextInputJS(struct w2c_env*) {
  releaseAllHeldKeys();
  SwkbdConfig kbd {};
  Result rc = swkbdCreate(&kbd, 0);
  if (R_SUCCEEDED(rc)) {
    swkbdConfigMakePresetDefault(&kbd);
    swkbdConfigSetStringLenMax(&kbd, g_textInputMaxLen);
    if (!g_textInputValue.empty()) swkbdConfigSetInitialText(&kbd, g_textInputValue.c_str());
    swkbdConfigSetHeaderText(&kbd, "Enter Text / Password");
    char outBuf[512] {};
    rc = swkbdShow(&kbd, outBuf, sizeof(outBuf));
    swkbdClose(&kbd);
    if (R_SUCCEEDED(rc)) {
      g_textInputValue = outBuf;
      g_textInputState = 1;
      return;
    }
  }
  g_textInputState = 2;
}
u32 w2c_env_checkTextInputJS(struct w2c_env*) { return g_textInputState; }
void w2c_env_getTextInputJS(struct w2c_env*, u32 bufPtr) {
  writeWasmCStr(g_textInputValue, bufPtr, static_cast<u32>(g_textInputValue.size() + 1));
}
void w2c_env_endTextInputJS(struct w2c_env*) { g_textInputState = 0; }
void w2c_env_setTextInputColorJS(struct w2c_env*, u32) {}
void w2c_env_setTextInputPositionJS(struct w2c_env*, u32, u32) {}

f64 w2c_env_emscripten_get_now(struct w2c_env*) { return nowMs(); }
f64 w2c_env_emscripten_date_now(struct w2c_env*) {
  struct timespec ts {};
  clock_gettime(CLOCK_REALTIME, &ts);
  return static_cast<double>(ts.tv_sec) * 1000.0 + static_cast<double>(ts.tv_nsec) / 1e6;
}

u32 w2c_env_emscripten_resize_heap(struct w2c_env*, u32 requestedSize) {
  uint64_t curBytes = g_inst.w2c_memory.size;
  if (requestedSize <= curBytes) return 1;
  uint64_t addPages = (requestedSize - curBytes + 65535ULL) / 65536ULL;
  uint64_t res = wasm_rt_grow_memory(&g_inst.w2c_memory, addPages);
  return (res == UINT32_MAX) ? 0u : 1u;
}

u32 w2c_env_emscripten_asm_const_int(struct w2c_env*, u32 code, u32, u32) {
  if (code == 726512u) return static_cast<u32>(g_gameW);
  if (code == 726688u) svcSleepThread(16666667ULL);
  return 0;
}
f64 w2c_env_emscripten_asm_const_double(struct w2c_env*, u32 code, u32, u32) {
  if (code == 726512u) return static_cast<double>(g_gameW);
  return 0.0;
}

void w2c_env_emscripten_set_main_loop(struct w2c_env*, u32 fn, u32 fps, u32 simInf) {
  logMsg("[loop] emscripten_set_main_loop(fn=%u, fps=%u, inf=%u)", fn, fps, simInf);
  g_mainLoopFn = fn;
  if (simInf) unwindOrJump(JMP_MAIN_LOOP_UNWIND);
}
void w2c_env_emscripten_pause_main_loop(struct w2c_env*) { g_mainLoopPaused = true; }
void w2c_env_emscripten_resume_main_loop(struct w2c_env*) { g_mainLoopPaused = false; }

void w2c_env_emscripten_sleep(struct w2c_env*, u32 ms) {
  if (!appletMainLoop() || g_shouldExit) {
    g_shouldExit = true;
    unwindOrJump(JMP_EXIT);
  }
  do {
    pollSwitchInput();
    if (g_shouldExit || !appletMainLoop()) {
      g_shouldExit = true;
      unwindOrJump(JMP_EXIT);
    }
    // While the game loads (no frame loop yet) the loading screen stays up: the game's early glClear
    // calls would otherwise show its empty (black) picture between the loading steps.
    if ((g_gameFrameDirty && g_mainLoopFn != 0) || g_quickMenuOpen) {
      presentGameAndOverlay();
    } else if (ms > 0) {
      svcSleepThread(static_cast<uint64_t>(std::min<u32>(ms, 16u)) * 1000000ULL);
    }
  } while (g_quickMenuOpen);
}

u32 w2c_env_emscripten_sample_gamepad_data(struct w2c_env*) { return 0; }
u32 w2c_env_emscripten_get_num_gamepads(struct w2c_env*) { return g_gamepadExposed ? 1 : 0; }
u32 w2c_env_emscripten_get_gamepad_status(struct w2c_env*, u32 index, u32 ptr) {
  if (!g_gamepadExposed || index != 0 || !wasmRange(ptr, wolfpad::EVENT_SIZE)) {
    return static_cast<u32>(-7);  // EMSCRIPTEN_RESULT_NO_DATA
  }
  if (!g_gamepadReadLogged) {
    g_gamepadReadLogged = true;
    logMsg("[input] runtime reads the gamepad");
  }
  wolfpad::fillEvent(wasmPtr(ptr), g_gamepad, nowMs());
  return 0;
}
u32 w2c_env_emscripten_set_gamepadconnected_callback_on_thread(struct w2c_env*, u32, u32, u32, u32) { return 0; }
u32 w2c_env_emscripten_set_gamepaddisconnected_callback_on_thread(struct w2c_env*, u32, u32, u32, u32) { return 0; }

u32 w2c_env_emscripten_set_keydown_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_keyDownCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_keyup_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_keyUpCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_mousedown_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_mouseDownCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_mousemove_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_mouseMoveCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_mouseup_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_mouseUpCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_touchstart_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_touchStartCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_touchmove_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_touchMoveCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_touchend_callback_on_thread(struct w2c_env*, u32, u32 ud, u32, u32 cb, u32) {
  if (cb) g_touchEndCbs.push_back({cb, ud});
  return 0;
}
u32 w2c_env_emscripten_set_touchcancel_callback_on_thread(struct w2c_env*, u32, u32, u32, u32, u32) { return 0; }
u32 w2c_env_emscripten_set_wheel_callback_on_thread(struct w2c_env*, u32, u32, u32, u32, u32) { return 0; }

void w2c_env_0x5Fabort_js(struct w2c_env*) {
  logMsg("[abort_js] called");
  setCrashReason("The game program stopped itself (abort)");
  g_shouldExit = true;
  unwindOrJump(JMP_EXIT);
}
void w2c_env_0x5Femscripten_runtime_keepalive_clear(struct w2c_env*) {}
// The game program ended itself: with an error, or (code 0) before it showed anything, for example without its data.
static void noteGameExit(u32 code) {
  if (code) setCrashReason("The game program ended with error code " + std::to_string(static_cast<int>(code)));
  else if (!g_gameShown) setCrashReason("The game program ended while starting");
}
void w2c_env_exit(struct w2c_env*, u32 code) {
  logMsg("[exit] game exited with code %u", code);
  noteGameExit(code);
  g_shouldExit = true;
  unwindOrJump(JMP_EXIT);
}
void w2c_wasi__snapshot__preview1_proc_exit(struct w2c_wasi__snapshot__preview1*, u32 code) {
  logMsg("[proc_exit] %u", code);
  noteGameExit(code);
  g_shouldExit = true;
  unwindOrJump(JMP_EXIT);
}

static void fillWasmTm(u32 tmPtr, const struct tm& t) {
  writeWasmI32(tmPtr + 0, t.tm_sec);
  writeWasmI32(tmPtr + 4, t.tm_min);
  writeWasmI32(tmPtr + 8, t.tm_hour);
  writeWasmI32(tmPtr + 12, t.tm_mday);
  writeWasmI32(tmPtr + 16, t.tm_mon);
  writeWasmI32(tmPtr + 20, t.tm_year);
  writeWasmI32(tmPtr + 24, t.tm_wday);
  writeWasmI32(tmPtr + 28, t.tm_yday);
  writeWasmI32(tmPtr + 32, t.tm_isdst);
}

u32 w2c_env_0x5Flocaltime_js(struct w2c_env*, u64 tSec, u32 tmPtr) {
  time_t tt = static_cast<time_t>(tSec);
  struct tm out {};
  localtime_r(&tt, &out);
  fillWasmTm(tmPtr, out);
  return 0;
}
u32 w2c_env_0x5Fgmtime_js(struct w2c_env*, u64 tSec, u32 tmPtr) {
  time_t tt = static_cast<time_t>(tSec);
  struct tm out {};
  gmtime_r(&tt, &out);
  fillWasmTm(tmPtr, out);
  return 0;
}
void w2c_env_0x5Ftzset_js(struct w2c_env*, u32 tzP, u32 dlP, u32 stdP, u32 dstP) {
  if (tzP) writeWasmI32(tzP, 0);
  if (dlP) writeWasmI32(dlP, 0);
  if (stdP) writeWasmU32(stdP, staticWasmStr("UTC"));
  if (dstP) writeWasmU32(dstP, staticWasmStr("UTC"));
}
u32 w2c_env_0x5Fsetitimer_js(struct w2c_env*, u32, f64) { return 0; }

// --- WolfVfs-backed POSIX / WASI / mmap Syscalls ---
static void flushOpenFd(OpenFd& f, bool close = false) {
  if (f.persist && !close) return;
  if (f.writable && f.dirty) {
    g_vfs.writeMemFile(f.normVPath, f.rwBuf.data(), f.rwBuf.size());
    f.dirty = false;
  }
}

// The bytes of an open file: its write buffer, its read-only data, or nothing (a read-only fd without data)
const std::vector<uint8_t>& fdBytes(const OpenFd& f) {
  static const std::vector<uint8_t> kNone;
  if (f.writable) return f.rwBuf;
  return f.roBuf ? *f.roBuf : kNone;
}

u32 w2c_env_0x5Fmmap_js(struct w2c_env*, u32 len, u32, u32, u32 fd,
                        u64 offset, u32 allocatedPtr, u32 addrPtr) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end() || it->second.isDir) return static_cast<u32>(-8);
  u32 ptr = w2c_woditor_emscripten_builtin_memalign(&g_inst, 65536u, len);
  if (!ptr) return static_cast<u32>(-48);
  if (!wasmRange(ptr, len)) return static_cast<u32>(-48);
  memset(wasmPtr(ptr), 0, len);
  const auto& src = fdBytes(it->second);
  if (offset < src.size()) {
    size_t avail = std::min<size_t>(len, src.size() - static_cast<size_t>(offset));
    memcpy(wasmPtr(ptr), src.data() + offset, avail);
  }
  writeWasmI32(allocatedPtr, 1);
  writeWasmU32(addrPtr, ptr);
  return 0;
}

u32 w2c_env_0x5Fmunmap_js(struct w2c_env*, u32 addr, u32 len, u32 prot, u32, u32 fd, u64 offset) {
  if (prot & 2u) {
    auto it = g_fds.find(static_cast<int>(fd));
    if (it != g_fds.end() && !it->second.isDir && it->second.writable && wasmRange(addr, len)) {
      size_t end = static_cast<size_t>(offset) + len;
      if (it->second.rwBuf.size() < end) it->second.rwBuf.resize(end, 0);
      memcpy(it->second.rwBuf.data() + offset, wasmPtr(addr), len);
      it->second.dirty = true;
      flushOpenFd(it->second);
    }
  }
  if (addr) w2c_woditor_free(&g_inst, addr);
  return 0;
}

u32 w2c_env_0x5F_syscall_getcwd(struct w2c_env*, u32 buf, u32 size) {
  if (size == 0) return static_cast<u32>(-28);
  writeWasmCStr(g_cwd, buf, size);
  return buf;
}

u32 w2c_env_0x5F_syscall_chdir(struct w2c_env*, u32 pathP) {
  g_cwd = normalizeVPath(wasmCStr(pathP));
  return 0;
}

// "Quit" in a WOLF game: a browser can't close, so BrowserWoditor resets the game instead (it reloads
// Data/BasicData/Game.dat and shows the title again). "Back to title" resets the same way. A reset that comes
// while the game has shown only its first map since the last reset (the title) is the title's Quit: return
// to the launcher. After real play (another map) a reset stays a normal reset; so does the Quick Menu's.
std::set<std::string> g_mapsSinceReset;
bool g_mapSinceGameDat = false;

// Loading a save brings back the key ban ("Ban Input") that was on when the game saved. Games made for WOLF 2
// ban the keys, save from their save menu and allow them again afterwards; after loading, the save menu runs
// again with every key banned and the game cannot be played (Mad Father). Like WOLF 2, a load lets the keys
// work again: the engine reads the save, then CommonEvent.dat; at the end of that frame the ban is lifted.
// The 16 "key allowed" flags are a global of BrowserWoditor 0.6.3.0's woditor.wasm.
constexpr u32 KEY_ALLOWED_FLAGS = 4581420;
u64 g_engineFrame = 0;
u64 g_saveReadFrame = 0;
bool g_allowKeysAfterFrame = false;

void allowKeysAfterLoad() {
  g_allowKeysAfterFrame = false;
  if (!wasmRange(KEY_ALLOWED_FLAGS, 16)) return;
  uint8_t* flags = wasmMem() + KEY_ALLOWED_FLAGS;
  bool banned = false;
  for (int i = 0; i < 16; i++) {
    if (flags[i] > 1) return;  // not the flags (another woditor.wasm): leave memory alone
    banned = banned || flags[i] == 0;
  }
  if (!banned) return;
  memset(flags, 1, 16);
  logMsg("[load] the save had the keys banned; they work again");
}

void noteGameFileOpen(const std::string& vpath) {
  if (!g_mainLoopFn) return;
  std::string low = vpath;
  for (char& c : low) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
  if (low.size() > 6 && low.compare(low.size() - 6, 6, ".wolfx") == 0) low.resize(low.size() - 6);
  const size_t slash = low.find_last_of('/');
  const std::string name = slash == std::string::npos ? low : low.substr(slash + 1);
  if (name.size() > 4 && name.compare(name.size() - 4, 4, ".sav") == 0 && name != "system.sav") {
    g_saveReadFrame = g_engineFrame;
  } else if (name == "commonevent.dat" && g_saveReadFrame > 0 && g_engineFrame - g_saveReadFrame <= 120) {
    g_allowKeysAfterFrame = true;
  }
  if (name.size() > 4 && name.compare(name.size() - 4, 4, ".mps") == 0) {
    g_mapsSinceReset.insert(name);
    g_mapSinceGameDat = true;
    return;
  }
  if (name != "game.dat" || low.find("/basicdata/") == std::string::npos || !g_mapSinceGameDat) return;
  const bool titleQuit = g_mapsSinceReset.size() <= 1 && !g_expectReset;
  g_mapsSinceReset.clear();
  g_mapSinceGameDat = false;
  g_expectReset = false;
  if (!titleQuit) {
    logMsg("[reset] game reset (back to title)");
    return;
  }
  logMsg("[exit] the game quit from its title screen -> %s", g_returnNro.empty() ? "exit" : "launcher");
  g_returnToLauncher = !g_returnNro.empty();
  g_shouldExit = true;
  unwindOrJump(JMP_EXIT);
}

u32 w2c_env_0x5F_syscall_openat(struct w2c_env*, u32 dirfd, u32 pathP, u32 flags, u32) {
  if (wasmCStr(pathP).empty()) return static_cast<u32>(-44);  // like in a browser; it used to open a folder
  std::string vpath = resolveAtVPath(static_cast<s32>(dirfd), pathP);
  const u32 acc = flags & 3u;
  const bool wantWrite = (acc != 0u) || ((flags & 0100u) != 0u) || ((flags & 01000u) != 0u);
  const bool wantDir = (flags & 0200000u) != 0u;

  wolf::VfsStat st {};
  bool exists = g_vfs.statPath(vpath, st);

  if (exists && (flags & 0100u) && (flags & 0200u)) return static_cast<u32>(-20);  // O_CREAT|O_EXCL: EEXIST
  if (exists && st.isDir && acc != 0u) return static_cast<u32>(-31);                // EISDIR
  if (wantDir || (exists && st.isDir)) {
    if (!exists) return static_cast<u32>(-44);
    if (!st.isDir) return static_cast<u32>(-54);  // ENOTDIR
    OpenFd ofd {};
    ofd.normVPath = vpath;
    ofd.isDir = true;
    if (!g_vfs.listDirectory(vpath, ofd.dirEntries)) return static_cast<u32>(-44);
    int fd = g_nextFd++;
    g_fds.emplace(fd, std::move(ofd));
    return static_cast<u32>(fd);
  }

  if (!wantWrite) {
    noteGameFileOpen(vpath);
    auto bytes = exists ? g_vfs.readFile(vpath) : nullptr;
    if (!bytes) {
      // Missing game files are the usual cause of in-game "file not found" errors; log the first few
      static int missLogged = 0;
      std::string lowPath = vpath;
      for (char& c : lowPath) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
      auto endsWith = [&](const char* suf) {
        size_t n = strlen(suf);
        return lowPath.size() >= n && lowPath.compare(lowPath.size() - n, n, suf) == 0;
      };
      // Skip Woditor's normal archive probing
      const bool probe = endsWith(".dxa") || endsWith(".wolf") || endsWith(".wolfx") || endsWith(".resource");
      static std::set<std::string> missSeen;
      if (!probe && missLogged < 48 && missSeen.insert(lowPath).second) {
        missLogged++;
        logMsg("[vfs] open miss: %s%s", vpath.c_str(), missLogged == 48 ? " (further misses not logged)" : "");
      }
      return static_cast<u32>(-44);
    }
    OpenFd ofd {};
    ofd.normVPath = vpath;
    ofd.roBuf = std::move(bytes);
    int fd = g_nextFd++;
    g_fds.emplace(fd, std::move(ofd));
    return static_cast<u32>(fd);
  }

  // Writable file
  if (!exists && !(flags & 0100u)) return static_cast<u32>(-44);
  OpenFd ofd {};
  ofd.normVPath = vpath;
  ofd.writable = true;
  {
    std::string hostPath;
    ofd.persist = g_vfs.isPersistentSavePath(vpath, hostPath);
  }
  std::string lowV = vpath;
  for (char& ch : lowV) ch = static_cast<char>(tolower(static_cast<unsigned char>(ch)));
  if (!exists && !ofd.persist && lowV.find("save") == std::string::npos && g_seenWrites.size() < 32 &&
      !g_seenWrites.count(vpath)) {
    // files a game creates outside its saves stay in memory only; log them to see which games do it
    g_seenWrites.insert(vpath);
    logMsg("[vfs] new file: %s", vpath.c_str());
  }
  if (exists && !(flags & 01000u)) {
    auto prev = g_vfs.readFile(vpath);
    if (prev) ofd.rwBuf = *prev;
  } else {
    ofd.dirty = true;
  }
  if (flags & 02000u) ofd.pos = static_cast<int64_t>(ofd.rwBuf.size());
  flushOpenFd(ofd, !exists);  // a new save is created now (empty), the old one stays until the new data is complete
  int fd = g_nextFd++;
  g_fds.emplace(fd, std::move(ofd));
  return static_cast<u32>(fd);
}

u32 w2c_env_0x5F_syscall_stat64(struct w2c_env*, u32 pathP, u32 bufP) {
  if (wasmCStr(pathP).empty()) return static_cast<u32>(-44);
  wolf::VfsStat st {};
  if (!g_vfs.statPath(normalizeVPath(wasmCStr(pathP)), st)) return static_cast<u32>(-44);
  writeVfsStatToWasm(bufP, st);
  return 0;
}

u32 w2c_env_0x5F_syscall_lstat64(struct w2c_env* env, u32 pathP, u32 bufP) {
  return w2c_env_0x5F_syscall_stat64(env, pathP, bufP);
}

u32 w2c_env_0x5F_syscall_fstat64(struct w2c_env*, u32 fd, u32 bufP) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end()) return static_cast<u32>(-8);
  flushOpenFd(it->second);
  wolf::VfsStat st {};
  if (it->second.persist && it->second.writable && g_vfs.statPath(it->second.normVPath, st)) {
    st.size = it->second.rwBuf.size();
  } else if (!g_vfs.statPath(it->second.normVPath, st)) {
    if (!it->second.isDir) {
      st.dev = 2;
      st.ino = wolf::fnv1a64(it->second.normVPath);
      st.isDir = false;
      st.size = it->second.writable ? it->second.rwBuf.size() : (it->second.roBuf ? it->second.roBuf->size() : 0);
    } else {
      return static_cast<u32>(-44);
    }
  }
  writeVfsStatToWasm(bufP, st);
  return 0;
}

u32 w2c_env_0x5F_syscall_newfstatat(struct w2c_env* env, u32 dirfd, u32 pathP, u32 bufP, u32 flags) {
  if (wasmCStr(pathP).empty()) {
    return (flags & 0x1000u) ? w2c_env_0x5F_syscall_fstat64(env, dirfd, bufP)  // AT_EMPTY_PATH
                             : static_cast<u32>(-44);
  }
  wolf::VfsStat st {};
  if (!g_vfs.statPath(resolveAtVPath(static_cast<s32>(dirfd), pathP), st)) return static_cast<u32>(-44);
  writeVfsStatToWasm(bufP, st);
  return 0;
}

u32 w2c_env_0x5F_syscall_getdents64(struct w2c_env*, u32 fd, u32 dirp, u32 count) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end() || !it->second.isDir) return static_cast<u32>(-8);
  OpenFd& d = it->second;
  size_t startIdx = static_cast<size_t>(d.pos / 280);
  size_t maxItems = count / 280;
  size_t endIdx = std::min(d.dirEntries.size(), startIdx + maxItems);
  u32 pos = 0;
  size_t idx = startIdx;
  for (; idx < endIdx; idx++) {
    if (!wasmRange(dirp + pos, 280)) break;
    const auto& ent = d.dirEntries[idx];
    memset(wasmPtr(dirp + pos), 0, 280);
    writeWasmU64(dirp + pos + 0, ent.ino);
    writeWasmI64(dirp + pos + 8, static_cast<int64_t>(280 * (idx + 1)));
    writeWasmU16(dirp + pos + 16, 280);
    wasmMem()[dirp + pos + 18] = ent.isDir ? 4 : 8;
    writeWasmCStr(ent.name, dirp + pos + 19, 256);
    pos += 280;
  }
  d.pos = static_cast<int64_t>(280 * idx);
  return pos;
}

u32 w2c_env_0x5F_syscall_mkdirat(struct w2c_env*, u32 dirfd, u32 pathP, u32) {
  g_vfs.ensureDir(resolveAtVPath(static_cast<s32>(dirfd), pathP));
  return 0;
}

u32 w2c_env_0x5F_syscall_unlinkat(struct w2c_env*, u32 dirfd, u32 pathP, u32 flags) {
  return g_vfs.removePath(resolveAtVPath(static_cast<s32>(dirfd), pathP), flags == 512u)
      ? 0u
      : static_cast<u32>(-44);
}

u32 w2c_env_0x5F_syscall_rmdir(struct w2c_env*, u32 pathP) {
  return g_vfs.removePath(normalizeVPath(wasmCStr(pathP)), true) ? 0u : static_cast<u32>(-44);
}

u32 w2c_env_0x5F_syscall_renameat(struct w2c_env*, u32 oldfd, u32 oldP, u32 newfd, u32 newP) {
  return g_vfs.renamePath(resolveAtVPath(static_cast<s32>(oldfd), oldP),
                          resolveAtVPath(static_cast<s32>(newfd), newP))
      ? 0u
      : static_cast<u32>(-44);
}

u32 w2c_env_0x5F_syscall_ftruncate64(struct w2c_env*, u32 fd, u64 len) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end() || it->second.isDir || !it->second.writable) return static_cast<u32>(-8);
  it->second.rwBuf.resize(static_cast<size_t>(len), 0);
  it->second.dirty = true;
  flushOpenFd(it->second);
  return 0;
}

u32 w2c_env_0x5F_syscall_chmod(struct w2c_env*, u32, u32) { return 0; }
u32 w2c_env_0x5F_syscall_fchmod(struct w2c_env*, u32, u32) { return 0; }
u32 w2c_env_0x5F_syscall_fcntl64(struct w2c_env*, u32, u32, u32) { return 0; }
u32 w2c_env_0x5F_syscall_ioctl(struct w2c_env*, u32, u32, u32) { return static_cast<u32>(-59); }
u32 w2c_env_0x5F_syscall_linkat(struct w2c_env*, u32, u32, u32, u32, u32) { return static_cast<u32>(-38); }
u32 w2c_env_0x5F_syscall_symlinkat(struct w2c_env*, u32, u32, u32) { return static_cast<u32>(-38); }
u32 w2c_env_0x5F_syscall_readlinkat(struct w2c_env*, u32, u32, u32, u32) { return static_cast<u32>(-28); }

u32 w2c_wasi__snapshot__preview1_fd_write(struct w2c_wasi__snapshot__preview1*,
                                          u32 fd, u32 iovs, u32 iovsLen, u32 nwrittenP) {
  u32 total = 0;
  auto it = g_fds.find(static_cast<int>(fd));
  std::string consoleLine;
  for (u32 i = 0; i < iovsLen; i++) {
    u32 ptr = readWasmU32(iovs + i * 8);
    u32 len = readWasmU32(iovs + i * 8 + 4);
    if (len == 0) continue;
    if (!wasmRange(ptr, len)) break;  // a bad buffer: stop here, like a short write
    if (fd == 1 || fd == 2) {
      consoleLine.append(reinterpret_cast<const char*>(wasmPtr(ptr)), len);
    } else if (it != g_fds.end() && !it->second.isDir && it->second.writable) {
      size_t end = static_cast<size_t>(it->second.pos) + len;
      if (it->second.rwBuf.size() < end) it->second.rwBuf.resize(end, 0);
      memcpy(it->second.rwBuf.data() + it->second.pos, wasmPtr(ptr), len);
      it->second.pos += len;
      it->second.dirty = true;
    }
    total += len;
  }
  if (!consoleLine.empty()) {
    while (!consoleLine.empty() && (consoleLine.back() == '\n' || consoleLine.back() == '\r')) {
      consoleLine.pop_back();
    }
    if (!consoleLine.empty()) logMsg("[woditor] %s", consoleLine.c_str());
  }
  if (it != g_fds.end()) flushOpenFd(it->second);
  writeWasmU32(nwrittenP, total);
  return 0;
}

u32 w2c_wasi__snapshot__preview1_fd_read(struct w2c_wasi__snapshot__preview1*,
                                         u32 fd, u32 iovs, u32 iovsLen, u32 nreadP) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end() || it->second.isDir) return 8;
  const auto& src = fdBytes(it->second);
  u32 total = 0;
  for (u32 i = 0; i < iovsLen; i++) {
    u32 ptr = readWasmU32(iovs + i * 8);
    u32 len = readWasmU32(iovs + i * 8 + 4);
    if (len == 0) continue;
    if (!wasmRange(ptr, len)) break;  // a bad buffer: stop here, like a short read
    size_t pos = static_cast<size_t>(std::max<int64_t>(0, it->second.pos));
    size_t avail = (pos < src.size()) ? std::min<size_t>(len, src.size() - pos) : 0;
    if (avail > 0) memcpy(wasmPtr(ptr), src.data() + pos, avail);
    it->second.pos = static_cast<int64_t>(pos + avail);
    total += static_cast<u32>(avail);
    if (avail < len) break;
  }
  writeWasmU32(nreadP, total);
  return 0;
}

u32 w2c_wasi__snapshot__preview1_fd_seek(struct w2c_wasi__snapshot__preview1*,
                                         u32 fd, u64 offset, u32 whence, u32 newOffP) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it == g_fds.end()) return 8;
  int64_t delta = static_cast<int64_t>(offset);
  if (it->second.isDir) {
    int64_t next = it->second.pos;
    if (whence == 0) next = delta;
    else if (whence == 1) next += delta;
    it->second.pos = std::max<int64_t>(0, next);
    writeWasmU64(newOffP, static_cast<uint64_t>(it->second.pos));
    return 0;
  }
  const size_t fsz = fdBytes(it->second).size();
  int64_t next = it->second.pos;
  if (whence == 0) next = delta;
  else if (whence == 1) next += delta;
  else if (whence == 2) next = static_cast<int64_t>(fsz) + delta;
  it->second.pos = std::max<int64_t>(0, next);
  writeWasmU64(newOffP, static_cast<uint64_t>(it->second.pos));
  return 0;
}

u32 w2c_wasi__snapshot__preview1_fd_close(struct w2c_wasi__snapshot__preview1*, u32 fd) {
  auto it = g_fds.find(static_cast<int>(fd));
  if (it != g_fds.end()) {
    flushOpenFd(it->second, true);
    g_fds.erase(it);
  }
  return 0;
}

u32 w2c_wasi__snapshot__preview1_fd_fdstat_get(struct w2c_wasi__snapshot__preview1*, u32 fd, u32 statP) {
  if (!wasmRange(statP, 24)) return 21;
  memset(wasmPtr(statP), 0, 24);
  auto it = g_fds.find(static_cast<int>(fd));
  wasmMem()[statP] = (fd <= 2) ? 2 : ((it != g_fds.end() && it->second.isDir) ? 3 : 4);
  return 0;
}

// Mirror Emscripten's getEnvStrings() defaults exactly: BrowserWoditor's startup code walks the
// environment, and an empty environ makes it take a different (heap-corrupting) path than in a browser.
static const std::vector<std::string>& emscriptenEnvStrings() {
  static const std::vector<std::string> env = {
      "USER=web_user", "LOGNAME=web_user", "PATH=/", "PWD=/", "HOME=/home/web_user",
      "LANG=" WOLF_ENV_LANG, "_=./this.program",
  };
  return env;
}
u32 w2c_wasi__snapshot__preview1_environ_sizes_get(struct w2c_wasi__snapshot__preview1*, u32 cntP, u32 szP) {
  u32 total = 0;
  for (const auto& s : emscriptenEnvStrings()) total += static_cast<u32>(s.size() + 1);
  writeWasmU32(cntP, static_cast<u32>(emscriptenEnvStrings().size()));
  writeWasmU32(szP, total);
  return 0;
}
u32 w2c_wasi__snapshot__preview1_environ_get(struct w2c_wasi__snapshot__preview1*, u32 environP, u32 bufP) {
  u32 off = 0, idx = 0;
  for (const auto& s : emscriptenEnvStrings()) {
    if (!wasmRange(environP + idx * 4, 4) || !wasmRange(bufP + off, s.size() + 1)) return 21;
    writeWasmU32(environP + idx * 4, bufP + off);
    memcpy(wasmPtr(bufP + off), s.c_str(), s.size() + 1);
    off += static_cast<u32>(s.size() + 1);
    idx++;
  }
  return 0;
}

u32 w2c_wasi__snapshot__preview1_clock_time_get(struct w2c_wasi__snapshot__preview1*,
                                                u32 clockId, u64, u32 outP) {
  if (clockId == 0) {
    struct timespec ts {};
    clock_gettime(CLOCK_REALTIME, &ts);
    writeWasmU64(outP, static_cast<uint64_t>(ts.tv_sec) * 1000000000ULL + static_cast<uint64_t>(ts.tv_nsec));
  } else {
    writeWasmU64(outP, armTicksToNs(armGetSystemTick() - g_bootTicks));
  }
  return 0;
}

// --- OpenAL & ALC Bindings ---
u32 w2c_env_alcOpenDevice(struct w2c_env*, u32) {
  if (!g_alDev) initOpenAlHost();
  return g_alDev ? 1u : 0u;
}
u32 w2c_env_alcCreateContext(struct w2c_env*, u32, u32) { return g_alCtx ? 1u : 0u; }
u32 w2c_env_alcMakeContextCurrent(struct w2c_env*, u32) { return g_alCtx ? 1u : 0u; }
void w2c_env_alcDestroyContext(struct w2c_env*, u32) {}
u32 w2c_env_alcCloseDevice(struct w2c_env*, u32) { return 1u; }
u32 w2c_env_alcGetString(struct w2c_env*, u32, u32 param) {
  const ALCchar* s = g_alDev ? alcGetString(g_alDev, static_cast<ALCenum>(param)) : "OpenAL Soft";
  return staticWasmStr(s ? s : "OpenAL Soft");
}
u32 w2c_env_alGetError(struct w2c_env*) { return g_alCtx ? static_cast<u32>(alGetError()) : 0u; }
void w2c_env_alGenBuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alGenBuffers(static_cast<ALsizei>(n), reinterpret_cast<ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alDeleteBuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alDeleteBuffers(static_cast<ALsizei>(n), reinterpret_cast<const ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alGenSources(struct w2c_env*, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alGenSources(static_cast<ALsizei>(n), reinterpret_cast<ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alDeleteSources(struct w2c_env*, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alDeleteSources(static_cast<ALsizei>(n), reinterpret_cast<const ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alBufferData(struct w2c_env*, u32 buf, u32 fmt, u32 dataP, u32 sz, u32 freq) {
  if (g_alCtx) {
    if (dataP && !wasmRange(dataP, sz)) return;
    alBufferData(buf, static_cast<ALenum>(fmt), dataP ? wasmPtr(dataP) : nullptr,
                 static_cast<ALsizei>(sz), static_cast<ALsizei>(freq));
  }
}
void w2c_env_alSourcePlay(struct w2c_env*, u32 src) { if (g_alCtx) alSourcePlay(src); }
void w2c_env_alSourceStop(struct w2c_env*, u32 src) { if (g_alCtx) alSourceStop(src); }
void w2c_env_alSourceQueueBuffers(struct w2c_env*, u32 src, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alSourceQueueBuffers(src, static_cast<ALsizei>(n), reinterpret_cast<const ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alSourceUnqueueBuffers(struct w2c_env*, u32 src, u32 n, u32 ptr) {
  if (g_alCtx && n > 0 && wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(ALuint))) {
    alSourceUnqueueBuffers(src, static_cast<ALsizei>(n), reinterpret_cast<ALuint*>(wasmPtr(ptr)));
  }
}
void w2c_env_alSourcef(struct w2c_env*, u32 src, u32 p, f32 v) {
  if (g_alCtx) alSourcef(src, static_cast<ALenum>(p), v);
}
void w2c_env_alSourcefv(struct w2c_env*, u32 src, u32 p, u32 ptr) {
  if (g_alCtx && wasmRange(ptr, 3 * sizeof(ALfloat))) {
    alSourcefv(src, static_cast<ALenum>(p), reinterpret_cast<const ALfloat*>(wasmPtr(ptr)));
  }
}
void w2c_env_alSourcei(struct w2c_env*, u32 src, u32 p, u32 v) {
  if (g_alCtx) alSourcei(src, static_cast<ALenum>(p), static_cast<ALint>(v));
}
void w2c_env_alGetSourcei(struct w2c_env*, u32 src, u32 p, u32 outP) {
  ALint val = 0;
  if (g_alCtx) alGetSourcei(src, static_cast<ALenum>(p), &val);
  writeWasmI32(outP, val);
}

// --- WebGL / EGL / OpenGL ES Bindings ---
u32 w2c_env_emscripten_webgl_create_context(struct w2c_env*, u32, u32) { return 1u; }
u32 w2c_env_emscripten_webgl_make_context_current(struct w2c_env*, u32) { return 0u; }
u32 w2c_env_eglMakeCurrent(struct w2c_env*, u32, u32, u32, u32) { return 1u; }
u32 w2c_env_eglDestroyContext(struct w2c_env*, u32, u32) { return 1u; }
u32 w2c_env_eglDestroySurface(struct w2c_env*, u32, u32) { return 1u; }
u32 w2c_env_eglTerminate(struct w2c_env*, u32) { return 1u; }
u32 w2c_env_eglQuerySurface(struct w2c_env*, u32, u32, u32 attr, u32 outP) {
  writeWasmI32(outP, (attr == 0x3057u) ? g_gameW : g_gameH);
  return 1u;
}

void w2c_env_glActiveTexture(struct w2c_env*, u32 t) { glActiveTexture(t); }
void w2c_env_glAttachShader(struct w2c_env*, u32 p, u32 s) { glAttachShader(p, s); }
void w2c_env_glBindBuffer(struct w2c_env*, u32 target, u32 buf) {
  if (target == GL_ARRAY_BUFFER) g_wasmArrayBuf = buf;
  else if (target == GL_ELEMENT_ARRAY_BUFFER) g_wasmElemBuf = buf;
  glBindBuffer(target, buf);
}
void w2c_env_glBindFramebuffer(struct w2c_env*, u32 target, u32 fbo) {
  if (target == GL_FRAMEBUFFER || target == GL_DRAW_FRAMEBUFFER) {
    g_wasmFbo = fbo;
  }
  glBindFramebuffer(target, fbo == 0 ? g_gameFbo : fbo);
}
void w2c_env_glBindRenderbuffer(struct w2c_env*, u32 target, u32 rbo) { glBindRenderbuffer(target, rbo); }
void w2c_env_glBindTexture(struct w2c_env*, u32 target, u32 tex) { glBindTexture(target, tex); }
void w2c_env_glBlendEquationSeparate(struct w2c_env*, u32 mRGB, u32 mA) { glBlendEquationSeparate(mRGB, mA); }
void w2c_env_glBlendFuncSeparate(struct w2c_env*, u32 sRGB, u32 dRGB, u32 sA, u32 dA) {
  glBlendFuncSeparate(sRGB, dRGB, sA, dA);
}
u32 w2c_env_glCheckFramebufferStatus(struct w2c_env*, u32 target) { return glCheckFramebufferStatus(target); }
void w2c_env_glClear(struct w2c_env*, u32 mask) {
  if (g_wasmFbo == 0) g_gameFrameDirty = true;
  glClear(mask);
}
void w2c_env_glClearColor(struct w2c_env*, f32 r, f32 g, f32 b, f32 a) { glClearColor(r, g, b, a); }
void w2c_env_glCompileShader(struct w2c_env*, u32 s) { glCompileShader(s); }
static uint64_t glMinPixelBytes(u32 w, u32 h, u32 fmt, u32 type) {
  if (w == 0 || h == 0) return 0;
  uint64_t bpp = 1;
  switch (type) {
    case GL_UNSIGNED_SHORT:
    case GL_SHORT:
    case GL_HALF_FLOAT:
      bpp = (fmt == GL_RGBA) ? 8 : (fmt == GL_RGB ? 6 : (fmt == GL_LUMINANCE_ALPHA || fmt == GL_RG ? 4 : 2));
      break;
    case GL_UNSIGNED_SHORT_5_6_5:
    case GL_UNSIGNED_SHORT_4_4_4_4:
    case GL_UNSIGNED_SHORT_5_5_5_1:
      bpp = 2;
      break;
    case GL_UNSIGNED_INT:
    case GL_INT:
    case GL_FLOAT:
      bpp = (fmt == GL_RGBA) ? 16 : (fmt == GL_RGB ? 12 : (fmt == GL_LUMINANCE_ALPHA || fmt == GL_RG ? 8 : 4));
      break;
    case GL_UNSIGNED_BYTE:
    case GL_BYTE:
    default:
      bpp = (fmt == GL_RGBA) ? 4 : (fmt == GL_RGB ? 3 : (fmt == GL_LUMINANCE_ALPHA || fmt == GL_RG ? 2 : 1));
      break;
  }
  return static_cast<uint64_t>(w) * static_cast<uint64_t>(h) * bpp;
}

void w2c_env_glCompressedTexImage2D(struct w2c_env*, u32 target, u32 level, u32 ifmt,
                                    u32 w, u32 h, u32 border, u32 sz, u32 dataP) {
  if (dataP && !wasmRange(dataP, sz)) return;
  glCompressedTexImage2D(target, static_cast<GLint>(level), ifmt, static_cast<GLsizei>(w),
                         static_cast<GLsizei>(h), static_cast<GLint>(border),
                         static_cast<GLsizei>(sz), dataP ? wasmPtr(dataP) : nullptr);
}
u32 w2c_env_glCreateProgram(struct w2c_env*) { return glCreateProgram(); }
u32 w2c_env_glCreateShader(struct w2c_env*, u32 type) { return glCreateShader(type); }
void w2c_env_glCullFace(struct w2c_env*, u32 mode) { glCullFace(mode); }
void w2c_env_glDeleteBuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  const auto* ids = reinterpret_cast<const GLuint*>(wasmPtr(ptr));
  for (u32 i = 0; i < n; i++) {
    if (ids[i] == g_wasmArrayBuf) g_wasmArrayBuf = 0;
    if (ids[i] == g_wasmElemBuf) g_wasmElemBuf = 0;
  }
  glDeleteBuffers(static_cast<GLsizei>(n), ids);
}
void w2c_env_glDeleteFramebuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  const auto* ids = reinterpret_cast<const GLuint*>(wasmPtr(ptr));
  for (u32 i = 0; i < n; i++) {
    if (ids[i] == g_wasmFbo) g_wasmFbo = 0;
  }
  glDeleteFramebuffers(static_cast<GLsizei>(n), ids);
}
void w2c_env_glDeleteProgram(struct w2c_env*, u32 p) { glDeleteProgram(p); }
void w2c_env_glDeleteRenderbuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  glDeleteRenderbuffers(static_cast<GLsizei>(n), reinterpret_cast<const GLuint*>(wasmPtr(ptr)));
}
void w2c_env_glDeleteShader(struct w2c_env*, u32 s) { glDeleteShader(s); }
void w2c_env_glDeleteTextures(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  glDeleteTextures(static_cast<GLsizei>(n), reinterpret_cast<const GLuint*>(wasmPtr(ptr)));
}
void w2c_env_glDepthFunc(struct w2c_env*, u32 fn) { glDepthFunc(fn); }
void w2c_env_glDepthMask(struct w2c_env*, u32 flag) { glDepthMask(flag ? GL_TRUE : GL_FALSE); }
void w2c_env_glDisable(struct w2c_env*, u32 cap) { glDisable(cap); }
void w2c_env_glDisableVertexAttribArray(struct w2c_env*, u32 idx) { glDisableVertexAttribArray(idx); }
void w2c_env_glDrawArrays(struct w2c_env*, u32 mode, u32 first, u32 count) {
  if (g_wasmFbo == 0) g_gameFrameDirty = true;
  glDrawArrays(mode, static_cast<GLint>(first), static_cast<GLsizei>(count));
}
void w2c_env_glDrawElements(struct w2c_env*, u32 mode, u32 count, u32 type, u32 indicesP) {
  if (!g_wasmElemBuf) {
    uint64_t idxSz = (type == GL_UNSIGNED_INT) ? 4 : (type == GL_UNSIGNED_SHORT ? 2 : 1);
    if (!wasmRange(indicesP, static_cast<uint64_t>(count) * idxSz)) return;
  }
  if (g_wasmFbo == 0) g_gameFrameDirty = true;
  const void* ptr = g_wasmElemBuf
      ? reinterpret_cast<const void*>(static_cast<uintptr_t>(indicesP))
      : reinterpret_cast<const void*>(wasmPtr(indicesP));
  glDrawElements(mode, static_cast<GLsizei>(count), type, ptr);
}
void w2c_env_glEnable(struct w2c_env*, u32 cap) { glEnable(cap); }
void w2c_env_glEnableVertexAttribArray(struct w2c_env*, u32 idx) { glEnableVertexAttribArray(idx); }
void w2c_env_glFramebufferRenderbuffer(struct w2c_env*, u32 t, u32 att, u32 rt, u32 rbo) {
  glFramebufferRenderbuffer(t, att, rt, rbo);
}
void w2c_env_glFramebufferTexture2D(struct w2c_env*, u32 t, u32 att, u32 tt, u32 tex, u32 lvl) {
  glFramebufferTexture2D(t, att, tt, tex, static_cast<GLint>(lvl));
}
void w2c_env_glFrontFace(struct w2c_env*, u32 mode) { glFrontFace(mode); }
void w2c_env_glGenFramebuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  glGenFramebuffers(static_cast<GLsizei>(n), reinterpret_cast<GLuint*>(wasmPtr(ptr)));
}
void w2c_env_glGenRenderbuffers(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  glGenRenderbuffers(static_cast<GLsizei>(n), reinterpret_cast<GLuint*>(wasmPtr(ptr)));
}
void w2c_env_glGenTextures(struct w2c_env*, u32 n, u32 ptr) {
  if (n == 0 || !wasmRange(ptr, static_cast<uint64_t>(n) * sizeof(GLuint))) return;
  glGenTextures(static_cast<GLsizei>(n), reinterpret_cast<GLuint*>(wasmPtr(ptr)));
}
u32 w2c_env_glGetAttribLocation(struct w2c_env*, u32 prog, u32 nameP) {
  std::string name = wasmCStr(nameP);
  return static_cast<u32>(glGetAttribLocation(prog, name.c_str()));
}
void w2c_env_glGetIntegerv(struct w2c_env*, u32 pname, u32 outP) {
  if (pname == GL_FRAMEBUFFER_BINDING) {
    writeWasmI32(outP, static_cast<int32_t>(g_wasmFbo));
    return;
  }
  if (!wasmRange(outP, 4 * sizeof(GLint)) && !wasmRange(outP, sizeof(GLint))) return;
  glGetIntegerv(pname, reinterpret_cast<GLint*>(wasmPtr(outP)));
}
void w2c_env_glGetShaderInfoLog(struct w2c_env*, u32 s, u32 maxLen, u32 lenP, u32 logP) {
  if (!wasmRange(logP, maxLen) || (lenP && !wasmRange(lenP, sizeof(GLsizei)))) return;
  glGetShaderInfoLog(s, static_cast<GLsizei>(maxLen),
                     lenP ? reinterpret_cast<GLsizei*>(wasmPtr(lenP)) : nullptr,
                     reinterpret_cast<GLchar*>(wasmPtr(logP)));
}
void w2c_env_glGetShaderiv(struct w2c_env*, u32 s, u32 pname, u32 outP) {
  if (!wasmRange(outP, sizeof(GLint))) return;
  glGetShaderiv(s, pname, reinterpret_cast<GLint*>(wasmPtr(outP)));
}
u32 w2c_env_glGetString(struct w2c_env*, u32 name) {
  const char* s = reinterpret_cast<const char*>(glGetString(name));
  return staticWasmStr(s ? s : "");
}
u32 w2c_env_glGetUniformLocation(struct w2c_env*, u32 prog, u32 nameP) {
  std::string name = wasmCStr(nameP);
  return static_cast<u32>(glGetUniformLocation(prog, name.c_str()));
}
void w2c_env_glLinkProgram(struct w2c_env*, u32 p) { glLinkProgram(p); }
void w2c_env_glPixelStorei(struct w2c_env*, u32 pname, u32 param) {
  glPixelStorei(pname, static_cast<GLint>(param));
}
void w2c_env_glReadPixels(struct w2c_env*, u32 x, u32 y, u32 w, u32 h, u32 fmt, u32 type, u32 pixP) {
  if (pixP && !wasmRange(pixP, glMinPixelBytes(w, h, fmt, type))) return;
  glReadPixels(static_cast<GLint>(x), static_cast<GLint>(y), static_cast<GLsizei>(w),
               static_cast<GLsizei>(h), fmt, type, pixP ? wasmPtr(pixP) : nullptr);
}
void w2c_env_glRenderbufferStorage(struct w2c_env*, u32 t, u32 ifmt, u32 w, u32 h) {
  if (ifmt == 0x84F9u) ifmt = GL_DEPTH24_STENCIL8;
  glRenderbufferStorage(t, ifmt, static_cast<GLsizei>(w), static_cast<GLsizei>(h));
}
void w2c_env_glShaderSource(struct w2c_env*, u32 s, u32 count, u32 strPtrArray, u32 lenArray) {
  if (count == 0 || count > 4096 || !wasmRange(strPtrArray, static_cast<uint64_t>(count) * 4)) return;
  if (lenArray && !wasmRange(lenArray, static_cast<uint64_t>(count) * sizeof(GLint))) return;
  const GLint* lens = lenArray ? reinterpret_cast<const GLint*>(wasmPtr(lenArray)) : nullptr;
  std::vector<std::string> safeStrs;
  std::vector<const GLchar*> ptrs(count);
  if (!lens) safeStrs.resize(count);
  for (u32 i = 0; i < count; i++) {
    u32 sp = readWasmU32(strPtrArray + i * 4);
    if (lens && lens[i] >= 0) {
      if (!wasmRange(sp, static_cast<uint64_t>(lens[i]))) return;
      ptrs[i] = reinterpret_cast<const GLchar*>(wasmPtr(sp));
    } else {
      if (!lens) {
        safeStrs[i] = wasmCStr(sp);
        ptrs[i] = safeStrs[i].c_str();
      } else {
        if (!wasmRange(sp, 1)) return;
        ptrs[i] = reinterpret_cast<const GLchar*>(wasmPtr(sp));
      }
    }
  }
  glShaderSource(s, static_cast<GLsizei>(count), ptrs.data(), lens);
}
void w2c_env_glTexImage2D(struct w2c_env*, u32 target, u32 lvl, u32 ifmt, u32 w, u32 h,
                          u32 border, u32 fmt, u32 type, u32 pixP) {
  if (pixP && !wasmRange(pixP, glMinPixelBytes(w, h, fmt, type))) return;
  // WebGL hands out an empty texture cleared to transparent black; native GLES leaves old GPU memory in it.
  // Games draw into such textures only partly (e.g. a button picture with an effect), so the rest showed
  // noise. Upload zeros instead (rows padded for any unpack alignment).
  const void* data = pixP ? wasmPtr(pixP) : nullptr;
  static std::vector<uint8_t> zeros;
  if (!pixP && w && h && w <= 8192 && h <= 8192) {
    const uint64_t need = glMinPixelBytes(w, h, fmt, type) + static_cast<uint64_t>(h) * 8 + 8;
    if (zeros.size() < need) zeros.assign(need, 0);
    data = zeros.data();
  }
  glTexImage2D(target, static_cast<GLint>(lvl), static_cast<GLint>(ifmt),
               static_cast<GLsizei>(w), static_cast<GLsizei>(h), static_cast<GLint>(border),
               fmt, type, data);
}
void w2c_env_glTexParameteri(struct w2c_env*, u32 t, u32 p, u32 v) { glTexParameteri(t, p, static_cast<GLint>(v)); }
void w2c_env_glTexSubImage2D(struct w2c_env*, u32 target, u32 lvl, u32 xo, u32 yo,
                             u32 w, u32 h, u32 fmt, u32 type, u32 pixP) {
  if (pixP && !wasmRange(pixP, glMinPixelBytes(w, h, fmt, type))) return;
  glTexSubImage2D(target, static_cast<GLint>(lvl), static_cast<GLint>(xo), static_cast<GLint>(yo),
                  static_cast<GLsizei>(w), static_cast<GLsizei>(h), fmt, type,
                  pixP ? wasmPtr(pixP) : nullptr);
}
void w2c_env_glUniform1f(struct w2c_env*, u32 loc, f32 v0) { glUniform1f(static_cast<GLint>(loc), v0); }
void w2c_env_glUniform1i(struct w2c_env*, u32 loc, u32 v0) { glUniform1i(static_cast<GLint>(loc), static_cast<GLint>(v0)); }
void w2c_env_glUniform2fv(struct w2c_env*, u32 loc, u32 cnt, u32 ptr) {
  if (cnt == 0 || !wasmRange(ptr, static_cast<uint64_t>(cnt) * 2 * sizeof(GLfloat))) return;
  glUniform2fv(static_cast<GLint>(loc), static_cast<GLsizei>(cnt), reinterpret_cast<const GLfloat*>(wasmPtr(ptr)));
}
void w2c_env_glUniform3fv(struct w2c_env*, u32 loc, u32 cnt, u32 ptr) {
  if (cnt == 0 || !wasmRange(ptr, static_cast<uint64_t>(cnt) * 3 * sizeof(GLfloat))) return;
  glUniform3fv(static_cast<GLint>(loc), static_cast<GLsizei>(cnt), reinterpret_cast<const GLfloat*>(wasmPtr(ptr)));
}
void w2c_env_glUniform4f(struct w2c_env*, u32 loc, f32 x, f32 y, f32 z, f32 w) {
  glUniform4f(static_cast<GLint>(loc), x, y, z, w);
}
void w2c_env_glUniform4fv(struct w2c_env*, u32 loc, u32 cnt, u32 ptr) {
  if (cnt == 0 || !wasmRange(ptr, static_cast<uint64_t>(cnt) * 4 * sizeof(GLfloat))) return;
  glUniform4fv(static_cast<GLint>(loc), static_cast<GLsizei>(cnt), reinterpret_cast<const GLfloat*>(wasmPtr(ptr)));
}
void w2c_env_glUseProgram(struct w2c_env*, u32 p) { glUseProgram(p); }
void w2c_env_glVertexAttribPointer(struct w2c_env*, u32 idx, u32 sz, u32 type, u32 norm, u32 stride, u32 ptr) {
  if (!g_wasmArrayBuf && !wasmRange(ptr, 4)) return;
  const void* hostPtr = g_wasmArrayBuf
      ? reinterpret_cast<const void*>(static_cast<uintptr_t>(ptr))
      : reinterpret_cast<const void*>(wasmPtr(ptr));
  glVertexAttribPointer(idx, static_cast<GLint>(sz), type, norm ? GL_TRUE : GL_FALSE,
                        static_cast<GLsizei>(stride), hostPtr);
}
void w2c_env_glViewport(struct w2c_env*, u32 x, u32 y, u32 w, u32 h) {
  glViewport(static_cast<GLint>(x), static_cast<GLint>(y), static_cast<GLsizei>(w), static_cast<GLsizei>(h));
}

// --- Emscripten C++ Exception & SjLj Runtime ---
inline bool validExcHeader(u32 excPtr) {
  return excPtr >= 24 && wasmRange(excPtr - 24, 24);
}

static void excInitHeader(u32 excPtr, u32 type, u32 destructor) {
  if (!validExcHeader(excPtr)) return;
  u32 p = excPtr - 24;
  writeWasmU32(p + 16, 0);
  writeWasmU32(p + 4, type);
  writeWasmU32(p + 8, destructor);
  wasmMem()[p + 12] = 0;
  wasmMem()[p + 13] = 0;
}

static u32 findMatchingCatchImpl(const u32* types, size_t n) {
  u32 thrown = g_excLast;
  if (!thrown || !validExcHeader(thrown)) { w2c_woditor_0x5Femscripten_tempret_set(&g_inst, 0); return 0; }
  u32 p = thrown - 24;
  writeWasmU32(p + 16, thrown);
  u32 thrownType = readWasmU32(p + 4);
  if (!thrownType) { w2c_woditor_0x5Femscripten_tempret_set(&g_inst, 0); return thrown; }
  for (size_t i = 0; i < n; i++) {
    u32 ct = types[i];
    if (ct == 0 || ct == thrownType ||
        w2c_woditor_0x5F_cxa_can_catch(&g_inst, ct, thrownType, p + 16) != 0) {
      w2c_woditor_0x5Femscripten_tempret_set(&g_inst, ct);
      return thrown;
    }
  }
  w2c_woditor_0x5Femscripten_tempret_set(&g_inst, thrownType);
  return thrown;
}

u32 w2c_env_llvm_eh_typeid_for(struct w2c_env*, u32 t) { return t; }

void w2c_env_0x5F_cxa_throw(struct w2c_env*, u32 ptr, u32 type, u32 destructor) {
  if (!validExcHeader(ptr)) failGame("The game threw an invalid exception");
  std::string rttiName = type ? wasmCStr(readWasmU32(type + 4)) : "(null)";
  logMsg("[__cxa_throw] ptr=%u type=%s jmpDepth=%d", ptr, rttiName.c_str(), g_jmpDepth);
  excInitHeader(ptr, type, destructor);
  w2c_woditor_0x5F_cxa_increment_exception_refcount(&g_inst, ptr);
  g_excLast = ptr;
  g_uncaughtExcCount++;
  unwindOrJump(JMP_CXA);
}

void w2c_env_0x5F_cxa_rethrow(struct w2c_env*) {
  if (g_excCaught.empty()) failGame("The game threw an exception again that is gone");
  u32 ptr = g_excCaught.back();
  if (!validExcHeader(ptr)) failGame("The game threw an invalid exception");
  u32 p = ptr - 24;
  wasmMem()[p + 13] = 1;
  wasmMem()[p + 12] = 0;
  g_uncaughtExcCount++;
  w2c_woditor_0x5F_cxa_increment_exception_refcount(&g_inst, ptr);
  g_excLast = ptr;
  unwindOrJump(JMP_CXA);
}

void w2c_env_0x5F_resumeException(struct w2c_env*, u32 ptr) {
  if (!g_excLast) g_excLast = ptr;
  unwindOrJump(JMP_CXA);
}

u32 w2c_env_0x5F_cxa_find_matching_catch_2(struct w2c_env*) { return findMatchingCatchImpl(nullptr, 0); }
u32 w2c_env_0x5F_cxa_find_matching_catch_3(struct w2c_env*, u32 a0) { return findMatchingCatchImpl(&a0, 1); }
u32 w2c_env_0x5F_cxa_find_matching_catch_4(struct w2c_env*, u32 a0, u32 a1) {
  u32 arr[2] = {a0, a1};
  return findMatchingCatchImpl(arr, 2);
}

u32 w2c_env_0x5F_cxa_begin_catch(struct w2c_env*, u32 ptr) {
  if (!validExcHeader(ptr)) return 0;
  u32 p = ptr - 24;
  if (!wasmMem()[p + 12]) {
    wasmMem()[p + 12] = 1;
    if (g_uncaughtExcCount > 0) g_uncaughtExcCount--;
  }
  wasmMem()[p + 13] = 0;
  g_excCaught.push_back(ptr);
  return w2c_woditor_0x5F_cxa_get_exception_ptr(&g_inst, ptr);
}

void w2c_env_0x5F_cxa_end_catch(struct w2c_env*) {
  w2c_woditor_setThrew(&g_inst, 0, 0);
  if (!g_excCaught.empty()) {
    u32 ptr = g_excCaught.back();
    g_excCaught.pop_back();
    if (ptr) w2c_woditor_0x5F_cxa_decrement_exception_refcount(&g_inst, ptr);
  }
  g_excLast = 0;
}

u32 w2c_env_0x5F_cxa_uncaught_exceptions(struct w2c_env*) { return g_uncaughtExcCount; }
void w2c_env_0x5Femscripten_throw_longjmp(struct w2c_env*) { unwindOrJump(JMP_LONGJMP); }

#define WOLF_UNPACK(...) __VA_ARGS__

#define WOLF_INVOKE_VOID(NAME, PARAMS, ARGS)                                 \
  void w2c_env_invoke_##NAME(struct w2c_env*, u32 idx WOLF_UNPACK PARAMS) {  \
    volatile u32 sp = w2c_woditor_emscripten_stack_get_current(&g_inst);     \
    if (g_jmpDepth >= MAX_JMP_DEPTH) failGame("Too many nested calls");                               \
    int j = setjmp(g_jmpStack[g_jmpDepth++]);                                \
    if (j == 0) {                                                            \
      w2c_woditor_dynCall_##NAME(&g_inst, idx WOLF_UNPACK ARGS);             \
      g_jmpDepth--;                                                          \
    } else {                                                                 \
      w2c_woditor_0x5Femscripten_stack_restore(&g_inst, sp);                 \
      w2c_woditor_setThrew(&g_inst, 1, 0);                                   \
    }                                                                        \
  }

#define WOLF_INVOKE_RET(RTYPE, ZERO, NAME, PARAMS, ARGS)                     \
  RTYPE w2c_env_invoke_##NAME(struct w2c_env*, u32 idx WOLF_UNPACK PARAMS) { \
    volatile u32 sp = w2c_woditor_emscripten_stack_get_current(&g_inst);     \
    if (g_jmpDepth >= MAX_JMP_DEPTH) failGame("Too many nested calls");                               \
    int j = setjmp(g_jmpStack[g_jmpDepth++]);                                \
    if (j == 0) {                                                            \
      RTYPE r = w2c_woditor_dynCall_##NAME(&g_inst, idx WOLF_UNPACK ARGS);   \
      g_jmpDepth--;                                                          \
      return r;                                                              \
    } else {                                                                 \
      w2c_woditor_0x5Femscripten_stack_restore(&g_inst, sp);                 \
      w2c_woditor_setThrew(&g_inst, 1, 0);                                   \
      return ZERO;                                                           \
    }                                                                        \
  }

WOLF_INVOKE_RET(u32, 0u, i, (), ())
WOLF_INVOKE_RET(u32, 0u, iffddiiii, (, f32 a, f32 b, f64 c, f64 d, u32 e, u32 f, u32 g, u32 h), (, a, b, c, d, e, f, g, h))
WOLF_INVOKE_RET(u32, 0u, iffffffffii, (, f32 a, f32 b, f32 c, f32 d, f32 e, f32 f, f32 g, f32 h, u32 i, u32 k), (, a, b, c, d, e, f, g, h, i, k))
WOLF_INVOKE_RET(u32, 0u, ii, (, u32 a), (, a))
WOLF_INVOKE_RET(u32, 0u, iii, (, u32 a, u32 b), (, a, b))
WOLF_INVOKE_RET(u32, 0u, iiidddiiii, (, u32 a, u32 b, f64 c, f64 d, f64 e, u32 f, u32 g, u32 h, u32 i), (, a, b, c, d, e, f, g, h, i))
WOLF_INVOKE_RET(u32, 0u, iiii, (, u32 a, u32 b, u32 c), (, a, b, c))
WOLF_INVOKE_RET(u32, 0u, iiiii, (, u32 a, u32 b, u32 c, u32 d), (, a, b, c, d))
WOLF_INVOKE_RET(u32, 0u, iiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e), (, a, b, c, d, e))
WOLF_INVOKE_RET(u32, 0u, iiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f), (, a, b, c, d, e, f))
WOLF_INVOKE_RET(u32, 0u, iiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g), (, a, b, c, d, e, f, g))
WOLF_INVOKE_RET(u32, 0u, iiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h), (, a, b, c, d, e, f, g, h))
WOLF_INVOKE_RET(u32, 0u, iiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i), (, a, b, c, d, e, f, g, h, i))
WOLF_INVOKE_RET(u32, 0u, iiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l), (, a, b, c, d, e, f, g, h, i, k, l))
WOLF_INVOKE_RET(u32, 0u, iiiiij, (, u32 a, u32 b, u32 c, u32 d, u64 e), (, a, b, c, d, e))
WOLF_INVOKE_RET(u32, 0u, iiiij, (, u32 a, u32 b, u32 c, u64 d), (, a, b, c, d))
WOLF_INVOKE_RET(u32, 0u, iiij, (, u32 a, u32 b, u64 c), (, a, b, c))
WOLF_INVOKE_RET(u32, 0u, iiijiiii, (, u32 a, u32 b, u64 c, u32 d, u32 e, u32 f, u32 g), (, a, b, c, d, e, f, g))
WOLF_INVOKE_RET(u32, 0u, iij, (, u32 a, u64 b), (, a, b))
WOLF_INVOKE_RET(u32, 0u, iiji, (, u32 a, u64 b, u32 c), (, a, b, c))
WOLF_INVOKE_RET(u64, 0ULL, ji, (, u32 a), (, a))

WOLF_INVOKE_VOID(v, (), ())
WOLF_INVOKE_VOID(vd, (, f64 a), (, a))
WOLF_INVOKE_VOID(vi, (, u32 a), (, a))
WOLF_INVOKE_VOID(vii, (, u32 a, u32 b), (, a, b))
WOLF_INVOKE_VOID(viiddd, (, u32 a, u32 b, f64 c, f64 d, f64 e), (, a, b, c, d, e))
WOLF_INVOKE_VOID(viii, (, u32 a, u32 b, u32 c), (, a, b, c))
WOLF_INVOKE_VOID(viiidd, (, u32 a, u32 b, u32 c, f64 d, f64 e), (, a, b, c, d, e))
WOLF_INVOKE_VOID(viiii, (, u32 a, u32 b, u32 c, u32 d), (, a, b, c, d))
WOLF_INVOKE_VOID(viiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e), (, a, b, c, d, e))
WOLF_INVOKE_VOID(viiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f), (, a, b, c, d, e, f))
WOLF_INVOKE_VOID(viiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g), (, a, b, c, d, e, f, g))
WOLF_INVOKE_VOID(viiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h), (, a, b, c, d, e, f, g, h))
WOLF_INVOKE_VOID(viiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i), (, a, b, c, d, e, f, g, h, i))
WOLF_INVOKE_VOID(viiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k), (, a, b, c, d, e, f, g, h, i, k))
WOLF_INVOKE_VOID(viiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l), (, a, b, c, d, e, f, g, h, i, k, l))
WOLF_INVOKE_VOID(viiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n), (, a, b, c, d, e, f, g, h, i, k, l, m, n))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q, u32 r, u32 s), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q, r, s))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q, u32 r, u32 s, u32 t), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q, r, s, t))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q, u32 r, u32 s, u32 t, u32 u, u32 v), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q, r, s, t, u, v))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q, u32 r, u32 s, u32 t, u32 u, u32 v, u32 w, u32 x, u32 y), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y))
WOLF_INVOKE_VOID(viiiiiiiiiiiiiiiiiiiiiiiiii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g, u32 h, u32 i, u32 k, u32 l, u32 m, u32 n, u32 o, u32 p, u32 q, u32 r, u32 s, u32 t, u32 u, u32 v, u32 w, u32 x, u32 y, u32 z, u32 z2), (, a, b, c, d, e, f, g, h, i, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y, z, z2))
WOLF_INVOKE_VOID(viiiiijjii, (, u32 a, u32 b, u32 c, u32 d, u32 e, u64 f, u64 g, u32 h, u32 i), (, a, b, c, d, e, f, g, h, i))
WOLF_INVOKE_VOID(viiij, (, u32 a, u32 b, u32 c, u64 d), (, a, b, c, d))
WOLF_INVOKE_VOID(vijj, (, u32 a, u64 b, u64 c), (, a, b, c))
WOLF_INVOKE_VOID(vji, (, u64 a, u32 b), (, a, b))

} // extern "C"

// ============================================================================
// Switch 2 Entrypoint
// ============================================================================
int main(int argc, char* argv[]) {
  g_bootTicks = armGetSystemTick();

  g_selfNro = (argc > 0 && argv[0] && argv[0][0])
      ? normalizeSdmcPath(argv[0])
      : "sdmc:/switch/SW2RPGMGL/engines/wolf-engine-switch2.nro";

  std::string selfDir = dirNameOf(g_selfNro);
  if (selfDir.size() > 8 && toLower(selfDir.substr(selfDir.size() - 8)) == "/engines") {
    g_launcherDir = dirNameOf(selfDir);
  } else {
    g_launcherDir = selfDir;
  }

  if (argc > 1 && argv[1] && argv[1][0]) {
    g_gameDir = normalizeSdmcPath(argv[1]);
  } else {
    g_gameDir = g_launcherDir;
  }
  if (argc > 2 && argv[2] && argv[2][0]) {
    g_returnNro = normalizeSdmcPath(argv[2]);
  } else {
    std::string cand = g_launcherDir + "/SW2RPGMGL.nro";
    struct stat st {};
    if (stat(cand.c_str(), &st) == 0 && S_ISREG(st.st_mode)) {
      g_returnNro = cand;
    }
  }

  {
    size_t sl = g_gameDir.rfind('/');
    std::string rawName = (sl == std::string::npos) ? g_gameDir : g_gameDir.substr(sl + 1);
    std::string pid;
    for (unsigned char c : rawName) {
      if (std::isalnum(c)) pid.push_back(static_cast<char>(std::tolower(c)));
      else if (c == '-' || c == '_') pid.push_back(static_cast<char>(c));
    }
    g_projectId = pid.empty() ? "wolfgame" : pid;
    g_loadingTitle = rawName;
  }

  mkdirsHost(g_launcherDir + "/log");
  g_logFile = fopen((g_launcherDir + "/log/wolf.log").c_str(), "wb");
  crashlog::init(g_launcherDir + "/log", g_loadingTitle);
  {
    // Basic / Advanced log, before anything else is written
    // the game's own setting, else the launcher-wide one (X menu "Log (All Games)": <launcherDir>/sw2rpgmgl.json)
    sw2json::JVal settings;
    std::string source;
    const sw2json::JVal* lv = nullptr;
    if (readGameSettings(g_gameDir, settings, source)) lv = sw2json::jsonGet(settings, "log");
    sw2json::JVal all;
    std::string allSource;
    if (!lv && readGameSettings(g_launcherDir, all, allSource)) lv = sw2json::jsonGet(all, "log");
    g_logAdvanced = lv && lv->type == sw2json::JVal::Str && lv->s == "advanced";
  }
  logMsg("=== SW2RPGMGL v" SW2RPGMGL_VERSION " — WOLF RPG Editor Engine (wolf.log) ===");
  if (g_logAdvanced) logMsg("[log] advanced log on");
  logMsg("gameTitle:   %s", g_loadingTitle.c_str());
  logMsg("selfNro:     %s", g_selfNro.c_str());
  logMsg("launcherDir: %s", g_launcherDir.c_str());
  logMsg("gameDir:     %s", g_gameDir.c_str());
#ifdef __SWITCH__
  if (*sw2zip_status()) logMsg("%s", sw2zip_status());
#endif
  loadButtonMap(g_gameDir);
  logMsg("returnNro:   %s", g_returnNro.c_str());
  logMsg("projectId:   %s", g_projectId.c_str());

  Result romRc = romfsInit();
  if (R_FAILED(romRc)) {
    logMsg("[romfs] WARNING: romfsInit failed: 0x%x", romRc);
  }

  Result plRc = plInitialize(PlServiceType_User);
  PlFontData stdFont {};
  if (R_SUCCEEDED(plRc) && R_SUCCEEDED(plGetSharedFontByType(&stdFont, PlSharedFontType_Standard))) {
    g_font.initFromSharedFont(stdFont);
  }

  if (!initEglSwitch2()) {
    logMsg("[FATAL] initEglSwitch2 failed!");
    crashlog::tellLauncher("the WOLF engine could not open the screen (log/wolf.log)");
    if (!g_returnNro.empty() && envHasNextLoad()) envSetNextLoad(g_returnNro.c_str(), ("\"" + g_returnNro + "\"").c_str());
    g_font.shutdown();
    if (R_SUCCEEDED(plRc)) plExit();
    if (R_SUCCEEDED(romRc)) romfsExit();
    if (g_logFile) fclose(g_logFile);
    return 1;
  }

  initSwitchPads();
  loadInputMode();

  renderBootLoadingFrame(0.15f, "Mounting WOLF RPG archives in memory\xE2\x80\xA6", g_gameDir);
  g_vfs.init(g_gameDir, "romfs:", g_projectId);
  logMsg("[vfs] Mounted %d archive file(s) from %s (zero SD extraction)",
         g_vfs.indexedArchiveFiles(), g_gameDir.c_str());
  for (const auto& n : g_vfs.unreadableArchives()) logMsg("[vfs] WARNING: could not read %s (unknown protection, or damaged)", n.c_str());
  if (g_vfs.ftpSafeAliases() > 0) {
    logMsg("[vfs] _jp_map.txt: restored %d FTP-safe filename(s) to their original names", g_vfs.ftpSafeAliases());
  }

  renderBootLoadingFrame(0.40f, "Starting BrowserWoditor runtime\xE2\x80\xA6",
                         std::to_string(g_vfs.indexedArchiveFiles()) + " archive file(s) mounted from " + g_gameDir);

  initOpenAlHost();
  loadVolume();

  wasm_rt_init();
  wasm2c_woditor_instantiate(&g_inst, &g_env, &g_wasi);
  g_wasmReady = true;

  logMsg("[wasm2c] Calling __wasm_call_ctors + main(0, 0) (mem=%llu MiB)...",
         static_cast<unsigned long long>(g_inst.w2c_memory.size / (1024 * 1024)));

  g_hasTopJmp = true;
  int bootJmp = setjmp(g_topJmp);
  if (bootJmp == 0) {
    w2c_woditor_0x5F_wasm_call_ctors(&g_inst);
    w2c_woditor_main(&g_inst, 0, 0);
  } else if (bootJmp == JMP_MAIN_LOOP_UNWIND) {
    logMsg("[wasm2c] Main loop registered (fn=%u); entering 60 Hz Switch 2 frame loop", g_mainLoopFn);
  } else {
    logMsg("[wasm2c] Early exit jump (%d)", bootJmp);
    if (!g_shouldExit) setCrashReason("The game threw an error it did not handle");
  }
  if (g_mainLoopFn == 0 && !g_shouldExit) setCrashReason("The game program ended while starting");

  while (appletMainLoop() && !g_shouldExit && g_mainLoopFn != 0) {
    pollSwitchInput();
    if (g_shouldExit) break;

    if (g_quickMenuOpen || g_mainLoopPaused) {
      presentGameAndOverlay();
      continue;
    }

    int frameJmp = setjmp(g_topJmp);
    if (frameJmp == 0) {
      ++g_engineFrame;
      w2c_woditor_dynCall_v(&g_inst, g_mainLoopFn);
      if (g_allowKeysAfterFrame) allowKeysAfterLoad();
    } else {
      logMsg("[wasm2c] Frame loop exited via jump (%d)", frameJmp);
      if (!g_shouldExit) setCrashReason("The game threw an error it did not handle");
      break;
    }
    if (g_shouldExit) break;

    presentGameAndOverlay();
  }

  g_hasTopJmp = false;
  saveVolume();
  if (!g_crashReason.empty()) {
    if (g_alCtx) alListenerf(AL_GAIN, 0.0f);
    showCrashScreen();
  }
  logMsg("[shutdown] Cleaning up files, VFS, audio, and EGL (returnToLauncher=%d)...",
         g_returnToLauncher ? 1 : 0);

  for (auto& [fd, ofd] : g_fds) {
    flushOpenFd(ofd, true);
  }
  g_fds.clear();
  g_vfs.shutdown();

  if (g_wasmReady) {
    wasm2c_woditor_free(&g_inst);
    wasm_rt_free();
    g_wasmReady = false;
  }

  shutdownOpenAlHost();
  shutdownEgl();
  nwindowReleaseVi2Layer(nwindowGetDefault());
  g_font.shutdown();
  if (R_SUCCEEDED(plRc)) plExit();
  if (R_SUCCEEDED(romRc)) romfsExit();

  if (g_returnToLauncher && !g_returnNro.empty() && envHasNextLoad()) {
    std::string args = "\"" + g_returnNro + "\"";
    Result hrc = envSetNextLoad(g_returnNro.c_str(), args.c_str());
    logMsg("[handoff] envSetNextLoad(%s) -> 0x%x", g_returnNro.c_str(), hrc);
  }

  if (g_logFile) fclose(g_logFile);
  return 0;
}
