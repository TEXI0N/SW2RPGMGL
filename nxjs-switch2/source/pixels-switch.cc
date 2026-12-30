// Native helpers for the game loader. Per-pixel / per-bit JavaScript loops are very slow without a JIT.
#include "pixels-switch.h"
#include "asmjs-switch.h"
#include "audio-sink.h"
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
#include <woff2/decode.h>
#include <woff2/output.h>

using namespace v8;

size_t nx_text_stats(double *out, size_t n); // canvas.cc
void nx_canvas_use_gpu(const FunctionCallbackInfo<Value> &info);
void nx_canvas_fill_rect_rgba(const FunctionCallbackInfo<Value> &info);
void nx_canvas_rotate_hue(const FunctionCallbackInfo<Value> &info);
void nx_canvas_tint_rect(const FunctionCallbackInfo<Value> &info);
void nx_canvas_measure_text_width(const FunctionCallbackInfo<Value> &info);
void nx_canvas_hash(const FunctionCallbackInfo<Value> &info);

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

// lzStringCompressBase64(text) -> string, or undefined: use the original encoder.
// Codec correctness is verified at startup by installNativeSaveCodec().
void lz_compress(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString())
		return;
	String::Value in(iso, info[0]);
	const size_t len = (size_t)in.length();
	if (!*in || len == 0)
		return;
	const std::string out = nx_lz::compress_base64(*in, len);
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
		if (f.w == 0 || f.h == 0 || f.w > W || f.h > H ||
		    (uint64_t)f.x + f.w > W || (uint64_t)f.y + f.h > H)
			return;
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

// runGlobalScript(source, url) -> the script's completion value. Runs the source as a classic script in the
// global scope, like a browser <script> tag: its top-level let / const / class are shared with later scripts and
// its top-level vars become globals even in strict mode (an indirect eval keeps both to itself, which the loader
// worked around by rewriting every plugin in JavaScript). Syntax and runtime errors are thrown to the caller.
void run_global_script(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	Local<Context> context = iso->GetCurrentContext();
	Local<String> source;
	if (info.Length() < 1 || !info[0]->ToString(context).ToLocal(&source))
		return;
	Local<Value> name = info.Length() > 1 ? info[1] : Local<Value>(v8::Undefined(iso));
	v8::ScriptOrigin origin(name);
	Local<v8::Script> script;
	if (!v8::Script::Compile(context, source, &origin).ToLocal(&script))
		return; // the SyntaxError is pending: the caller gets it
	Local<Value> result;
	if (script->Run(context).ToLocal(&result))
		info.GetReturnValue().Set(result);
}

// ---- Joy-Con 2 mouse (Nmouse, libounce switch2/services/nmouse.h): MV / MZ "input": "mouse-joycon" ----
// The merged pointer follows either Joy-Con (sensor side down on a surface) or a USB mouse. Its range is the game's
// size, so x / y are game coordinates.
static struct {
	bool open;
	bool have_handle;
	HidNmouseHandle handle;
	s32 w, h;
	u64 last_sample;
	u64 next_try; // system tick: no device -> look again at most once a second (the lookup is slow)
	Result rc_init, rc_handle, rc_states;
} g_nmouse = {};

static bool nmouse_get_handle() {
	if (g_nmouse.have_handle)
		return true;
	const u64 now = armGetSystemTick();
	if (now < g_nmouse.next_try)
		return false;
	g_nmouse.next_try = now + armNsToTicks(1000000000ULL);
	Result rc = hidGetMergedNmouseHandle(&g_nmouse.handle);
	if (R_FAILED(rc)) {
		// no merged pointer: the first device of any controller
		HidNmouseHandle first[1];
		s32 n = 0;
		if (R_SUCCEEDED(hidGetAllNmouseHandles(first, 1, &n)) && n > 0) {
			g_nmouse.handle = first[0];
			rc = 0;
		}
	}
	g_nmouse.rc_handle = rc;
	if (R_FAILED(rc))
		return false;
	g_nmouse.have_handle = true;
	hidEnableNmousePointer(g_nmouse.handle, true);
	hidSetNmousePointerPosition(g_nmouse.handle, g_nmouse.w / 2, g_nmouse.h / 2);
	return true;
}

