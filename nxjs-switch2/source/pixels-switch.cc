// Native helpers for the game loader. Per-pixel / per-bit JavaScript loops are very slow without a JIT.
#include "pixels-switch.h"
#include "asmjs-switch.h"
#include "crypto-switch.h"
#include "lz-switch.h"
#include "utf8-switch.h"
#include "types.h"
#include "util.h"
#include <string.h>
#include <string>
#include <switch.h>
#include <png.h>
#include <zlib.h>
#include <vector>

using namespace v8;

size_t nx_text_stats(double *out, size_t n); // canvas.cc
void nx_canvas_use_gpu(const FunctionCallbackInfo<Value> &info);

namespace {

uint8_t *view_data(Local<Value> v, size_t *len) {
	if (!v->IsArrayBufferView())
		return nullptr;
	Local<ArrayBufferView> view = v.As<ArrayBufferView>();
	*len = view->ByteLength();
	return static_cast<uint8_t *>(view->Buffer()->Data()) + view->ByteOffset();
}

// unpremultiplyRgba(src, dst) -> boolean: RGBA bytes with premultiplied alpha to straight alpha. Same result
// as PIXI's Extract.arrayPostDivide: round(min(c * 255 / a, 255)), and unchanged colors where alpha is 0.
void unpremultiply_rgba(const FunctionCallbackInfo<Value> &info) {
	size_t src_len = 0, dst_len = 0;
	const uint8_t *src = view_data(info[0], &src_len);
	uint8_t *dst = view_data(info[1], &dst_len);
	if (!src || !dst || dst_len < src_len) {
		info.GetReturnValue().Set(false);
		return;
	}
	nx_unpremultiply_rgba(src, dst, src_len / 4);
	info.GetReturnValue().Set(true);
}

// lzStringDecompressBase64(text) -> string, or undefined: not a valid save text, use the original decoder.
void lz_decompress(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString())
		return;
	String::Value in(iso, info[0]);
	std::vector<uint16_t> out;
	Local<String> res;
	if (!*in || !nx_lz::decompress_base64(*in, (size_t)in.length(), out) || out.size() > (size_t)String::kMaxLength)
		return;
	if (String::NewFromTwoByte(iso, out.data(), NewStringType::kNormal, (int)out.size()).ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// lzStringCompressBase64(text) -> string, or undefined: use the original encoder. The result is decoded and
// compared with the input first, because it ends up in save files.
void lz_compress(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString())
		return;
	String::Value in(iso, info[0]);
	const size_t len = (size_t)in.length();
	if (!*in || len == 0)
		return;
	const std::string out = nx_lz::compress_base64(*in, len);
	const std::vector<uint16_t> wide(out.begin(), out.end());
	std::vector<uint16_t> check;
	if (!nx_lz::decompress_base64(wide.data(), wide.size(), check) || check.size() != len ||
	    memcmp(check.data(), *in, len * 2) != 0)
		return;
	Local<String> res;
	if (String::NewFromOneByte(iso, (const uint8_t *)out.data(), NewStringType::kNormal, (int)out.size())
	        .ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// decodeUtf8(bytes, start) -> string, or undefined: use the JavaScript decoder.
void decode_utf8(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	size_t len = 0;
	const uint8_t *p = view_data(info[0], &len);
	uint32_t start = 0;
	if (!p || !info[1]->Uint32Value(iso->GetCurrentContext()).To(&start) || start > len)
		return;
	p += start;
	len -= start;
	if (len == 0 || len > (size_t)String::kMaxLength)
		return;
	Local<String> res;
	if (nx_utf8::is_ascii(p, len)) {
		if (String::NewFromOneByte(iso, p, NewStringType::kNormal, (int)len).ToLocal(&res))
			info.GetReturnValue().Set(res);
		return;
	}
	std::vector<uint16_t> units;
	if (nx_utf8::decode(p, len, units) < 0x100) {
		const std::vector<uint8_t> narrow(units.begin(), units.end());
		if (!String::NewFromOneByte(iso, narrow.data(), NewStringType::kNormal, (int)narrow.size()).ToLocal(&res))
			return;
	} else if (!String::NewFromTwoByte(iso, units.data(), NewStringType::kNormal, (int)units.size()).ToLocal(&res)) {
		return;
	}
	info.GetReturnValue().Set(res);
}

struct AsmEntry {
	nx_asmjs::Module *module;
	int function;
};
std::vector<AsmEntry> asm_entries;

// asmCompile(source of the asm.js factory function, export name) -> id, or a text: why not.
void asm_compile(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	String::Utf8Value src(iso, info[0]);
	String::Utf8Value name(iso, info[1]);
	if (!*src || !*name)
		return;
	nx_asmjs::Module *m = new nx_asmjs::Module();
	if (m->load(std::string(*src, (size_t)src.length()))) {
		const int f = m->entry(*name);
		if (f >= 0 && m->usable(f)) {
			asm_entries.push_back({m, f});
			info.GetReturnValue().Set((uint32_t)asm_entries.size());
			return;
		}
	}
	info.GetReturnValue().Set(nx_str(iso, m->error.empty() ? "unsupported code" : m->error.c_str()));
	delete m;
}

// asmCall(id, heap ArrayBuffer, argument) -> boolean: done. false: the heap may be half updated.
void asm_call(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	uint32_t id = 0;
	double arg = 0;
	info.GetReturnValue().Set(false);
	if (!info[0]->Uint32Value(context).To(&id) || id < 1 || id > asm_entries.size() || !info[1]->IsArrayBuffer() ||
	    !info[2]->NumberValue(context).To(&arg))
		return;
	Local<ArrayBuffer> heap = info[1].As<ArrayBuffer>();
	const AsmEntry &e = asm_entries[id - 1];
	info.GetReturnValue().Set(
	    e.module->call(e.function, static_cast<uint8_t *>(heap->Data()), heap->ByteLength(), &arg, 1, nullptr));
}

// bytesEqual(view, view) -> boolean
void bytes_equal(const FunctionCallbackInfo<Value> &info) {
	size_t a_len = 0, b_len = 0;
	const uint8_t *a = view_data(info[0], &a_len);
	const uint8_t *b = view_data(info[1], &b_len);
	info.GetReturnValue().Set(a && b && a_len == b_len && memcmp(a, b, a_len) == 0);
}

// aesBlocks(mode, expanded key, chain, src, src offset, dst, dst offset, blocks) -> boolean: done. Modes and chain:
// crypto-switch.h. src and dst may be the same view.
void aes_blocks(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	size_t rk_len = 0, chain_len = 0, src_len = 0, dst_len = 0;
	int32_t mode = -1;
	uint32_t src_at = 0, dst_at = 0, blocks = 0;
	info.GetReturnValue().Set(false);
	if (!info[1]->IsUint32Array() || !info[0]->Int32Value(context).To(&mode) ||
	    !info[4]->Uint32Value(context).To(&src_at) || !info[6]->Uint32Value(context).To(&dst_at) ||
	    !info[7]->Uint32Value(context).To(&blocks))
		return;
	const uint8_t *rk = view_data(info[1], &rk_len);
	uint8_t *chain = view_data(info[2], &chain_len);
	const uint8_t *src = view_data(info[3], &src_len);
	uint8_t *dst = view_data(info[5], &dst_len);
	const size_t bytes = (size_t)blocks * 16;
	if (!rk || !chain || !src || !dst || chain_len != 16 || rk_len > 240 || src_at > src_len ||
	    src_len - src_at < bytes || dst_at > dst_len || dst_len - dst_at < bytes)
		return;
	uint32_t key[60];
	memcpy(key, rk, rk_len);
	info.GetReturnValue().Set(nx_crypto::aes_blocks(mode, key, rk_len / 4, chain, src + src_at, dst + dst_at, blocks));
}

// ghash(state, h, data) -> boolean: done.
void ghash(const FunctionCallbackInfo<Value> &info) {
	size_t state_len = 0, h_len = 0, len = 0;
	uint8_t *state = view_data(info[0], &state_len);
	const uint8_t *h = view_data(info[1], &h_len);
	const uint8_t *data = view_data(info[2], &len);
	const bool ok = state && h && data && state_len == 16 && h_len == 16;
	if (ok)
		nx_crypto::ghash(state, h, data, len);
	info.GetReturnValue().Set(ok);
}

// sha256(data, out) -> boolean: done.
void sha256(const FunctionCallbackInfo<Value> &info) {
	size_t len = 0, out_len = 0;
	const uint8_t *data = view_data(info[0], &len);
	uint8_t *out = view_data(info[1], &out_len);
	const bool ok = data && out && out_len == 32;
	if (ok)
		nx_crypto::sha256(data, len, out);
	info.GetReturnValue().Set(ok);
}

// textStats(Float64Array): text drawing counters (see nx_text_stats) for the log.
void text_stats(const FunctionCallbackInfo<Value> &info) {
	size_t len = 0;
	uint8_t *out = info[0]->IsFloat64Array() ? view_data(info[0], &len) : nullptr;
	double v[16];
	if (!out)
		return;
	const size_t n = nx_text_stats(v, len / 8 < 16 ? len / 8 : 16);
	memcpy(out, v, n * 8);
	info.GetReturnValue().Set((uint32_t)n);
}

// ---- APNG: frames decoded by libpng, composited like UPNG.toRGBA8 (PixiApngAndGif, ApngPicture) ----
namespace apng {

uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
void put32(std::vector<uint8_t> &v, uint32_t x) {
	v.push_back(x >> 24); v.push_back(x >> 16); v.push_back(x >> 8); v.push_back(x);
}
void chunk(std::vector<uint8_t> &out, const char *type, const uint8_t *data, size_t len) {
	put32(out, (uint32_t)len);
	const size_t at = out.size();
	out.insert(out.end(), type, type + 4);
	out.insert(out.end(), data, data + len);
	put32(out, (uint32_t)crc32(0, out.data() + at, (uInt)(len + 4)));
}

struct Frame {
	uint32_t x = 0, y = 0, w = 0, h = 0, delay = 0;
	uint8_t dispose = 0, blend = 0;
	std::vector<uint8_t> data; // zlib stream (IDAT / fdAT without sequence numbers)
};

// One frame as a standalone PNG (IHDR with the frame's size, PLTE / tRNS, IDAT), decoded to RGBA.
bool decode_frame(const uint8_t *ihdr, const std::vector<uint8_t> &plte, const std::vector<uint8_t> &trns,
                  const Frame &f, std::vector<uint8_t> &rgba) {
	static const uint8_t sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
	std::vector<uint8_t> png(sig, sig + 8);
	uint8_t hdr[13];
	memcpy(hdr, ihdr, 13);
	hdr[0] = f.w >> 24; hdr[1] = f.w >> 16; hdr[2] = f.w >> 8; hdr[3] = f.w;
	hdr[4] = f.h >> 24; hdr[5] = f.h >> 16; hdr[6] = f.h >> 8; hdr[7] = f.h;
	chunk(png, "IHDR", hdr, 13);
	if (!plte.empty()) chunk(png, "PLTE", plte.data(), plte.size());
	if (!trns.empty()) chunk(png, "tRNS", trns.data(), trns.size());
	chunk(png, "IDAT", f.data.data(), f.data.size());
	chunk(png, "IEND", nullptr, 0);
	png_image img;
	memset(&img, 0, sizeof(img));
	img.version = PNG_IMAGE_VERSION;
	if (!png_image_begin_read_from_memory(&img, png.data(), png.size())) return false;
	img.format = PNG_FORMAT_RGBA;
	if (img.width != f.w || img.height != f.h) { png_image_free(&img); return false; }
	rgba.assign((size_t)f.w * f.h * 4, 0);
	if (!png_image_finish_read(&img, nullptr, rgba.data(), 0, nullptr)) { png_image_free(&img); return false; }
	return true;
}

// UPNG._copyTile modes 0 (copy) and 1 (source over, straight alpha)
void copy_tile(const uint8_t *src, uint32_t sw, uint32_t sh, uint8_t *dst, uint32_t dw, uint32_t dh,
               uint32_t x, uint32_t y, int mode) {
	const uint32_t w = sw < dw ? sw : dw, h = sh < dh ? sh : dh;
	for (uint32_t j = 0; j < h; j++) {
		if (y + j >= dh) break;
		for (uint32_t i = 0; i < w; i++) {
			if (x + i >= dw) break;
			const uint8_t *s = src + ((size_t)j * sw + i) * 4;
			uint8_t *d = dst + ((size_t)(y + j) * dw + x + i) * 4;
			if (mode == 0) { memcpy(d, s, 4); continue; }
			const float sa = s[3] * (1.0f / 255), da = d[3] * (1.0f / 255), inv = 1 - sa;
			const float oa = sa + da * inv, k = oa == 0 ? 0 : 1 / oa;
			const float r = (s[0] * sa + d[0] * da * inv) * k, g = (s[1] * sa + d[1] * da * inv) * k;
			const float b = (s[2] * sa + d[2] * da * inv) * k;
			// Uint8Array stores truncate (UPNG writes floats into one)
			d[3] = (uint8_t)(255 * oa); d[0] = (uint8_t)r; d[1] = (uint8_t)g; d[2] = (uint8_t)b;
		}
	}
}

} // namespace apng

// apngDecode(bytes) -> {width, height, delays: number[], rgba: ArrayBuffer (frames x w x h x 4)} or null (not an
// APNG this decoder takes: the caller uses the plugin's own JavaScript decoder then).
void apng_decode(const FunctionCallbackInfo<Value> &info) {
	using namespace apng;
	Isolate *iso = info.GetIsolate();
	Local<Context> context = iso->GetCurrentContext();
	info.GetReturnValue().SetNull();
	size_t len = 0;
	const uint8_t *a = view_data(info[0], &len);
	static const uint8_t sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
	if (!a || len < 33 || memcmp(a, sig, 8) != 0) return;
	const uint8_t *ihdr = nullptr;
	std::vector<uint8_t> plte, trns;
	std::vector<Frame> frames;
	bool actl = false, seen_fctl = false;
	for (size_t at = 8; at + 12 <= len;) {
		const uint32_t n = be32(a + at);
		const uint8_t *t = a + at + 4, *d = a + at + 8;
		if (n > len - at - 12) return;
		if (!memcmp(t, "IHDR", 4) && n == 13) ihdr = d;
		else if (!memcmp(t, "PLTE", 4)) plte.assign(d, d + n);
		else if (!memcmp(t, "tRNS", 4)) trns.assign(d, d + n);
		else if (!memcmp(t, "acTL", 4)) actl = true;
		else if (!memcmp(t, "fcTL", 4) && n >= 26) {
			Frame f;
			f.w = be32(d + 4); f.h = be32(d + 8); f.x = be32(d + 12); f.y = be32(d + 16);
			const double dn = be16(d + 20), dd = be16(d + 22);
			f.delay = (uint32_t)(1000.0 * dn / (dd == 0 ? 100.0 : dd) + 0.5);
			f.dispose = d[24]; f.blend = d[25];
			frames.push_back(std::move(f));
			seen_fctl = true;
		} else if (!memcmp(t, "IDAT", 4)) {
			if (seen_fctl && frames.size() == 1) frames[0].data.insert(frames[0].data.end(), d, d + n);
		} else if (!memcmp(t, "fdAT", 4) && n > 4 && !frames.empty()) {
			frames.back().data.insert(frames.back().data.end(), d + 4, d + n);
		} else if (!memcmp(t, "IEND", 4)) break;
		at += 12 + n;
	}
	// 8-bit only (libpng's simplified reader changes 16-bit colours; UPNG keeps the high byte)
	if (!ihdr || !actl || frames.empty() || ihdr[8] > 8 || ihdr[12] != 0) return;
	const uint32_t W = be32(ihdr), H = be32(ihdr + 4);
	const size_t frame_bytes = (size_t)W * H * 4;
	if (W == 0 || H == 0 || W > 8192 || H > 8192 || frame_bytes * frames.size() > (size_t)768 << 20) return;
	std::vector<uint8_t> all(frame_bytes * frames.size());
	std::vector<uint8_t> cur, img;
	const std::vector<uint8_t> empty(frame_bytes, 0);
	for (size_t i = 0; i < frames.size(); i++) {
		const Frame &f = frames[i];
		if (f.data.empty() || !decode_frame(ihdr, plte, trns, f, img)) return;
		if (i == 0) {
			if (f.w != W || f.h != H) { cur.assign(frame_bytes, 0); copy_tile(img.data(), f.w, f.h, cur.data(), W, H, f.x, f.y, 0); }
			else cur = img;
		} else {
			copy_tile(img.data(), f.w, f.h, cur.data(), W, H, f.x, f.y, f.blend == 0 ? 0 : 1);
		}
		memcpy(all.data() + i * frame_bytes, cur.data(), frame_bytes);
		if (f.dispose == 1) {
			copy_tile(empty.data(), f.w, f.h, cur.data(), W, H, f.x, f.y, 0);
		} else if (f.dispose == 2) {
			size_t c = i == 0 ? 0 : i - 1;
			while (c > 0 && frames[c].dispose == 2) c--;
			memcpy(cur.data(), all.data() + c * frame_bytes, frame_bytes);
		}
	}
	Local<ArrayBuffer> buf = ArrayBuffer::New(iso, all.size());
	memcpy(buf->GetBackingStore()->Data(), all.data(), all.size());
	Local<Array> delays = Array::New(iso, (int)frames.size());
	for (size_t i = 0; i < frames.size(); i++)
		delays->Set(context, (uint32_t)i, Number::New(iso, frames[i].delay)).Check();
	Local<Object> out = Object::New(iso);
	out->Set(context, nx_str(iso, "width"), Number::New(iso, W)).Check();
	out->Set(context, nx_str(iso, "height"), Number::New(iso, H)).Check();
	out->Set(context, nx_str(iso, "delays"), delays).Check();
	out->Set(context, nx_str(iso, "rgba"), buf).Check();
	info.GetReturnValue().Set(out);
}

// ---- zlib (MZ saves, WOFF fonts, Node's zlib.*Sync for plugins): the JavaScript inflaters are slow without a JIT ----
// mode: 0 zlib, 1 raw deflate, 2 gzip, 3 zlib or gzip (inflate only)
static int zlib_window_bits(int mode, bool inflating) {
	switch (mode) {
	case 1: return -15;
	case 2: return 31;
	case 3: return inflating ? 47 : 15;
	default: return 15;
	}
}

static Local<Uint8Array> bytes_to_js(Isolate *iso, const uint8_t *data, size_t n) {
	Local<ArrayBuffer> buf = ArrayBuffer::New(iso, n);
	if (n) memcpy(buf->GetBackingStore()->Data(), data, n);
	return Uint8Array::New(buf, 0, n);
}

// zlibInflate(bytes, mode = 3) -> Uint8Array, or null for data that is not a complete stream
void zlib_inflate(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	info.GetReturnValue().SetNull();
	size_t len = 0;
	const uint8_t *src = view_data(info[0], &len);
	if (!src) return;
	const int mode = info.Length() > 1 ? info[1]->Int32Value(context).FromMaybe(3) : 3;
	z_stream zs;
	memset(&zs, 0, sizeof(zs));
	if (inflateInit2(&zs, zlib_window_bits(mode, true)) != Z_OK) return;
	std::vector<uint8_t> out(len * 4 + 4096);
	zs.next_in = (Bytef *)src;
	zs.avail_in = (uInt)len;
	int rc = Z_OK;
	for (;;) {
		if (zs.total_out == out.size()) {
			if (out.size() > ((size_t)1 << 30)) break;
			out.resize(out.size() * 2);
		}
		zs.next_out = out.data() + zs.total_out;
		zs.avail_out = (uInt)(out.size() - zs.total_out);
		rc = inflate(&zs, Z_NO_FLUSH);
		if (rc == Z_STREAM_END) break;
		if (rc == Z_BUF_ERROR && zs.avail_out == 0) continue;  // more room needed
		if (rc != Z_OK) break;
	}
	const size_t n = zs.total_out;
	inflateEnd(&zs);
	if (rc != Z_STREAM_END) return;
	info.GetReturnValue().Set(bytes_to_js(info.GetIsolate(), out.data(), n));
}

// zlibDeflate(bytes, level = 6, mode = 0) -> Uint8Array, or null
void zlib_deflate(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	info.GetReturnValue().SetNull();
	size_t len = 0;
	const uint8_t *src = view_data(info[0], &len);
	if (!src) return;
	int level = info.Length() > 1 ? info[1]->Int32Value(context).FromMaybe(6) : 6;
	if (level < 0 || level > 9) level = 6;
	const int mode = info.Length() > 2 ? info[2]->Int32Value(context).FromMaybe(0) : 0;
	z_stream zs;
	memset(&zs, 0, sizeof(zs));
	if (deflateInit2(&zs, level, Z_DEFLATED, zlib_window_bits(mode, false), 8, Z_DEFAULT_STRATEGY) != Z_OK) return;
	std::vector<uint8_t> out(deflateBound(&zs, (uLong)len) + 64);
	zs.next_in = (Bytef *)src;
	zs.avail_in = (uInt)len;
	zs.next_out = out.data();
	zs.avail_out = (uInt)out.size();
	const int rc = deflate(&zs, Z_FINISH);
	const size_t n = zs.total_out;
	deflateEnd(&zs);
	if (rc != Z_STREAM_END) return;
	info.GetReturnValue().Set(bytes_to_js(info.GetIsolate(), out.data(), n));
}

// swkbdPrompt(initial text, max length, guide text) -> string, or null when cancelled: the Switch's full-screen
// keyboard (the system applet with its own text box, as in the mkxp-z engine). Blocks until it is closed.
void swkbd_prompt(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	Local<Context> context = iso->GetCurrentContext();
	info.GetReturnValue().SetNull();
	std::string initial, guide;
	int32_t max_len = 0;
	if (info.Length() > 0 && info[0]->IsString()) {
		String::Utf8Value v(iso, info[0]);
		if (*v) initial = *v;
	}
	if (info.Length() > 1 && info[1]->IsNumber()) max_len = info[1]->Int32Value(context).FromMaybe(0);
	if (info.Length() > 2 && info[2]->IsString()) {
		String::Utf8Value v(iso, info[2]);
		if (*v) guide = *v;
	}
	SwkbdConfig kbd;
	if (R_FAILED(swkbdCreate(&kbd, 0))) return;
	swkbdConfigMakePresetDefault(&kbd);
	// the big text box with a character counter and a dimmed background, like the VX Ace / XP engine (SDL)
	swkbdConfigSetTextDrawType(&kbd, SwkbdTextDrawType_Box);
	swkbdConfigSetBlurBackground(&kbd, 1);
	if (!initial.empty()) {
		swkbdConfigSetInitialText(&kbd, initial.c_str());
		swkbdConfigSetInitialCursorPos(&kbd, 1); // cursor at the end
	}
	if (!guide.empty()) swkbdConfigSetGuideText(&kbd, guide.c_str());
	if (max_len > 0 && max_len <= 500) swkbdConfigSetStringLenMax(&kbd, (u32)max_len);
	static char out[2048];
	memset(out, 0, sizeof(out));
	const Result rc = swkbdShow(&kbd, out, sizeof(out));
	swkbdClose(&kbd);
	if (R_SUCCEEDED(rc)) info.GetReturnValue().Set(nx_str(iso, out));
}

} // namespace

// `globalThis.__drNative`: the runtime deletes `$` before user code runs, so the loader cannot use that.
void nx_init_pixels(Isolate *iso, Local<Context> context, Local<Object> global) {
	Local<Object> helpers = Object::New(iso);
	NX_SET_FUNC(helpers, "unpremultiplyRgba", unpremultiply_rgba);
	NX_SET_FUNC(helpers, "decodeUtf8", decode_utf8);
	NX_SET_FUNC(helpers, "lzStringDecompressBase64", lz_decompress);
	NX_SET_FUNC(helpers, "lzStringCompressBase64", lz_compress);
	NX_SET_FUNC(helpers, "asmCompile", asm_compile);
	NX_SET_FUNC(helpers, "asmCall", asm_call);
	NX_SET_FUNC(helpers, "bytesEqual", bytes_equal);
	NX_SET_FUNC(helpers, "aesBlocks", aes_blocks);
	NX_SET_FUNC(helpers, "ghash", ghash);
	NX_SET_FUNC(helpers, "sha256", sha256);
	NX_SET_FUNC(helpers, "textStats", text_stats);
	NX_SET_FUNC(helpers, "canvasUseGpu", nx_canvas_use_gpu);
	NX_SET_FUNC(helpers, "swkbdPrompt", swkbd_prompt);
	NX_SET_FUNC(helpers, "apngDecode", apng_decode);
	NX_SET_FUNC(helpers, "zlibInflate", zlib_inflate);
	NX_SET_FUNC(helpers, "zlibDeflate", zlib_deflate);
	global->Set(context, nx_str(iso, "__drNative"), helpers).Check();
}
