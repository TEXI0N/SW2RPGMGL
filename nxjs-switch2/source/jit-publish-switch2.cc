// V8's JIT on kaiHEN: publish every write to the code range (see patch-v8-jit-stores.py).
//
// kaiHEN's jitCreate gives an executable address and a separate staging buffer. V8 writes to staging (address +
// horizon_jit_rw_delta) but reads headers, free lists and instructions back through the executable address, so each
// write has to reach it before the next read. patch-v8-jit-stores.py turns every such store in the linked program into
// a call to a stub in sw2_jit_stubs: original store, then sw2_jit_store_common -> sw2_jit_published(address, size).
//
// Without the JIT (jit = off) jitCreate never runs, g_sw2_jit_size stays 0 and nothing is sent.
#include "crash-switch.h"
#include "jit-publish-switch2.h"
#include <kaihen.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern "C" {
// Read by the assembly below.
__attribute__((visibility("hidden"))) u64 g_sw2_jit_staging, g_sw2_jit_size;
}

static Jit *g_jit;
static u64 g_rx; // the executable address of the code range
static bool g_relocating;
static u64 g_pending_lo = ~0ull, g_pending_hi; // written, not published yet (staging always holds the newest bytes)
static Sw2JitStats g_stats;

static u64 g_next_report = 100;

static bool g_closing;

static void report(const char *when) {
	char line[200];
	snprintf(line, sizeof(line), "[jit] %s: %llu stores, %llu publishes, %llu KiB, %llu us spent publishing", when,
	         (unsigned long long)g_stats.stores, (unsigned long long)g_stats.publishes,
	         (unsigned long long)g_stats.bytes >> 10, (unsigned long long)armTicksToNs(g_stats.ticks) / 1000);
	if (g_closing) { // stderr is closed by now
		nx_exit_log(line);
		return;
	}
	fprintf(stderr, "%s\n", line);
	fflush(stderr);
}

static void publish(u64 off, u64 size) {
	const u64 start = armGetSystemTick();
	Result rc = kaihenPublishJitAlias(g_jit, off, (const void *)(g_sw2_jit_staging + off), size);
	if (R_FAILED(rc)) {
		// The executable view is now out of date: running on would crash somewhere unrelated.
		fprintf(stderr, "[jit] publish failed: offset=0x%llx size=0x%llx rc=0x%x\n", (unsigned long long)off,
		        (unsigned long long)size, rc);
		fflush(stderr);
		abort();
	}
	g_stats.publishes++;
	g_stats.bytes += size;
	g_stats.ticks += armGetSystemTick() - start;
	if (g_stats.publishes == g_next_report) { // 100, 1000, 10000, ...: what publishing costs on the console
		g_next_report *= 10;
		report("so far");
	}
}

static void flush_pending();

static void add_pending(u64 address, u64 size) {
	const u64 off = address - g_sw2_jit_staging;
	if (!size || off >= g_sw2_jit_size)
		return;
	g_stats.stores++;
	if (g_pending_hi > g_pending_lo && (off > g_pending_hi + 0x10000 || g_pending_lo > off + size + 0x10000))
		flush_pending(); // another object: do not send what lies between
	if (off < g_pending_lo)
		g_pending_lo = off;
	if (off + size > g_pending_hi)
		g_pending_hi = off + size;
}

static void flush_pending() {
	if (g_pending_hi <= g_pending_lo)
		return;
	const u64 lo = g_pending_lo, hi = g_pending_hi;
	g_pending_lo = ~0ull;
	g_pending_hi = 0;
	publish(lo, hi - lo);
}

