// The engine's main thread gets a stack of its own.
// kaiHEN's loader starts a program on a 1 MiB array of its own, with its own data right below it and no guard page.
// V8 lets scripts use about 984 KiB (--stack-size), and the C++ code they call (Skia, Mesa) comes on top: a game with
// deep calls can write into the loader, which then fails when the program returns.
// The program is linked with -Wl,--wrap=main (Makefile.switch2).
#include "main-stack-switch2.h"
#include <stdint.h>
#include <switch.h>

#define MAIN_STACK_SIZE 0x800000 // 8 MiB, zero at the start (.bss)

extern "C" {
alignas(0x1000) __attribute__((used, visibility("hidden"))) uint8_t nx_main_stack[MAIN_STACK_SIZE];

int __real_main(int argc, char **argv);
int __wrap_main(int argc, char **argv);

// Runs on the new stack. V8 reads the bounds of the stack from libnx's Thread (Stack::GetStackStart) and checks them.
__attribute__((used, visibility("hidden"))) int nx_main_on_own_stack(int argc, char **argv) {
	Thread *self = threadGetSelf();
	const Thread old = *self;
	self->stack_mem = self->stack_mirror = nx_main_stack;
	self->stack_sz = MAIN_STACK_SIZE;
	const int rc = __real_main(argc, argv);
	self->stack_mem = old.stack_mem;
	self->stack_mirror = old.stack_mirror;
	self->stack_sz = old.stack_sz;
	return rc;
}

__asm__(".section .text.__wrap_main,\"ax\",%progbits\n"
        ".align 2\n"
        ".global __wrap_main\n"
        ".type __wrap_main, %function\n"
        "__wrap_main:\n"
        "  stp x29, x30, [sp, #-32]!\n"
        "  str x19, [sp, #16]\n"
        "  mov x29, sp\n"
        "  mov x19, sp\n"
        "  adrp x9, nx_main_stack\n"
        "  add x9, x9, :lo12:nx_main_stack\n"
        "  add x9, x9, #0x800, lsl #12\n" // MAIN_STACK_SIZE
        "  mov sp, x9\n"
        "  bl nx_main_on_own_stack\n"
        "  mov sp, x19\n"
        "  ldr x19, [sp, #16]\n"
        "  ldp x29, x30, [sp], #32\n"
        "  ret\n"
        ".size __wrap_main, . - __wrap_main\n");

size_t nx_main_stack_used(void) {
	const volatile uint64_t *p = (const volatile uint64_t *)nx_main_stack;
	size_t i = 0;
	while (i < MAIN_STACK_SIZE / 8 && !p[i])
		i++;
	return MAIN_STACK_SIZE - i * 8;
}
}
static_assert(MAIN_STACK_SIZE == 0x800 << 12, "the size in __wrap_main");
