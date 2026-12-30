#!/usr/bin/env python3
"""
Cheaper Web Audio mixing for nx.js (idempotent). RPG Maker never disconnects its sound effect nodes, so they
stay in the graph until a garbage collection. Every finished sound still cost two automation curves and
256 sin/cos calls per 128 frames; after a few hundred text sounds the audio thread took most of the main
core (In Stars And Time: 60 -> 6 fps). The output stays bit-identical:
  - nodes know when their bus is silent; silent inputs are not mixed and silent gain/panner nodes do nothing
  - parameters whose automation is over are evaluated once per block, and old setValueAtTime events are dropped
  - a constant pan computes its gains once per block
"""
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "upstream" / "nx.js" / "source"
MARK = "[switch2-audio]"


def patch(name, reps, mark=MARK):
    p = SRC / name
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if mark in s:
        print(f"[ok] {name} already patched")
        return
    for old, new in reps:
        assert s.count(old) == 1, (name, s.count(old), old[:90])
        s = s.replace(old, new)
    p.write_text(s, encoding="utf-8", newline="\n")
    print(f"[patched] {name}")


patch("audio-graph.h", [(
    "	int bus_ch = 1;\n",
    "	int bus_ch = 1;\n"
    "	// [switch2-audio] The bus is all zero (bus_ch is still valid).\n"
    "	bool silent = true;\n",
)])

