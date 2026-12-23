#pragma once
// Native crash log (sdmc:/switch/SW2RPGMGL/log/crash.log), written only on a crash.
#ifdef __cplusplus
extern "C" {
#endif
void nx_native_log_init(int argc, char **argv);
void nx_native_stage(const char *stage); // remembered; printed with a crash
void nx_exit_log(const char *text);      // one line in log/exit.log, for the time after stderr is closed
void nx_native_frame(void);              // once per main loop turn (detects sleep)
#ifdef __cplusplus
}
#endif
