// AES block modes, GHASH and SHA-256 for the loader's `crypto` module (loader/src/node-compat.ts), which has the
// same code in JavaScript. No V8 here, so it can be tested on the host.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace nx_crypto {

inline uint32_t be32(const uint8_t *p) {
	return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}
inline void put_be32(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)(v >> 24);
	p[1] = (uint8_t)(v >> 16);
	p[2] = (uint8_t)(v >> 8);
	p[3] = (uint8_t)v;
}
inline uint64_t be64(const uint8_t *p) { return (uint64_t)be32(p) << 32 | be32(p + 4); }
inline void put_be64(uint8_t *p, uint64_t v) {
	put_be32(p, (uint32_t)(v >> 32));
	put_be32(p + 4, (uint32_t)v);
}
inline uint32_t ror(uint32_t v, int n) { return v >> n | v << (32 - n); }

struct AesTables {
	uint8_t sbox[256], inv[256];
	uint32_t te[4][256], td[4][256];
	AesTables() {
		uint8_t exp[256], log[256];
		uint32_t x = 1;
		for (int i = 0; i < 255; i++) {
			exp[i] = (uint8_t)x;
			log[x] = (uint8_t)i;
			x ^= x << 1 ^ (x & 0x80 ? 0x11b : 0);
		}
		exp[255] = exp[0];
		log[0] = 0;
		for (int i = 0; i < 256; i++) {
			const uint32_t v = i ? exp[255 - log[i]] : 0;
			const uint32_t s = v ^ (v << 1 | v >> 7) ^ (v << 2 | v >> 6) ^ (v << 3 | v >> 5) ^ (v << 4 | v >> 4);
			sbox[i] = (uint8_t)((s & 0xff) ^ 0x63);
			inv[sbox[i]] = (uint8_t)i;
		}
		const auto mul = [&](uint32_t a, uint32_t b) -> uint32_t {
			return a && b ? exp[(log[a] + log[b]) % 255] : 0;
		};
		for (int i = 0; i < 256; i++) {
			const uint32_t s = sbox[i], d = inv[i];
			const uint32_t e0 = mul(s, 2) << 24 | s << 16 | s << 8 | mul(s, 3);
			const uint32_t d0 = mul(d, 14) << 24 | mul(d, 9) << 16 | mul(d, 13) << 8 | mul(d, 11);
			for (int k = 0; k < 4; k++) {
				te[k][i] = k ? ror(e0, 8 * k) : e0;
				td[k][i] = k ? ror(d0, 8 * k) : d0;
			}
		}
	}
};
inline const AesTables &tables() {
	static const AesTables t;
	return t;
}

// rk: the expanded encryption key as the loader makes it, 4 * (rounds + 1) words.
inline void encrypt(const AesTables &t, const uint32_t *rk, int rounds, const uint32_t in[4], uint32_t out[4]) {
	uint32_t s0 = in[0] ^ rk[0], s1 = in[1] ^ rk[1], s2 = in[2] ^ rk[2], s3 = in[3] ^ rk[3];
	const uint32_t *k = rk + 4;
	for (int r = 1; r < rounds; r++, k += 4) {
		const uint32_t t0 = t.te[0][s0 >> 24] ^ t.te[1][s1 >> 16 & 255] ^ t.te[2][s2 >> 8 & 255] ^ t.te[3][s3 & 255] ^ k[0];
		const uint32_t t1 = t.te[0][s1 >> 24] ^ t.te[1][s2 >> 16 & 255] ^ t.te[2][s3 >> 8 & 255] ^ t.te[3][s0 & 255] ^ k[1];
		const uint32_t t2 = t.te[0][s2 >> 24] ^ t.te[1][s3 >> 16 & 255] ^ t.te[2][s0 >> 8 & 255] ^ t.te[3][s1 & 255] ^ k[2];
		const uint32_t t3 = t.te[0][s3 >> 24] ^ t.te[1][s0 >> 16 & 255] ^ t.te[2][s1 >> 8 & 255] ^ t.te[3][s2 & 255] ^ k[3];
		s0 = t0;
		s1 = t1;
		s2 = t2;
		s3 = t3;
	}
	const auto last = [&](uint32_t a, uint32_t b, uint32_t c, uint32_t d) -> uint32_t {
		return (uint32_t)t.sbox[a >> 24] << 24 | (uint32_t)t.sbox[b >> 16 & 255] << 16 |
		       (uint32_t)t.sbox[c >> 8 & 255] << 8 | t.sbox[d & 255];
	};
	out[0] = last(s0, s1, s2, s3) ^ k[0];
	out[1] = last(s1, s2, s3, s0) ^ k[1];
	out[2] = last(s2, s3, s0, s1) ^ k[2];
	out[3] = last(s3, s0, s1, s2) ^ k[3];
}

