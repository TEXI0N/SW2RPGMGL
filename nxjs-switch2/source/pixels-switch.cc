// Native helpers for the game loader. Per-pixel / per-bit JavaScript loops are very slow without a JIT.
#include "pixels-switch.h"
#include "asmjs-switch.h"
#include "lz-switch.h"
#include "utf8-switch.h"
#include "types.h"
#include "util.h"
#include <string.h>

using namespace v8;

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
	global->Set(context, nx_str(iso, "__drNative"), helpers).Check();
}