patch("audio-graph.cc", [
    # parameters
    ("""// Fill `out[0..n)` with a-rate values for frame times t0, t0+1/sr, ...
void param_fill(const nx_audio_param *p, double t0, double inv_sr, float *out,
                int n) {
	if (p->events.empty()) {
		float v = clampf(p->value, p->min_value, p->max_value);
		for (int i = 0; i < n; i++)
			out[i] = v;
		return;
	}
	for (int i = 0; i < n; i++)
		out[i] = param_value_at(p, t0 + i * inv_sr);
}
""", """// [switch2-audio] True when every event lies in the past and none of them keeps changing the value.
bool param_settled(const nx_audio_param *p, double t0) {
	for (const nx_audio_param_event &e : p->events) {
		if (e.time > t0 || e.type == NX_AUDIO_PARAM_SET_TARGET ||
		    e.type == NX_AUDIO_PARAM_SET_VALUE_CURVE)
			return false;
	}
	return true;
}

// Fill `out[0..n)` with a-rate values for frame times t0, t0+1/sr, ...
// Returns true when all values are the same.
bool param_fill(nx_audio_param *p, double t0, double inv_sr, float *out,
                int n) {
	if (p->events.empty()) {
		float v = clampf(p->value, p->min_value, p->max_value);
		for (int i = 0; i < n; i++)
			out[i] = v;
		return true;
	}
	if (param_settled(p, t0)) {
		float v = param_value_at(p, t0);
		for (int i = 0; i < n; i++)
			out[i] = v;
		// Volume changes add an event each time; only the last one matters from here on.
		if (p->events.size() > 8 &&
		    p->events.back().type == NX_AUDIO_PARAM_SET_VALUE)
			p->events.erase(p->events.begin(), p->events.end() - 1);
		return true;
	}
	for (int i = 0; i < n; i++)
		out[i] = param_value_at(p, t0 + i * inv_sr);
	return false;
}
"""),
    # silence tracking
    ("void zero_bus(nx_audio_node *n) {\n	memset(n->bus, 0, sizeof(n->bus));\n}\n",
     "void zero_bus(nx_audio_node *n) {\n	memset(n->bus, 0, sizeof(n->bus));\n}\n\n"
     "void set_silent(nx_audio_node *n) {\n	if (!n->silent)\n		zero_bus(n);\n	n->silent = true;\n}\n"),
    ("""// `out_channels` is set to the computed channel count of the summed input.
void sum_inputs(nx_audio_graph *g, nx_audio_node *n, double t0,
                float in[NX_AUDIO_CHANNELS][Q], int *out_channels) {
	memset(in, 0, sizeof(float) * NX_AUDIO_CHANNELS * Q);
	int ch = 1;
	for (nx_audio_node *src : n->inputs) {
		process_node(g, src, t0);
""", """// `out_channels` is set to the computed channel count of the summed input.
// Returns false (and leaves `in` untouched) when every input is silent.
bool sum_inputs(nx_audio_graph *g, nx_audio_node *n, double t0,
                float in[NX_AUDIO_CHANNELS][Q], int *out_channels) {
	bool any = false;
	int ch = 1;
	for (nx_audio_node *src : n->inputs) {
		process_node(g, src, t0);
		if (src->silent) {
			if (src->bus_ch == 2)
				ch = 2;
			continue;
		}
		if (!any) {
			memset(in, 0, sizeof(float) * NX_AUDIO_CHANNELS * Q);
			any = true;
		}
"""),
    ("	*out_channels = ch;\n}\n", "	*out_channels = ch;\n	return any;\n}\n"),
    ("""	zero_bus(n);
	n->bus_ch = 1;
	if (!n->started || n->playback_state == NX_AUDIO_SOURCE_FINISHED)
		return;
""", """	n->bus_ch = 1;
	if (!n->started || n->playback_state == NX_AUDIO_SOURCE_FINISHED) {
		set_silent(n);
		return;
	}
	zero_bus(n);
	n->silent = false;
"""),
    ("""	zero_bus(n);
	n->bus_ch = 2;
	if (!n->stream_ring || !n->stream_playing.load(std::memory_order_relaxed))
		return;
""", """	n->bus_ch = 2;
	if (!n->stream_ring || !n->stream_playing.load(std::memory_order_relaxed)) {
		set_silent(n);
		return;
	}
	zero_bus(n);
	n->silent = false;
"""),
    ("""	sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = ch;
	float gain[Q];
""", """	const bool audible = sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = ch;
	if (!audible) {
		set_silent(n);
		return;
	}
	n->silent = false;
	float gain[Q];
"""),
    ("""	sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = 2; // panner output is always stereo
	float pan[Q];
	param_fill(&n->params[0], t0, 1.0 / g->sample_rate, pan, Q);
	constexpr double HALF_PI = 1.57079632679489661923;
	if (ch == 1) {
""", """	const bool audible = sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = 2; // panner output is always stereo
	if (!audible) {
		set_silent(n);
		return;
	}
	n->silent = false;
	float pan[Q];
	const bool constant =
	    param_fill(&n->params[0], t0, 1.0 / g->sample_rate, pan, Q);
	constexpr double HALF_PI = 1.57079632679489661923;
	if (constant && ch == 1) {
		const double x = (pan[0] + 1) / 2;
		const double gl = cos(x * HALF_PI), gr = sin(x * HALF_PI);
		for (int i = 0; i < Q; i++) {
			n->bus[0][i] = (float)(in[0][i] * gl);
			n->bus[1][i] = (float)(in[0][i] * gr);
		}
	} else if (constant) {
		const double p = pan[0];
		const double x = p <= 0 ? p + 1 : p;
		const float gl = (float)cos(x * HALF_PI);
		const float gr = (float)sin(x * HALF_PI);
		for (int i = 0; i < Q; i++) {
			n->bus[0][i] = p <= 0 ? in[0][i] + in[1][i] * gl : in[0][i] * gl;
			n->bus[1][i] = p <= 0 ? in[1][i] * gr : in[1][i] + in[0][i] * gr;
		}
	} else if (ch == 1) {
"""),
    ("""	sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = ch;
	memcpy(n->bus, in, sizeof(in));
""", """	const bool audible = sum_inputs(g, n, t0, in, &ch);
	n->bus_ch = ch;
	if (!audible) {
		set_silent(n);
		return;
	}
	n->silent = false;
	memcpy(n->bus, in, sizeof(in));
"""),
    ("		zero_bus(n);\n		return;\n	}\n	n->processing = true;\n",
     "		zero_bus(n);\n		n->silent = true;\n		return;\n	}\n	n->processing = true;\n"),
])

