// Native crash log, written only when the runtime crashes: a crash in C++ code never reaches the JS log.
// The handlers allocate nothing and use the file system service directly: the heap may be corrupt.
#include "crash-switch.h"
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <switch.h>

extern "C" {
extern char _start[]; // module base
alignas(16) u8 __nx_exception_stack[0x8000];
u64 __nx_exception_stack_size = sizeof(__nx_exception_stack);
void __libnx_exception_handler(ThreadExceptionDump *ctx);
}

namespace {
const char *const LOG_PATH = "/switch/SW2RPGMGL/log/crash.log";
const char *const EXIT_LOG_PATH = "/switch/SW2RPGMGL/log/exit.log";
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

extern "C" void nx_native_log_init(int argc, char **argv) {
	g_start_tick = armGetSystemTick();
	// argv: [engine, engine, game directory, return NRO]
	const char *game = argc > 2 && argv[2] ? argv[2] : (argc > 0 && argv[0] ? argv[0] : "?");
	snprintf(g_game, sizeof(g_game), "%s", game);
}

// The steps of the last exit, each flushed to the SD card at once: a crash after the console log is closed, or in the
// loader, leaves nothing else behind. The last line is the step that did not finish.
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
		fsFileSetSize(&file, 0);
		at = 0;
		n = snprintf(line, sizeof(line), "game=%s\n", g_game);
	}
	n += snprintf(line + n, sizeof(line) - n, "[%lums] %s\n", ms_since(start), text);
	if (n >= (int)sizeof(line))
		n = sizeof(line) - 1;
	if (R_SUCCEEDED(fsFileWrite(&file, at, line, n, FsWriteOption_Flush)))
		at += n;
	fsFileClose(&file);
}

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
