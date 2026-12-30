// Log of a native crash (not one the translated game code reports itself: main.cpp shows those on screen).
// The Switch closes the program right after the handler, so it only writes:
//   <launcher>/log/crash.log     where it crashed (appended)
//   <launcher>/log/crashed.txt   one line for the launcher, which shows it at its next start and deletes the file
// The handler allocates nothing and uses the file system service directly: the heap may be broken.
#pragma once
#ifdef __SWITCH__
#include <cstdio>
#include <cstring>
#include <string>
#include <switch.h>

extern "C" {
extern char _start[];  // module base
alignas(16) u8 __nx_exception_stack[0x8000];
u64 __nx_exception_stack_size = sizeof(__nx_exception_stack);
void __libnx_exception_handler(ThreadExceptionDump* ctx);
}

namespace crashlog {
char g_dir[512] = "/switch/SW2RPGMGL/log";  // without "sdmc:"
char g_title[128] = "?";
char g_text[4096];
u32 g_busy = 0;

inline void init(const std::string& logDir, const std::string& title) {
  const size_t colon = logDir.find(":/");
  snprintf(g_dir, sizeof(g_dir), "%s", logDir.c_str() + (colon == std::string::npos ? 0 : colon + 1));
  snprintf(g_title, sizeof(g_title), "%s", title.c_str());
}

inline void write(const char* name, const char* text, size_t len, bool append) {
  FsFileSystem* fs = fsdevGetDeviceFileSystem("sdmc");
  if (!fs) return;
  static char path[FS_MAX_PATH];
  memset(path, 0, sizeof(path));
  snprintf(path, sizeof(path), "%s/%s", g_dir, name);
  fsFsCreateFile(fs, path, 0, 0);  // fails harmlessly when it exists
  FsFile f;
  if (R_FAILED(fsFsOpenFile(fs, path, FsOpenMode_Write | FsOpenMode_Append, &f))) return;
  s64 at = 0;
  fsFileGetSize(&f, &at);
  if ((!append || at > 64 * 1024) && R_SUCCEEDED(fsFileSetSize(&f, 0))) at = 0;
  fsFileWrite(&f, at, text, len, FsWriteOption_Flush);
  fsFileClose(&f);
}

// One line for the launcher (also used when the screen could not be opened).
inline void tellLauncher(const char* what) {
  const int n = snprintf(g_text, sizeof(g_text), "%s: %s\n", g_title, what);
  write("crashed.txt", g_text, n < 0 ? 0 : n >= static_cast<int>(sizeof(g_text)) ? sizeof(g_text) - 1 : n, false);
}

inline bool readable(u64 addr, u64 size) {
  MemoryInfo mi;
  u32 page;
  return !(addr & 7) && R_SUCCEEDED(svcQueryMemory(&mi, &page, addr)) && (mi.perm & Perm_R) &&
         addr + size <= mi.addr + mi.size;
}
}  // namespace crashlog

extern "C" void __libnx_exception_handler(ThreadExceptionDump* ctx) {
  using namespace crashlog;
  if (__atomic_exchange_n(&g_busy, 1u, __ATOMIC_SEQ_CST)) return;  // crashed while writing, or a second thread
  tellLauncher("the WOLF engine crashed (log/crash.log)");
  const u64 base = reinterpret_cast<u64>(_start);
  size_t n = 0;
  auto put = [&n](const char* fmt, auto... v) {
    if (n >= sizeof(g_text) - 1) return;
    const int r = snprintf(g_text + n, sizeof(g_text) - n, fmt, v...);
    if (r > 0) n += static_cast<size_t>(r);
    if (n > sizeof(g_text) - 1) n = sizeof(g_text) - 1;
  };
  put("\n!! WOLF engine crash  v%s  build=%s\ngame=%s\n", SW2RPGMGL_VERSION, __DATE__ " " __TIME__, g_title);
  put("type=0x%x esr=0x%x far=0x%lx sp=0x%lx\n", static_cast<unsigned>(ctx->error_desc),
      static_cast<unsigned>(ctx->esr), static_cast<unsigned long>(ctx->far.x), static_cast<unsigned long>(ctx->sp.x));
  put("pc wolf+0x%lx\nlr wolf+0x%lx\n", static_cast<unsigned long>(ctx->pc.x - base),
      static_cast<unsigned long>(ctx->lr.x - base));
  u64 fp = ctx->fp.x;
  for (int i = 0; i < 24 && fp && readable(fp, 16); i++) {
    const u64* frame = reinterpret_cast<const u64*>(fp);
    put("#%d wolf+0x%lx\n", i, static_cast<unsigned long>(frame[1] - base));
    if (frame[0] <= fp) break;
    fp = frame[0];
  }
  write("crash.log", g_text, n, true);
}

// libounce's exception entry first pushes registers onto the stack that just crashed; when that stack is full (endless
// recursion in the game code) it crashes again and nothing is written. -Wl,--wrap=__libnx_exception_entry: start on
// the exception stack instead (as in nxjs-switch2/source/crash-switch.cc).
__asm__(".section .text.__wrap___libnx_exception_entry,\"ax\",%progbits\n"
        ".align 2\n"
        ".global __wrap___libnx_exception_entry\n"
        ".type __wrap___libnx_exception_entry, %function\n"
        "__wrap___libnx_exception_entry:\n"
        "  adrp x2, __nx_exception_stack\n"
        "  add x2, x2, :lo12:__nx_exception_stack\n"
        "  add x2, x2, #8, lsl #12\n"  // sizeof(__nx_exception_stack)
        "  mov sp, x2\n"
        "  b __real___libnx_exception_entry\n"
        ".size __wrap___libnx_exception_entry, . - __wrap___libnx_exception_entry\n"
        ".text\n");
static_assert(sizeof(__nx_exception_stack) == 8 << 12, "the size in __wrap___libnx_exception_entry");
#endif
