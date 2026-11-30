// Switch pad -> Emscripten gamepad (W3C "standard" layout) for the WOLF runtime.
// Pure logic without libnx, so it can be tested on the host.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace wolfpad {

// EmscriptenGamepadEvent (emscripten/html5.h, wasm32)
constexpr uint32_t EVENT_SIZE = 1240;
constexpr int NUM_AXES = 4;
constexpr int NUM_BUTTONS = 17;

// Button numbers follow the W3C layout by position, except that A / B keep their Switch label: WOLF
// games confirm with the first button and cancel with the second one.
enum Button {
  BTN_A = 0, BTN_B = 1, BTN_Y = 2, BTN_X = 3, BTN_L = 4, BTN_R = 5, BTN_ZL = 6, BTN_ZR = 7,
  BTN_MINUS = 8, BTN_PLUS = 9, BTN_LSTICK = 10, BTN_RSTICK = 11,
  BTN_UP = 12, BTN_DOWN = 13, BTN_LEFT = 14, BTN_RIGHT = 15, BTN_HOME = 16,
};

struct State {
  double axes[NUM_AXES] = {0, 0, 0, 0};  // left x, left y, right x, right y (y: down is positive)
  uint32_t buttons = 0;                  // bit n = button n pressed
};

// Raw stick position (-32767..32767, up positive) -> axis pair with a radial dead zone.
inline void stickToAxes(int32_t rawX, int32_t rawY, double& outX, double& outY) {
  constexpr double DEAD_ZONE = 0.15;
  const double x = rawX / 32767.0, y = -rawY / 32767.0;
  const double len = std::sqrt(x * x + y * y);
  if (len <= DEAD_ZONE) { outX = 0.0; outY = 0.0; return; }
  const double scale = (std::min(len, 1.0) - DEAD_ZONE) / (1.0 - DEAD_ZONE) / len;
  // Games read the axes as directions and the runtime may have no dead zone of its own, so a slightly
  // tilted stick must not turn into a diagonal.
  constexpr double AXIS_DEAD_ZONE = 0.25;
  outX = std::abs(x) < AXIS_DEAD_ZONE ? 0.0 : std::clamp(x * scale, -1.0, 1.0);
  outY = std::abs(y) < AXIS_DEAD_ZONE ? 0.0 : std::clamp(y * scale, -1.0, 1.0);
}

inline void fillEvent(uint8_t* ev, const State& s, double timestampMs) {
  auto putI32 = [ev](uint32_t off, int32_t v) { memcpy(ev + off, &v, 4); };
  auto putF64 = [ev](uint32_t off, double v) { memcpy(ev + off, &v, 8); };
  memset(ev, 0, EVENT_SIZE);
  putF64(0, timestampMs);
  putI32(8, NUM_AXES);
  putI32(12, NUM_BUTTONS);
  for (int i = 0; i < NUM_AXES; i++) putF64(16 + i * 8, s.axes[i]);
  for (int i = 0; i < NUM_BUTTONS; i++) {
    const bool down = (s.buttons >> i) & 1u;
    putF64(528 + i * 8, down ? 1.0 : 0.0);
    ev[1040 + i] = down ? 1 : 0;
  }
  ev[1104] = 1;     // connected
  putI32(1108, 0);  // index
  strcpy(reinterpret_cast<char*>(ev + 1112), "Nintendo Switch Controller");
  strcpy(reinterpret_cast<char*>(ev + 1176), "standard");
}

}  // namespace wolfpad
