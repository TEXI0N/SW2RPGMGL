#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifdef __aarch64__
#include <arm_neon.h>
#endif

// No V8 here, so it can be tested on the host.
inline void nx_unpremultiply_rgba(const uint8_t *src, uint8_t *dst, size_t pixels) {
	size_t i = 0;
#ifdef __aarch64__
	// Fast path: 16 pixels at a time; RPGM sprites are overwhelmingly opaque (a=255) or transparent (a=0).
	const uint8x16_t v255 = vdupq_n_u8(255);
	const uint8x16_t v0 = vdupq_n_u8(0);
	for (; i + 16 <= pixels; i += 16, src += 64, dst += 64) {
		const uint8x16x4_t px = vld4q_u8(src);
		const uint8x16_t trivial = vorrq_u8(vceqq_u8(px.val[3], v255), vceqq_u8(px.val[3], v0));
		if (vminvq_u8(trivial) == 255) {
			if (dst != src) memcpy(dst, src, 64);
			continue;
		}
		const uint8_t *s = src;
		uint8_t *d = dst;
		for (int k = 0; k < 16; ++k, s += 4, d += 4) {
			const uint32_t a = s[3];
			if (a == 255 || a == 0) {
				d[0] = s[0];
				d[1] = s[1];
				d[2] = s[2];
			} else {
				const uint32_t denom = 2u * a;
				for (int c = 0; c < 3; c++) {
					const uint32_t v = (s[c] * 510u + a) / denom;
					d[c] = v > 255u ? 255u : (uint8_t)v;
				}
			}
			d[3] = (uint8_t)a;
		}
	}
#endif
	for (; i < pixels; i++, src += 4, dst += 4) {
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