// nmouseOpen(width, height) -> result code (0: ready)
void nmouse_open(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	const s32 w = info.Length() > 0 ? info[0]->Int32Value(context).FromMaybe(1280) : 1280;
	const s32 h = info.Length() > 1 ? info[1]->Int32Value(context).FromMaybe(720) : 720;
	if (!g_nmouse.open && w > 0 && h > 0) {
		g_nmouse.rc_init = hidInitializeNmouse(NULL, 0, w, h, HidNmousePointerType_Default);
		if (R_SUCCEEDED(g_nmouse.rc_init)) {
			g_nmouse.open = true;
			g_nmouse.w = w;
			g_nmouse.h = h;
			hidSetMergedNmouseSourceTypes(HidNmouseType_JoyLeft | HidNmouseType_JoyRight | HidNmouseType_StandardMouse);
		}
	}
	info.GetReturnValue().Set((int32_t)g_nmouse.rc_init);
}

// nmouseRead(width, height) -> Int32Array [x, y, buttons, wheel, flags, new samples, handle rc, states rc]
// (x = -1 while there is no device or sample), or null before nmouseOpen succeeded
void nmouse_read(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	Local<Context> context = iso->GetCurrentContext();
	info.GetReturnValue().SetNull();
	if (!g_nmouse.open)
		return;
	const s32 w = info.Length() > 0 ? info[0]->Int32Value(context).FromMaybe(0) : 0;
	const s32 h = info.Length() > 1 ? info[1]->Int32Value(context).FromMaybe(0) : 0;
	if (w > 0 && h > 0 && (w != g_nmouse.w || h != g_nmouse.h) && R_SUCCEEDED(hidSetNmousePointerRanges(w, h))) {
		g_nmouse.w = w;
		g_nmouse.h = h;
	}
	int32_t out[8] = {-1, -1, 0, 0, 0, 0, 0, 0};
	if (nmouse_get_handle()) {
		HidNmouseState st[16];
		size_t n = 0;
		const Result rc = hidGetNmouseStates(g_nmouse.handle, st, 16, &n);
		g_nmouse.rc_states = rc;
		if (rc == HID_NMOUSE_RESULT_INVALID_HANDLE)
			g_nmouse.have_handle = false; // the Joy-Con went away: look again next time
		if (R_SUCCEEDED(rc) && n > 0) {
			out[0] = st[0].x;
			out[1] = st[0].y;
			out[2] = (int32_t)st[0].buttons;
			out[4] = (int32_t)st[0].flags;
			for (size_t i = 0; i < n && st[i].sampling_number > g_nmouse.last_sample; i++) { // newest first
				out[3] += st[i].wheel_delta_y;
				out[5]++;
			}
			g_nmouse.last_sample = st[0].sampling_number;
		}
	}
	out[6] = (int32_t)g_nmouse.rc_handle;
	out[7] = (int32_t)g_nmouse.rc_states;
	if (info.Length() >= 3 && info[2]->IsInt32Array()) {
		size_t dst_len = 0;
		uint8_t *dst = view_data(info[2], &dst_len);
		if (dst && dst_len >= sizeof(out)) {
			memcpy(dst, out, sizeof(out));
			info.GetReturnValue().Set(info[2]);
			return;
		}
	}
	Local<ArrayBuffer> buf = ArrayBuffer::New(iso, sizeof(out));
	memcpy(buf->GetBackingStore()->Data(), out, sizeof(out));
	info.GetReturnValue().Set(Int32Array::New(buf, 0, 8));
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

// buildTilemapQuads(rectsF32, vertsF32, fromIdx, toIdx) -> boolean:
// Native port of MZ Tilemap.Layer writeQuad() (36 floats per tile quad).
void build_tilemap_quads(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	Local<Context> ctx = iso->GetCurrentContext();
	size_t r_len = 0, v_len = 0;
	const float *rects = reinterpret_cast<const float *>(view_data(info[0], &r_len));
	float *verts = reinterpret_cast<float *>(view_data(info[1], &v_len));
	uint32_t from = 0, to = 0;
	if (!rects || !verts ||
	    !info[2]->Uint32Value(ctx).To(&from) ||
	    !info[3]->Uint32Value(ctx).To(&to)) {
		info.GetReturnValue().Set(false);
		return;
	}
	if (from > to || (size_t)to * 7 * sizeof(float) > r_len ||
	    (size_t)to * 36 * sizeof(float) > v_len) {
		info.GetReturnValue().Set(false);
		return;
	}
	for (uint32_t i = from; i < to; ++i) {
		const float *r = rects + (size_t)i * 7;
		const int32_t set_num = (int32_t)r[0];
		const float tid = (float)(set_num >> 2);
		const float sx = r[1] + (float)(1024 * (set_num & 1));
		const float sy = r[2] + (float)(1024 * ((set_num >> 1) & 1));
		const float dx = r[3];
		const float dy = r[4];
		const float w = r[5];
		const float h = r[6];
		const float fl = sx + 0.5f;
		const float ft = sy + 0.5f;
		const float fr = sx + w - 0.5f;
		const float fb = sy + h - 0.5f;
		const float sxw = sx + w;
		const float syh = sy + h;
		const float dxw = dx + w;
		const float dyh = dy + h;
		float *o = verts + (size_t)i * 36;
		o[0] = tid; o[1] = fl; o[2] = ft; o[3] = fr; o[4] = fb; o[5] = sx;  o[6] = sy;  o[7] = dx;  o[8] = dy;
		o[9] = tid; o[10] = fl; o[11] = ft; o[12] = fr; o[13] = fb; o[14] = sxw; o[15] = sy;  o[16] = dxw; o[17] = dy;
		o[18] = tid; o[19] = fl; o[20] = ft; o[21] = fr; o[22] = fb; o[23] = sxw; o[24] = syh; o[25] = dxw; o[26] = dyh;
		o[27] = tid; o[28] = fl; o[29] = ft; o[30] = fr; o[31] = fb; o[32] = sx;  o[33] = syh; o[34] = dx;  o[35] = dyh;
	}
	info.GetReturnValue().Set(true);
}

// encodeUtf8(str) -> Uint8Array: stack-safe UTF-8 encoder matching encodeUtf8Safe().
void encode_utf8(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString()) return;
	Local<String> str = info[0].As<String>();
	const int len = str->Length();
	if (len == 0) {
		Local<ArrayBuffer> ab = ArrayBuffer::New(iso, 0);
		info.GetReturnValue().Set(Uint8Array::New(ab, 0, 0));
		return;
	}
	String::Value units(iso, str);
	if (!*units) return;
	std::vector<uint8_t> out;
	out.reserve((size_t)len);
	for (int i = 0; i < len;) {
		uint32_t v = (*units)[i++];
		if (v >= 0xd800 && v <= 0xdbff) {
			if (i < len && (((*units)[i] & 0xfc00) == 0xdc00)) {
				v = ((v & 0x3ff) << 10) + ((*units)[i++] & 0x3ff) + 0x10000;
			} else {
				v = 0xfffd;
			}
		} else if (v >= 0xdc00 && v <= 0xdfff) {
			v = 0xfffd;
		}
		if (v < 0x80) {
			out.push_back((uint8_t)v);
		} else if (v < 0x800) {
			out.push_back((uint8_t)(0xc0 | (v >> 6)));
			out.push_back((uint8_t)(0x80 | (v & 0x3f)));
		} else if (v < 0x10000) {
			out.push_back((uint8_t)(0xe0 | (v >> 12)));
			out.push_back((uint8_t)(0x80 | ((v >> 6) & 0x3f)));
			out.push_back((uint8_t)(0x80 | (v & 0x3f)));
		} else {
			out.push_back((uint8_t)(0xf0 | (v >> 18)));
			out.push_back((uint8_t)(0x80 | ((v >> 12) & 0x3f)));
			out.push_back((uint8_t)(0x80 | ((v >> 6) & 0x3f)));
			out.push_back((uint8_t)(0x80 | (v & 0x3f)));
		}
	}
	Local<ArrayBuffer> ab = ArrayBuffer::New(iso, out.size());
	if (!out.empty()) memcpy(ab->Data(), out.data(), out.size());
	info.GetReturnValue().Set(Uint8Array::New(ab, 0, out.size()));
}

