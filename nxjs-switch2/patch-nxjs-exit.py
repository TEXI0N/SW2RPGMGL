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
    i = s.index("void nx_canvas_context_2d_measure_text_width(")
    a = s.index("			hb_buffer_t *buf = hb_buffer_create();", i)
    e = s.index("			hb_buffer_destroy(buf);\n", a) + len("			hb_buffer_destroy(buf);\n")
    s = s[:a] + "			width = nx_text::shape(context->state->hb_font, str).x;\n" + s[e:]
    s = s.rstrip("\n") + """

// [switch2] For font.cc (a font is freed) and pixels-switch.cc (numbers for the log)
void nx_text_font_gone() { nx_text::font_gone(); }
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
if "nx_text_font_gone" not in s:
    old = "\nnamespace {\n\nvoid free_font_face(nx_font_face_t *context) {\n"
    assert s.count(old) == 1, s.count(old)
    s = s.replace(old, "\nvoid nx_text_font_gone();\n" + old + "	nx_text_font_gone();\n")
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
