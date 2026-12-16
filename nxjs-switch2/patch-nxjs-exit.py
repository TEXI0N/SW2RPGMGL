#!/usr/bin/env python3
"""
Sleep/wake and exit stability for nx.js on Switch 2 (idempotent):
  - libuv without wakeup sockets (source/uv-async-switch.c)
  - orderly shutdown: stop video/audio threads, then finish the thread pool without running JS, while
    the GPU and V8 are still alive
  - native crash log (source/crash-switch.cc)
"""
from pathlib import Path
import shutil

HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "upstream" / "nx.js" / "source"
MARK = "[switch2-exit]"


def patch(name, reps, append=""):
    p = SRC / name
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if MARK in s:
        print(f"[ok] {name} already patched")
        return
    for old, new in reps:
        assert s.count(old) == 1, (name, s.count(old), old[:90])
        s = s.replace(old, new)
    p.write_text(s.rstrip("\n") + "\n" + append, encoding="utf-8", newline="\n")
    print(f"[patched] {name}")


for f in sorted((HERE / "source").iterdir()):
    shutil.copyfile(f, SRC / f.name)
    print(f"[copied] {f.name}")

patch("async.h", [(
    "// Create a Promise, queue `work_cb`",
    """// [switch2-exit] Cancel or finish all queued work without running any JS. After this call, results of
// async work are dropped. Returns the number of jobs still running (0 unless it timed out).
size_t nx_async_shutdown(uv_loop_t *loop, int timeout_ms);

// Create a Promise, queue `work_cb`""",
)])

patch("async.cc", [
    ("\nusing namespace v8;\n", """#include <switch.h>
#include <unordered_set>

using namespace v8;

// [switch2-exit]
extern "C" void nx_uv_async_dispatch(uv_loop_t *loop);
static std::unordered_set<nx_work_t *> g_active_work; // loop thread only
static bool g_async_shutdown = false;
"""),
    ("	nx_context_t *ctx = nx_ctx(iso);\n\n	{\n",
     "	nx_context_t *ctx = nx_ctx(iso);\n	g_active_work.erase(req);\n\n	{\n"),
    ("		if (context.IsEmpty()) {\n			req->resolver.Reset();",
     "		if (g_async_shutdown || context.IsEmpty()) {\n			req->resolver.Reset();"),
    ("	uv_queue_work(ctx->loop, &req->req, nx_uv_work_cb, nx_uv_after_work_cb);\n",
     "	if (uv_queue_work(ctx->loop, &req->req, nx_uv_work_cb, nx_uv_after_work_cb) == 0)\n"
     "		g_active_work.insert(req);\n"),
], """
size_t nx_async_shutdown(uv_loop_t *loop, int timeout_ms) {
	g_async_shutdown = true;
	// Jobs that have not started yet complete with UV_ECANCELED; running ones have to finish.
	for (nx_work_t *req : g_active_work)
		uv_cancel(reinterpret_cast<uv_req_t *>(&req->req));
	const u64 start = armGetSystemTick();
	while (!g_active_work.empty()) {
		nx_uv_async_dispatch(loop);
		if (g_active_work.empty())
			break;
		if (armTicksToNs(armGetSystemTick() - start) > (u64)timeout_ms * 1000000ull)
			break;
		svcSleepThread(1000000);
	}
	return g_active_work.size();
}
""")

patch("audio-sink.h", [(
    "void nx_audio_sink_detach(nx_audio_sink_t *sink);",
    """void nx_audio_sink_detach(nx_audio_sink_t *sink);

// [switch2-exit] Application exit: stop the render thread even if a context was not closed.
void nx_audio_sink_shutdown(void);""",
)])
patch("audio-sink-audren.cc", [(
    "void nx_audio_sink_detach(nx_audio_sink_t *sink) {",
    """void nx_audio_sink_shutdown(void) { // [switch2-exit]
	mutexLock(&g.mutex);
	global_exit();
	mutexUnlock(&g.mutex);
}

void nx_audio_sink_detach(nx_audio_sink_t *sink) {""",
)])

patch("video.h", [(
    "void nx_init_video(",
    "// [switch2-exit] Close every video (joins the decode threads).\nvoid nx_video_close_all(void);\n\n"
    "void nx_init_video(",
)])
patch("video.cc", [
    ("#include <string.h>\n", "#include <string.h>\n#include <unordered_set>\n"),
    ("// Tear down the current media (joins the decode thread) so",
     "std::unordered_set<nx_video_t *> g_videos; // [switch2-exit] main thread only\n\n"
     "// Tear down the current media (joins the decode thread) so"),
    ("	close_video(v);\n	delete v;", "	close_video(v);\n	g_videos.erase(v);\n	delete v;"),
    ("	nx::Wrap<nx_video_t>(iso, obj, v, free_video);",
     "	g_videos.insert(v);\n	nx::Wrap<nx_video_t>(iso, obj, v, free_video);"),
    ("	~video_load_t() { free(path); }",
     "	// `media` is cleared once the video owns it; a dropped load must still stop its decode thread.\n"
     "	~video_load_t() {\n		free(path);\n		if (media)\n			nx_media_destroy(media);\n	}"),
    ("		// The video was closed while the open was in flight.\n		nx_media_destroy(data->media);\n",
     "		// The video was closed while the open was in flight (destroyed with `data`).\n"),
    ("	v->media = data->media;\n",
     "	nx_media_t *media = data->media;\n	data->media = nullptr;\n	v->media = media;\n"),
    ("nx_media_width(data->media)", "nx_media_width(media)"),
    ("nx_media_height(data->media)", "nx_media_height(media)"),
    ("	if (nx_media_has_video(data->media)) {", "	if (nx_media_has_video(media)) {"),
    ("nx_media_duration(data->media)", "nx_media_duration(media)"),
    ("Boolean::New(iso, nx_media_has_audio(data->media))", "Boolean::New(iso, nx_media_has_audio(media))"),
    ("Boolean::New(iso, nx_media_has_video(data->media))", "Boolean::New(iso, nx_media_has_video(media))"),
    ("void nx_init_video(Isolate",
     "void nx_video_close_all(void) {\n	for (nx_video_t *v : g_videos)\n		close_video(v);\n}\n\n"
     "void nx_init_video(Isolate"),
])

patch("main.cc", [
    ("using namespace v8;\n\n#define LOG_FILENAME",
     """#include "async.h"
#include "audio-sink.h"
#include "crash-switch.h"
#include "video.h"

// [switch2-exit]
extern "C" void nx_uv_async_dispatch(uv_loop_t *loop);
extern "C" void nx_uv_stop_signal_watcher(uv_loop_t *loop);

using namespace v8;

#define LOG_FILENAME"""),
    ("		for (int i = 0; i < 1000 && uv_run(loop, UV_RUN_NOWAIT) != 0; i++) {\n		}",
     "		for (int i = 0; i < 1000; i++) {\n			nx_uv_async_dispatch(loop);\n"
     "			if (uv_run(loop, UV_RUN_NOWAIT) == 0)\n				break;\n		}"),
    ("	uv_loop_init(&loop);\n", "	uv_loop_init(&loop);\n	nx_uv_stop_signal_watcher(&loop);\n"),
    ("	g_debug_fd = freopen(LOG_FILENAME, \"w\", stderr);\n",
     "	g_debug_fd = freopen(LOG_FILENAME, \"w\", stderr);\n	nx_native_log_init(argc, argv);\n"),
    ("		while (is_running) {\n			bool applet_active = appletMainLoop();\n",
     "		nx_native_stage(\"running\");\n		while (is_running) {\n"
     "			bool applet_active = appletMainLoop();\n			nx_native_frame();\n"),
    ("				uv_run(&loop, UV_RUN_NOWAIT);\n				// Drain V8",
     "				nx_uv_async_dispatch(&loop);\n				uv_run(&loop, UV_RUN_NOWAIT);\n"
     "				// Drain V8"),
    ("		// ---- Exit handler ------------------------------------------------\n",
     "		// ---- Exit handler ------------------------------------------------\n"
     "		nx_native_stage(\"begin\");\n"),
    ("				// exit handler result ignored\n			}\n		}\n	}\n",
     """				// exit handler result ignored
			}
		}
		// Stop every background thread now, while V8 and the GPU still exist. Nothing below may run
		// JS: late image/audio results used to draw into a screen that was already gone.
		nx_native_stage("stopping video");
		nx_video_close_all();
		nx_native_stage("stopping audio");
		nx_audio_sink_shutdown();
		nx_native_stage("finishing async work");
		if (nx_async_shutdown(&loop, 10000) != 0)
			nx_native_stage("async work still running");
	}
	nx_native_stage("threads stopped");
"""),
    ("	// Release retained handles before disposing the isolate.\n",
     "	nx_native_stage(\"screen closed\");\n"
     "	// Release retained handles before disposing the isolate.\n"),
    ("	iso->Dispose();\n	delete create_params.array_buffer_allocator;\n	V8::Dispose();\n"
     "	V8::DisposePlatform();\n",
     "	nx_native_stage(\"disposing V8\");\n	iso->Dispose();\n"
     "	delete create_params.array_buffer_allocator;\n	V8::Dispose();\n	V8::DisposePlatform();\n"
     "	nx_native_stage(\"V8 disposed\");\n"),
    ("	nx_teardown_mman_once();\n	return 0;\n}",
     "	nx_native_stage(\"releasing V8 memory\");\n	nx_teardown_mman_once();\n"
     "	nx_native_stage(\"done (returning to the launcher)\");\n	return 0;\n}"),
])

