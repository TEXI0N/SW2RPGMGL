#pragma once
// Native crash log (sdmc:/switch/SW2RPGMGL/log/crash.log), written only on a crash.
#ifdef __cplusplus
extern "C" {
#endif
void nx_native_log_init(int argc, char **argv);
void nx_native_stage(const char *stage); // remembered; printed with a crash
// One line in log/exit.log, for the time after stderr is closed. Off in normal builds: only for tracking down a
// crash while leaving a game (build with -DSW2_EXIT_LOG).
#ifdef SW2_EXIT_LOG
void nx_exit_log(const char *text);
#else
static inline void nx_exit_log(const char *text) { (void)text; }
#endif
void nx_native_frame(void);              // once per main loop turn (detects sleep)
#ifdef __cplusplus
}
#endif
