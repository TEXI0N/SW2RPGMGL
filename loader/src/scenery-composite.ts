/**
 * LandlordExpertScenery.js builds a backdrop picture wider than the screen (up to 2560x1440) and works out every
 * pixel's colour with small helper functions that each create new arrays (mix, interpolate, extension). Without a
 * JIT that took 1.6 s on the Switch each time a room with such a backdrop was entered (Landlord Expert, map 5).
 * Its composite() is replaced here by one with the same arithmetic in the same order (identical pixels), but the
 * per-row and per-column parts are worked out once and nothing is allocated per pixel. Only applied when the
 * plugin's helper code is exactly the known version (hash of the text from `const mix` to `function prepare`).
 */
const START = '    const mix = (a, b, t)';
const PERIMETER = '    function perimeter(bitmap, clean = false) {';
const EXTENSION = '    function extension(raw, soft, fraction, distance) {';
const COMPOSITE = '    function composite(bitmap, edges, placement) {';
const END = '    function prepare(scene) {';
const KNOWN_HASH = 0xc3ddb16c;

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Fast perimeter(): reads only the four 1 px border strips (20 KB vs 6.3 MB full getImageData),
// computes the 97-wide box smooth with O(N) prefix sums instead of O(N*97), and caches per bitmap URL.
const FAST_PERIMETER = `    function perimeter(bitmap, clean = false) {
        const w = bitmap.width, h = bitmap.height;
        const url = bitmap._url || bitmap.url || "";
        const pCache = window.__drPerimeterCache || (window.__drPerimeterCache = new Map());
        const pKey = url ? url + "|" + w + "|" + h + "|" + (clean ? 1 : 0) : "";
        if (pKey && pCache.has(pKey)) return pCache.get(pKey);
        const ctx = bitmap.context;
        const topD = ctx.getImageData(0, 0, w, 1).data;
        const botD = h > 1 ? ctx.getImageData(0, h - 1, w, 1).data : topD;
        const leftD = ctx.getImageData(0, 0, 1, h).data;
        const rightD = w > 1 ? ctx.getImageData(w - 1, 0, 1, h).data : leftD;
        const top = new Array(w), bottom = new Array(w);
        for (let x = 0, o = 0; x < w; x++, o += 4) {
            top[x] = [topD[o], topD[o + 1], topD[o + 2]];
            bottom[x] = [botD[o], botD[o + 1], botD[o + 2]];
        }
        const left = new Array(h), right = new Array(h);
        for (let y = 0, o = 0; y < h; y++, o += 4) {
            left[y] = [leftD[o], leftD[o + 1], leftD[o + 2]];
            right[y] = [rightD[o], rightD[o + 1], rightD[o + 2]];
        }
        const result = {top, bottom, left, right};
        if (clean) for (const side of Object.keys(result)) result[side] = cleanBackdropEdge(result[side]);
        const smooth = edge => {
            const n = edge.length;
            const pr = new Float64Array(n + 1), pg = new Float64Array(n + 1), pb = new Float64Array(n + 1);
            for (let i = 0; i < n; i++) {
                const e = edge[i];
                pr[i + 1] = pr[i] + e[0];
                pg[i + 1] = pg[i] + e[1];
                pb[i + 1] = pb[i] + e[2];
            }
            const out = new Array(n);
            for (let i = 0; i < n; i++) {
                const low = i > 48 ? i - 48 : 0;
                const high = i + 48 < n ? i + 48 : n - 1;
                const inv = 1 / (high - low + 1);
                out[i] = [(pr[high + 1] - pr[low]) * inv, (pg[high + 1] - pg[low]) * inv, (pb[high + 1] - pb[low]) * inv];
            }
            return out;
        };
        result.soft = {
            top: smooth(result.top),
            bottom: smooth(result.bottom),
            left: smooth(result.left),
            right: smooth(result.right)
        };
        if (pKey) {
            if (pCache.size >= 16) pCache.delete(pCache.keys().next().value);
            pCache.set(pKey, result);
        }
        return result;
    }
`;