# Native pixel helpers (source/pixels-switch.cc).
p = SRC / "main.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "nx_init_pixels" not in s:
    for old, new in [
        ('#include "crash-switch.h"\n', '#include "crash-switch.h"\n#include "pixels-switch.h"\n'),
        ('			global->Set(context, nx_str(iso, "$"), init_obj).Check();\n',
         '			nx_init_pixels(iso, context, global);\n'
         '			global->Set(context, nx_str(iso, "$"), init_obj).Check();\n'),
    ]:
        assert s.count(old) == 1, (s.count(old), old)
        s = s.replace(old, new)
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] main.cc (pixel helpers)")

# putImageData on a raster canvas writes the pixels directly: without this, drawImage keeps using the snapshot
# taken before.
p = SRC / "canvas.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "putImageData changes the pixels" not in s:
    old = "		dstBase = context->canvas->data + dstStride * dy + 4 * dx;\n"
    assert s.count(old) == 1, s.count(old)
    s = s.replace(old, "		// putImageData changes the pixels behind Skia's back\n"
                  "		context->canvas->surface->notifyContentWillChange(SkSurface::kRetain_ContentChangeMode);\n" + old)
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] canvas.cc (putImageData)")

# Text: shape a text once, keep stroked glyph outlines (source/text-switch.h).
p = SRC / "canvas.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "text-switch.h" not in s:
    SHAPE = """	hb_buffer_t *buf = hb_buffer_create();
	hb_buffer_set_direction(buf, HB_DIRECTION_LTR);
	hb_buffer_set_script(buf, HB_SCRIPT_COMMON);
	hb_buffer_set_language(buf, hb_language_get_default());
	hb_buffer_add_utf8(buf, text, -1, 0, -1);
	hb_shape(context->state->hb_font, buf, NULL, 0);
	unsigned int glyph_count = hb_buffer_get_length(buf);
"""
    for old, new, count in [
        ('#include "path2d.h"\n', '#include "path2d.h"\n#include "text-switch.h"\n', 1),
        (SHAPE + """	hb_glyph_position_t *glyph_pos = hb_buffer_get_glyph_positions(buf, NULL);
	double width = 0;
	for (unsigned int i = 0; i < glyph_count; ++i)
		width += glyph_pos[i].x_advance / 64.0;
	hb_buffer_destroy(buf);
""", "	const double width = nx_text::shape(context->state->hb_font, text).x;\n", 1),
        (SHAPE + """	hb_glyph_info_t *gi = hb_buffer_get_glyph_infos(buf, NULL);
	hb_glyph_position_t *gp = hb_buffer_get_glyph_positions(buf, NULL);
	out_glyphs.resize(glyph_count);
	out_pos.resize(glyph_count);
	double x = 0, y = 0;
	for (unsigned int i = 0; i < glyph_count; ++i) {
		out_glyphs[i] = (SkGlyphID)gi[i].codepoint;
		// Skia text space is y-down (no negation, unlike the Cairo path).
		out_pos[i] = SkPoint::Make((SkScalar)(x + gp[i].x_offset / 64.0),
		                           (SkScalar)(y + gp[i].y_offset / 64.0));
		x += gp[i].x_advance / 64.0;
		y += gp[i].y_advance / 64.0;
	}
""", """	const nx_text::Run &run = nx_text::shape(context->state->hb_font, text);
	const size_t glyph_count = run.glyphs.size();
	out_glyphs = run.glyphs;
	out_pos = run.pos;
	const double x = run.x;
""", 1),
        ("	for (unsigned int i = 0; i < glyph_count; ++i) {\n		out_pos[i].offset((SkScalar)(ox + alignment_offset),\n"
         "		                  (SkScalar)(oy + offset));\n	}\n	hb_buffer_destroy(buf);\n",
         "	for (size_t i = 0; i < glyph_count; ++i) {\n		out_pos[i].offset((SkScalar)(ox + alignment_offset),\n"
         "		                  (SkScalar)(oy + offset));\n	}\n", 1),
        ("""		// Accumulate each glyph's outline (offset to its position) into a path,
		// then stroke it.
		SkPathBuilder acc;
		for (size_t i = 0; i < glyphs.size(); i++) {
			std::optional<SkPath> gp = font.getPath(glyphs[i]);
			if (!gp)
				continue;
			SkMatrix m = SkMatrix::Translate(pos[i].x(), pos[i].y());
			acc.addPath(*gp, m, SkPath::kAppend_AddPathMode);
		}
		SkPaint p = make_stroke_paint(context);
		cr->drawPath(acc.snapshot(), p);
""", "		nx_text::draw_outlines(cr, font, glyphs, pos, make_stroke_paint(context));\n", 1),
        ("void nx_canvas_context_2d_fill_text(const FunctionCallbackInfo<Value> &info) {\n	ENTER_THIS;\n",
         "void nx_canvas_context_2d_fill_text(const FunctionCallbackInfo<Value> &info) {\n	ENTER_THIS;\n"
         "	nx_text::Timer timer(&nx_text::stats.fill_n, &nx_text::stats.fill_t);\n", 1),
        ("void nx_canvas_context_2d_stroke_text(\n    const FunctionCallbackInfo<Value> &info) {\n	ENTER_THIS;\n",
         "void nx_canvas_context_2d_stroke_text(\n    const FunctionCallbackInfo<Value> &info) {\n	ENTER_THIS;\n"
         "	nx_text::Timer timer(&nx_text::stats.stroke_n, &nx_text::stats.stroke_t);\n", 1),
    ]:
        assert s.count(old) == count, (s.count(old), old[:120])
        s = s.replace(old, new)
    # measureTextWidth: 1/64 pixels were added up as integers, the same as adding the exact doubles
    if "void nx_canvas_context_2d_measure_text_width(" in s:
        i = s.index("void nx_canvas_context_2d_measure_text_width(")
        if "hb_buffer_t *buf = hb_buffer_create();" in s[i:i + 1200]:
            a = s.index("			hb_buffer_t *buf = hb_buffer_create();", i)
            e = s.index("			hb_buffer_destroy(buf);\n", a) + len("			hb_buffer_destroy(buf);\n")
            s = s[:a] + "			width = nx_text::shape(context->state->hb_font, str).x;\n" + s[e:]
    else:
        mt_end = "	info.GetReturnValue().Set(metrics);\n}\n"
        assert s.count(mt_end) == 1, ("canvas.cc measure_text_width insert", s.count(mt_end))
        s = s.replace(mt_end, mt_end + """
void nx_canvas_context_2d_measure_text_width(
    const FunctionCallbackInfo<Value> &info) {
	ENTER_ARGV0;
	double width = 0;
	if (context->state->hb_font && context->state->ft_face &&
	    info.Length() > 1 && !info[1]->IsNullOrUndefined()) {
		set_font_size(context, context->state->font_size);
		String::Utf8Value text(iso, info[1]);
		const char *str = *text ? *text : "";
		if (str[0] != '\\0') {
			width = nx_text::shape(context->state->hb_font, str).x;
		}
	}
	info.GetReturnValue().Set(Number::New(iso, width));
}
""")
        reg_anchor = '	NX_SET_FUNC(init_obj, "canvasContext2dGetImageData",\n	            nx_canvas_context_2d_get_image_data);\n'
        assert s.count(reg_anchor) == 1, ("canvas.cc measure_text_width reg", s.count(reg_anchor))
        s = s.replace(reg_anchor, reg_anchor + '	NX_SET_FUNC(init_obj, "canvasContext2dMeasureTextWidth",\n	            nx_canvas_context_2d_measure_text_width);\n')
    s = s.rstrip("\n") + """

// [switch2] For font.cc (a font is freed) and pixels-switch.cc (numbers for the log)
void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id) {
	nx_text::font_gone(hb, typeface_id);
}
size_t nx_text_stats(double *out, size_t n) {
	const nx_text::Stats &t = nx_text::stats;
	const auto ms = [](uint64_t ticks) { return (double)armTicksToNs(ticks) / 1e6; };
	const double v[] = {(double)t.fill_n,    ms(t.fill_t),        (double)t.stroke_n,    ms(t.stroke_t),
	                    (double)t.shape_n,   ms(t.shape_t),       (double)t.shape_hit,   (double)t.outline_n,
	                    ms(t.outline_t),     (double)t.outline_hit, (double)t.checked,   (double)t.check_max,
	                    (double)t.off};
	size_t i = 0;
	for (; i < n && i < sizeof v / sizeof v[0]; i++)
		out[i] = v[i];
	return i;
}
"""
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] canvas.cc (text)")