// Decryption key for the equivalent inverse cipher
inline void invert_key(const AesTables &t, const uint32_t *rk, int rounds, uint32_t *dk) {
	for (int r = 0; r <= rounds; r++) {
		for (int c = 0; c < 4; c++) {
			const uint32_t w = rk[4 * (rounds - r) + c];
			dk[4 * r + c] = r == 0 || r == rounds
			                    ? w
			                    : t.td[0][t.sbox[w >> 24]] ^ t.td[1][t.sbox[w >> 16 & 255]] ^
			                          t.td[2][t.sbox[w >> 8 & 255]] ^ t.td[3][t.sbox[w & 255]];
		}
	}
}

inline void decrypt(const AesTables &t, const uint32_t *dk, int rounds, const uint32_t in[4], uint32_t out[4]) {
	uint32_t s0 = in[0] ^ dk[0], s1 = in[1] ^ dk[1], s2 = in[2] ^ dk[2], s3 = in[3] ^ dk[3];
	const uint32_t *k = dk + 4;
	for (int r = 1; r < rounds; r++, k += 4) {
		const uint32_t t0 = t.td[0][s0 >> 24] ^ t.td[1][s3 >> 16 & 255] ^ t.td[2][s2 >> 8 & 255] ^ t.td[3][s1 & 255] ^ k[0];
		const uint32_t t1 = t.td[0][s1 >> 24] ^ t.td[1][s0 >> 16 & 255] ^ t.td[2][s3 >> 8 & 255] ^ t.td[3][s2 & 255] ^ k[1];
		const uint32_t t2 = t.td[0][s2 >> 24] ^ t.td[1][s1 >> 16 & 255] ^ t.td[2][s0 >> 8 & 255] ^ t.td[3][s3 & 255] ^ k[2];
		const uint32_t t3 = t.td[0][s3 >> 24] ^ t.td[1][s2 >> 16 & 255] ^ t.td[2][s1 >> 8 & 255] ^ t.td[3][s0 & 255] ^ k[3];
		s0 = t0;
		s1 = t1;
		s2 = t2;
		s3 = t3;
	}
	const auto last = [&](uint32_t a, uint32_t b, uint32_t c, uint32_t d) -> uint32_t {
		return (uint32_t)t.inv[a >> 24] << 24 | (uint32_t)t.inv[b >> 16 & 255] << 16 |
		       (uint32_t)t.inv[c >> 8 & 255] << 8 | t.inv[d & 255];
	};
	out[0] = last(s0, s3, s2, s1) ^ k[0];
	out[1] = last(s1, s0, s3, s2) ^ k[1];
	out[2] = last(s2, s1, s0, s3) ^ k[2];
	out[3] = last(s3, s2, s1, s0) ^ k[3];
}

enum Mode { CTR = 0, GCM_CTR = 1, CBC_DECRYPT = 2, CBC_ENCRYPT = 3 };

// Whole blocks. chain: the counter or the previous cipher block (16 bytes), moved on. src and dst may be the same.
inline bool aes_blocks(int mode, const uint32_t *rk, size_t rk_words, uint8_t *chain, const uint8_t *src, uint8_t *dst,
                       size_t blocks) {
	if (mode < CTR || mode > CBC_ENCRYPT || (rk_words != 44 && rk_words != 52 && rk_words != 60))
		return false;
	const int rounds = (int)(rk_words / 4) - 1;
	const AesTables &t = tables();
	uint32_t c[4], x[4], o[4];
	for (int i = 0; i < 4; i++)
		c[i] = be32(chain + 4 * i);
	if (mode == CTR || mode == GCM_CTR) {
		for (; blocks; blocks--, src += 16, dst += 16) {
			encrypt(t, rk, rounds, c, o);
			for (int i = 0; i < 4; i++)
				put_be32(dst + 4 * i, be32(src + 4 * i) ^ o[i]);
			if (++c[3] == 0 && mode == CTR && ++c[2] == 0 && ++c[1] == 0)
				++c[0];
		}
	} else if (mode == CBC_DECRYPT) {
		uint32_t dk[60];
		invert_key(t, rk, rounds, dk);
		for (; blocks; blocks--, src += 16, dst += 16) {
			for (int i = 0; i < 4; i++)
				x[i] = be32(src + 4 * i);
			decrypt(t, dk, rounds, x, o);
			for (int i = 0; i < 4; i++) {
				put_be32(dst + 4 * i, o[i] ^ c[i]);
				c[i] = x[i];
			}
		}
	} else {
		for (; blocks; blocks--, src += 16, dst += 16) {
			for (int i = 0; i < 4; i++)
				x[i] = be32(src + 4 * i) ^ c[i];
			encrypt(t, rk, rounds, x, c);
			for (int i = 0; i < 4; i++)
				put_be32(dst + 4 * i, c[i]);
		}
	}
	for (int i = 0; i < 4; i++)
		put_be32(chain + 4 * i, c[i]);
	return true;
}