// Runs inside the plugin's closure: mix, clamp and interpolate are the plugin's own.
const FAST_COMPOSITE = `    function composite(bitmap, edges, placement) {
        const resolution = Math.min(1, 2560 / placement.width, 1440 / placement.height);
        const width = Math.ceil(placement.width * resolution);
        const height = Math.ceil(placement.height * resolution);
        const result = new Bitmap(width, height);
        result.smooth = false;
        const context = result.context;
        const pixels = context.createImageData(width, height);
        const data = pixels.data;
        // Same room image and placement as a recent visit: the same pixels again (last 3 kept, ~8 MB each).
        const cache = window.__drSceneryCache || (window.__drSceneryCache = []);
        const url = bitmap._url || bitmap.url || "";
        const cacheKey = url && [url, width, height, placement.left, placement.top, placement.x, placement.y,
            placement.k, bitmap.width, bitmap.height].join("|");
        const hit = cacheKey ? cache.find(e => e.key === cacheKey) : null;
        if (hit) data.set(hit.data);
        else {
        const words = new Uint32Array(data.buffer, data.byteOffset, width * height);
        const pack = new Uint8ClampedArray(4), packWord = new Uint32Array(pack.buffer);
        const columns = new Float64Array(width);
        for (let x = 0; x < width; x++) {
            columns[x] = (placement.left + (x + 0.5) / resolution - placement.x) / (bitmap.width * placement.k);
        }
        // extension() for rows above / below the artwork: exact, gentle and base depend on the column only.
        const along = (raw, soft) => {
            const b = new Float64Array(width * 3), d1 = new Float64Array(width * 3), d2 = new Float64Array(width * 3);
            for (let x = 0; x < width; x++) {
                const nx = columns[x];
                const exact = interpolate(raw, nx), gentle = interpolate(soft, nx);
                const base = mix(soft[0], soft[soft.length - 1], clamp(nx, 0, 1));
                for (let c = 0; c < 3; c++) {
                    b[x * 3 + c] = base[c]; d1[x * 3 + c] = gentle[c] - base[c]; d2[x * 3 + c] = exact[c] - gentle[c];
                }
            }
            return {b, d1, d2};
        };
        let topRows = null, bottomRows = null;
        // columns[x] is monotonically increasing: split each middle row into [0..xLeft), [xLeft..xMid), [xMid..xRight), [xRight..width)
        // so the ~80% interior uses two native C++ TypedArray.fill() calls instead of a million JS loop iterations.
        let xLeft = 0;
        while (xLeft < width && columns[xLeft] < 0) xLeft++;
        let xMid = xLeft;
        while (xMid < width && columns[xMid] < 0.5) xMid++;
        let xRight = xMid;
        while (xRight < width && columns[xRight] <= 1) xRight++;
        // extension() for columns left / right of the artwork: the fades depend on the column only.
        const far70 = new Float64Array(width), far5 = new Float64Array(width);
        for (let x = 0; x < xLeft; x++) {
            const distance = -columns[x] * bitmap.width;
            far70[x] = Math.exp(-distance / 70);
            far5[x] = Math.exp(-distance / 5);
        }
        for (let x = xRight; x < width; x++) {
            const distance = (columns[x] - 1) * bitmap.width;
            far70[x] = Math.exp(-distance / 70);
            far5[x] = Math.exp(-distance / 5);
        }
        const sideAt = (side, ny) => {
            const raw = edges[side], soft = edges.soft[side];
            return {exact: interpolate(raw, ny), gentle: interpolate(soft, ny),
                base: mix(soft[0], soft[soft.length - 1], clamp(ny, 0, 1))};
        };
        for (let y = 0; y < height; y++) {
            const gy = placement.top + (y + 0.5) / resolution;
            const ny = (gy - placement.y) / (bitmap.height * placement.k);
            const topDistance = Math.max(0, placement.y - gy) / placement.k;
            const bottomDistance = Math.max(0, gy - placement.y - bitmap.height * placement.k) / placement.k;
            let index = y * width * 4;
            if (ny < 0 || ny > 1) {
                const above = ny < 0;
                const rows = above ? (topRows || (topRows = along(edges.top, edges.soft.top)))
                    : (bottomRows || (bottomRows = along(edges.bottom, edges.soft.bottom)));
                const distance = above ? topDistance : bottomDistance;
                const f70 = Math.exp(-distance / 70), f5 = Math.exp(-distance / 5);
                const b = rows.b, d1 = rows.d1, d2 = rows.d2;
                for (let x = 0, o = 0; x < width; x++, index += 4, o += 3) {
                    data[index] = b[o] + d1[o] * f70 + d2[o] * f5;
                    data[index + 1] = b[o + 1] + d1[o + 1] * f70 + d2[o + 1] * f5;
                    data[index + 2] = b[o + 2] + d1[o + 2] * f70 + d2[o + 2] * f5;
                    data[index + 3] = 255;
                }
                continue;
            }
            const left = interpolate(edges.left, ny), right = interpolate(edges.right, ny);
            // The plain middle: one 32-bit store per pixel, bytes made by the same clamped conversion.
            pack[0] = left[0]; pack[1] = left[1]; pack[2] = left[2]; pack[3] = 255;
            const leftWord = packWord[0];
            pack[0] = right[0]; pack[1] = right[1]; pack[2] = right[2];
            const rightWord = packWord[0];
            const rowWord = index >> 2;
            if (xLeft > 0) {
                const s = sideAt("left", ny);
                const sb0 = s.base[0], sb1 = s.base[1], sb2 = s.base[2];
                const d10 = s.gentle[0] - sb0, d11 = s.gentle[1] - sb1, d12 = s.gentle[2] - sb2;
                const d20 = s.exact[0] - s.gentle[0], d21 = s.exact[1] - s.gentle[1], d22 = s.exact[2] - s.gentle[2];
                for (let x = 0, o = index; x < xLeft; x++, o += 4) {
                    const f70 = far70[x], f5 = far5[x];
                    data[o] = sb0 + d10 * f70 + d20 * f5;
                    data[o + 1] = sb1 + d11 * f70 + d21 * f5;
                    data[o + 2] = sb2 + d12 * f70 + d22 * f5;
                    data[o + 3] = 255;
                }
            }
            if (xMid > xLeft) words.fill(leftWord, rowWord + xLeft, rowWord + xMid);
            if (xRight > xMid) words.fill(rightWord, rowWord + xMid, rowWord + xRight);
            if (xRight < width) {
                const s = sideAt("right", ny);
                const sb0 = s.base[0], sb1 = s.base[1], sb2 = s.base[2];
                const d10 = s.gentle[0] - sb0, d11 = s.gentle[1] - sb1, d12 = s.gentle[2] - sb2;
                const d20 = s.exact[0] - s.gentle[0], d21 = s.exact[1] - s.gentle[1], d22 = s.exact[2] - s.gentle[2];
                for (let x = xRight, o = index + (xRight << 2); x < width; x++, o += 4) {
                    const f70 = far70[x], f5 = far5[x];
                    data[o] = sb0 + d10 * f70 + d20 * f5;
                    data[o + 1] = sb1 + d11 * f70 + d21 * f5;
                    data[o + 2] = sb2 + d12 * f70 + d22 * f5;
                    data[o + 3] = 255;
                }
            }
        }
        if (cacheKey) {
            cache.unshift({key: cacheKey, data: data.slice()});
            if (cache.length > 4) cache.length = 4;
        }
        }
        context.putImageData(pixels, 0, 0);
        context.imageSmoothingEnabled = false;
        context.drawImage(bitmap._canvas || bitmap._image,
            (placement.x - placement.left) * resolution, (placement.y - placement.top) * resolution,
            bitmap.width * placement.k * resolution, bitmap.height * placement.k * resolution);
        result._baseTexture.update();
        return result;
    }
`;