p = SRC / "font.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id)" not in s:
    if "void nx_text_font_gone();" in s:
        s = s.replace("void nx_text_font_gone();", "void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);")
        s = s.replace("\tnx_text_font_gone();\n",
                      "\tnx_text_font_gone(context->hb_font,\n"
                      "\t                  context->sk_typeface ? context->sk_typeface->uniqueID() : 0);\n")
    else:
        old = "\nnamespace {\n\nvoid free_font_face(nx_font_face_t *context) {\n"
        assert s.count(old) == 1, s.count(old)
        s = s.replace(old,
                      "\nvoid nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);\n" + old +
                      "\tnx_text_font_gone(context->hb_font,\n"
                      "\t                  context->sk_typeface ? context->sk_typeface->uniqueID() : 0);\n")
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] font.cc (text)")

# Canvases that stay on the GPU (MV menu background snapshots), see nx_canvas_use_gpu.
def patch_gpu_canvas():
    p = SRC / "skia_gpu.h"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "nx_skia_gpu_make_surface" not in s:
        old = "void nx_skia_gpu_screen_exit(void);\n"
        assert s.count(old) == 1, s.count(old)
        s = s.replace(old, old + "\n// [switch2] An offscreen GPU surface, or null. Must be gone before nx_skia_gpu_screen_exit().\n"
                      "sk_sp<SkSurface> nx_skia_gpu_make_surface(u32 width, u32 height);\n")
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] skia_gpu.h (gpu canvas)")
    p = SRC / "skia_gpu.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "nx_skia_gpu_make_surface" not in s:
        old = "void nx_skia_gpu_screen_exit(void) {\n"
        assert s.count(old) == 1, s.count(old)
        s = s.replace(old, """void nx_canvas_release_gpu_canvases(void); // canvas.cc

sk_sp<SkSurface> nx_skia_gpu_make_surface(u32 width, u32 height) {
	if (!s_gr || !s_canvas || !width || !height || width > 4096 || height > 4096)
		return nullptr;
	SkImageInfo info = SkImageInfo::Make((int)width, (int)height, kBGRA_8888_SkColorType, kPremul_SkAlphaType);
	sk_sp<SkSurface> s =
	    SkSurfaces::RenderTarget(s_gr.get(), skgpu::Budgeted::kNo, info, 0, kTopLeft_GrSurfaceOrigin, nullptr);
	if (s)
		s->getCanvas()->clear(SK_ColorTRANSPARENT);
	return s;
}

""" + old + "	nx_canvas_release_gpu_canvases();\n")
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] skia_gpu.cc (gpu canvas)")
    p = SRC / "canvas.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "nx_canvas_use_gpu" not in s:
        for old, new in [
            ('#include "text-switch.h"\n', '#include "text-switch.h"\n#include "skia_gpu.h"\n#include <unordered_set>\n'),
            ("using namespace v8;\n\nnamespace {\n",
             "using namespace v8;\n\n// [switch2] Offscreen canvases on the GPU\n"
             "static std::unordered_set<nx_canvas_t *> g_gpu_canvases;\n\nnamespace {\n"),
            ("	if (canvas->gpu) {\n		if (canvas->surface)\n			context->ctx = canvas->surface->getCanvas();\n",
             "	// [switch2] Resized: an ordinary (empty) canvas again\n"
             "	if (canvas->gpu && canvas->surface && g_gpu_canvases.count(canvas) &&\n"
             "	    (canvas->surface->width() != (int)canvas->width || canvas->surface->height() != (int)canvas->height)) {\n"
             "		g_gpu_canvases.erase(canvas);\n"
             "		context->ctx = nullptr;\n"
             "		nx_canvas_release_gpu_surface(canvas);\n"
             "	}\n"
             "	if (canvas->gpu) {\n		if (canvas->surface)\n			context->ctx = canvas->surface->getCanvas();\n"),
            ("void free_canvas(nx_canvas_t *c) {\n", "void free_canvas(nx_canvas_t *c) {\n	g_gpu_canvases.erase(c);\n"),
        ]:
            assert s.count(old) == 1, (s.count(old), old)
            s = s.replace(old, new)
        s = s.rstrip("\n") + """

// canvasUseGpu(canvas) -> boolean: the canvas (its content is lost) is on the GPU now.
void nx_canvas_use_gpu(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	nx_canvas_t *c = nx_get_canvas(iso, info[0]);
	info.GetReturnValue().Set(false);
	if (!c || (c->gpu && !g_gpu_canvases.count(c)))
		return;
	sk_sp<SkSurface> s = nx_skia_gpu_make_surface(c->width, c->height);
	if (!s)
		return;
	nx_canvas_set_gpu_surface(c, std::move(s));
	g_gpu_canvases.insert(c);
	info.GetReturnValue().Set(true);
}
void nx_canvas_release_gpu_canvases(void) {
	for (nx_canvas_t *c : g_gpu_canvases)
		nx_canvas_release_gpu_surface(c);
	g_gpu_canvases.clear();
}
"""
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] canvas.cc (gpu canvas)")


patch_gpu_canvas()

# WebGL: a texture or renderbuffer made without contents must be empty (zero); OpenGL leaves old memory in it.
# PIXI makes such textures for bitmaps that were never drawn on (May's Summer Vacation: window contents) and for
# off-screen drawing.
p = SRC / "webgl.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
s = s.replace('	setenv("NVK_DEBUG", "no_compression", 0); // [switch2]\n', "")
if "nx_clear_new_texture" not in s:
    for old, new in [
        ("static void tex_image_2d_common(const FunctionCallbackInfo<Value> &info,\n", """// [switch2] Zero a new level-0 texture (or the stencil of a new renderbuffer) with a GPU clear. Returns false when
// it cannot be drawn to.
static GLuint s_clear_fbo = 0;
static bool nx_clear_attached(GLenum attachment, GLenum textarget, GLuint name, bool renderbuffer) {
	GLint draw = 0, read = 0;
	glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &draw);
	glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &read);
	if (!s_clear_fbo)
		glGenFramebuffers(1, &s_clear_fbo);
	glBindFramebuffer(GL_FRAMEBUFFER, s_clear_fbo);
	if (renderbuffer)
		glFramebufferRenderbuffer(GL_FRAMEBUFFER, attachment, GL_RENDERBUFFER, name);
	else
		glFramebufferTexture2D(GL_FRAMEBUFFER, attachment, textarget, name, 0);
	bool ok = glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
	if (ok) {
		GLboolean scissor = glIsEnabled(GL_SCISSOR_TEST);
		if (scissor)
			glDisable(GL_SCISSOR_TEST);
		if (renderbuffer) {
			GLint mask = 0;
			glGetIntegerv(GL_STENCIL_WRITEMASK, &mask);
			glStencilMask(0xffffffffu);
			const GLint zero = 0;
			glClearBufferiv(GL_STENCIL, 0, &zero);
			glStencilMask((GLuint)mask);
		} else {
			GLboolean m[4];
			glGetBooleanv(GL_COLOR_WRITEMASK, m);
			glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
			const GLfloat zero[4] = {0, 0, 0, 0};
			glClearBufferfv(GL_COLOR, 0, zero);
			glColorMask(m[0], m[1], m[2], m[3]);
		}
		if (scissor)
			glEnable(GL_SCISSOR_TEST);
	}
	if (renderbuffer)
		glFramebufferRenderbuffer(GL_FRAMEBUFFER, attachment, GL_RENDERBUFFER, 0);
	else
		glFramebufferTexture2D(GL_FRAMEBUFFER, attachment, textarget, 0, 0);
	glBindFramebuffer(GL_DRAW_FRAMEBUFFER, (GLuint)draw);
	glBindFramebuffer(GL_READ_FRAMEBUFFER, (GLuint)read);
	return ok;
}
static void nx_clear_new_texture(GLenum target, GLint level, GLint internalformat, GLsizei w, GLsizei h,
                                 GLenum format, GLenum type) {
	if (w <= 0 || h <= 0)
		return;
	if (target == GL_TEXTURE_2D && level == 0 && type == GL_UNSIGNED_BYTE &&
	    (internalformat == GL_RGBA || internalformat == GL_RGBA8)) {
		GLint tex = 0;
		glGetIntegerv(GL_TEXTURE_BINDING_2D, &tex);
		if (tex && nx_clear_attached(GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, (GLuint)tex, false))
			return;
	}
	size_t bpp = bytes_per_pixel(format, type);
	size_t total = (size_t)w * (size_t)h * bpp;
	if (!bpp || format == GL_DEPTH_COMPONENT || format == GL_DEPTH_STENCIL || total > 64u * 1024u * 1024u)
		return;
	std::vector<uint8_t> zero(total, 0);
	GLint align = 4, row = 0, skip_rows = 0, skip_pixels = 0;
	glGetIntegerv(GL_UNPACK_ALIGNMENT, &align);
	glGetIntegerv(GL_UNPACK_ROW_LENGTH, &row);
	glGetIntegerv(GL_UNPACK_SKIP_ROWS, &skip_rows);
	glGetIntegerv(GL_UNPACK_SKIP_PIXELS, &skip_pixels);
	glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
	glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
	glPixelStorei(GL_UNPACK_SKIP_ROWS, 0);
	glPixelStorei(GL_UNPACK_SKIP_PIXELS, 0);
	glTexSubImage2D(target, level, 0, 0, w, h, format, type, zero.data());
	glPixelStorei(GL_UNPACK_ALIGNMENT, align);
	glPixelStorei(GL_UNPACK_ROW_LENGTH, row);
	glPixelStorei(GL_UNPACK_SKIP_ROWS, skip_rows);
	glPixelStorei(GL_UNPACK_SKIP_PIXELS, skip_pixels);
}

static void tex_image_2d_common(const FunctionCallbackInfo<Value> &info,
"""),
        ("		glTexImage2D(target, level, p2, w, h, border, format, type, ptr);\n}", """		glTexImage2D(target, level, p2, w, h, border, format, type, ptr);
	if (!sub && src->IsNullOrUndefined())
		nx_clear_new_texture(target, level, p2, w, h, format, type);
}"""),
        ("	glRenderbufferStorage(a_u32(info, 0), a_u32(info, 1), a_i32(info, 2),\n	                      a_i32(info, 3));\n",
         """	glRenderbufferStorage(a_u32(info, 0), a_u32(info, 1), a_i32(info, 2),
	                      a_i32(info, 3));
	// [switch2] an empty stencil, like in browsers
	GLenum rb_format = a_u32(info, 1);
	GLint rb = 0;
	glGetIntegerv(GL_RENDERBUFFER_BINDING, &rb);
	if (rb && (rb_format == GL_DEPTH24_STENCIL8 || rb_format == GL_STENCIL_INDEX8))
		nx_clear_attached(rb_format == GL_STENCIL_INDEX8 ? GL_STENCIL_ATTACHMENT : GL_DEPTH_STENCIL_ATTACHMENT, 0,
		                  (GLuint)rb, true);
"""),
    ]:
        assert s.count(old) == 1, (s.count(old), old)
        s = s.replace(old, new)
    print("[patched] webgl.cc (new textures are empty)")