// GHASH over data (the last block filled up with zeros), state is moved on.
inline void ghash(uint8_t *state, const uint8_t *h, const uint8_t *data, size_t len) {
	uint64_t hi[16], lo[16], rem[16]; // multiples of h for 4 bits
	uint64_t vh = be64(h), vl = be64(h + 8);
	const uint64_t poly = 0xe100000000000000ULL;
	hi[0] = lo[0] = 0;
	for (int i = 8; i; i >>= 1) {
		hi[i] = vh;
		lo[i] = vl;
		const uint64_t carry = vl & 1 ? poly : 0;
		vl = vl >> 1 | vh << 63;
		vh = (vh >> 1) ^ carry;
	}
	for (int i = 2; i < 16; i <<= 1) {
		for (int j = 1; j < i; j++) {
			hi[i + j] = hi[i] ^ hi[j];
			lo[i + j] = lo[i] ^ lo[j];
		}
	}
	for (int i = 0; i < 16; i++) { // what the 4 bits shifted out at the end come back as
		uint64_t a = 0, b = (uint64_t)i;
		for (int k = 0; k < 4; k++) {
			const uint64_t carry = b & 1 ? poly : 0;
			b = b >> 1 | a << 63;
			a = (a >> 1) ^ carry;
		}
		rem[i] = a;
	}
	uint8_t x[16];
	memcpy(x, state, 16);
	while (len) {
		const size_t n = len < 16 ? len : 16;
		for (size_t i = 0; i < n; i++)
			x[i] ^= data[i];
		data += n;
		len -= n;
		uint64_t zh = 0, zl = 0;
		for (int i = 31; i >= 0; i--) {
			const int nib = i & 1 ? x[i >> 1] & 15 : x[i >> 1] >> 4;
			if (i != 31) {
				const uint64_t r = zl & 15;
				zl = zl >> 4 | zh << 60;
				zh = (zh >> 4) ^ rem[r];
			}
			zh ^= hi[nib];
			zl ^= lo[nib];
		}
		put_be64(x, zh);
		put_be64(x + 8, zl);
	}
	memcpy(state, x, 16);
}

inline void sha256(const uint8_t *p, size_t len, uint8_t *out) {
	static const uint32_t K[64] = {
	    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
	uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
	const auto block = [&](const uint8_t *b) {
		uint32_t w[64], s[8];
		for (int i = 0; i < 16; i++)
			w[i] = be32(b + 4 * i);
		for (int i = 16; i < 64; i++) {
			const uint32_t s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >> 3);
			const uint32_t s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >> 10);
			w[i] = w[i - 16] + s0 + w[i - 7] + s1;
		}
		memcpy(s, h, sizeof s);
		for (int i = 0; i < 64; i++) {
			const uint32_t a = s[0], e = s[4];
			const uint32_t t1 = s[7] + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & s[5]) ^ (~e & s[6])) + K[i] + w[i];
			const uint32_t t2 = (ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & s[1]) ^ (a & s[2]) ^ (s[1] & s[2]));
			memmove(s + 1, s, 7 * sizeof s[0]);
			s[4] += t1;
			s[0] = t1 + t2;
		}
		for (int i = 0; i < 8; i++)
			h[i] += s[i];
	};
	size_t left = len;
	for (; left >= 64; left -= 64, p += 64)
		block(p);
	uint8_t tail[128] = {0};
	if (left)
		memcpy(tail, p, left);
	tail[left] = 0x80;
	const size_t n = left < 56 ? 64 : 128;
	put_be64(tail + n - 8, (uint64_t)len * 8);
	block(tail);
	if (n == 128)
		block(tail + 64);
	for (int i = 0; i < 8; i++)
		put_be32(out + 4 * i, h[i]);
}

} // namespace nx_crypto