// encodeBase64(bytes) -> string
void encode_base64(const FunctionCallbackInfo<Value> &info) {
	static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	Isolate *iso = info.GetIsolate();
	size_t len = 0;
	const uint8_t *p = view_data(info[0], &len);
	if (!p) return;
	if (len == 0) {
		info.GetReturnValue().Set(String::Empty(iso));
		return;
	}
	const size_t out_len = ((len + 2) / 3) * 4;
	if (out_len > (size_t)String::kMaxLength) return;
	std::string out(out_len, '=');
	size_t o = 0;
	size_t i = 0;
	for (; i + 2 < len; i += 3) {
		const uint32_t v = ((uint32_t)p[i] << 16) | ((uint32_t)p[i + 1] << 8) | p[i + 2];
		out[o++] = kB64[(v >> 18) & 63];
		out[o++] = kB64[(v >> 12) & 63];
		out[o++] = kB64[(v >> 6) & 63];
		out[o++] = kB64[v & 63];
	}
	if (i < len) {
		const uint32_t a = p[i];
		out[o++] = kB64[a >> 2];
		if (i + 1 < len) {
			const uint32_t b = p[i + 1];
			out[o++] = kB64[((a & 3) << 4) | (b >> 4)];
			out[o++] = kB64[(b & 15) << 2];
		} else {
			out[o++] = kB64[(a & 3) << 4];
		}
	}
	Local<String> res;
	if (String::NewFromOneByte(iso, (const uint8_t *)out.data(), NewStringType::kNormal, (int)out.size()).ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// decodeBase64(str) -> Uint8Array
void decode_base64(const FunctionCallbackInfo<Value> &info) {
	static int8_t kLut[256];
	static bool kLutInit = false;
	if (!kLutInit) {
		memset(kLut, -1, sizeof(kLut));
		for (int i = 'A'; i <= 'Z'; ++i) kLut[i] = (int8_t)(i - 'A');
		for (int i = 'a'; i <= 'z'; ++i) kLut[i] = (int8_t)(i - 'a' + 26);
		for (int i = '0'; i <= '9'; ++i) kLut[i] = (int8_t)(i - '0' + 52);
		kLut[(unsigned char)'+'] = 62;
		kLut[(unsigned char)'/'] = 63;
		kLutInit = true;
	}
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString()) return;
	String::Utf8Value in(iso, info[0]);
	if (!*in) return;
	const uint8_t *s = (const uint8_t *)*in;
	const size_t slen = (size_t)in.length();
	std::vector<uint8_t> out;
	out.reserve((slen * 3) / 4 + 3);
	uint32_t buf = 0;
	int bits = 0;
	for (size_t i = 0; i < slen; ++i) {
		if (s[i] == '=') break;
		const int8_t v = kLut[s[i]];
		if (v < 0) continue;
		buf = (buf << 6) | (uint32_t)v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out.push_back((uint8_t)((buf >> bits) & 0xff));
		}
	}
	Local<ArrayBuffer> ab = ArrayBuffer::New(iso, out.size());
	if (!out.empty()) memcpy(ab->Data(), out.data(), out.size());
	info.GetReturnValue().Set(Uint8Array::New(ab, 0, out.size()));
}