p.write_text(s, encoding="utf-8", newline="\n")

# Output size: the window follows the size of the screen canvas (1920x1080 when the app set it before getContext)
for name, reps in {
    "skia_gpu.cc": [
        ("	if (!init_egl(nwindowGetDefault())) {\n",
         "	nwindowSetDimensions(nwindowGetDefault(), width, height); // [switch2] output size\n"
         "	if (!init_egl(nwindowGetDefault())) {\n"),
    ],
    "main.cc": [
        ("		screen_is_gpu = false;\n		js_framebuffer = nx_canvas_pixels(canvas);\n",
         "		screen_is_gpu = false;\n"
         "		// [switch2] output size: without the GPU the screen canvas keeps its first size\n"
         "		if (width != 1280 || height != 720) {\n"
         "			canvas->width = width = 1280;\n"
         "			canvas->height = height = 720;\n"
         "			canvas->surface_dirty = !canvas->surface;\n"
         "		}\n"
         "		js_framebuffer = nx_canvas_pixels(canvas);\n"),
    ],
    "webgl.cc": [
        ("	if (!init_egl_es3(nwindowGetDefault())) {\n",
         "	// [switch2] output size\n"
         "	if (nx_canvas_s *sc = nx_get_canvas(iso, info[0]))\n"
         "		nwindowSetDimensions(nwindowGetDefault(), nx_canvas_width(sc), nx_canvas_height(sc));\n"
         "	if (!init_egl_es3(nwindowGetDefault())) {\n"),
    ],
}.items():
    p = SRC / name
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "[switch2] output size" in s:
        continue
    for old, new in reps:
        assert s.count(old) == 1, (name, s.count(old), old)
        s = s.replace(old, new)
    p.write_text(s, encoding="utf-8", newline="\n")
    print(f"[patched] {name} (output size)")
p = SRC / "main.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if '#include "canvas.h"' not in s:
    i = s.index('#include "')
    p.write_text(s[:i] + '#include "canvas.h"' + chr(10) + s[i:], encoding="utf-8", newline=chr(10))

# [switch2-frame-pacing] A frame with nothing new to show slept a whole 16.7 ms after the frame's own work,
# so the next frame started late and missed its vblank (MZ title at 48 FPS). It waits for the rest of the
# frame only, counted from the last present.
p = SRC / "webgl.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "[switch2-frame-pacing]" not in s:
    old = """void nx_webgl_present(void) {
	if (!st || !st->active)
		return;
	if (st->dirty) {
		eglSwapBuffers(st->dpy, st->surf);
		st->dirty = false;
	} else {
		// Nothing new to present: sleep ~1 vblank so the main loop doesn't
		// spin hot (eglSwapBuffers would otherwise provide the pacing).
		svcSleepThread(16666667ULL);
	}
}"""
    new = """static u64 g_frame_tick = 0; // [switch2-frame-pacing] end of the last present

void nx_webgl_present(void) {
	if (!st || !st->active)
		return;
	if (st->dirty) {
		eglSwapBuffers(st->dpy, st->surf);
		st->dirty = false;
	} else {
		// Nothing new to present: wait for the rest of this frame only (eglSwapBuffers would otherwise
		// provide the pacing), so the main loop neither spins hot nor falls behind the vblanks.
		const u64 frame = armNsToTicks(16666667ULL);
		const u64 now = armGetSystemTick();
		if (!g_frame_tick)
			svcSleepThread(16666667ULL);
		else if (now - g_frame_tick < frame)
			svcSleepThread(armTicksToNs(frame - (now - g_frame_tick)));
	}
	g_frame_tick = armGetSystemTick();
}"""
    assert s.count(old) == 1, ("webgl.cc", s.count(old))
    p.write_text(s.replace(old, new), encoding="utf-8", newline="\n")
    print("[patched] webgl.cc (frame pacing)")