# decodeAudioData: some encoders end Ogg Vorbis files with an empty packet. FFmpeg answers those with "Invalid
# argument", and the whole sound was thrown away. Damaged packets are left out, like in browsers.
p = SRC / "media-decoder.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "[switch2] empty packets" not in s:
    for old, new in [
        ("""		bool at_eof = ret == AVERROR_EOF;
		if (ret < 0 && !at_eof) {
			av_strerror(ret, errbuf, errbuf_size);
			goto done;
		}
		if (!at_eof && pkt->stream_index != stream) {
""", """		// [switch2] empty packets are skipped; a damaged end is left out
		bool at_eof = ret == AVERROR_EOF || (ret < 0 && nch > 0);
		if (ret < 0 && !at_eof) {
			av_strerror(ret, errbuf, errbuf_size);
			goto done;
		}
		if (!at_eof && (pkt->stream_index != stream || pkt->size <= 0)) {
"""),
        ("""		if (ret < 0 && ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
			av_strerror(ret, errbuf, errbuf_size);
			goto done;
		}
		while (true) {
			ret = avcodec_receive_frame(ctx, frame);
			if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF)
				break;
			if (ret < 0) {
				av_strerror(ret, errbuf, errbuf_size);
				goto done;
			}
""", """		if (ret < 0 && ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
			av_strerror(ret, errbuf, errbuf_size);
			if (++bad_packets > 200 && nch == 0)
				goto done;
			if (!at_eof)
				continue;
		}
		while (true) {
			ret = avcodec_receive_frame(ctx, frame);
			if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF)
				break;
			if (ret < 0) {
				av_strerror(ret, errbuf, errbuf_size);
				if (++bad_packets > 200 && nch == 0)
					goto done;
				break;
			}
"""),
        ("	int nch = 0;\n	bool ok = false;\n	// Planar accumulation buffers", "	int nch = 0;\n	int bad_packets = 0;\n	bool ok = false;\n	// Planar accumulation buffers"),
    ]:
        assert s.count(old) == 1, (s.count(old), old[:100])
        s = s.replace(old, new)
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] media-decoder.cc (empty packets)")

# [switch2-audio-prune] Auto-disconnect finished one-shot AudioBufferSourceNodes from their downstream
# outputs after rendering so long sessions with hundreds of SEs don't accumulate dead edges in destination/gain inputs.
p_ag = SRC / "audio-graph.cc"
s_ag = p_ag.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "[switch2-audio-prune]" not in s_ag:
    old_rq = """	// Sources not reachable from the destination still progress through their
	// schedule (so `ended` fires even for unconnected/indirect sources).
	for (nx_audio_node *n : g->nodes) {
		if (n->type == NX_AUDIO_NODE_BUFFER_SOURCE &&
		    n->processed_quantum != g->quantum_id)
			process_node(g, n, t0);
	}
	g->frames_rendered += Q;"""
    new_rq = """	// [switch2-audio-prune] Sources not reachable from the destination still progress
	// through their schedule; finished one-shot buffer sources are auto-disconnected.
	for (nx_audio_node *n : g->nodes) {
		if (n->type != NX_AUDIO_NODE_BUFFER_SOURCE)
			continue;
		if (n->playback_state == NX_AUDIO_SOURCE_FINISHED) {
			if (!n->outputs.empty()) {
				for (nx_audio_node *d : n->outputs) {
					d->inputs.erase(
					    std::remove(d->inputs.begin(), d->inputs.end(), n),
					    d->inputs.end());
				}
				n->outputs.clear();
			}
			continue;
		}
		if (n->processed_quantum != g->quantum_id)
			process_node(g, n, t0);
	}
	g->frames_rendered += Q;"""
    assert s_ag.count(old_rq) == 1, ("audio-graph.cc prune", s_ag.count(old_rq))
    s_ag = s_ag.replace(old_rq, new_rq)
    p_ag.write_text(s_ag, encoding="utf-8", newline="\n")
    print("[patched] audio-graph.cc (prune)")
else:
    print("[ok] audio-graph.cc (prune) already patched")