/** Returns the plugin source with the fast composite(), or the source unchanged. */
export function fastSceneryComposite(source: string, path: string, log?: (m: string) => void): string {
  if (!/landlordexpertscenery\.js$/i.test(path.replace(/\\/g, '/'))) return source;
  const crlf = source.includes('\r\n');
  const text = crlf ? source.replace(/\r\n/g, '\n') : source;
  const a = text.indexOf(START);
  const p = text.indexOf(PERIMETER);
  const e = text.indexOf(EXTENSION);
  const c = text.indexOf(COMPOSITE);
  const b = text.indexOf(END);
  if (a < 0 || p < a || e < p || c < e || b < c || fnv1a(text.slice(a, b)) !== KNOWN_HASH) return source;
  const out = text.slice(0, p) + FAST_PERIMETER + text.slice(e, c) + FAST_COMPOSITE + text.slice(b);
  log?.(`[script] ${path}: backdrop pixels computed without per-pixel arrays (same picture)`);
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}

const SURROUND_CLASS = 'class SceneSurround {';
const SURROUND_ID = 'canvas.id = "landlordSceneSurround";';
const SURROUND_UPDATE = 'update(now) {\n            if (this.disabled || document.hidden || !Graphics._canvas || !this.ensure()) return;';

/**
 * LandlordExpertViewport.js appends an extra decorative DOM <canvas id="landlordSceneSurround">
 * behind Graphics._canvas to fill browser letterbox bars, and runs a per-pixel JS paintPixels()
 * loop (with per-pixel Array.map allocations, ~2.4 s and ~10 MiB garbage per frame on Switch 2)
 * inside Graphics._onTick. On Switch 2 there is no DOM compositor outside the WebGL canvas, so
 * that extra canvas is never visible. Skip SceneSurround.update() while keeping all viewport
 * scaling, UI edge-anchoring, and backdrop fitting intact.
 */
export function skipOffscreenSurround(source: string, path: string, log?: (m: string) => void): string {
  if (!/landlordexpertviewport\.js$/i.test(path.replace(/\\/g, '/'))) return source;
  const crlf = source.includes('\r\n');
  const text = crlf ? source.replace(/\r\n/g, '\n') : source;
  const cls = text.indexOf(SURROUND_CLASS);
  if (cls < 0 || text.indexOf(SURROUND_ID, cls) < 0) return source;
  const upd = text.indexOf(SURROUND_UPDATE, cls);
  if (upd < 0) return source;
  const out =
    text.slice(0, upd) +
    'update(now) { return;\n            if (this.disabled || document.hidden || !Graphics._canvas || !this.ensure()) return;' +
    text.slice(upd + SURROUND_UPDATE.length);
  log?.(`[script] ${path}: offscreen letterbox surround skipped (not composited on Switch)`);
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}