# ---------------------------------------------------------------------------
# [switch2-perf-v039] Performance & GC stability patches for canvas, image, webgl:
#   - canvas.h / canvas.cc: pooled save()/restore() states, shared_ptr font_string,
#     conditional set_font_size(), 2x Hi-Res subpixel off, single-shape measureText,
#     nx_canvas_fill_rect_rgba, nx_canvas_rotate_hue, 1/8th canvas external memory
#   - image.cc: avoid V8 external-memory GC thrashing on cached decoded images
#   - webgl.cc: raw realloc scratch_buf (no 110 MB zero-fill) + shrink hysteresis +
#     vectorized AArch64 NEON unpremultiply
# ---------------------------------------------------------------------------
def patch_perf_v039():
    # 1. canvas.h
    p = SRC / "canvas.h"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "state_pool;" not in s:
        reps = [
            ("#include <vector>\n", "#include <memory>\n#include <string>\n#include <vector>\n"),
            ("\tconst char *font_string;\n", "\tstd::shared_ptr<const std::string> font_string;\n"),
            ("\tnx_canvas_context_2d_state_t *state;\n",
             "\tnx_canvas_context_2d_state_t *state;\n"
             "\tnx_canvas_context_2d_state_t *state_pool; // reusable nodes for save()/restore()\n"),
        ]
        for old, new in reps:
            assert s.count(old) == 1, ("canvas.h", s.count(old), old[:80])
            s = s.replace(old, new)
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] canvas.h (state pool + shared_ptr font_string)")

    # 2. canvas.cc
    p = SRC / "canvas.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    changed = False

    if "void nx_text_font_gone() { nx_text::font_gone(); }" in s:
        s = s.replace(
            "void nx_text_font_gone() { nx_text::font_gone(); }",
            "void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id) {\n"
            "\tnx_text::font_gone(hb, typeface_id);\n}",
        )
        changed = True

    if "context->state_pool" not in s:
        reps = [
            ("\tstate->font_string = nullptr;\n", "\tstate->font_string.reset();\n"),
            ("\tif (s->font_string)\n\t\tfree((void *)s->font_string);\n\tdelete s;  // runs sk_sp / std::vector destructors\n",
             "\tdelete s;  // runs shared_ptr / sk_sp / std::vector destructors\n"),
            ("\tif (context->default_font_face) {\n\t\tnx_font_face_t *face = context->default_font_face;\n"
             "\t\tstate->font_face = face;\n\t\tstate->ft_face = face->ft_face;\n\t\tstate->hb_font = face->hb_font;\n"
             "\t\tstate->font_string = strdup(\"10px sans-serif\");\n",
             "\tif (context->default_font_face) {\n"
             "\t\tstatic const auto kDefaultFont =\n"
             "\t\t    std::make_shared<const std::string>(\"10px sans-serif\");\n"
             "\t\tnx_font_face_t *face = context->default_font_face;\n"
             "\t\tstate->font_face = face;\n\t\tstate->ft_face = face->ft_face;\n\t\tstate->hb_font = face->hb_font;\n"
             "\t\tstate->font_string = kDefaultFont;\n"),
            ("\t    iso, context->state->font_string ? context->state->font_string : \"\"));\n",
             "\t    iso, context->state->font_string ? context->state->font_string->c_str()\n"
             "\t                                     : \"\"));\n"),
            ("\tif (context->state->font_string)\n\t\tfree((void *)context->state->font_string);\n"
             "\tcontext->state->font_string = strdup(*font_string);\n",
             "\tif (!context->state->font_string ||\n"
             "\t    *context->state->font_string != *font_string) {\n"
             "\t\tcontext->state->font_string =\n"
             "\t\t    std::make_shared<const std::string>(*font_string);\n\t}\n"),
            ("\tnx_canvas_context_2d_state_t *state =\n"
             "\t    new nx_canvas_context_2d_state_t(*context->state);  // copy ctor\n"
             "\t// Deep-copy the heap-owned font string; sk_sp/std::vector copy via ctor.\n"
             "\tif (context->state->font_string)\n"
             "\t\tstate->font_string = strdup(context->state->font_string);\n",
             "\tnx_canvas_context_2d_state_t *state = context->state_pool;\n"
             "\tif (state) {\n"
             "\t\tcontext->state_pool = state->next;\n"
             "\t\t*state = *context->state;\n"
             "\t} else {\n"
             "\t\tstate = new nx_canvas_context_2d_state_t(*context->state);\n\t}\n"),
            ("\t\tfree_state_node(prev);\n\t\tset_font_size(context, context->state->font_size);\n",
             "\t\tbool font_changed =\n"
             "\t\t    prev->font_size != context->state->font_size ||\n"
             "\t\t    prev->ft_face != context->state->ft_face ||\n"
             "\t\t    prev->hb_font != context->state->hb_font;\n"
             "\t\tprev->font_string.reset();\n"
             "\t\tprev->line_dash.clear();\n"
             "\t\tprev->next = context->state_pool;\n"
             "\t\tcontext->state_pool = prev;\n"
             "\t\tif (font_changed)\n"
             "\t\t\tset_font_size(context, context->state->font_size);\n"),
            ("void free_context_2d(nx_canvas_context_2d_t *context) {\n\tfree_context_state(context->state);\n",
             "void free_context_2d(nx_canvas_context_2d_t *context) {\n"
             "\tfree_context_state(context->state);\n\tfree_context_state(context->state_pool);\n"),
        ]
        for old, new in reps:
            assert s.count(old) == 1, ("canvas.cc state_pool", s.count(old), old[:80])
            s = s.replace(old, new)
        changed = True

    if "getTotalMatrix().getScaleX() >= 1.75f" not in s:
        old = "\tf.setSubpixel(true);\n\tf.setEdging(SkFont::Edging::kAntiAlias);\n"
        new = (
            "\t// 2x Hi-Res text canvases already render at double resolution; disabling\n"
            "\t// subpixel glyph positioning avoids 4x FreeType strike cache misses.\n"
            "\tbool hi_res =\n"
            "\t    context->ctx && context->ctx->getTotalMatrix().getScaleX() >= 1.75f;\n"
            "\tf.setSubpixel(!hi_res);\n"
            "\tf.setEdging(SkFont::Edging::kAntiAlias);\n"
        )
        assert s.count(old) == 1, ("canvas.cc subpixel", s.count(old))
        s = s.replace(old, new)
        changed = True

    old_mt = (
        "\t\t// The advance width is unaffected by alignment; sum it directly.\n"
        "\t\thb_buffer_t *buf = hb_buffer_create();\n"
        "\t\thb_buffer_set_direction(buf, HB_DIRECTION_LTR);\n"
        "\t\thb_buffer_set_script(buf, HB_SCRIPT_COMMON);\n"
        "\t\thb_buffer_set_language(buf, hb_language_get_default());\n"
        "\t\thb_buffer_add_utf8(buf, str, -1, 0, -1);\n"
        "\t\thb_shape(context->state->hb_font, buf, NULL, 0);\n"
        "\t\tunsigned int glyph_count = hb_buffer_get_length(buf);\n"
        "\t\thb_glyph_position_t *gp = hb_buffer_get_glyph_positions(buf, NULL);\n"
        "\t\tfor (unsigned int i = 0; i < glyph_count; ++i)\n"
        "\t\t\twidth += gp[i].x_advance / 64.0;\n"
        "\t\thb_buffer_destroy(buf);\n"
    )
    if old_mt in s:
        s = s.replace(
            old_mt,
            "\t\t// The advance width is unaffected by alignment; reuse cached shaping.\n"
            "\t\tif (str[0] != '\\0')\n"
            "\t\t\twidth = nx_text::shape(context->state->hb_font, str).x;\n",
        )
        changed = True

    if "void nx_canvas_fill_rect_rgba(" not in s:
        anchor = "size_t nx_text_stats(double *out, size_t n) {"
        assert s.count(anchor) == 1, ("canvas.cc fill_rect_rgba", s.count(anchor))
        helpers = """// Fast single-call fillRect with explicit RGBA (0..255 r,g,b, 0..1 a),
// bypassing save()/restore() and CSS fillStyle mutation.
void nx_canvas_fill_rect_rgba(const FunctionCallbackInfo<Value> &info) {
	ENTER_ARGV0;
	double args[8];
	if (!get_doubles(info, args, 8, 1))
		return;
	double w = args[2], h = args[3];
	if (w == 0 || h == 0)
		return;
	nx_canvas_context_2d_state_t *s = context->state;
	nx_rgba_t col = {args[4] / 255.0, args[5] / 255.0, args[6] / 255.0, args[7]};
	SkPaint p;
	p.setAntiAlias(true);
	p.setStyle(SkPaint::kFill_Style);
	p.setBlendMode(s->blend_mode);
	p.setColor(rgba_to_color(col, s->global_alpha));
	p.setImageFilter(shadow_filter(context));
	cr->drawRect(SkRect::MakeXYWH((SkScalar)args[0], (SkScalar)args[1],
	                              (SkScalar)w, (SkScalar)h),
	             p);
}

// Fast in-place hue rotation directly on a raster canvas's premultiplied BGRA8 buffer.
// Because hue rotation is homogeneous of degree 1 in (R,G,B), applying it directly to
// premultiplied channels produces the exact same result without unpremul/ImageData copies.
void nx_canvas_rotate_hue(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	nx_canvas_t *c = nx_get_canvas(iso, info[0]);
	double deg = 0;
	if (!c || c->gpu || c->surface_dirty || !c->data || c->width == 0 || c->height == 0 ||
	    !info[1]->NumberValue(iso->GetCurrentContext()).To(&deg)) {
		info.GetReturnValue().Set(false);
		return;
	}
	double off = fmod(fmod(deg, 360.0) + 360.0, 360.0);
	if (off == 0.0) {
		info.GetReturnValue().Set(true);
		return;
	}
	const float offset6 = (float)(off / 60.0);
	if (c->surface)
		c->surface->notifyContentWillChange(SkSurface::kRetain_ContentChangeMode);
	uint8_t *px = c->data;
	const size_t n = (size_t)c->width * (size_t)c->height;
	for (size_t i = 0; i < n; ++i) {
		uint8_t *p = px + i * 4;
		if (p[3] == 0) continue;
		const uint8_t b = p[0], g = p[1], r = p[2];
		const uint8_t cmax = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
		const uint8_t cmin = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
		const int delta = cmax - cmin;
		if (delta == 0) continue;
		const float inv_d = 1.0f / (float)delta;
		float h6;
		if (r == cmax) {
			h6 = (float)(g - b) * inv_d;
			if (h6 < 0.0f) h6 += 6.0f;
		} else if (g == cmax) {
			h6 = (float)(b - r) * inv_d + 2.0f;
		} else {
			h6 = (float)(r - g) * inv_d + 4.0f;
		}
		h6 += offset6;
		if (h6 >= 6.0f) h6 -= 6.0f;
		const int sector = (int)h6;
		const float frac = h6 - (float)sector;
		const float xm_f = (float)cmin + ((sector & 1) ? (float)delta * (1.0f - frac) : (float)delta * frac);
		const uint8_t xm = (uint8_t)(xm_f + 0.5f);
		switch (sector) {
			case 0: p[2] = cmax; p[1] = xm;   p[0] = cmin; break;
			case 1: p[2] = xm;   p[1] = cmax; p[0] = cmin; break;
			case 2: p[2] = cmin; p[1] = cmax; p[0] = xm;   break;
			case 3: p[2] = cmin; p[1] = xm;   p[0] = cmax; break;
			case 4: p[2] = xm;   p[1] = cmin; p[0] = cmax; break;
			default: p[2] = cmax; p[1] = cmin; p[0] = xm;  break;
		}
	}
	info.GetReturnValue().Set(true);
}
"""
        s = s.replace(anchor, helpers + anchor)
        changed = True

    if "void nx_canvas_rotate_hue(" in s and "c->surface->notifyContentWillChange" not in s:
        rh_old = "\tconst float offset6 = (float)(off / 60.0);\n\tuint8_t *px = c->data;\n"
        if rh_old in s:
            s = s.replace(
                rh_old,
                "\tconst float offset6 = (float)(off / 60.0);\n"
                "\tif (c->surface)\n"
                "\t\tc->surface->notifyContentWillChange(SkSurface::kRetain_ContentChangeMode);\n"
                "\tuint8_t *px = c->data;\n",
            )
            changed = True

    if "void nx_canvas_tint_rect(" not in s:
        anchor = "size_t nx_text_stats(double *out, size_t n) {"
        assert s.count(anchor) == 1, ("canvas.cc tint_rect", s.count(anchor))
        tint_helper = """// Fast single-pass MV Sprite._executeTint directly on premultiplied BGRA8 raster canvases.
// Replaces 3-7 Skia software composite passes (copy, saturation, lighter, difference, source-atop,
// destination-in) with a single per-pixel pass. Returns false if either canvas is GPU-backed or OOB.
void nx_canvas_tint_rect(const FunctionCallbackInfo<Value> &info) {
	Isolate *iso = info.GetIsolate();
	if (info.Length() < 14) {
		info.GetReturnValue().Set(false);
		return;
	}
	nx_canvas_t *src = nx_get_canvas(iso, info[0]);
	nx_canvas_t *dst = nx_get_canvas(iso, info[1]);
	if (!src || !dst || src->gpu || dst->gpu || src->surface_dirty || dst->surface_dirty ||
	    !src->data || !dst->data) {
		info.GetReturnValue().Set(false);
		return;
	}
	double args[12];
	if (!get_doubles(info, args, 12, 2)) {
		info.GetReturnValue().Set(false);
		return;
	}
	const int sx = (int)args[0], sy = (int)args[1], w = (int)args[2], h = (int)args[3];
	if (w <= 0 || h <= 0 || sx < 0 || sy < 0 ||
	    (uint64_t)sx + (uint64_t)w > (uint64_t)src->width ||
	    (uint64_t)sy + (uint64_t)h > (uint64_t)src->height ||
	    (uint64_t)w > (uint64_t)dst->width || (uint64_t)h > (uint64_t)dst->height) {
		info.GetReturnValue().Set(false);
		return;
	}
	const float tR = (float)args[4], tG = (float)args[5], tB = (float)args[6];
	const float gray = args[7] > 0.0 ? (args[7] > 255.0 ? 1.0f : (float)(args[7] / 255.0)) : 0.0f;
	const float cR = args[8] > 0.0 ? (args[8] > 255.0 ? 255.0f : (float)args[8]) : 0.0f;
	const float cG = args[9] > 0.0 ? (args[9] > 255.0 ? 255.0f : (float)args[9]) : 0.0f;
	const float cB = args[10] > 0.0 ? (args[10] > 255.0 ? 255.0f : (float)args[10]) : 0.0f;
	const float cA = args[11] > 0.0 ? (args[11] > 255.0 ? 1.0f : (float)(args[11] / 255.0)) : 0.0f;
	const float invCA = 1.0f - cA;
	if (dst->surface)
		dst->surface->notifyContentWillChange(SkSurface::kRetain_ContentChangeMode);
	const size_t srcStride = (size_t)src->width * 4;
	const size_t dstStride = (size_t)dst->width * 4;
	for (int row = 0; row < h; ++row) {
		const uint8_t *sp = src->data + (size_t)(sy + row) * srcStride + (size_t)sx * 4;
		uint8_t *dp = dst->data + (size_t)row * dstStride;
		for (int col = 0; col < w; ++col, sp += 4, dp += 4) {
			const uint32_t a = sp[3];
			if (a == 0) {
				dp[0] = dp[1] = dp[2] = dp[3] = 0;
				continue;
			}
			float b, g, r;
			if (a == 255) {
				b = (float)sp[0]; g = (float)sp[1]; r = (float)sp[2];
			} else {
				const float invA = 255.0f / (float)a;
				b = (float)sp[0] * invA; if (b > 255.0f) b = 255.0f;
				g = (float)sp[1] * invA; if (g > 255.0f) g = 255.0f;
				r = (float)sp[2] * invA; if (r > 255.0f) r = 255.0f;
			}
			if (gray > 0.0f) {
				const float luma = 0.299f * r + 0.587f * g + 0.114f * b;
				r += (luma - r) * gray;
				g += (luma - g) * gray;
				b += (luma - b) * gray;
			}
			r += tR; if (r < 0.0f) r = 0.0f; else if (r > 255.0f) r = 255.0f;
			g += tG; if (g < 0.0f) g = 0.0f; else if (g > 255.0f) g = 255.0f;
			b += tB; if (b < 0.0f) b = 0.0f; else if (b > 255.0f) b = 255.0f;
			if (cA > 0.0f) {
				r = r * invCA + cR * cA;
				g = g * invCA + cG * cA;
				b = b * invCA + cB * cA;
			}
			if (a == 255) {
				dp[0] = (uint8_t)(b + 0.5f);
				dp[1] = (uint8_t)(g + 0.5f);
				dp[2] = (uint8_t)(r + 0.5f);
				dp[3] = 255;
			} else {
				const float fa = (float)a * (1.0f / 255.0f);
				dp[0] = (uint8_t)(b * fa + 0.5f);
				dp[1] = (uint8_t)(g * fa + 0.5f);
				dp[2] = (uint8_t)(r * fa + 0.5f);
				dp[3] = (uint8_t)a;
			}
		}
	}
	info.GetReturnValue().Set(true);
}

void nx_canvas_measure_text_width(const FunctionCallbackInfo<Value> &info) {
	nx_canvas_context_2d_measure_text_width(info);
}
"""
        s = s.replace(anchor, tint_helper + anchor)
        changed = True

    if "[switch2-tint-lut-v0313]" not in s and "const float invA = 255.0f / (float)a;" in s:
        s = s.replace(
            "\tconst float invCA = 1.0f - cA;\n",
            "\tconst float invCA = 1.0f - cA;\n"
            "\t// [switch2-tint-lut-v0313] Precomputed 255.0f/a table eliminates per-pixel float division\n"
            "\tstatic float kInvAlpha[256];\n"
            "\tstatic bool kInvAlphaInit = false;\n"
            "\tif (!kInvAlphaInit) {\n"
            "\t\tkInvAlpha[0] = 0.0f;\n"
            "\t\tfor (int k = 1; k < 256; ++k) kInvAlpha[k] = 255.0f / (float)k;\n"
            "\t\tkInvAlphaInit = true;\n"
            "\t}\n",
            1,
        )
        s = s.replace(
            "\t\t\t\tconst float invA = 255.0f / (float)a;\n",
            "\t\t\t\tconst float invA = kInvAlpha[a];\n",
            1,
        )
        changed = True

    if "void nx_canvas_measure_text_width(" not in s:
        anchor = "size_t nx_text_stats(double *out, size_t n) {"
        assert s.count(anchor) == 1, ("canvas.cc measure_text_width export", s.count(anchor))
        s = s.replace(
            anchor,
            "void nx_canvas_measure_text_width(const FunctionCallbackInfo<Value> &info) {\n"
            "\tnx_canvas_context_2d_measure_text_width(info);\n"
            "}\n\n" + anchor,
        )
        changed = True

    # Scale canvas external-memory reporting to 1/8th if full buf_size was reported
    old_c_ext = "\tcanvas->ext_bytes = buf_size;\n\tiso->AdjustAmountOfExternalAllocatedMemory((int64_t)buf_size);\n"
    if old_c_ext in s:
        s = s.replace(
            old_c_ext,
            "\tsize_t reported = buf_size >> 3;\n"
            "\tcanvas->ext_bytes = reported;\n"
            "\tif (reported > 0)\n"
            "\t\tiso->AdjustAmountOfExternalAllocatedMemory((int64_t)reported);\n",
        )
        changed = True

    if changed:
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] canvas.cc (perf v0.3.9)")

    # 3. webgl.cc: raw realloc scratch_buf (avoid 110 MB zero-fill) + NEON unpremultiply
    p = SRC / "webgl.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    w_changed = False
    if "ensure_scratch(" not in s:
        if "\tstd::vector<uint8_t> scratch_buf;\n" in s:
            s = s.replace(
                "\tstd::vector<uint8_t> scratch_buf;\n",
                "\tuint8_t *scratch_buf = nullptr;\n"
                "\tsize_t scratch_cap = 0;\n"
                "\tuint32_t scratch_small_uploads = 0;\n",
            )
            s = s.replace(
                "\tGlobal<Object> protos[K_COUNT];\n};",
                """\tGlobal<Object> protos[K_COUNT];

\t~WebGLState() {
\t\tif (scratch_buf) {
\t\t\tfree(scratch_buf);
\t\t\tscratch_buf = nullptr;
\t\t\tscratch_cap = 0;
\t\t}
\t}

\tuint8_t *ensure_scratch(size_t needed) {
\t\tif (needed == 0)
\t\t\treturn scratch_buf;
\t\tif (scratch_cap > 32 * 1024 * 1024 && needed <= 4 * 1024 * 1024) {
\t\t\tif (++scratch_small_uploads >= 64) {
\t\t\t\tfree(scratch_buf);
\t\t\t\tscratch_buf = nullptr;
\t\t\t\tscratch_cap = 0;
\t\t\t\tscratch_small_uploads = 0;
\t\t\t}
\t\t} else if (needed > 4 * 1024 * 1024) {
\t\t\tscratch_small_uploads = 0;
\t\t}
\t\tif (needed > scratch_cap) {
\t\t\tuint8_t *next = (uint8_t *)realloc(scratch_buf, needed);
\t\t\tif (!next)
\t\t\t\treturn nullptr;
\t\t\tscratch_buf = next;
\t\t\tscratch_cap = needed;
\t\t}
\t\treturn scratch_buf;
\t}
};""",
            )
            w_changed = True
            # Also switch apply_unpack_emulation / tex_image_2d_common / tex_image_2d_source_common
            # from std::vector::resize (zero-fill) to st->ensure_scratch().
            s = s.replace(
                "                                      GLenum format, GLenum type,\n"
                "                                      std::vector<uint8_t> &tmp) {",
                "                                      GLenum format, GLenum type) {",
            )
            s = s.replace(
                "\ttmp.resize(stride * height);\n",
                "\tsize_t total_bytes = stride * height;\n"
                "\tuint8_t *tmp = st->ensure_scratch(total_bytes);\n"
                "\tif (!tmp)\n\t\treturn src;\n",
            )
            s = s.replace("tmp.data()", "tmp")
            s = s.replace("\tstd::vector<uint8_t> tmp;\n", "")
            s = s.replace("bpp, format, type, tmp);", "bpp, format, type);")
            s = s.replace(
                "\tst->scratch_buf.resize(total);\n",
                "\tuint8_t *scratch = st->ensure_scratch(total);\n"
                "\tif (!scratch) {\n\t\tinfo.GetReturnValue().Set(false);\n\t\treturn;\n\t}\n",
            )
            s = s.replace("st->scratch_buf.data()", "scratch")
    if "\t\t*ptr = tmp;\n" in s:
        s = s.replace("\t\t*ptr = tmp;\n", "\t\t*ptr = tmp.data();\n")
        w_changed = True
    if "st->scratch_buf" in s and "st->scratch_small_uploads = 0;" not in s.split("nx_webgl_exit")[1]:
        s = s.replace(
            "void nx_webgl_exit(void) {\n\tif (!st)\n\t\treturn;\n\twebgl_teardown_egl();\n",
            "void nx_webgl_exit(void) {\n\tif (!st)\n\t\treturn;\n\twebgl_teardown_egl();\n"
            "\tif (st->scratch_buf) {\n"
            "\t\tfree(st->scratch_buf);\n"
            "\t\tst->scratch_buf = nullptr;\n"
            "\t\tst->scratch_cap = 0;\n"
            "\t\tst->scratch_small_uploads = 0;\n"
            "\t}\n",
        )
        w_changed = True
    if "if (st->ctx)\n\t\t\tglFinish();" not in s and "void webgl_teardown_egl() {" in s:
        old_teardown = (
            "void webgl_teardown_egl() {\n"
            "\tif (st && st->dpy) {\n"
            "\t\teglMakeCurrent(st->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);\n"
        )
        if old_teardown in s:
            s = s.replace(
                old_teardown,
                "void webgl_teardown_egl() {\n"
                "\tif (st && st->dpy) {\n"
                "\t\tif (st->ctx)\n"
                "\t\t\tglFinish();\n"
                "\t\teglMakeCurrent(st->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);\n",
                1,
            )
            w_changed = True

    if "vdivq_f32(v255, af)" not in s and "convert_bgra_premul_to_gl" in s:
        old_neon = (
            "\t\t\t\tif (vmaxvq_u8(px.val[3]) == 0) {\n"
            "\t\t\t\t\tmemset(out + x * 4, 0, 64);\n"
            "\t\t\t\t\tcontinue;\n"
            "\t\t\t\t}\n"
            "\t\t\t\tfor (size_t k = 0; k < 16; k++) {"
        )
        if old_neon in s:
            end_marker = "\t\t\t\t}\n\t\t\t}\n#endif\n"
            idx0 = s.index(old_neon)
            idx1 = s.index(end_marker, idx0) + len("\t\t\t\t}\n")
            new_neon = """\t\t\t\tif (vmaxvq_u8(px.val[3]) == 0) {
\t\t\t\t\tmemset(out + x * 4, 0, 64);
\t\t\t\t\tcontinue;
\t\t\t\t}
\t\t\t\t// Vectorized AArch64 NEON unpremultiply + BGRA->RGBA swap for mixed-alpha blocks
\t\t\t\tconst float32x4_t v255 = vdupq_n_f32(255.0f);
\t\t\t\tconst float32x4_t v1 = vdupq_n_f32(1.0f);
\t\t\t\tconst float32x4_t vhalf = vdupq_n_f32(0.5f);
\t\t\t\tauto unpremul_lane = [&](uint8x16_t ch, uint8x16_t al) -> uint8x16_t {
\t\t\t\t\tuint16x8_t c_lo = vmovl_u8(vget_low_u8(ch));
\t\t\t\t\tuint16x8_t c_hi = vmovl_u8(vget_high_u8(ch));
\t\t\t\t\tuint16x8_t a_lo = vmovl_u8(vget_low_u8(al));
\t\t\t\t\tuint16x8_t a_hi = vmovl_u8(vget_high_u8(al));
\t\t\t\t\tauto do4 = [&](uint32x4_t cv, uint32x4_t av) -> uint16x4_t {
\t\t\t\t\t\tuint32x4_t nz = vcgtq_u32(av, vdupq_n_u32(0));
\t\t\t\t\t\tfloat32x4_t af = vcvtq_f32_u32(vbslq_u32(nz, av, vdupq_n_u32(1)));
\t\t\t\t\t\tfloat32x4_t scale = vbslq_f32(nz, vdivq_f32(v255, af), v1);
\t\t\t\t\t\tfloat32x4_t cf = vmlaq_f32(vhalf, vcvtq_f32_u32(cv), scale);
\t\t\t\t\t\tcf = vminq_f32(cf, v255);
\t\t\t\t\t\treturn vqmovn_u32(vcvtq_u32_f32(cf));
\t\t\t\t\t};
\t\t\t\t\tuint16x8_t r_lo = vcombine_u16(do4(vmovl_u16(vget_low_u16(c_lo)), vmovl_u16(vget_low_u16(a_lo))),
\t\t\t\t\t                               do4(vmovl_u16(vget_high_u16(c_lo)), vmovl_u16(vget_high_u16(a_lo))));
\t\t\t\t\tuint16x8_t r_hi = vcombine_u16(do4(vmovl_u16(vget_low_u16(c_hi)), vmovl_u16(vget_low_u16(a_hi))),
\t\t\t\t\t                               do4(vmovl_u16(vget_high_u16(c_hi)), vmovl_u16(vget_high_u16(a_hi))));
\t\t\t\t\treturn vcombine_u8(vqmovn_u16(r_lo), vqmovn_u16(r_hi));
\t\t\t\t};
\t\t\t\tuint8x16x4_t res;
\t\t\t\tres.val[0] = unpremul_lane(px.val[2], px.val[3]);
\t\t\t\tres.val[1] = unpremul_lane(px.val[1], px.val[3]);
\t\t\t\tres.val[2] = unpremul_lane(px.val[0], px.val[3]);
\t\t\t\tres.val[3] = px.val[3];
\t\t\t\tvst4q_u8(out + x * 4, res);
"""
            s = s[:idx0] + new_neon + s[idx1:]
            w_changed = True

    if w_changed:
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] webgl.cc (perf v0.3.9)")

    # 4. image.cc: scale decoded RGBA bytes to 1/8th for V8 external memory (like canvas.cc)
    # so V8 GC still feels pressure on image-heavy games without thrashing on every decode.
    p = SRC / "image.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "AdjustAmountOfExternalAllocatedMemory" in s and "/* switch2 1/8 */" not in s:
        import re
        s2 = re.sub(
            r"AdjustAmountOfExternalAllocatedMemory\(([^)]+)\)",
            r"AdjustAmountOfExternalAllocatedMemory((/* switch2 1/8 */ (\1)) >> 3)",
            s,
        )
        if s2 != s:
            p.write_text(s2, encoding="utf-8", newline="\n")
            print("[patched] image.cc (scaled V8 external memory to 1/8th)")

    # 5. main.cc: clear global text/outline caches before FT_Done_FreeType and
    # horizon_mman_teardown() so their destructors do not free large maps after main() returns.
    p = SRC / "main.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    m_changed = False
    if "\tstruct hb_font_t;\n\textern void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);\n" in s:
        s = s.replace(
            "\tstruct hb_font_t;\n\textern void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);\n",
            "",
        )
        m_changed = True
    if "void nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);" not in s and "int main(" in s:
        s = s.replace(
            "int main(",
            "struct hb_font_t;\nvoid nx_text_font_gone(hb_font_t *hb, uint32_t typeface_id);\n\nint main(",
            1,
        )
        m_changed = True
    if "nx_text_font_gone(nullptr, 0);" not in s and "FT_Done_FreeType(nx_ctx->ft_library);" in s:
        s = s.replace(
            "\tif (nx_ctx->ft_library) {\n\t\tFT_Done_FreeType(nx_ctx->ft_library);\n\t}\n",
            "\tnx_text_font_gone(nullptr, 0);\n"
            "\tif (nx_ctx->ft_library) {\n\t\tFT_Done_FreeType(nx_ctx->ft_library);\n\t}\n",
            1,
        )
        m_changed = True
    if m_changed:
        p.write_text(s, encoding="utf-8", newline="\n")
        print("[patched] main.cc (clear text cache before exit)")


