// Native crash log, written only when the runtime crashes: a crash in C++ code never reaches the JS log.
// The handlers allocate nothing and use the file system service directly: the heap may be corrupt.
#include "crash-switch.h"
#include "jit-publish-switch2.h"
#include "main-stack-switch2.h"
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <switch.h>

extern "C" {
extern char _start[]; // module base
extern char __bss_end__[];
alignas(16) u8 __nx_exception_stack[0x8000];
u64 __nx_exception_stack_size = sizeof(__nx_exception_stack);
u32 __nx_exception_ignoredebug = 1; // else libounce skips the handler while anything is attached as a debugger
void __libnx_exception_handler(ThreadExceptionDump *ctx);
}

namespace {
const char *const LOG_PATH = "/switch/SW2RPGMGL/log/crash.log";
#ifdef SW2_EXIT_LOG
const char *const EXIT_LOG_PATH = "/switch/SW2RPGMGL/log/exit.log";
#endif
constexpr s64 LOG_LIMIT = 64 * 1024;
constexpr uintptr_t MAX_MODULE_SIZE = 0x10000000;
const char *volatile g_stage = "boot";
char g_game[160] = "?";
u64 g_start_tick, g_last_frame_tick, g_last_gap_end_tick;
u32 g_gaps;
u64 g_longest_gap_ms;
u32 g_crashing;
char g_buf[8192];

void write_log(const char *text, size_t len) {
	FsFileSystem *fs = fsdevGetDeviceFileSystem("sdmc");
	if (!fs)
		return;
	fsFsCreateFile(fs, LOG_PATH, 0, 0); // fails harmlessly when it exists
	FsFile f;
	if (R_FAILED(fsFsOpenFile(fs, LOG_PATH, FsOpenMode_Write | FsOpenMode_Append, &f)))
		return;
	s64 size = 0;
	fsFileGetSize(&f, &size);
	if (size > LOG_LIMIT && R_SUCCEEDED(fsFileSetSize(&f, 0)))
		size = 0;
	fsFileWrite(&f, size, text, len, FsWriteOption_Flush);
	fsFileClose(&f);
}

unsigned long ms_since(u64 tick) {
	return tick ? (unsigned long)(armTicksToNs(armGetSystemTick() - tick) / 1000000ull) : 0;
}

uintptr_t module_base() { return (uintptr_t)_start; }

bool in_module(uintptr_t addr) { return addr > module_base() && addr - module_base() < MAX_MODULE_SIZE; }

u32 perm_of(uintptr_t addr, uintptr_t *end) {
	MemoryInfo mi;
	u32 page;
	if (R_FAILED(svcQueryMemory(&mi, &page, addr)))
		return 0;
	if (end)
		*end = mi.addr + mi.size;
	return mi.perm;
}

// Readable right now? (a wild pointer must not crash the handler)
bool readable(uintptr_t addr, size_t size) {
	uintptr_t end = 0;
	return !(addr & 7) && (perm_of(addr, &end) & Perm_R) && addr + size <= end;
}

void put(size_t &n, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void put(size_t &n, const char *fmt, ...) {
	if (n >= sizeof(g_buf) - 1)
		return;
	va_list ap;
	va_start(ap, fmt);
	const int r = vsnprintf(g_buf + n, sizeof(g_buf) - n, fmt, ap);
	va_end(ap);
	if (r > 0)
		n += (size_t)r;
	if (n > sizeof(g_buf) - 1)
		n = sizeof(g_buf) - 1;
}

void put_code(size_t &n, const char *name, uintptr_t addr) {
	if (in_module(addr))
		put(n, "%s nxjs+0x%lx\n", name, (unsigned long)(addr - module_base()));
	else
		put(n, "%s 0x%lx\n", name, (unsigned long)addr);
}

void report(const char *kind, uintptr_t pc, uintptr_t lr, uintptr_t fp, uintptr_t sp, const char *extra) {
	size_t n = 0;
	put(n, "\n!! %s  build=" __DATE__ " " __TIME__ "\n", kind);
	put(n, "game=%s\nstage=%s uptime=%lums gaps=%u longest=%lums since_last_gap=%lums\n", g_game, g_stage,
	    ms_since(g_start_tick), (unsigned)g_gaps, (unsigned long)g_longest_gap_ms,
	    ms_since(g_last_gap_end_tick));
	put(n, "%s", extra);
	put_code(n, "pc", pc);
	put_code(n, "lr", lr);
	put(n, "fp=0x%lx sp=0x%lx base=0x%lx\n", (unsigned long)fp, (unsigned long)sp, (unsigned long)module_base());
	write_log(g_buf, n); // the important part first, in case the walk below goes wrong
	n = 0;
	for (int i = 0; i < 32 && readable(fp, 16); i++) {
		const uintptr_t next = ((uintptr_t *)fp)[0], ret = ((uintptr_t *)fp)[1];
		if (!ret)
			break;
		put_code(n, " frame", ret);
		if (next <= fp)
			break;
		fp = next;
	}
	// V8 and Skia do not keep frame pointers: list code addresses found on the stack as well.
	uintptr_t end = 0;
	sp &= ~(uintptr_t)7;
	if (perm_of(sp, &end) & Perm_R) {
		int found = 0;
		for (uintptr_t a = sp; a < sp + 0x3000 && a + 8 <= end && found < 48; a += 8) {
			const uintptr_t v = *(uintptr_t *)a;
			if (in_module(v) && !(v & 3) && (perm_of(v, nullptr) & Perm_X)) {
				put_code(n, " stack", v);
				found++;
			}
		}
	}
	write_log(g_buf, n);
}
} // namespace

#ifdef SW2_EXIT_LOG
static s64 g_free_threads = -1; // at the start of the program

static s64 free_threads() {
	u64 n = 0;
	return R_SUCCEEDED(svcGetInfo(&n, InfoType_FreeThreadCount, CUR_PROCESS_HANDLE, 0)) ? (s64)n : -1;
}
#endif

extern "C" void nx_native_log_init(int argc, char **argv) {
	g_start_tick = armGetSystemTick();
#ifdef SW2_EXIT_LOG
	g_free_threads = free_threads();
#endif
	// argv: [engine, engine, game directory, return NRO]
	const char *game = argc > 2 && argv[2] ? argv[2] : (argc > 0 && argv[0] ? argv[0] : "?");
	snprintf(g_game, sizeof(g_game), "%s", game);
}

extern "C" void __real_fsdevUnmountAll(void);
#ifdef SW2_EXIT_LOG
// The steps of each exit, each flushed to the SD card at once: a crash after the console log is closed, or in the
// loader, leaves nothing else behind. The last line of an exit is the step that did not finish.
extern "C" void nx_exit_log(const char *text) {
	static FsFile file;
	static s64 at = -1; // not open yet
	static u64 start;
	FsFileSystem *fs = fsdevGetDeviceFileSystem("sdmc");
	if (!fs)
		return;
	if (at < 0) {
		start = armGetSystemTick();
		fsFsCreateFile(fs, EXIT_LOG_PATH, 0, 0); // fails harmlessly when it exists
	}
	// Opened for each line: an open file would outlive the exit.
	if (R_FAILED(fsFsOpenFile(fs, EXIT_LOG_PATH, FsOpenMode_Write | FsOpenMode_Append, &file)))
		return;
	char line[320];
	int n = 0;
	if (at < 0) {
		if (R_FAILED(fsFileGetSize(&file, &at)) || (at > LOG_LIMIT && R_SUCCEEDED(fsFileSetSize(&file, 0))))
			at = 0;
		n = snprintf(line, sizeof(line), "\n== exit, jit=%s game=%s\n", sw2_jit_active() ? "on" : "off", g_game);
	}
	n += snprintf(line + n, sizeof(line) - n, "[%lums] %s\n", ms_since(start), text);
	if (n >= (int)sizeof(line))
		n = sizeof(line) - 1;
	if (R_SUCCEEDED(fsFileWrite(&file, at, line, n, FsWriteOption_Flush)))
		at += n;
	fsFileClose(&file);
}

// What the loader finds when it takes the program out of memory. Pages of the program that something still holds
// (attributes, IPC, a device) make that fail, and the loader then ends the process without a word.
static void log_leftovers() {
	char line[200];
	snprintf(line, sizeof(line), "threads: %ld left", (long)(g_free_threads - free_threads()));
	nx_exit_log(line);
	snprintf(line, sizeof(line), "main stack: %lu KiB used at most", (unsigned long)(nx_main_stack_used() >> 10));
	nx_exit_log(line);
	const u64 base = module_base();
	MemoryInfo mi;
	u32 page;
	int listed = 0, held = 0;
	for (u64 a = 0; R_SUCCEEDED(svcQueryMemory(&mi, &page, a)); a = mi.addr + mi.size) {
		const bool image = (mi.type & 0xff) != MemType_Unmapped && mi.addr >= base && mi.addr < base + (u64)(__bss_end__ - _start);
		const bool locked = mi.attr || mi.ipc_refcount || mi.device_refcount;
		held += locked;
		if ((image || locked) && listed < 40) {
			listed++;
			snprintf(line, sizeof(line), "%s 0x%lx size=0x%lx type=0x%x attr=0x%x perm=0x%x ipc=%u dev=%u", image ? "image" : "held ",
			         (unsigned long)mi.addr, (unsigned long)mi.size, mi.type, mi.attr, mi.perm, mi.ipc_refcount,
			         mi.device_refcount);
			nx_exit_log(line);
		}
		if (mi.addr + mi.size <= a)
			break;
	}
	snprintf(line, sizeof(line), "held blocks: %d", held);
	nx_exit_log(line);
}

// libnx's __appExit: first userAppExit, then the graphics, then this, then the last services.
extern "C" void userAppExit(void) { nx_exit_log("static destructors done"); }
extern "C" void __wrap_fsdevUnmountAll(void) {
	nx_exit_log("graphics closed");
	log_leftovers();
	nx_exit_log("leaving (only the last services and the loader follow)");
	__real_fsdevUnmountAll();
}
#else
extern "C" void __wrap_fsdevUnmountAll(void) { __real_fsdevUnmountAll(); }
#endif

extern "C" void nx_native_stage(const char *stage) {
	static bool exiting;
	g_stage = stage;
	exiting = exiting || !strcmp(stage, "begin"); // the first step of the exit
	if (exiting)
		nx_exit_log(stage);
}

extern "C" void nx_native_frame(void) {
	const u64 now = armGetSystemTick();
	if (g_last_frame_tick) {
		const u64 ms = armTicksToNs(now - g_last_frame_tick) / 1000000ull;
		if (ms > 3000) { // sleep, or time in the HOME menu
			g_gaps++;
			g_last_gap_end_tick = now;
			if (ms > g_longest_gap_ms)
				g_longest_gap_ms = ms;
		}
	}
	g_last_frame_tick = now;
}

extern "C" void __libnx_exception_handler(ThreadExceptionDump *ctx) {
	if (__atomic_exchange_n(&g_crashing, 1u, __ATOMIC_SEQ_CST))
		return; // crashed while reporting, or a second thread
	char extra[160];
	snprintf(extra, sizeof(extra), "type=0x%x esr=0x%x far=0x%lx\n", (unsigned)ctx->error_desc,
	         (unsigned)ctx->esr, (unsigned long)ctx->far.x);
	report("EXCEPTION", ctx->pc.x, ctx->lr.x, ctx->fp.x, ctx->sp.x, extra);
}

// libounce's exception entry first pushes registers onto the stack that just crashed. With that stack full (or sp
// broken) it crashes again and the kernel closes the program without a word. -Wl,--wrap=__libnx_exception_entry: start
// on the exception stack instead. The kernel has saved x0-x8 and sp; the entry reads the old sp from its context (x1).
__asm__(".section .text.__wrap___libnx_exception_entry,\"ax\",%progbits\n"
        ".align 2\n"
        ".global __wrap___libnx_exception_entry\n"
        ".type __wrap___libnx_exception_entry, %function\n"
        "__wrap___libnx_exception_entry:\n"
        "  adrp x2, __nx_exception_stack\n"
        "  add x2, x2, :lo12:__nx_exception_stack\n"
        "  add x2, x2, #8, lsl #12\n" // sizeof(__nx_exception_stack)
        "  mov sp, x2\n"
        "  b __real___libnx_exception_entry\n"
        ".size __wrap___libnx_exception_entry, . - __wrap___libnx_exception_entry\n");
static_assert(sizeof(__nx_exception_stack) == 8 << 12, "the size in __wrap___libnx_exception_entry");

// libounce ends the program with svcBreak (diagAbortWithResult, a broken mutex): the kernel closes it at once, without
// the handler above. -Wl,--wrap=svcBreak brings those here first.
extern "C" Result __real_svcBreak(u32 reason, uintptr_t address, uintptr_t size);
extern "C" Result __wrap_svcBreak(u32 reason, uintptr_t address, uintptr_t size) {
	if (!__atomic_exchange_n(&g_crashing, 1u, __ATOMIC_SEQ_CST)) {
		const uintptr_t lr = (uintptr_t)__builtin_return_address(0);
		const uintptr_t fp = (uintptr_t)__builtin_frame_address(0);
		const Result rc = size == sizeof(Result) && readable(address & ~(uintptr_t)7, 8) ? *(const Result *)address : 0;
		char extra[80];
		snprintf(extra, sizeof(extra), "reason=0x%x result=0x%x (%04d-%04d)\n", reason, rc, 2000 + R_MODULE(rc),
		         R_DESCRIPTION(rc));
		report("BREAK", lr, lr, fp, fp, extra);
	}
	return __real_svcBreak(reason, address, size);
}

// libuv, newlib's assert() and the C++ runtime end here.
extern "C" void __attribute__((noreturn)) abort(void) {
	if (!__atomic_exchange_n(&g_crashing, 1u, __ATOMIC_SEQ_CST)) {
		const uintptr_t lr = (uintptr_t)__builtin_return_address(0);
		const uintptr_t fp = (uintptr_t)__builtin_frame_address(0);
		char extra[48];
		snprintf(extra, sizeof(extra), "errno=%d\n", errno);
		report("ABORT", lr, lr, fp, fp, extra);
	}
	diagAbortWithResult(MAKERESULT(Module_Libnx, LibnxError_ShouldNotHappen));
	for (;;) {
	}
}

// V8's memory shim (mman-horizon in libv8_monolith.a) writes start-up notes to sdmc:/hello-v8-mman.log on every
// launch. The runtime links with -Wl,--wrap=fopen (Makefile.switch2), so that one file is refused here: the shim
// then skips the note. Every other fopen goes through unchanged.
extern "C" {
FILE *__real_fopen(const char *path, const char *mode);
FILE *__wrap_fopen(const char *path, const char *mode) {
	if (path && strstr(path, "hello-v8-mman.log")) {
		errno = EACCES;
		return NULL;
	}
	return __real_fopen(path, mode);
}
}
