/**
 * LandlordExpertScenery.js builds a backdrop picture wider than the screen (up to 2560x1440) and works out every
 * pixel's colour with small helper functions that each create new arrays (mix, interpolate, extension). Without a
 * JIT that took 1.6 s on the Switch each time a room with such a backdrop was entered (Landlord Expert, map 5).
 * Its composite() is replaced here by one with the same arithmetic in the same order (identical pixels), but the
 * per-row and per-column parts are worked out once and nothing is allocated per pixel. Only applied when the
 * plugin's helper code is exactly the known version (hash of the text from `const mix` to `function prepare`).
 */
const START = '    const mix = (a, b, t)';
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
        // extension() for columns left / right of the artwork: the fades depend on the column only.
        const far70 = new Float64Array(width), far5 = new Float64Array(width);
        for (let x = 0; x < width; x++) {
            if (columns[x] < 0 || columns[x] > 1) {
                const distance = Math.abs(columns[x] < 0 ? columns[x] : columns[x] - 1) * bitmap.width;
                far70[x] = Math.exp(-distance / 70);
                far5[x] = Math.exp(-distance / 5);
            }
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
            let sl = null, sr = null;
            let word = index >> 2;
            for (let x = 0; x < width; x++, index += 4, word++) {
                const nx = columns[x];
                if (nx < 0 || nx > 1) {
                    const s = nx < 0 ? (sl || (sl = sideAt("left", ny))) : (sr || (sr = sideAt("right", ny)));
                    const f70 = far70[x], f5 = far5[x];
                    for (let c = 0; c < 3; c++) {
                        data[index + c] = s.base[c] + (s.gentle[c] - s.base[c]) * f70 + (s.exact[c] - s.gentle[c]) * f5;
                    }
                    data[index + 3] = 255;
                } else {
                    words[word] = nx < 0.5 ? leftWord : rightWord;
                }
            }
        }
        if (cacheKey) {
            cache.unshift({key: cacheKey, data: data.slice()});
            if (cache.length > 3) cache.length = 3;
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
  const c = text.indexOf(COMPOSITE);
  const b = text.indexOf(END);
  if (a < 0 || c < a || b < c || fnv1a(text.slice(a, b)) !== KNOWN_HASH) return source;
  const out = text.slice(0, c) + FAST_COMPOSITE + text.slice(b);
  log?.(`[script] ${path}: backdrop pixels computed without per-pixel arrays (same picture)`);
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}