patch_perf_v039()

# Canvas gradients: the spec sorts color stops by offset (stable: equal offsets keep their order); nx.js handed
# them to Skia in insertion order, and Skia clamps unsorted positions. A light drawn with stops added as
# (0.45, flicker), (0, color), (1, black) became a dark disk with a lit rim instead of a lit disk.
def patch_gradient_stop_order() -> None:
    p = SRC / "canvas.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "[sw2-gradient-stop-order]" in s:
        return
    old = (
        "\tfor (size_t i = 0; i < n; i++) {\n"
        "\t\tpositions[i] = (float)g->stops[i * 5 + 0];\n"
        "\t\tcolors[i] = {(float)g->stops[i * 5 + 1], (float)g->stops[i * 5 + 2],\n"
        "\t\t             (float)g->stops[i * 5 + 3], (float)g->stops[i * 5 + 4]};\n"
        "\t}\n"
    )
    new = (
        "\t// [sw2-gradient-stop-order] stops sorted by offset like the canvas spec (stable), Skia needs them ascending\n"
        "\tstd::vector<size_t> order(n);\n"
        "\tfor (size_t i = 0; i < n; i++)\n"
        "\t\torder[i] = i;\n"
        "\tstd::stable_sort(order.begin(), order.end(),\n"
        "\t                 [g](size_t a, size_t b) { return g->stops[a * 5] < g->stops[b * 5]; });\n"
        "\tfor (size_t k = 0; k < n; k++) {\n"
        "\t\tconst size_t i = order[k];\n"
        "\t\tpositions[k] = (float)g->stops[i * 5 + 0];\n"
        "\t\tcolors[k] = {(float)g->stops[i * 5 + 1], (float)g->stops[i * 5 + 2],\n"
        "\t\t             (float)g->stops[i * 5 + 3], (float)g->stops[i * 5 + 4]};\n"
        "\t}\n"
    )
    assert s.count(old) == 1, ("canvas.cc gradient stops", s.count(old))
    s = s.replace(old, new)
    inc = "#include <unordered_set>\n"
    assert s.count(inc) == 1, ("canvas.cc include anchor", s.count(inc))
    s = s.replace(inc, inc + "#include <algorithm>\n")
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] canvas.cc (gradient stop order)")