// bytesToBinaryString(bytes) -> 1-byte Latin1 string (zero JS chunk loop).
void bytes_to_binary_string(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	size_t len = 0;
	const uint8_t *p = view_data(info[0], &len);
	if (!p || len > (size_t)String::kMaxLength) return;
	Local<String> res;
	if (String::NewFromOneByte(iso, p, NewStringType::kNormal, (int)len).ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// binaryStringToBytes(str) -> Uint8Array (low 8 bits of each code unit).
void binary_string_to_bytes(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (!info[0]->IsString()) return;
	Local<String> str = info[0].As<String>();
	const int len = str->Length();
	Local<ArrayBuffer> ab = ArrayBuffer::New(iso, (size_t)len);
	if (len > 0) {
		uint8_t *dst = static_cast<uint8_t *>(ab->Data());
		if (str->IsOneByte()) {
			str->WriteOneByteV2(iso, 0, (uint32_t)len, dst);
		} else {
			String::Value units(iso, str);
			if (*units) {
				for (int i = 0; i < len; ++i) dst[i] = (uint8_t)((*units)[i] & 0xff);
			}
		}
	}
	info.GetReturnValue().Set(Uint8Array::New(ab, 0, (size_t)len));
}

// zlibDeflateUtf8ToLatin1(str, level = 1) -> 1-byte Latin1 string (single-step MZ save pack).
void zlib_deflate_utf8_to_latin1(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	Local<Context> context = iso->GetCurrentContext();
	info.GetReturnValue().SetNull();
	if (info.Length() < 1 || !info[0]->IsString()) return;
	int level = info.Length() > 1 ? info[1]->Int32Value(context).FromMaybe(1) : 1;
	if (level < 0 || level > 9) level = 1;
	String::Utf8Value in(iso, info[0]);
	if (!*in) return;
	const size_t len = (size_t)in.length();
	z_stream zs;
	memset(&zs, 0, sizeof(zs));
	if (deflateInit2(&zs, level, Z_DEFLATED, 15, 8, Z_DEFAULT_STRATEGY) != Z_OK) return;
	std::vector<uint8_t> out(deflateBound(&zs, (uLong)len) + 64);
	zs.next_in = (Bytef *)*in;
	zs.avail_in = (uInt)len;
	zs.next_out = out.data();
	zs.avail_out = (uInt)out.size();
	const int rc = deflate(&zs, Z_FINISH);
	const size_t n = zs.total_out;
	deflateEnd(&zs);
	if (rc != Z_STREAM_END || n > (size_t)String::kMaxLength) return;
	Local<String> res;
	if (String::NewFromOneByte(iso, out.data(), NewStringType::kNormal, (int)n).ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// zlibInflateLatin1ToUtf8(str) -> UTF-8 JS string (single-step MZ save unpack).
void zlib_inflate_latin1_to_utf8(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	info.GetReturnValue().SetNull();
	if (info.Length() < 1 || !info[0]->IsString()) return;
	Local<String> str = info[0].As<String>();
	const int slen = str->Length();
	if (slen <= 0) return;
	std::vector<uint8_t> src((size_t)slen);
	if (str->IsOneByte()) {
		str->WriteOneByteV2(iso, 0, (uint32_t)slen, src.data());
	} else {
		String::Value units(iso, str);
		if (!*units) return;
		for (int i = 0; i < slen; ++i) src[(size_t)i] = (uint8_t)((*units)[i] & 0xff);
	}
	z_stream zs;
	memset(&zs, 0, sizeof(zs));
	if (inflateInit2(&zs, 47) != Z_OK) return;
	std::vector<uint8_t> out((size_t)slen * 4 + 4096);
	zs.next_in = src.data();
	zs.avail_in = (uInt)slen;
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
		if (rc == Z_BUF_ERROR && zs.avail_out == 0) continue;
		if (rc != Z_OK) break;
	}
	const size_t n = zs.total_out;
	inflateEnd(&zs);
	if (rc != Z_STREAM_END || n > (size_t)String::kMaxLength) return;
	Local<String> res;
	if (String::NewFromUtf8(iso, (const char *)out.data(), NewStringType::kNormal, (int)n).ToLocal(&res))
		info.GetReturnValue().Set(res);
}

// applyGradientWipeMask(levelU8, outRgbaU8, time, soft, reverse) -> boolean.
// woff2Decode(bytes: Uint8Array | ArrayBuffer) -> ArrayBuffer (TrueType / OpenType), or null: a .woff2 font (Brotli +
// transformed glyph tables) as the plain font FreeType reads. Google's woff2 decoder with Brotli (third_party, MIT).
void woff2_decode(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	info.GetReturnValue().SetNull();
	size_t len = 0;
	const uint8_t *data = nullptr;
	if (info[0]->IsArrayBuffer()) {
		std::shared_ptr<BackingStore> bs = info[0].As<ArrayBuffer>()->GetBackingStore();
		data = static_cast<const uint8_t *>(bs->Data());
		len = bs->ByteLength();
	} else {
		data = view_data(info[0], &len);
	}
	if (!data || len < 48)
		return;
	size_t size = woff2::ComputeWOFF2FinalSize(data, len);
	if (size == 0 || size > 256u * 1024 * 1024)
		return;
	uint8_t *out = (uint8_t *)malloc(size);
	if (!out)
		return;
	woff2::WOFF2MemoryOut writer(out, size);
	if (!woff2::ConvertWOFF2ToTTF(data, len, &writer) || writer.Size() == 0) {
		free(out);
		return;
	}
	std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(
	    out, writer.Size(), [](void *p, size_t, void *) { free(p); }, nullptr);
	info.GetReturnValue().Set(ArrayBuffer::New(iso, std::move(store)));
}

// getSystemFont(type): a copy of one of the Switch's shared fonts (0 Standard, 1 / 2 Simplified Chinese,
// 3 Traditional Chinese, 4 Korean, 5 NintendoExt), or null. The runtime's own one is on `$` only.
void get_system_font(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	uint32_t type = 0;
	if (!info[0]->Uint32Value(iso->GetCurrentContext()).To(&type))
		return;
	PlFontData font;
	if (R_FAILED(plGetSharedFontByType(&font, (PlSharedFontType)type)) || !font.address || !font.size) {
		info.GetReturnValue().SetNull();
		return;
	}
	uint8_t *buffer = (uint8_t *)malloc(font.size);
	if (!buffer) {
		info.GetReturnValue().SetNull();
		return;
	}
	memcpy(buffer, font.address, font.size);
	std::unique_ptr<BackingStore> bs = ArrayBuffer::NewBackingStore(
	    buffer, font.size, [](void *p, size_t, void *) { free(p); }, nullptr);
	info.GetReturnValue().Set(ArrayBuffer::New(iso, std::move(bs)));
}

void apply_gradient_wipe_mask(const FunctionCallbackInfo<Value> &info) {
	Local<Context> context = info.GetIsolate()->GetCurrentContext();
	info.GetReturnValue().Set(false);
	if (info.Length() < 5) return;
	size_t level_len = 0, out_len = 0;
	const uint8_t *level = view_data(info[0], &level_len);
	uint8_t *out = view_data(info[1], &out_len);
	double time = 0.0, soft = 0.0;
	if (!level || !out || level_len == 0 || out_len < level_len * 4) return;
	if (!info[2]->NumberValue(context).To(&time) || !info[3]->NumberValue(context).To(&soft)) return;
	const bool reverse = info[4]->BooleanValue(info.GetIsolate());
	uint8_t alpha[256];
	const double inv_soft = soft > 1.0 ? (1.0 / soft) : 1.0;
	for (int b = 0; b < 256; ++b) {
		double a = time - (double)(reverse ? (255 - b) : b);
		if (soft > 1.0) a *= inv_soft;
		if (a >= 1.0) alpha[b] = 255;
		else if (a > 0.0) {
			int v = (int)(a * 255.0 + 0.5);
			alpha[b] = v > 255 ? 255 : (uint8_t)v;
		} else alpha[b] = 0;
	}
	uint8_t *dp = out + 3;
	for (size_t i = 0; i < level_len; ++i, dp += 4) {
		*dp = alpha[level[i]];
	}
	info.GetReturnValue().Set(true);
}

} // namespace

extern "C" const char *sw2zip_status(void); // zipfs-switch.cc
// "" for a game in a normal folder, else one line about the .sw2zip it is played from
void zip_status(const FunctionCallbackInfo<Value> &info) {
	info.GetReturnValue().Set(nx_str(info.GetIsolate(), sw2zip_status()));
}

// setMasterVolume(0..1): all sound of the game (audio-sink-audren.cc)
void set_master_volume(const FunctionCallbackInfo<Value> &info) {
	const double v = info[0]->IsNumber() ? info[0].As<Number>()->Value() : 1.0;
	nx_audio_sink_set_volume(v >= 0.0 && v <= 1.0 ? (float)v : 1.0f);
}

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
	NX_SET_FUNC(helpers, "fillRectRgba", nx_canvas_fill_rect_rgba);
	NX_SET_FUNC(helpers, "canvasRotateHue", nx_canvas_rotate_hue);
	NX_SET_FUNC(helpers, "canvasTintRect", nx_canvas_tint_rect);
	NX_SET_FUNC(helpers, "canvasContext2dMeasureTextWidth", nx_canvas_measure_text_width);
	NX_SET_FUNC(helpers, "getSystemFont", get_system_font);
	NX_SET_FUNC(helpers, "canvasHash", nx_canvas_hash);
	NX_SET_FUNC(helpers, "woff2Decode", woff2_decode);
	NX_SET_FUNC(helpers, "bytesToBinaryString", bytes_to_binary_string);
	NX_SET_FUNC(helpers, "binaryStringToBytes", binary_string_to_bytes);
	NX_SET_FUNC(helpers, "swkbdPrompt", swkbd_prompt);
	NX_SET_FUNC(helpers, "apngDecode", apng_decode);
	NX_SET_FUNC(helpers, "zlibInflate", zlib_inflate);
	NX_SET_FUNC(helpers, "zlibDeflate", zlib_deflate);
	NX_SET_FUNC(helpers, "runGlobalScript", run_global_script);
	NX_SET_FUNC(helpers, "nmouseOpen", nmouse_open);
	NX_SET_FUNC(helpers, "nmouseRead", nmouse_read);
	NX_SET_FUNC(helpers, "buildTilemapQuads", build_tilemap_quads);
	NX_SET_FUNC(helpers, "encodeUtf8", encode_utf8);
	NX_SET_FUNC(helpers, "encodeBase64", encode_base64);
	NX_SET_FUNC(helpers, "decodeBase64", decode_base64);
	NX_SET_FUNC(helpers, "zlibDeflateUtf8ToLatin1", zlib_deflate_utf8_to_latin1);
	NX_SET_FUNC(helpers, "zlibInflateLatin1ToUtf8", zlib_inflate_latin1_to_utf8);
	NX_SET_FUNC(helpers, "applyGradientWipeMask", apply_gradient_wipe_mask);
	NX_SET_FUNC(helpers, "zipStatus", zip_status);
	NX_SET_FUNC(helpers, "setMasterVolume", set_master_volume);
	global->Set(context, nx_str(iso, "__drNative"), helpers).Check();
}
