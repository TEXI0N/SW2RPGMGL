#pragma once
#include <stddef.h>
#ifdef __cplusplus
extern "C"
#endif
size_t nx_main_stack_used(void); // the most the main thread ever used, in bytes