patch_gradient_stop_order()


def patch_fatal_js_stack() -> None:
    """The JS stack goes to nxjs-debug.log when V8 hits a fatal error or runs out of memory (exit(1) to hbmenu)."""
    p = SRC / "main.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "[sw2-fatal-js-stack]" in s:
        print("[ok] main.cc fatal JS stack already patched")
        return
    old = (
        "\t        (size_t)(fake_heap_end - fake_heap_start) / 1024);\n"
        "\tfflush(stderr);\n"
    )
    new = old + (
        "\t// [sw2-fatal-js-stack] where the JS was when it failed (once: printing can fail the same way)\n"
        "\tstatic bool printing_stack = false;\n"
        "\tif (!printing_stack) {\n"
        "\t\tprinting_stack = true;\n"
        "\t\tif (v8::Isolate *iso = v8::Isolate::TryGetCurrent()) {\n"
        "\t\t\tstd::ostringstream st;\n"
        "\t\t\tv8::Message::PrintCurrentStackTrace(iso, st);\n"
        "\t\t\tfprintf(stderr, \"[v8] JS stack:\\n%s\\n\", st.str().c_str());\n"
        "\t\t\tfflush(stderr);\n"
        "\t\t}\n"
        "\t}\n"
    )
    assert s.count(old) == 1, ("main.cc fatal exit", s.count(old))
    s = s.replace(old, new)
    inc = "#include <zstd.h>\n"
    assert s.count(inc) == 1
    s = s.replace(inc, inc + "#include <sstream>\n")
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] main.cc (fatal JS stack)")