extern "C" {

// `address` is where V8 just stored `size` bytes. Addresses outside staging are ordinary heap pages (delta 0).
// Bit 8 of `size` (GROUPED in the script): another publish follows for certain before anyone reads this.
__attribute__((used, visibility("hidden"))) void sw2_jit_published(u64 address, u64 size) {
	bool wait = g_relocating;
	if (size & 0x100) {
		size &= 0xff;
		wait = true;
	}
	add_pending(address, size);
	if (!wait)
		flush_pending();
}

__attribute__((used)) void *sw2_jit_memset(void *dst, int c, size_t n) {
	memset(dst, c, n);
	add_pending((u64)dst, n);
	flush_pending();
	return dst;
}

__attribute__((used)) void *sw2_jit_memcpy(void *dst, const void *src, size_t n) {
	memcpy(dst, src, n);
	add_pending((u64)dst, n);
	flush_pending();
	return dst;
}

__attribute__((used)) void *sw2_jit_memmove(void *dst, const void *src, size_t n) {
	memmove(dst, src, n);
	add_pending((u64)dst, n);
	flush_pending();
	return dst;
}

// v8::internal::MemoryChunk::MemoryChunk(flags, metadata): the 16-byte header of a page. MemoryAllocator::
// AllocateLargePage (code objects over 128 KiB) calls it with the executable address: switch-v8 forgot the delta there,
// and the write ended the program at once.
void _ZN2v88internal11MemoryChunkC1ENS_4base5FlagsINS1_4FlagEmmEEPNS0_8BasePageE(void *self, u64 flags, void *page);
__attribute__((used)) void sw2_jit_memory_chunk_ctor(void *self, u64 flags, void *page) {
	if ((u64)self - g_rx < g_sw2_jit_size) {
		self = (void *)((u64)self - g_rx + g_sw2_jit_staging);
		static bool said;
		if (!said) {
			said = true;
			fprintf(stderr, "[jit] first code object with a page of its own (over 128 KiB)\n");
			fflush(stderr);
		}
	}
	_ZN2v88internal11MemoryChunkC1ENS_4base5FlagsINS1_4FlagEmmEEPNS0_8BasePageE(self, flags, page);
	sw2_jit_published((u64)self, 16);
}

// The only jitCreate caller is V8's code arena (mman-horizon). It fills the Jit it passes here.
Result __real_jitCreate(Jit *j, size_t size);
Result __wrap_jitCreate(Jit *j, size_t size) {
	Result rc = __real_jitCreate(j, size);
	const bool staging = R_SUCCEEDED(rc) && j->rw_addr != j->src_addr;
	if (staging) {
		g_jit = j;
		g_rx = (u64)jitGetRxAddr(j);
		g_sw2_jit_staging = (u64)jitGetRwAddr(j);
		g_sw2_jit_size = j->size;
	}
	fprintf(stderr, "[jit] code arena: %s size=%zu MiB rx=%p rw=%p rc=0x%x\n",
	        R_FAILED(rc) ? "FAILED" : staging ? "kaiHEN staging" : "direct alias", size >> 20,
	        R_FAILED(rc) ? nullptr : jitGetRxAddr(j), R_FAILED(rc) ? nullptr : jitGetRwAddr(j), rc);
	fflush(stderr);
	return rc;
}

Result __real_jitClose(Jit *j);

// V8 cannot start when its code range fails, so the JIT is tried first with a function of two instructions. A kaiHEN
// without the publish call (or no JIT at all) gives false, and games then run without the JIT.
bool sw2_jit_usable(void) {
	Jit j = {};
	const char *failed = nullptr;
	int answer = 0;
	Result rc = __real_jitCreate(&j, 0x10000);
	if (R_FAILED(rc)) {
		fprintf(stderr, "[jit] not usable here, games run without it: jitCreate rc=0x%x\n", rc);
		fflush(stderr);
		return false;
	}
	static const u32 code[2] = {0x52800540, 0xd65f03c0}; // mov w0, #42; ret
	if (j.rw_addr == j.src_addr)
		failed = "no staging buffer";
	else if (R_FAILED(rc = jitTransitionToExecutable(&j)))
		failed = "jitTransitionToExecutable";
	else {
		memcpy(jitGetRwAddr(&j), code, sizeof(code));
		if (R_FAILED(rc = kaihenPublishJitAlias(&j, 0, jitGetRwAddr(&j), sizeof(code))))
			failed = "publish";
		else if (armICacheInvalidate(jitGetRxAddr(&j), sizeof(code)), memcmp(jitGetRxAddr(&j), code, sizeof(code)) != 0)
			failed = "published code not visible";
		else if ((answer = ((int (*)(void))jitGetRxAddr(&j))()) != 42)
			failed = "wrong result";
	}
	__real_jitClose(&j);
	if (failed)
		fprintf(stderr, "[jit] not usable here, games run without it: %s rc=0x%x\n", failed, rc);
	else
		fprintf(stderr, "[jit] test code ran\n");
	fflush(stderr);
	return !failed;
}

Result __wrap_jitClose(Jit *j) {
	if (j == g_jit) {
		g_closing = true;
		report("closing");
		g_sw2_jit_size = 0;
		g_jit = nullptr;
		const Result rc = __real_jitClose(j);
		char line[48];
		snprintf(line, sizeof(line), "[jit] closed: rc=0x%x", rc);
		nx_exit_log(line);
		return rc;
	}
	return __real_jitClose(j);
}

// InstructionStream::RelocateFromDesc patches up to hundreds of slots of a code object that nobody runs yet. It reads
// each slot only before writing it, so one publish of the touched range afterwards is enough.
#define RELOCATE_FROM_DESC                                                                                             \
	_ZN2v88internal17InstructionStream16RelocateFromDescERNS0_21WritableJitAllocationEPNS0_4HeapERKNS0_8CodeDescEmRKNS0_25PerThreadAssertScopeEmptyILb0EJLNS0_19PerThreadAssertTypeE1ELSA_2EEEE
#define CAT2(a, b) a##b
#define CAT(a, b) CAT2(a, b)
void CAT(__real_, RELOCATE_FROM_DESC)(void *, void *, void *, void *, u64, void *);
void CAT(__wrap_, RELOCATE_FROM_DESC)(void *a, void *b, void *c, void *d, u64 e, void *f) {
	flush_pending(); // it reads the instructions its caller just copied
	g_relocating = true;
	CAT(__real_, RELOCATE_FROM_DESC)(a, b, c, d, e, f);
	g_relocating = false; // the caller's next store publishes all of it (checked by the script)
}

bool sw2_jit_active(void) { return g_sw2_jit_size != 0; }
void sw2_jit_get_stats(Sw2JitStats *out) { *out = g_stats; }

} // extern "C"

