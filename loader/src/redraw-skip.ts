/**
 * No GPU upload for a canvas that is redrawn the same (MZ).
 *
 * Some games redraw a large bitmap in every frame (a full-screen HUD, 1152x648 in one game; a lighting or picture
 * layer in others), although it looks the same in most frames. Each redraw marks its texture as changed, and
 * uploading megabytes to the GPU took several ms per frame on the Switch. Here a large canvas texture that is updated
 * in frame after frame is followed: its upload waits until the frame is rendered; then the runtime hashes the canvas
 * pixels (__drNative.canvasHash, well under a millisecond for 3 MB) and the upload is skipped when they are the ones
 * uploaded last time. A texture whose pixels change every time is let go after a while, so it does not pay for the
 * hash.
 */

type LogFn = (msg: string) => void;

/** Textures smaller than this are cheap to upload: not followed. */
export const MIN_AREA = 256 * 256;
/** Updates in frames close to each other before a texture is followed. */
export const UPDATE_STREAK = 3;
/** Uploads in a row without a skip before a texture is let go. */
export const GIVE_UP = 16;

interface Rec {
  bt: any;
  last: number | null; // hash of the pixels last uploaded
  pending: boolean;
  misses: number;
  skips: number;
  nulls: number; // hashes the runtime could not make
}

const recs = new WeakMap<object, Rec>(); // by base texture
const pending = new Set<Rec>();
let hashOf: ((canvas: any) => number | null) | null = null;
let rawUpdate: ((this: any) => any) | null = null;
let logFn: LogFn | undefined;
let logged = 0;
let skippedTotal = 0;

/** The canvas behind a base texture (the loader's HTML-canvas stand-in or a native one); null for images. */
function canvasOf(bt: any): any {
  const src = bt?.resource?.source;
  return src && (typeof src.getContext === 'function' || typeof src.surface === 'function') ? src : null;
}

function sizeText(c: any): string {
  return `${c?.width ?? '?'}x${c?.height ?? '?'}`;
}

function letGo(rec: Rec): void {
  pending.delete(rec);
  rec.pending = false;
  try { delete rec.bt.update; } catch { /* ignore */ }
  rec.bt.__drNoFollow = true;
  recs.delete(rec.bt);
}

function flush(rec: Rec): void {
  rec.pending = false;
  const bt = rec.bt;
  if (bt.destroyed || !bt.resource) {
    recs.delete(bt);
    return;
  }
  const c = canvasOf(bt);
  let h: number | null = null;
  // the loader's canvas stand-in: the native canvas is its surface()
  try { h = c ? hashOf!(typeof c.surface === 'function' ? c.surface() : c) : null; } catch { h = null; }
  if (h === null) rec.nulls++;
  if (h !== null && h === rec.last) {
    rec.skips++;
    skippedTotal++;
    rec.misses = 0;
    if (rec.skips === 1 && logged < 6) {
      logged++;
      logFn?.(`[mz-compat] same redraw: ${sizeText(c)} bitmap drawn again without changes, its GPU upload is skipped`);
    }
    return;
  }
  rawUpdate!.call(bt);
  rec.last = h;
  if (++rec.misses >= GIVE_UP) {
    if (logged < 6) {
      logged++;
      logFn?.(`[mz-compat] same redraw: ${sizeText(c)} bitmap changes every time, not checked any more` +
        (rec.nulls ? ` (${rec.nulls} canvas hashes failed)` : ''));
    }
    letGo(rec);
  }
}

export function flushRedraws(): void {
  if (!pending.size) return;
  for (const rec of pending) flush(rec);
  pending.clear();
}

function follow(bt: any): Rec {
  const rec: Rec = { bt, last: null, pending: false, misses: 0, skips: 0, nulls: 0 };
  bt.update = function (this: any) {
    if (!rec.pending) {
      rec.pending = true;
      pending.add(rec);
    }
    return this;
  };
  recs.set(bt, rec);
  return rec;
}

export function installRedrawSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const BTP = runtime.PIXI?.BaseTexture?.prototype;
  const RP = runtime.PIXI?.Renderer?.prototype;
  const native = (globalThis as any).__drNative;
  if (!BTP || BTP.__drRedrawSkip || typeof BTP.update !== 'function' || typeof RP?.render !== 'function' ||
    typeof native?.canvasHash !== 'function') return false;
  BTP.__drRedrawSkip = true;
  hashOf = (c) => native.canvasHash(c);
  logFn = log;
  rawUpdate = BTP.update;
  const origUpdate = BTP.update;

  const origRender = RP.render;
  RP.render = function (this: any) {
    if (pending.size) flushRedraws();
    return origRender.apply(this, arguments as any);
  };

  // A texture is followed once it is updated in UPDATE_STREAK frames close to each other (the first update of a
  // frame counts). Followed textures have their own update() (follow), so this one only sees the others.
  BTP.update = function (this: any) {
    if (!this.__drNoFollow && !recs.has(this)) {
      const c = canvasOf(this);
      if (c && (Number(c.width) || 0) * (Number(c.height) || 0) >= MIN_AREA) {
        const f = Number(runtime.Graphics?.frameCount) || 0;
        const last = this.__drUpdFrame;
        if (last !== f) {
          this.__drUpdStreak = last !== undefined && f - last <= 2 ? (this.__drUpdStreak || 0) + 1 : 0;
          this.__drUpdFrame = f;
          if (this.__drUpdStreak >= UPDATE_STREAK - 1) {
            follow(this);
            return this.update();
          }
        }
      }
    }
    return origUpdate.apply(this, arguments as any);
  };
  return true;
}

/** For tests and the log. */
export function redrawSkipState(bt?: any): { followed: boolean; skips: number; total: number } {
  const rec = bt ? recs.get(bt) : undefined;
  return { followed: !!rec, skips: rec?.skips ?? 0, total: skippedTotal };
}