patch_fatal_js_stack()


def patch_early_v8_arena() -> None:
    """V8's memory library reserves its heap area (1 GiB, else 512/256/... MiB) in the stack region on first use.
    Reserve it first thing in main(), before anything else takes space there; with only 512 MiB, a busy game ran
    V8 out of address space (fatal JS heap OOM at ~150 MB used). Logs the region's free space for diagnosis."""
    p = SRC / "main.cc"
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if "[sw2-early-v8-arena]" in s:
        print("[ok] main.cc early V8 arena already patched")
        return
    old = "int main(int argc, char *argv[]) {\n\tResult rc;\n"
    new = (
        "// [sw2-early-v8-arena] stack-region space before and the V8 area reserved at the start of main()\n"
        "static u64 g_sw2_stack_region_mb, g_sw2_stack_free_mb, g_sw2_stack_largest_mb, g_sw2_v8_arena_mb;\n"
        "static void sw2_reserve_v8_arena_early(void) {\n"
        "\tu64 base = 0, size = 0;\n"
        "\tsvcGetInfo(&base, InfoType_StackRegionAddress, CUR_PROCESS_HANDLE, 0);\n"
        "\tsvcGetInfo(&size, InfoType_StackRegionSize, CUR_PROCESS_HANDLE, 0);\n"
        "\tu64 free_total = 0, largest = 0;\n"
        "\tfor (u64 a = base; a < base + size;) {\n"
        "\t\tMemoryInfo mi;\n"
        "\t\tu32 page;\n"
        "\t\tif (R_FAILED(svcQueryMemory(&mi, &page, a)) || mi.size == 0)\n"
        "\t\t\tbreak;\n"
        "\t\tu64 end = mi.addr + mi.size;\n"
        "\t\tif (end > base + size)\n"
        "\t\t\tend = base + size;\n"
        "\t\tu64 start = mi.addr < base ? base : mi.addr;\n"
        "\t\tif (mi.type == MemType_Unmapped && end > start) {\n"
        "\t\t\tfree_total += end - start;\n"
        "\t\t\tif (end - start > largest)\n"
        "\t\t\t\tlargest = end - start;\n"
        "\t\t}\n"
        "\t\ta = end;\n"
        "\t}\n"
        "\tg_sw2_stack_region_mb = size >> 20;\n"
        "\tg_sw2_stack_free_mb = free_total >> 20;\n"
        "\tg_sw2_stack_largest_mb = largest >> 20;\n"
        "\tg_sw2_v8_arena_mb = (u64)horizon_mman_data_arena_size() >> 20;\n"
        "}\n\n"
        "int main(int argc, char *argv[]) {\n\tResult rc;\n\tsw2_reserve_v8_arena_early();\n"
    )
    assert s.count(old) == 1, ("main.cc main()", s.count(old))
    s = s.replace(old, new)
    old2 = "\tg_debug_fd = freopen(LOG_FILENAME, \"w\", stderr);\n"
    assert s.count(old2) == 1, ("main.cc freopen", s.count(old2))
    s = s.replace(old2, old2 + (
        "\tfprintf(stderr, \"[v8] stack region %llu MiB, free %llu MiB, largest free %llu MiB; V8 area %llu MiB\\n\",\n"
        "\t        (unsigned long long)g_sw2_stack_region_mb, (unsigned long long)g_sw2_stack_free_mb,\n"
        "\t        (unsigned long long)g_sw2_stack_largest_mb, (unsigned long long)g_sw2_v8_arena_mb);\n"
    ))
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] main.cc (early V8 arena)")


patch_early_v8_arena()