// Stub k (written by patch-v8-jit-stores.py): <store>; stp x16, x17, [sp, #-16]!; add x16, <address>;
// mov x17, #size; b sw2_jit_store_common. The code around the store expects no call, so every register and the
// flags must survive. x30 is free: the same path called horizon_jit_rw_delta just before.
__asm__(
    ".section .text.sw2_jit_stubs, \"ax\", %progbits\n"
    ".balign 32\n"
    ".global sw2_jit_store_common\n.hidden sw2_jit_store_common\n.type sw2_jit_store_common, %function\n"
    "sw2_jit_store_common:\n"
    "  stp x0, x1, [sp, #-32]!\n"
    "  mrs x0, nzcv\n"
    "  str x0, [sp, #16]\n"
    "  adrp x0, g_sw2_jit_staging\n"
    "  ldr x0, [x0, :lo12:g_sw2_jit_staging]\n"
    "  sub x1, x16, x0\n"
    "  adrp x0, g_sw2_jit_size\n"
    "  ldr x0, [x0, :lo12:g_sw2_jit_size]\n"
    "  cmp x1, x0\n"
    "  b.hs 1f\n"
    "  sub sp, sp, #544\n"
    "  stp x2, x3, [sp, #0]\n  stp x4, x5, [sp, #16]\n  stp x6, x7, [sp, #32]\n  stp x8, x9, [sp, #48]\n"
    "  stp x10, x11, [sp, #64]\n  stp x12, x13, [sp, #80]\n  stp x14, x15, [sp, #96]\n  stp x18, x30, [sp, #112]\n"
    // all of q0-q31 except q8-q15, whose low halves the callee keeps and V8's C++ keeps nothing in the high halves
    "  stp q0, q1, [sp, #128]\n  stp q2, q3, [sp, #160]\n  stp q4, q5, [sp, #192]\n  stp q6, q7, [sp, #224]\n"
    "  stp q16, q17, [sp, #256]\n  stp q18, q19, [sp, #288]\n  stp q20, q21, [sp, #320]\n  stp q22, q23, [sp, #352]\n"
    "  stp q24, q25, [sp, #384]\n  stp q26, q27, [sp, #416]\n  stp q28, q29, [sp, #448]\n  stp q30, q31, [sp, #480]\n"
    "  mov x0, x16\n"
    "  mov x1, x17\n"
    "  bl sw2_jit_published\n"
    "  ldp q0, q1, [sp, #128]\n  ldp q2, q3, [sp, #160]\n  ldp q4, q5, [sp, #192]\n  ldp q6, q7, [sp, #224]\n"
    "  ldp q16, q17, [sp, #256]\n  ldp q18, q19, [sp, #288]\n  ldp q20, q21, [sp, #320]\n  ldp q22, q23, [sp, #352]\n"
    "  ldp q24, q25, [sp, #384]\n  ldp q26, q27, [sp, #416]\n  ldp q28, q29, [sp, #448]\n  ldp q30, q31, [sp, #480]\n"
    "  ldp x2, x3, [sp, #0]\n  ldp x4, x5, [sp, #16]\n  ldp x6, x7, [sp, #32]\n  ldp x8, x9, [sp, #48]\n"
    "  ldp x10, x11, [sp, #64]\n  ldp x12, x13, [sp, #80]\n  ldp x14, x15, [sp, #96]\n  ldp x18, x30, [sp, #112]\n"
    "  add sp, sp, #544\n"
    "1:\n"
    "  ldr x0, [sp, #16]\n"
    "  msr nzcv, x0\n"
    "  ldp x0, x1, [sp], #32\n"
    "  ldp x16, x17, [sp], #16\n"
    "  ret\n"
    ".size sw2_jit_store_common, .-sw2_jit_store_common\n"
    ".balign 32\n"
    ".global sw2_jit_stubs\n.hidden sw2_jit_stubs\n.type sw2_jit_stubs, %function\n"
    "sw2_jit_stubs:\n"
    ".rept 160 * 8\n  brk #0xcad7\n.endr\n"
    ".size sw2_jit_stubs, .-sw2_jit_stubs\n"
    ".global sw2_jit_stubs_end\n.hidden sw2_jit_stubs_end\n"
    "sw2_jit_stubs_end:\n  nop\n"
    ".previous\n");
