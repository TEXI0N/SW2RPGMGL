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
