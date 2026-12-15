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


def patch(name, reps):
    p = SRC / name
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if MARK in s:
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
