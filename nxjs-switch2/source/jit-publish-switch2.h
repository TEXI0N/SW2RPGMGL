#pragma once
#include <switch.h>

struct Sw2JitStats {
	u64 stores;    // V8 writes into the code range
	u64 publishes; // requests to kaiHEN's RO
	u64 bytes;     // bytes sent
	u64 ticks;     // system ticks spent in publishes
};

extern "C" {
// True once V8 has a code arena that needs publishing (jit = on under kaiHEN).
bool sw2_jit_active(void);
bool sw2_jit_usable(void); // before V8 starts: can this kaiHEN run published code?
void sw2_jit_get_stats(Sw2JitStats *out);
}
