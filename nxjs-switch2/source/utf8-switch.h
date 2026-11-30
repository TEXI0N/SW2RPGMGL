// UTF-8 -> UTF-16 with exactly the results of the loader's decodeUtf8Safe() (loader/src/node-compat.ts),
// including its handling of broken input. No V8 here, so both can be compared on the host.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <vector>

namespace nx_utf8 {

inline bool is_ascii(const uint8_t *p, size_t n) {
	size_t i = 0;
	for (; i + 8 <= n; i += 8) {
		uint64_t v;
		memcpy(&v, p + i, 8);
		if (v & 0x8080808080808080ULL)
			return false;
	}
	for (; i < n; i++) {
		if (p[i] & 0x80)
			return false;
	}
	return true;
}

// Returns the OR of all code units (below 0x100: the text fits a one-byte string).
inline uint32_t decode(const uint8_t *p, size_t len, std::vector<uint16_t> &out) {
	out.resize(len); // never more units than bytes
	uint16_t *o = out.data();
	uint32_t seen = 0;
	size_t i = 0;
	const auto put = [&](uint32_t u) {
		seen |= u;
		*o++ = (uint16_t)u;
	};
	// The next byte when it is a continuation byte, otherwise -1 and it stays unread.
	const auto cont = [&]() -> int { return i < len && (p[i] & 0xc0) == 0x80 ? p[i++] & 0x3f : -1; };
	while (i < len) {
		if (i + 8 <= len) {
			uint64_t v;
			memcpy(&v, p + i, 8);
			if (!(v & 0x8080808080808080ULL)) {
				for (int k = 0; k < 8; k++)
					o[k] = p[i + k];
				o += 8;
				i += 8;
				continue;
			}
		}
		const uint32_t b = p[i++];
		int more;
		uint32_t cp;
		if (b < 0x80) {
			put(b);
			continue;
		} else if ((b & 0xe0) == 0xc0) {
			more = 1;
			cp = b & 0x1f;
		} else if ((b & 0xf0) == 0xe0) {
			more = 2;
			cp = b & 0x0f;
		} else if ((b & 0xf8) == 0xf0) {
			more = 3;
			cp = b & 0x07;
		} else {
			put(0xfffd);
			continue;
		}
		bool bad = false;
		for (int k = 0; k < more; k++) {
			const int c = cont();
			if (c < 0) {
				bad = true;
				break;
			}
			cp = cp << 6 | (uint32_t)c;
		}
		if (bad) {
			put(0xfffd);
		} else if (cp > 0xffff) {
			cp -= 0x10000;
			put(((cp >> 10) & 0x3ff) | 0xd800);
			put(0xdc00 | (cp & 0x3ff));
		} else {
			put(cp);
		}
	}
	out.resize((size_t)(o - out.data()));
	return seen;
}

} // namespace nx_utf8
