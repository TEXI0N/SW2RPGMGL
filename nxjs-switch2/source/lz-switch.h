// RPG Maker MV's LZString.compressToBase64 / decompressFromBase64 (libs/lz-string.js). Byte-identical output.
// No V8 here, so it can be compared with the original on the host.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string>
#include <vector>

namespace nx_lz {

inline const char *base64_key() {
	return "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
}

// Open addressing hash of (dictionary entry, next character) -> dictionary entry.
class Trie {
  public:
	Trie() : slots_(16384, Slot{EMPTY, 0}), mask_(16383) {}
	int32_t find(int32_t parent, uint16_t ch) const {
		const uint64_t k = key(parent, ch);
		for (size_t i = hash(k) & mask_; slots_[i].key != EMPTY; i = (i + 1) & mask_) {
			if (slots_[i].key == k)
				return slots_[i].id;
		}
		return -1;
	}
	void insert(int32_t parent, uint16_t ch, int32_t id) { // the key must be new
		if ((used_ + 1) * 10 >= slots_.size() * 7)
			grow();
		put(slots_, mask_, Slot{key(parent, ch), id});
		used_++;
	}

  private:
	struct Slot {
		uint64_t key;
		int32_t id;
	};
	static constexpr uint64_t EMPTY = UINT64_MAX;
	static uint64_t key(int32_t parent, uint16_t ch) { return ((uint64_t)(uint32_t)parent << 16) | ch; }
	static size_t hash(uint64_t k) {
		k ^= k >> 33;
		k *= 0xff51afd7ed558ccdULL;
		k ^= k >> 33;
		return (size_t)k;
	}
	static void put(std::vector<Slot> &slots, size_t mask, const Slot &s) {
		size_t i = hash(s.key) & mask;
		while (slots[i].key != EMPTY)
			i = (i + 1) & mask;
		slots[i] = s;
	}
	void grow() {
		std::vector<Slot> next(slots_.size() * 2, Slot{EMPTY, 0});
		for (const Slot &s : slots_) {
			if (s.key != EMPTY)
				put(next, next.size() - 1, s);
		}
		slots_.swap(next);
		mask_ = slots_.size() - 1;
	}
	std::vector<Slot> slots_;
	size_t mask_;
	size_t used_ = 0;
};

inline std::string compress_base64(const uint16_t *src, size_t len) {
	// LZString.compress: 16-bit words, most significant bit first
	std::vector<uint16_t> words;
	words.reserve(len / 4 + 8);
	uint32_t val = 0;
	int pos = 0;
	auto bits = [&](uint32_t v, int n) {
		for (int i = 0; i < n; i++, v >>= 1) {
			val = (val << 1) | (v & 1);
			if (pos == 15) {
				words.push_back((uint16_t)val);
				val = 0;
				pos = 0;
			} else {
				pos++;
			}
		}
	};
	Trie trie;
	std::vector<int32_t> new_char(4, -1); // character of an entry that has not been written out yet
	uint64_t enlarge_in = 2;
	int32_t dict_size = 3;
	int num_bits = 2;
	int32_t w = -1;
	auto step = [&]() {
		if (--enlarge_in == 0) {
			enlarge_in = 1ULL << num_bits;
			num_bits++;
		}
	};
	auto emit = [&](int32_t id) {
		if ((size_t)id < new_char.size() && new_char[id] >= 0) {
			const uint32_t ch = (uint32_t)new_char[id];
			bits(ch < 256 ? 0 : 1, num_bits);
			bits(ch, ch < 256 ? 8 : 16);
			step();
			new_char[id] = -1;
		} else {
			bits((uint32_t)id, num_bits);
		}
		step();
	};
	for (size_t i = 0; i < len; i++) {
		const uint16_t c = src[i];
		int32_t root = trie.find(-1, c);
		if (root < 0) {
			root = dict_size++;
			trie.insert(-1, c, root);
			if ((size_t)root >= new_char.size())
				new_char.resize((size_t)root + 256, -1);
			new_char[root] = c;
		}
		const int32_t wc = w < 0 ? root : trie.find(w, c);
		if (wc >= 0) {
			w = wc;
		} else {
			emit(w);
			trie.insert(w, c, dict_size++);
			w = root;
		}
	}
	if (w >= 0)
		emit(w);
	bits(2, num_bits);
	for (;;) {
		val <<= 1;
		if (pos == 15) {
			words.push_back((uint16_t)val);
			break;
		}
		pos++;
	}

	std::string out;
	const size_t n = words.size() * 2;
	out.reserve((n + 2) / 3 * 4);
	auto byte = [&](size_t i) -> uint32_t { return (i & 1) ? words[i >> 1] & 0xff : words[i >> 1] >> 8; };
	const char *k = base64_key();
	for (size_t i = 0; i < n; i += 3) {
		const bool has1 = i + 1 < n, has2 = i + 2 < n;
		const uint32_t v = byte(i) << 16 | (has1 ? byte(i + 1) << 8 : 0) | (has2 ? byte(i + 2) : 0);
		out += k[v >> 18];
		out += k[(v >> 12) & 63];
		out += has1 ? k[(v >> 6) & 63] : '=';
		out += has2 ? k[v & 63] : '=';
	}
	return out;
}

// False for anything that is not a complete, valid save text: the caller then uses the original decoder.
inline bool decompress_base64(const uint16_t *in, size_t len, std::vector<uint16_t> &out) {
	out.clear();
	while (len > 0 && (in[len - 1] == '\n' || in[len - 1] == '\r' || in[len - 1] == ' '))
		len--;
	if (len == 0 || len % 4 != 0)
		return false;
	int8_t lut[128];
	for (int i = 0; i < 128; i++)
		lut[i] = -1;
	for (int i = 0; i < 64; i++)
		lut[(unsigned char)base64_key()[i]] = (int8_t)i;
	size_t pad = 0;
	while (pad < 2 && in[len - 1 - pad] == '=')
		pad++;
	const size_t bytes = len / 4 * 3 - pad;
	std::vector<uint16_t> words((bytes + 1) / 2, 0);
	size_t b = 0;
	for (size_t i = 0; i < len; i += 4) {
		uint32_t v = 0;
		for (size_t j = 0; j < 4; j++) {
			const uint16_t ch = in[i + j];
			uint32_t d = 0;
			if (i + j < len - pad) {
				if (ch >= 128 || lut[ch] < 0)
					return false;
				d = (uint32_t)lut[ch];
			}
			v = v << 6 | d;
		}
		for (int j = 0; j < 3 && b < bytes; j++, b++)
			words[b >> 1] |= (uint16_t)(((v >> (16 - 8 * j)) & 0xff) << ((b & 1) ? 0 : 8));
	}

	// LZString.decompress
	struct Entry {
		uint32_t prev;
		uint16_t ch, first;
		uint32_t len;
	};
	size_t index = 1;
	uint32_t val = words[0], position = 32768;
	auto read = [&](int n) -> uint32_t {
		uint32_t r = 0;
		for (int i = 0; i < n; i++) {
			if (val & position)
				r |= 1u << i;
			position >>= 1;
			if (position == 0) {
				position = 32768;
				val = index < words.size() ? words[index] : 0;
				index++;
			}
		}
		return r;
	};
	const uint32_t tag = read(2);
	if (tag > 1)
		return false;
	const uint16_t c0 = (uint16_t)read(tag == 0 ? 8 : 16);
	std::vector<Entry> dict;
	dict.reserve(4096);
	for (uint16_t i = 0; i < 3; i++)
		dict.push_back(Entry{0, i, i, 0});
	dict.push_back(Entry{0, c0, c0, 1});
	out.push_back(c0);
	uint64_t enlarge_in = 4;
	int num_bits = 3;
	uint32_t w = 3;
	for (;;) {
		if (index > words.size() || num_bits > 30)
			return false;
		uint32_t d = read(num_bits);
		if (d < 2) {
			const uint16_t ch = (uint16_t)read(d == 0 ? 8 : 16);
			d = (uint32_t)dict.size();
			dict.push_back(Entry{0, ch, ch, 1});
			enlarge_in--;
		} else if (d == 2) {
			return true;
		}
		if (enlarge_in == 0) {
			enlarge_in = 1ULL << num_bits;
			num_bits++;
		}
		if (d > dict.size())
			return false;
		const bool fresh = d == dict.size(); // the entry that is about to be added
		const uint16_t first = fresh ? dict[w].first : dict[d].first;
		dict.push_back(Entry{w, first, dict[w].first, dict[w].len + 1});
		const size_t n = dict[d].len;
		if (n == 0 || out.size() + n > (size_t)512 * 1024 * 1024)
			return false;
		out.resize(out.size() + n);
		uint32_t cur = d;
		for (size_t i = 0; i < n; i++) {
			out[out.size() - 1 - i] = dict[cur].ch;
			cur = dict[cur].prev;
		}
		w = d;
		enlarge_in--;
		if (enlarge_in == 0) {
			enlarge_in = 1ULL << num_bits;
			num_bits++;
		}
	}
}

} // namespace nx_lz
