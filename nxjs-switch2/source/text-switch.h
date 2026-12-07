// Text drawing caches for canvas.cc. RPG Maker draws every text twice (outline, then body), and nx.js shaped it up
// to four times for that and stroked all outlines again. Included by canvas.cc only; everything runs on one thread.
#pragma once
#include <harfbuzz/hb.h>
#include <math.h>
#include <optional>
#include <stdint.h>
#include <string.h>
#include <string>
#include <string_view>
#include <switch.h>
#include <unordered_map>
#include <vector>

#include "include/core/SkCanvas.h"
#include "include/core/SkFont.h"
#include "include/core/SkPath.h"
#include "include/core/SkPathBuilder.h"
#include "include/core/SkPathUtils.h"
#include "include/core/SkSurface.h"
#include "include/core/SkTypeface.h"

namespace nx_text {

struct Stats {
	uint64_t fill_n, fill_t, stroke_n, stroke_t, shape_n, shape_t, shape_hit, outline_n, outline_t, outline_hit;
	uint64_t checked, check_max, off;
};
inline Stats stats = {};

struct Timer {
	uint64_t *n, *t, start;
	Timer(uint64_t *n_, uint64_t *t_) : n(n_), t(t_), start(armGetSystemTick()) {}
	~Timer() {
		(*n)++;
		*t += armGetSystemTick() - start;
	}
};

// ---- shaping ----

struct Run {
	std::vector<SkGlyphID> glyphs;
	std::vector<SkPoint> pos; // before alignment
	double x, y;              // sum of the advances
};

struct RunKey {
	hb_font_t *font;
	int x_scale, y_scale;
	std::string text;
	bool operator==(const RunKey &o) const {
		return font == o.font && x_scale == o.x_scale && y_scale == o.y_scale && text == o.text;
	}
};
struct RunKeyRef {
	hb_font_t *font;
	int x_scale, y_scale;
	std::string_view text;
};
struct RunHash {
	using is_transparent = void;
	size_t operator()(const RunKey &k) const {
		size_t h = std::hash<std::string_view>()(k.text);
		h = h * 31 + (size_t)k.x_scale;
		return h * 31 + ((size_t)k.font >> 4);
	}
	size_t operator()(const RunKeyRef &k) const {
		size_t h = std::hash<std::string_view>()(k.text);
		h = h * 31 + (size_t)k.x_scale;
		return h * 31 + ((size_t)k.font >> 4);
	}
};
struct RunEq {
	using is_transparent = void;
	bool operator()(const RunKey &a, const RunKey &b) const { return a == b; }
	bool operator()(const RunKey &a, const RunKeyRef &b) const {
		return a.font == b.font && a.x_scale == b.x_scale && a.y_scale == b.y_scale && a.text == b.text;
	}
	bool operator()(const RunKeyRef &a, const RunKey &b) const {
		return a.font == b.font && a.x_scale == b.x_scale && a.y_scale == b.y_scale && a.text == b.text;
	}
};
// Two generations: when `runs` is full it becomes `runs_old` and a new one starts; texts used again move back.
// (Clearing everything at once made every text on screen shaped again in the next frames.)
inline std::unordered_map<RunKey, Run, RunHash, RunEq> runs, runs_old;

// Makes room in a two-generation cache: a full current generation becomes the old one.
template <typename Map> inline void next_generation(Map &cur, Map &old, size_t limit) {
	if (cur.size() < limit) return;
	old.clear();
	old.swap(cur);
}

inline void shape_into(hb_font_t *font, const char *text, size_t text_len, Run &r) {
	static hb_buffer_t *buf = nullptr;
	if (!buf) {
		buf = hb_buffer_create();
	} else {
		hb_buffer_clear_contents(buf);
	}
	hb_buffer_set_direction(buf, HB_DIRECTION_LTR);
	hb_buffer_set_script(buf, HB_SCRIPT_COMMON);
	hb_buffer_set_language(buf, hb_language_get_default());
	hb_buffer_add_utf8(buf, text, (int)text_len, 0, (int)text_len);
	hb_shape(font, buf, NULL, 0);
	const unsigned int n = hb_buffer_get_length(buf);
	const hb_glyph_info_t *gi = hb_buffer_get_glyph_infos(buf, NULL);
	const hb_glyph_position_t *gp = hb_buffer_get_glyph_positions(buf, NULL);
	r.glyphs.resize(n);
	r.pos.resize(n);
	double x = 0, y = 0;
	for (unsigned int i = 0; i < n; ++i) {
		r.glyphs[i] = (SkGlyphID)gi[i].codepoint;
		r.pos[i] = SkPoint::Make((SkScalar)(x + gp[i].x_offset / 64.0), (SkScalar)(y + gp[i].y_offset / 64.0));
		x += gp[i].x_advance / 64.0;
		y += gp[i].y_advance / 64.0;
	}
	r.x = x;
	r.y = y;
}

// The text shaped with the font at its current scale. Valid until the next call.
inline const Run &shape(hb_font_t *font, const char *text) {
	static Run large;
	int x_scale = 0, y_scale = 0;
	hb_font_get_scale(font, &x_scale, &y_scale);
	std::string_view sv(text);
	const bool keep = sv.size() <= 200;
	if (keep) {
		RunKeyRef ref{font, x_scale, y_scale, sv};
		auto it = runs.find(ref);
		if (it != runs.end()) {
			stats.shape_hit++;
			return it->second;
		}
		auto old = runs_old.find(ref);
		if (old != runs_old.end()) {
			stats.shape_hit++;
			Run moved = std::move(old->second);
			RunKey key = std::move(const_cast<RunKey &>(old->first));
			runs_old.erase(old);
			next_generation(runs, runs_old, 3000);
			return runs.emplace(std::move(key), std::move(moved)).first->second;
		}
		next_generation(runs, runs_old, 3000);
		Timer timer(&stats.shape_n, &stats.shape_t);
		RunKey key{font, x_scale, y_scale, std::string(sv)};
		Run &r = runs[std::move(key)];
		shape_into(font, sv.data(), sv.size(), r);
		return r;
	}
	Timer timer(&stats.shape_n, &stats.shape_t);
	shape_into(font, sv.data(), sv.size(), large);
	return large;
}

// ---- outlines ----

struct OutlineKey {
	uint32_t typeface, size, width, miter;
	uint16_t glyph;
	uint8_t join, cap;
	bool operator==(const OutlineKey &o) const { return memcmp(this, &o, sizeof o) == 0; }
};
struct OutlineHash {
	size_t operator()(const OutlineKey &k) const {
		size_t h = k.glyph;
		h = h * 1000003u ^ k.size;
		h = h * 1000003u ^ k.width;
		return h * 1000003u ^ k.typeface * 31u ^ k.join;
	}
};
inline std::unordered_map<OutlineKey, SkPath, OutlineHash> outlines, outlines_old; // two generations, as runs

inline void font_gone(hb_font_t *hb = nullptr, uint32_t typeface_id = 0) {
	if (!hb && typeface_id == 0) {
		runs.clear();
		runs_old.clear();
		outlines.clear();
		outlines_old.clear();
		return;
	}
	if (hb) {
		std::erase_if(runs, [hb](const auto &kv) { return kv.first.font == hb; });
		std::erase_if(runs_old, [hb](const auto &kv) { return kv.first.font == hb; });
	}
	if (typeface_id != 0) {
		std::erase_if(outlines, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
		std::erase_if(outlines_old, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
	}
}


inline uint32_t bits(float v) {
	uint32_t u;
	memcpy(&u, &v, 4);
	return u;
}

inline SkPath glyph_path(const SkFont &font, const std::vector<SkGlyphID> &glyphs, const std::vector<SkPoint> &pos) {
	SkPathBuilder acc;
	for (size_t i = 0; i < glyphs.size(); i++) {
		std::optional<SkPath> gp = font.getPath(glyphs[i]);
		if (gp)
			acc.addPath(*gp, SkMatrix::Translate(pos[i].x(), pos[i].y()), SkPath::kAppend_AddPathMode);
	}
	return acc.snapshot();
}

// What Skia turns the stroked glyphs into before it fills them, put together from single glyphs.
inline SkPath outline_path(const SkFont &font, const std::vector<SkGlyphID> &glyphs, const std::vector<SkPoint> &pos,
                           const SkPaint &paint) {
	OutlineKey key;
	memset(&key, 0, sizeof key);
	key.typeface = font.getTypeface()->uniqueID();
	key.size = bits(font.getSize());
	key.width = bits(paint.getStrokeWidth());
	key.miter = bits(paint.getStrokeMiter());
	key.join = (uint8_t)paint.getStrokeJoin();
	key.cap = (uint8_t)paint.getStrokeCap();
	SkPathBuilder acc;
	for (size_t i = 0; i < glyphs.size(); i++) {
		key.glyph = glyphs[i];
		auto it = outlines.find(key);
		if (it == outlines.end()) {
			auto old = outlines_old.find(key);
			if (old != outlines_old.end()) {
				stats.outline_hit++;
				SkPath moved = std::move(old->second);
				outlines_old.erase(old);
				next_generation(outlines, outlines_old, 3000);
				it = outlines.emplace(key, std::move(moved)).first;
				if (!it->second.isEmpty())
					acc.addPath(it->second, SkMatrix::Translate(pos[i].x(), pos[i].y()), SkPath::kAppend_AddPathMode);
				continue;
			}
			Timer timer(&stats.outline_n, &stats.outline_t);
			next_generation(outlines, outlines_old, 3000);
			SkPath stroked;
			std::optional<SkPath> gp = font.getPath(glyphs[i]);
			if (gp && !gp->isEmpty()) {
				SkPathBuilder b;
				skpathutils::FillPathWithPaint(*gp, paint, &b);
				stroked = b.snapshot();
			}
			it = outlines.emplace(key, stroked).first;
		} else {
			stats.outline_hit++;
		}
		if (!it->second.isEmpty())
			acc.addPath(it->second, SkMatrix::Translate(pos[i].x(), pos[i].y()), SkPath::kAppend_AddPathMode);
	}
	return acc.snapshot();
}

// Both ways into small surfaces: the largest difference of any pixel.
inline uint64_t compare(const SkPath &stroke_me, const SkPath &fill_me, const SkPaint &stroke, const SkMatrix &ctm) {
	const SkRect b = ctm.mapRect(fill_me.getBounds());
	const int x0 = (int)floorf(b.left()) - 3, y0 = (int)floorf(b.top()) - 3;
	const int w = (int)ceilf(b.right()) + 3 - x0, h = (int)ceilf(b.bottom()) + 3 - y0;
	if (w < 1 || h < 1 || w > 1500 || h > 300)
		return 0;
	const SkImageInfo info = SkImageInfo::Make(w, h, kBGRA_8888_SkColorType, kPremul_SkAlphaType);
	sk_sp<SkSurface> s[2] = {SkSurfaces::Raster(info), SkSurfaces::Raster(info)};
	if (!s[0] || !s[1])
		return 0;
	SkPaint p[2] = {stroke, stroke};
	for (int i = 0; i < 2; i++) {
		p[i].setImageFilter(nullptr);
		p[i].setShader(nullptr);
		p[i].setBlendMode(SkBlendMode::kSrcOver);
		p[i].setColor(SK_ColorBLACK);
		s[i]->getCanvas()->clear(SK_ColorTRANSPARENT);
		s[i]->getCanvas()->translate((SkScalar)-x0, (SkScalar)-y0);
		s[i]->getCanvas()->concat(ctm);
	}
	p[1].setStyle(SkPaint::kFill_Style);
	s[0]->getCanvas()->drawPath(stroke_me, p[0]);
	s[1]->getCanvas()->drawPath(fill_me, p[1]);
	SkPixmap a, c;
	if (!s[0]->peekPixels(&a) || !s[1]->peekPixels(&c))
		return 0;
	uint64_t worst = 0;
	for (int y = 0; y < h; y++) {
		const uint32_t *pa = a.addr32(0, y), *pc = c.addr32(0, y);
		for (int x = 0; x < w; x++) {
			const int d = abs((int)(pa[x] >> 24) - (int)(pc[x] >> 24));
			if ((uint64_t)d > worst)
				worst = (uint64_t)d;
		}
	}
	return worst;
}

// Glyph outlines in the stroke style of `paint`. Software canvases without scaling use the cached outlines; the first
// ones are drawn both ways and compared, and the cache is not used any more if they differ visibly.
inline void draw_outlines(SkCanvas *cr, const SkFont &font, const std::vector<SkGlyphID> &glyphs,
                          const std::vector<SkPoint> &pos, const SkPaint &paint) {
	const SkMatrix ctm = cr->getTotalMatrix();
	const bool cached = !stats.off && font.getTypeface() && !cr->recordingContext() && !paint.getPathEffect() &&
	                    paint.getStrokeWidth() > 1.5f && ctm.isTranslate() && glyphs.size() <= 200;
	if (!cached) {
		cr->drawPath(glyph_path(font, glyphs, pos), paint);
		return;
	}
	const SkPath path = outline_path(font, glyphs, pos, paint);
	if (stats.checked < 6) {
		const SkPath plain = glyph_path(font, glyphs, pos);
		const uint64_t d = compare(plain, path, paint, ctm);
		stats.checked++;
		if (d > stats.check_max)
			stats.check_max = d;
		if (d > 4) {
			stats.off = 1;
			outlines.clear();
			outlines_old.clear();
			cr->drawPath(plain, paint);
			return;
		}
	}
	SkPaint fill(paint);
	fill.setStyle(SkPaint::kFill_Style);
	cr->drawPath(path, fill);
}

} // namespace nx_text
