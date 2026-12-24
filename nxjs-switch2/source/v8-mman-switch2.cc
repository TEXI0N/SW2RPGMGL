// Address space for V8's heap is given back and used again.
//
// switch-v8's memory shim (mman-horizon in libv8_monolith.a) hands out V8's data pages from one 1 GiB area with a
// pointer that only moves up; its munmap does nothing. Every page V8 freed was lost for good, and a game that kept
// growing and shrinking its heap ended with "JS heap OOM" while most of the heap was free.
//
// The runtime links with -Wl,--wrap=mmap,--wrap=munmap (Makefile.switch2): ranges that V8 unmaps go into a sorted
// list here, and new mappings are taken from it first. The shim's own calls are not wrapped. Memory behind a range
// stays mapped (the shim maps 16 MiB slabs and never unmaps them before the end), so a reused range is only cleared.
// JIT code (MAP_JIT) and MAP_FIXED requests go to the shim unchanged.
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <switch.h>

extern "C" {

void *__real_mmap(void *addr, size_t len, int prot, int flags, int fd, long off);
int __real_munmap(void *addr, size_t len);
int mprotect(void *addr, size_t len, int prot);
bool horizon_jit_is_code(const void *p);

} // extern "C"

namespace {

constexpr int kFixed = 0x10, kJit = 0x800;       // as the shim tests them
constexpr uintptr_t kPage = 0x1000;
constexpr uintptr_t kChunk = 256 << 10;          // V8 wants its heap pages aligned to this
constexpr size_t kMaxRanges = 4096;

struct Range { uintptr_t at, end; };
Range g_free[kMaxRanges];                        // sorted, neighbours merged
size_t g_count;
Mutex g_lock;
size_t g_fresh, g_reused, g_free_bytes, g_lost, g_next_report = 256u << 20;

void remove_at(size_t i) {
	memmove(&g_free[i], &g_free[i + 1], (g_count - i - 1) * sizeof(Range));
	g_count--;
}

bool insert_at(size_t i, Range r) {
	if (g_count == kMaxRanges) return false;
	memmove(&g_free[i + 1], &g_free[i], (g_count - i) * sizeof(Range));
	g_free[i] = r;
	g_count++;
	return true;
}

void give_back(uintptr_t at, uintptr_t end) {
	size_t lo = 0, hi = g_count;                   // first range that starts after `at`
	while (lo < hi) {
		const size_t mid = (lo + hi) / 2;
		if (g_free[mid].at <= at) lo = mid + 1; else hi = mid;
	}
	// overlapping a free range (unmapped twice): left alone
	if ((lo > 0 && g_free[lo - 1].end > at) || (lo < g_count && g_free[lo].at < end)) return;
	const bool joins_prev = lo > 0 && g_free[lo - 1].end == at;
	const bool joins_next = lo < g_count && g_free[lo].at == end;
	if (joins_prev && joins_next) {
		g_free[lo - 1].end = g_free[lo].end;
		remove_at(lo);
	} else if (joins_prev) {
		g_free[lo - 1].end = end;
	} else if (joins_next) {
		g_free[lo].at = at;
	} else if (!insert_at(lo, {at, end})) {
		g_lost += end - at;
		return;
	}
	g_free_bytes += end - at;
}

// Lowest free place for `len`; first one aligned like V8's heap pages, else (align = 4 KiB) any.
uintptr_t take(size_t len, uintptr_t align) {
	for (size_t i = 0; i < g_count; i++) {
		const Range r = g_free[i];
		const uintptr_t at = (r.at + align - 1) & ~(align - 1);
		if (at < r.at || at >= r.end || r.end - at < len) continue;
		const uintptr_t end = at + len;
		if (at > r.at && end < r.end) {
			if (!insert_at(i + 1, {end, r.end})) continue;
			g_free[i].end = at;
		} else if (at > r.at) {
			g_free[i].end = at;
		} else if (end < r.end) {
			g_free[i].at = end;
		} else {
			remove_at(i);
		}
		g_free_bytes -= len;
		return at;
	}
	return 0;
}

} // namespace

extern "C" {

void sw2_v8_mman_report(const char *when) {
	fprintf(stderr, "[v8-mem] %s: %zu MiB of the 1024 MiB area used so far, %zu MiB of it free again (%zu pieces), "
	        "%zu MiB reused, %zu MiB lost\n",
	        when, g_fresh >> 20, g_free_bytes >> 20, g_count, g_reused >> 20, g_lost >> 20);
	fflush(stderr);
}

void *__wrap_mmap(void *addr, size_t len, int prot, int flags, int fd, long off) {
	if (len == 0 || (flags & (kFixed | kJit))) return __real_mmap(addr, len, prot, flags, fd, off);
	len = (len + kPage - 1) & ~(kPage - 1);
	mutexLock(&g_lock);
	uintptr_t at = len % kChunk == 0 ? take(len, kChunk) : 0;
	if (!at) at = take(len, kPage);
	if (at) g_reused += len;
	mutexUnlock(&g_lock);
	if (at) {
		// Parts that were only reserved may have no memory yet: mprotect maps it. New mappings are all zero.
		if (mprotect(reinterpret_cast<void *>(at), len, 3 /* PROT_READ | PROT_WRITE */) == 0) {
			memset(reinterpret_cast<void *>(at), 0, len);
			return reinterpret_cast<void *>(at);
		}
		mutexLock(&g_lock);
		give_back(at, at + len);
		mutexUnlock(&g_lock);
		errno = ENOMEM;
		return reinterpret_cast<void *>(-1);
	}
	void *p = __real_mmap(addr, len, prot, flags, fd, off);
	if (p == reinterpret_cast<void *>(-1)) {
		sw2_v8_mman_report("no room for a new mapping");
		return p;
	}
	mutexLock(&g_lock);
	g_fresh += len;
	const bool report = g_fresh >= g_next_report;
	if (report) g_next_report += 256u << 20;
	mutexUnlock(&g_lock);
	if (report) sw2_v8_mman_report("so far");
	return p;
}

int __wrap_munmap(void *addr, size_t len) {
	const int rc = __real_munmap(addr, len);
	if (rc != 0 || len == 0 || horizon_jit_is_code(addr)) return rc;
	const uintptr_t at = reinterpret_cast<uintptr_t>(addr);
	if (at % kPage) return rc;
	mutexLock(&g_lock);
	give_back(at, at + ((len + kPage - 1) & ~(kPage - 1)));
	mutexUnlock(&g_lock);
	return rc;
}

} // extern "C"
