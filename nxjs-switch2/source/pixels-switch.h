#pragma once
#include <stddef.h>
#include <stdint.h>

// No V8 here, so it can be tested on the host.
inline void nx_unpremultiply_rgba(const uint8_t *src, uint8_t *dst, size_t pixels) {
	for (size_t i = 0; i < pixels; i++, src += 4, dst += 4) {
		const uint32_t a = src[3];
		if (a == 255 || a == 0) {
			dst[0] = src[0];
			dst[1] = src[1];
			dst[2] = src[2];
		} else {
			for (int c = 0; c < 3; c++) {
				const uint32_t v = (src[c] * 510u + a) / (2u * a); // round(c * 255 / a)
				dst[c] = v > 255u ? 255u : (uint8_t)v;
			}
		}
		dst[3] = (uint8_t)a;
	}
}

#if defined(__SWITCH__)
#include <v8.h>
void nx_init_pixels(v8::Isolate *iso, v8::Local<v8::Context> context, v8::Local<v8::Object> global);
#endif