# [switch2-alpha] WebM movies with a see-through background (VP8 / VP9 with AlphaMode 1) carry the transparency as a
# second video in each packet's side data. FFmpeg's own decoders ignore it, so the background was black. It is decoded
# by a second decoder of the same kind; its brightness is the transparency of the frame with the same time.
p = SRC / "media-decoder.cc"
s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
if "[switch2-alpha]" not in s:
    for old, new in [
        ("#include <atomic>\n#include <chrono>\n",
         "#if defined(__aarch64__)\n#include <arm_neon.h>\n#endif\n#include <atomic>\n#include <chrono>\n#include <deque>\n"),
        ("	AVCodecContext *actx = nullptr;\n	int vstream = -1;\n",
         "	AVCodecContext *actx = nullptr;\n"
         "	// [switch2-alpha] transparency track (null: the video has none); decode thread only\n"
         "	AVCodecContext *alpha_ctx = nullptr;\n"
         "	std::deque<AVFrame *> alpha_frames;\n"
         "	int vstream = -1;\n"),
        ("// Blocks until a ring slot is free, then converts `frame` to BGRA into it.\n",
         """// [switch2-alpha] begin
void alpha_clear(nx_media *m) {
	for (AVFrame *f : m->alpha_frames)
		av_frame_free(&f);
	m->alpha_frames.clear();
}

// Decode the transparency picture of a video packet (8 bytes block id, then the coded picture).
void alpha_decode(nx_media *m, const AVPacket *pkt) {
	size_t size = 0;
	const uint8_t *side = av_packet_get_side_data(
	    pkt, AV_PKT_DATA_MATROSKA_BLOCKADDITIONAL, &size);
	if (!side || size <= 8 || side[7] != 1)
		return;
	AVPacket *ap = av_packet_alloc();
	if (!ap)
		return;
	if (av_new_packet(ap, (int)(size - 8)) == 0) {
		memcpy(ap->data, side + 8, size - 8);
		ap->pts = pkt->pts;
		ap->dts = pkt->dts;
		ap->flags = pkt->flags;
		if (avcodec_send_packet(m->alpha_ctx, ap) == 0) {
			AVFrame *f = av_frame_alloc();
			while (f && avcodec_receive_frame(m->alpha_ctx, f) == 0) {
				m->alpha_frames.push_back(f);
				f = av_frame_alloc();
			}
			av_frame_free(&f);
			// The picture decoder is a few frames behind at most.
			while (m->alpha_frames.size() > 16) {
				av_frame_free(&m->alpha_frames.front());
				m->alpha_frames.pop_front();
			}
		}
	}
	av_packet_free(&ap);
}

// Put `alpha` (one byte per pixel) into BGRA pixels; the colors are multiplied with it.
void alpha_apply(uint8_t *bgra, const uint8_t *alpha, int width) {
	int x = 0;
#if defined(__aarch64__)
	for (; x + 8 <= width; x += 8) {
		uint8x8_t a = vld1_u8(alpha + x);
		uint8x8x4_t px = vld4_u8(bgra + x * 4);
		for (int c = 0; c < 3; c++) {
			uint16x8_t v = vaddq_u16(vmull_u8(px.val[c], a), vdupq_n_u16(128));
			px.val[c] = vshrn_n_u16(vsraq_n_u16(v, v, 8), 8);
		}
		px.val[3] = a;
		vst4_u8(bgra + x * 4, px);
	}
#endif
	for (; x < width; x++) {
		uint8_t *q = bgra + x * 4;
		unsigned a = alpha[x];
		for (int c = 0; c < 3; c++) {
			unsigned v = q[c] * a + 128;
			q[c] = (uint8_t)((v + (v >> 8)) >> 8);
		}
		q[3] = (uint8_t)a;
	}
}

// The transparency that belongs to `frame`; older ones are dropped. Without one the frame stays opaque.
void alpha_merge(nx_media *m, const AVFrame *frame, uint8_t *bgra) {
	while (!m->alpha_frames.empty() && m->alpha_frames.front()->pts < frame->pts) {
		av_frame_free(&m->alpha_frames.front());
		m->alpha_frames.pop_front();
	}
	if (m->alpha_frames.empty())
		return;
	AVFrame *f = m->alpha_frames.front();
	if (f->pts != frame->pts || f->width != m->width || f->height != m->height)
		return;
	for (int y = 0; y < m->height; y++)
		alpha_apply(bgra + (size_t)y * m->width * 4,
		            f->data[0] + (ptrdiff_t)y * f->linesize[0], m->width);
}
// [switch2-alpha] end

// Blocks until a ring slot is free, then converts `frame` to BGRA into it.
"""),
        ("	          dst_stride);\n	slot->pts = pts;\n",
         "	          dst_stride);\n	if (m->alpha_ctx)\n		alpha_merge(m, frame, slot->bgra);\n	slot->pts = pts;\n"),
        ("	if (m->vctx)\n		avcodec_flush_buffers(m->vctx);\n",
         "	if (m->vctx)\n		avcodec_flush_buffers(m->vctx);\n	if (m->alpha_ctx) {\n"
         "		avcodec_flush_buffers(m->alpha_ctx);\n		alpha_clear(m);\n	}\n"),
        ("			ret = avcodec_send_packet(m->vctx, pkt);\n",
         "			if (m->alpha_ctx)\n				alpha_decode(m, pkt);\n			ret = avcodec_send_packet(m->vctx, pkt);\n"),
        ("		m->width = par->width;\n		m->height = par->height;\n",
         """		m->width = par->width;
		m->height = par->height;
		{
			// [switch2-alpha] not fatal: without it the background is black
			AVDictionaryEntry *am = av_dict_get(
			    m->fmt->streams[m->vstream]->metadata, "alpha_mode", NULL, 0);
			if (am && am->value && am->value[0] == '1' &&
			    (par->codec_id == AV_CODEC_ID_VP8 ||
			     par->codec_id == AV_CODEC_ID_VP9)) {
				m->alpha_ctx = avcodec_alloc_context3(vcodec);
				if (m->alpha_ctx) {
					m->alpha_ctx->width = par->width;
					m->alpha_ctx->height = par->height;
					m->alpha_ctx->thread_count = 1; // no delay: a picture per packet
					if (avcodec_open2(m->alpha_ctx, vcodec, NULL) < 0)
						avcodec_free_context(&m->alpha_ctx);
				}
			}
		}
"""),
        ("	if (m->actx)\n		avcodec_free_context(&m->actx);\n	if (m->fmt)\n",
         "	if (m->actx)\n		avcodec_free_context(&m->actx);\n	alpha_clear(m);\n	if (m->alpha_ctx)\n"
         "		avcodec_free_context(&m->alpha_ctx);\n	if (m->fmt)\n"),
        ("bool nx_media_has_video(nx_media_t *m) { return m->vstream >= 0; }\n",
         "bool nx_media_has_video(nx_media_t *m) { return m->vstream >= 0; }\n"
         "bool nx_media_has_alpha(nx_media_t *m) { return m->alpha_ctx != nullptr; }\n"),
    ]:
        assert s.count(old) == 1, (s.count(old), old[:100])
        s = s.replace(old, new)
    p.write_text(s, encoding="utf-8", newline="\n")
    print("[patched] media-decoder.cc (transparent movies)")
    for name, old, new in [
        ("media-decoder.h", "bool nx_media_has_video(nx_media_t *m);\n",
         "bool nx_media_has_video(nx_media_t *m);\nbool nx_media_has_alpha(nx_media_t *m); // [switch2-alpha]\n"),
        ("video.cc", "		// Opaque black until the first frame presents.\n		for (size_t i = 3; ",
         "		// Opaque black until the first frame presents; [switch2-alpha] nothing for a see-through movie.\n"
         "		for (size_t i = nx_media_has_alpha(media) ? SIZE_MAX - 3 : 3; "),
    ]:
        q = SRC / name
        t = q.read_bytes().decode("utf-8").replace("\r\n", "\n")
        assert t.count(old) == 1, (name, t.count(old))
        q.write_text(t.replace(old, new), encoding="utf-8", newline="\n")
        print(f"[patched] {name} (transparent movies)")

