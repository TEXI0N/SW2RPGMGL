// Big PNGs (map chip sets of 384 x 24000) take the game about a second to unpack, each time a map opens: its decoder is
// WebAssembly. Here the picture is unpacked natively and handed over as a PNG without compression and filters: the
// same pixels, but the game only has to copy them.
#pragma once

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>
#include <zlib.h>

namespace wolf {

inline uint32_t pngBe32(const uint8_t* p) {
  return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | p[3];
}

// The Paeth filter of 4-byte pixels, one pixel at a time (most rows of a picture use it)
inline void paeth4(uint8_t* d, const uint8_t* up, size_t row) {
  typedef uint8_t B4 __attribute__((vector_size(4)));
  typedef int16_t S4 __attribute__((vector_size(8)));
  S4 a {}, c {};
  for (size_t i = 0; i < row; i += 4) {
    B4 ub, xb;
    memcpy(&ub, up + i, 4);
    memcpy(&xb, d + i, 4);
    const S4 b = __builtin_convertvector(ub, S4), x = __builtin_convertvector(xb, S4);
    S4 pa = b - c, pb = a - c, pc = pa + pb;
    pa = pa < 0 ? -pa : pa;
    pb = pb < 0 ? -pb : pb;
    pc = pc < 0 ? -pc : pc;
    const S4 bc = pb <= pc ? b : c;
    a = (x + ((pa <= pb) & (pa <= pc) ? a : bc)) & 255;
    c = b;
    const B4 res = __builtin_convertvector(a, B4);
    memcpy(d + i, &res, 4);
  }
}

// False (and `out` untouched) for anything that is not a plain, complete, non-interlaced PNG within maxRaw bytes.
inline bool unpackPng(const std::vector<uint8_t>& in, size_t maxRaw, std::vector<uint8_t>& out) {
  static const uint8_t kSig[8] = {0x89, 'P', 'N', 'G', 13, 10, 26, 10};
  if (in.size() < 57 || memcmp(in.data(), kSig, 8) != 0 || memcmp(&in[12], "IHDR", 4) != 0 || pngBe32(&in[8]) != 13) return false;
  const uint32_t w = pngBe32(&in[16]), h = pngBe32(&in[20]);
  const int depth = in[24], type = in[25];
  if (!w || !h || w > 65535 || h > 65535 || depth != 8 || in[26] || in[27] || in[28]) return false;
  const size_t bpp = type == 6 ? 4 : type == 2 ? 3 : type == 3 || type == 0 ? 1 : 0;
  if (!bpp) return false;
  const size_t row = size_t(w) * bpp, line = row + 1, total = line * h;
  if (total > maxRaw) return false;

  // the chunks: everything but IDAT is kept as it is
  std::vector<std::pair<size_t, size_t>> before, idat, after;
  size_t p = 8;
  bool end = false;
  while (!end) {
    if (in.size() - p < 12) return false;
    const size_t len = pngBe32(&in[p]);
    if (len > in.size() - p - 12) return false;
    if (memcmp(&in[p + 4], "IDAT", 4) == 0) {
      if (!after.empty()) return false;
      idat.emplace_back(p + 8, len);
    } else {
      (idat.empty() ? before : after).emplace_back(p, len + 12);
      end = memcmp(&in[p + 4], "IEND", 4) == 0;
    }
    p += len + 12;
  }
  if (idat.empty()) return false;

  constexpr size_t kBlock = 65535;
  const size_t blocks = (total + kBlock - 1) / kBlock;
  const size_t zsize = 2 + blocks * 5 + total + 4;
  size_t keep = 8;
  for (auto& c : before) keep += c.second;
  for (auto& c : after) keep += c.second;

  std::vector<uint8_t> raw(total);
  z_stream z {};
  if (inflateInit(&z) != Z_OK) return false;
  z.next_out = raw.data();
  z.avail_out = static_cast<uInt>(total);
  int rc = Z_OK;
  for (auto& c : idat) {
    z.next_in = const_cast<Bytef*>(&in[c.first]);
    z.avail_in = static_cast<uInt>(c.second);
    rc = inflate(&z, Z_NO_FLUSH);
    if (rc != Z_OK && rc != Z_BUF_ERROR) break;
  }
  const bool whole = z.total_out == total && rc == Z_STREAM_END;
  inflateEnd(&z);
  if (!whole) return false;

  const std::vector<uint8_t> zero(row, 0);
  const uint8_t* up = zero.data();
  for (uint32_t y = 0; y < h; y++) {
    uint8_t* f = &raw[y * line];
    uint8_t* d = f + 1;
    switch (*f) {
      case 0: break;
      case 1: for (size_t i = bpp; i < row; i++) d[i] += d[i - bpp]; break;
      case 2: for (size_t i = 0; i < row; i++) d[i] += up[i]; break;
      case 3:
        for (size_t i = 0; i < bpp; i++) d[i] += up[i] >> 1;
        for (size_t i = bpp; i < row; i++) d[i] += (d[i - bpp] + up[i]) >> 1;
        break;
      case 4:
        if (bpp == 4) {
          paeth4(d, up, row);
          break;
        }
        for (size_t i = 0; i < bpp; i++) d[i] += up[i];
        for (size_t i = bpp; i < row; i++) {
          const int a = d[i - bpp], b = up[i], c = up[i - bpp];
          const int pa = std::abs(b - c), pb = std::abs(a - c), pc = std::abs(a + b - 2 * c);
          d[i] += static_cast<uint8_t>(pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
        break;
      default: return false;
    }
    *f = 0;
    up = d;
  }

  std::vector<uint8_t> o(keep + 12 + zsize);
  uint8_t* q = o.data();
  auto put = [&q](const void* src, size_t n) { memcpy(q, src, n), q += n; };
  auto put32 = [&q](uint32_t v) { *q++ = v >> 24, *q++ = v >> 16, *q++ = v >> 8, *q++ = v; };
  put(kSig, 8);
  for (auto& c : before) put(&in[c.first], c.second);
  put32(static_cast<uint32_t>(zsize));
  const uint8_t* crcFrom = q;
  put("IDAT\x78\x01", 6);
  for (size_t at = 0; at < total; at += kBlock) {
    const size_t n = total - at < kBlock ? total - at : kBlock;
    const uint8_t head[5] = {uint8_t(at + n == total), uint8_t(n), uint8_t(n >> 8), uint8_t(~n), uint8_t(~n >> 8)};
    put(head, 5);
    put(&raw[at], n);
  }
  put32(static_cast<uint32_t>(adler32(adler32(0, nullptr, 0), raw.data(), static_cast<uInt>(total))));
  put32(static_cast<uint32_t>(crc32(0, crcFrom, static_cast<uInt>(q - crcFrom))));
  for (auto& c : after) put(&in[c.first], c.second);
  out.swap(o);
  return true;
}

}  // namespace wolf
