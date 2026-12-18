// Text drawing caches for canvas.cc. RPG Maker draws every text twice (outline, then body), and nx.js shaped it up
// to four times for that and stroked all outlines again. Included by canvas.cc only; everything runs on one thread.
#pragma once
#include <algorithm>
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
#include "include/core/SkImage.h"
#include "include/core/SkImageInfo.h"
#include "include/core/SkPath.h"
#include "include/core/SkPathBuilder.h"
#include "include/core/SkPathUtils.h"
#include "include/core/SkSurface.h"
#include "include/core/SkTypeface.h"

namespace nx_text {

struct Stats {
	uint64_t fill_n, fill_t, stroke_n, stroke_t, shape_n, shape_t, shape_hit, outline_n, outline_t, outline_hit;
	uint64_t checked, check_max, off;
	uint64_t mask_hit, mask_made; // outlined texts drawn from a ready mask / masks made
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
	uint32_t typeface, size, width, miter, res; // res: the canvas scale the outline is made for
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

struct MaskEntry {
	uint32_t typeface, size, width, miter, fx, fy, sx, sy;
	uint8_t join, cap;
	std::vector<SkGlyphID> glyphs;
	std::vector<SkPoint> pos;
	sk_sp<SkImage> mask; // null: seen once
	int dx, dy;          // mask origin relative to the whole-pixel part of the translation
	size_t bytes;        // of the mask
};
// Two generations, as runs; at most 400 texts or 12 MB of masks in each.
inline std::unordered_map<uint64_t, MaskEntry> masks, masks_old;
inline size_t mask_bytes = 0, mask_bytes_old = 0;
constexpr size_t kMaskGenBytes = 12u << 20;

// Outlines of single glyphs on scaled canvases (2x text), at quarter-pixel positions: numbers that change every
// frame are made of the same few glyphs. Drawn glyph by glyph, as browsers draw stroked text.
struct GlyphMaskKey {
	uint32_t typeface, size, width, miter, sx, sy;
	uint16_t glyph;
	uint8_t join, cap, qx, qy;
	bool operator==(const GlyphMaskKey &o) const { return memcmp(this, &o, sizeof o) == 0; }
};
struct GlyphMaskHash {
	size_t operator()(const GlyphMaskKey &k) const {
		uint64_t h = 1469598103934665603ull;
		const uint8_t *p = (const uint8_t *)&k;
		for (size_t i = 0; i < sizeof k; i++) h = (h ^ p[i]) * 1099511628211ull;
		return (size_t)h;
	}
};
struct GlyphMask {
	sk_sp<SkImage> img; // null: an empty glyph (space)
	int x0, y0;         // mask origin relative to the glyph's whole-pixel device position
	size_t bytes;
};
inline std::unordered_map<GlyphMaskKey, GlyphMask, GlyphMaskHash> gmasks, gmasks_old;
inline size_t gmask_bytes = 0;

inline void masks_clear() {
	masks.clear();
	masks_old.clear();
	mask_bytes = mask_bytes_old = 0;
	gmasks.clear();
	gmasks_old.clear();
	gmask_bytes = 0;
}

// Room for one more entry in the current generation (pointers into `masks` are invalid afterwards).
inline void masks_room() {
	if (masks.size() < 400 && mask_bytes < kMaskGenBytes) return;
	masks_old.clear();
	masks_old.swap(masks);
	mask_bytes_old = mask_bytes;
	mask_bytes = 0;
}

inline void font_gone(hb_font_t *hb = nullptr, uint32_t typeface_id = 0) {
	if (!hb && typeface_id == 0) {
		runs.clear();
		runs_old.clear();
		outlines.clear();
		outlines_old.clear();
		masks_clear();
		return;
	}
	if (hb) {
		std::erase_if(runs, [hb](const auto &kv) { return kv.first.font == hb; });
		std::erase_if(runs_old, [hb](const auto &kv) { return kv.first.font == hb; });
	}
	if (typeface_id != 0) {
		std::erase_if(outlines, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
		std::erase_if(outlines_old, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
		std::erase_if(masks, [typeface_id](const auto &kv) { return kv.second.typeface == typeface_id; });
		std::erase_if(masks_old, [typeface_id](const auto &kv) { return kv.second.typeface == typeface_id; });
		std::erase_if(gmasks, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
		std::erase_if(gmasks_old, [typeface_id](const auto &kv) { return kv.first.typeface == typeface_id; });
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

// What Skia turns the stroked glyphs into before it fills them, put together from single glyphs. `res` is the canvas
// scale: Skia strokes text drawn at 2x (sharp window text) with twice the precision, so the outlines are made for it.
inline SkPath outline_path(const SkFont &font, const std::vector<SkGlyphID> &glyphs, const std::vector<SkPoint> &pos,
                           const SkPaint &paint, float res) {
	OutlineKey key;
	memset(&key, 0, sizeof key);
	key.typeface = font.getTypeface()->uniqueID();
	key.size = bits(font.getSize());
	key.width = bits(paint.getStrokeWidth());
	key.miter = bits(paint.getStrokeMiter());
	key.join = (uint8_t)paint.getStrokeJoin();
	key.cap = (uint8_t)paint.getStrokeCap();
	key.res = bits(res);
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
				if (res == 1.0f)
					skpathutils::FillPathWithPaint(*gp, paint, &b);
				else
					skpathutils::FillPathWithPaint(*gp, paint, &b, nullptr, SkMatrix::Scale(res, res));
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

// ---- outlined texts as ready masks ----
// Filling the stroked outline path is the slow part of an outlined text on the Switch (~0.4 ms each), and games redraw
// the same texts every frame (HUDs). A text drawn a second time at the same sub-pixel position gets its filled
// outline rasterized once into an A8 mask, made by the same rasterizer at the same position, so the pixels are the
// same; later draws copy the mask in the paint's colour.
inline bool mask_matches(const MaskEntry &e, const MaskEntry &k) {
	return e.typeface == k.typeface && e.size == k.size && e.width == k.width && e.miter == k.miter && e.fx == k.fx &&
	       e.fy == k.fy && e.sx == k.sx && e.sy == k.sy && e.join == k.join && e.cap == k.cap && e.glyphs == k.glyphs &&
	       e.pos.size() == k.pos.size() && (k.pos.empty() || memcmp(e.pos.data(), k.pos.data(), k.pos.size() * sizeof(SkPoint)) == 0);
}

inline uint64_t mask_hash(const MaskEntry &k) {
	uint64_t h = 1469598103934665603ull;
	auto mix = [&h](uint64_t v) { h = (h ^ v) * 1099511628211ull; };
	mix(k.typeface); mix(k.size); mix(k.width); mix(k.miter); mix(k.fx); mix(k.fy); mix(k.sx); mix(k.sy); mix(k.join); mix(k.cap);
	for (SkGlyphID g : k.glyphs) mix(g);
	for (const SkPoint &p : k.pos) { mix(bits(p.x())); mix(bits(p.y())); }
	return h;
}

// Draws the outline from a mask when there is one; returns false when the caller draws it (and makes the mask).
inline MaskEntry *mask_find(const MaskEntry &key, uint64_t h) {
	auto it = masks.find(h);
	if (it != masks.end()) return mask_matches(it->second, key) ? &it->second : nullptr;
	auto old = masks_old.find(h);
	if (old == masks_old.end() || !mask_matches(old->second, key)) return nullptr;
	MaskEntry moved = std::move(old->second);
	masks_old.erase(old);
	mask_bytes_old -= std::min(mask_bytes_old, moved.bytes);
	masks_room();
	mask_bytes += moved.bytes;
	return &masks.emplace(h, std::move(moved)).first->second;
}

inline void mask_draw(SkCanvas *cr, const MaskEntry &e, const SkMatrix &ctm, const SkPaint &paint) {
	SkPaint p(paint);
	p.setStyle(SkPaint::kFill_Style);
	cr->save();
	cr->resetMatrix();
	cr->drawImage(e.mask, (SkScalar)((int)floorf(ctm.getTranslateX()) + e.dx),
	              (SkScalar)((int)floorf(ctm.getTranslateY()) + e.dy), SkSamplingOptions(), &p);
	cr->restore();
}

// `stroke`: null when `path` is the filled outline; else `path` is the plain glyphs and Skia strokes them itself.
inline bool mask_make(MaskEntry &e, const SkPath &path, const SkMatrix &ctm, bool aa, const SkPaint *stroke = nullptr) {
	SkRect storage;
	const SkRect &src = stroke ? stroke->computeFastStrokeBounds(path.getBounds(), &storage) : path.getBounds();
	const SkRect b = ctm.mapRect(src);
	if (b.isEmpty()) return false;
	const int x0 = (int)floorf(b.left()) - 1, y0 = (int)floorf(b.top()) - 1;
	const int w = (int)ceilf(b.right()) + 1 - x0, h = (int)ceilf(b.bottom()) + 1 - y0;
	if (w < 1 || h < 1 || w > 2048 || h > 512 || mask_bytes + (size_t)w * h > kMaskGenBytes) return false;
	sk_sp<SkSurface> s = SkSurfaces::Raster(SkImageInfo::MakeA8(w, h));
	if (!s) return false;
	SkCanvas *c = s->getCanvas();
	c->clear(SK_ColorTRANSPARENT);
	c->translate((SkScalar)-x0, (SkScalar)-y0);
	c->concat(ctm);
	SkPaint p;
	if (stroke) {
		p = *stroke;
		p.setShader(nullptr);
		p.setBlendMode(SkBlendMode::kSrcOver);
		p.setAlphaf(1.0f);
	} else {
		p.setAntiAlias(aa);
		p.setStyle(SkPaint::kFill_Style);
	}
	p.setColor(SK_ColorBLACK);
	c->drawPath(path, p);
	e.mask = s->makeImageSnapshot();
	if (!e.mask) return false;
	e.dx = x0 - (int)floorf(ctm.getTranslateX());
	e.dy = y0 - (int)floorf(ctm.getTranslateY());
	e.bytes = (size_t)w * h;
	mask_bytes += e.bytes;
	stats.mask_made++;
	return true;
}

// The outline of one glyph at quarter-pixel position (qx, qy), stroked by Skia into an A8 mask. Null when it
// cannot be made (then the caller draws the text the usual way).
inline const GlyphMask *glyph_mask(const SkFont &font, SkGlyphID g, const SkMatrix &ctm, const SkPaint &paint,
                                   const GlyphMaskKey &k) {
	auto it = gmasks.find(k);
	if (it != gmasks.end()) {
		stats.mask_hit++;
		return &it->second;
	}
	auto old = gmasks_old.find(k);
	if (old != gmasks_old.end()) {
		stats.mask_hit++;
		GlyphMask moved = std::move(old->second);
		gmasks_old.erase(old);
		gmask_bytes += moved.bytes;
		return &gmasks.emplace(k, std::move(moved)).first->second;
	}
	if (gmasks.size() >= 3000 || gmask_bytes >= kMaskGenBytes) {
		gmasks_old.clear();
		gmasks_old.swap(gmasks);
		gmask_bytes = 0;
	}
	GlyphMask m {};
	std::optional<SkPath> gp = font.getPath(g);
	if (gp && !gp->isEmpty()) {
		SkMatrix place = SkMatrix::Translate(k.qx * 0.25f, k.qy * 0.25f);
		place.preScale(ctm.getScaleX(), ctm.getScaleY());
		SkRect storage;
		const SkRect b = place.mapRect(paint.computeFastStrokeBounds(gp->getBounds(), &storage));
		const int x0 = (int)floorf(b.left()) - 1, y0 = (int)floorf(b.top()) - 1;
		const int w = (int)ceilf(b.right()) + 1 - x0, h = (int)ceilf(b.bottom()) + 1 - y0;
		if (w < 1 || h < 1 || w > 512 || h > 512)
			return nullptr;
		sk_sp<SkSurface> s = SkSurfaces::Raster(SkImageInfo::MakeA8(w, h));
		if (!s)
			return nullptr;
		SkCanvas *c = s->getCanvas();
		c->clear(SK_ColorTRANSPARENT);
		c->translate((SkScalar)-x0, (SkScalar)-y0);
		c->concat(place);
		SkPaint p(paint);
		p.setShader(nullptr);
		p.setBlendMode(SkBlendMode::kSrcOver);
		p.setColor(SK_ColorBLACK);
		c->drawPath(*gp, p);
		m.img = s->makeImageSnapshot();
		if (!m.img)
			return nullptr;
		m.x0 = x0;
		m.y0 = y0;
		m.bytes = (size_t)w * h;
		gmask_bytes += m.bytes;
	}
	stats.mask_made++;
	return &gmasks.emplace(k, std::move(m)).first->second;
}

// Glyph outlines in the stroke style of `paint`. Scaled software canvases (2x text) use masks Skia strokes itself.
// Software canvases without scaling use the cached outlines; the first
// ones are drawn both ways and compared, and the cache is not used any more if they differ visibly.
inline void draw_outlines(SkCanvas *cr, const SkFont &font, const std::vector<SkGlyphID> &glyphs,
                          const std::vector<SkPoint> &pos, const SkPaint &paint) {
	const SkMatrix ctm = cr->getTotalMatrix();
	const bool usable = font.getTypeface() && !cr->recordingContext() && !paint.getPathEffect() &&
	                    paint.getStrokeWidth() > 1.5f && glyphs.size() <= 200;
	// scaled (sharp window text at 2x): no cached outlines, but one mask per glyph that Skia strokes itself
	const bool scaled = usable && !ctm.isTranslate() && ctm.isScaleTranslate() && ctm.getScaleX() > 0 && ctm.getScaleY() > 0;
	const bool cached = usable && !stats.off && ctm.isTranslate();
	if (!cached && !scaled) {
		cr->drawPath(glyph_path(font, glyphs, pos), paint);
		return;
	}
	// a text drawn before at the same sub-pixel position: from its mask
	const bool maskable = !paint.getShader() && !paint.getMaskFilter() && !paint.getImageFilter() &&
	                      (scaled || stats.checked >= 6);
	MaskEntry key {};
	uint64_t h = 0;
	MaskEntry *entry = nullptr;
	if (maskable && !scaled) {
		const float tx = ctm.getTranslateX(), ty = ctm.getTranslateY();
		key.typeface = font.getTypeface()->uniqueID();
		key.size = bits(font.getSize());
		key.width = bits(paint.getStrokeWidth());
		key.miter = bits(paint.getStrokeMiter());
		key.join = (uint8_t)paint.getStrokeJoin();
		key.cap = (uint8_t)paint.getStrokeCap();
		key.fx = bits(tx - floorf(tx));
		key.fy = bits(ty - floorf(ty));
		key.sx = bits(ctm.getScaleX());
		key.sy = bits(ctm.getScaleY());
		key.glyphs = glyphs;
		key.pos = pos;
		h = mask_hash(key);
		entry = mask_find(key, h);
		if (entry && entry->mask) {
			stats.mask_hit++;
			mask_draw(cr, *entry, ctm, paint);
			return;
		}
	}
	if (scaled) {
		if (maskable) {
			GlyphMaskKey gk;
			memset(&gk, 0, sizeof gk);
			gk.typeface = font.getTypeface()->uniqueID();
			gk.size = bits(font.getSize());
			gk.width = bits(paint.getStrokeWidth());
			gk.miter = bits(paint.getStrokeMiter());
			gk.join = (uint8_t)paint.getStrokeJoin();
			gk.cap = (uint8_t)paint.getStrokeCap();
			gk.sx = bits(ctm.getScaleX());
			gk.sy = bits(ctm.getScaleY());
			struct Piece { sk_sp<SkImage> img; int x, y; }; // own references: the cache may move on meanwhile
			std::vector<Piece> pieces;
			pieces.reserve(glyphs.size());
			bool ok = true;
			for (size_t i = 0; i < glyphs.size() && ok; i++) {
				const SkPoint d = ctm.mapPoint(pos[i]);
				int ix = (int)floorf(d.x()), iy = (int)floorf(d.y());
				int qx = (int)((d.x() - ix) * 4.0f + 0.5f), qy = (int)((d.y() - iy) * 4.0f + 0.5f);
				if (qx >= 4) { ix++; qx = 0; }
				if (qy >= 4) { iy++; qy = 0; }
				gk.glyph = glyphs[i];
				gk.qx = (uint8_t)qx;
				gk.qy = (uint8_t)qy;
				const GlyphMask *m = glyph_mask(font, glyphs[i], ctm, paint, gk);
				if (!m) ok = false;
				else if (m->img) pieces.push_back({m->img, ix + m->x0, iy + m->y0});
			}
			if (ok) {
				SkPaint p(paint);
				p.setStyle(SkPaint::kFill_Style);
				cr->save();
				cr->resetMatrix();
				for (const Piece &pc : pieces)
					cr->drawImage(pc.img, (SkScalar)pc.x, (SkScalar)pc.y, SkSamplingOptions(), &p);
				cr->restore();
				return;
			}
		}
		cr->drawPath(glyph_path(font, glyphs, pos), paint);
		return;
	}
	const SkPath path = outline_path(font, glyphs, pos, paint, 1.0f);
	if (maskable) {
		if (entry) { // second time: make the mask, draw from it
			if (mask_make(*entry, path, ctm, paint.isAntiAlias())) {
				mask_draw(cr, *entry, ctm, paint);
				return;
			}
		} else { // first time: remembered
			masks_room();
			key.bytes = 0;
			masks.emplace(h, std::move(key));
		}
	}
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
			masks_clear();
			cr->drawPath(plain, paint);
			return;
		}
	}
	SkPaint fill(paint);
	fill.setStyle(SkPaint::kFill_Style);
	cr->drawPath(path, fill);
}

} // namespace nx_text