# [switch2-volume] One volume for all sound of the game, movies too (Quick Menu; __drNative.setMasterVolume)
patch("audio-sink.h", [(
    "void nx_audio_sink_detach(nx_audio_sink_t *sink);",
    """void nx_audio_sink_detach(nx_audio_sink_t *sink);

// [switch2-volume] 0..1, for every sink, also those attached later.
void nx_audio_sink_set_volume(float volume);""",
)], "[switch2-volume]")
patch("audio-sink-audren.cc", [
    ("	bool stop;\n} g;\n",
     """	bool stop;
} g;

// [switch2-volume]
float g_volume = 1.0f;

// Caller holds g.mutex.
void apply_volume(int voice_id) {
	audrvVoiceSetMixFactor(&g.drv, voice_id, g_volume, 0, 0);
	audrvVoiceSetMixFactor(&g.drv, voice_id, 0.0f, 0, 1);
	audrvVoiceSetMixFactor(&g.drv, voice_id, 0.0f, 1, 0);
	audrvVoiceSetMixFactor(&g.drv, voice_id, g_volume, 1, 1);
}
"""),
    ("""	audrvVoiceSetMixFactor(&g.drv, voice_id, 1.0f, 0, 0);
	audrvVoiceSetMixFactor(&g.drv, voice_id, 0.0f, 0, 1);
	audrvVoiceSetMixFactor(&g.drv, voice_id, 0.0f, 1, 0);
	audrvVoiceSetMixFactor(&g.drv, voice_id, 1.0f, 1, 1);
""", "	apply_volume(voice_id);\n"),
    ("} // namespace\n\nnx_audio_sink_t *nx_audio_sink_attach(",
     """} // namespace

void nx_audio_sink_set_volume(float volume) { // [switch2-volume]
	mutexLock(&g.mutex);
	g_volume = volume;
	for (nx_audio_sink *sink : g.sinks)
		apply_volume(sink->voice_id); // the render thread sends it with its next audrvUpdate
	mutexUnlock(&g.mutex);
}

nx_audio_sink_t *nx_audio_sink_attach("""),
], "[switch2-volume]")
