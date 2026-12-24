/**
 * pixi-spine poses every Spine model each frame in JavaScript (animation state, bone transforms, mesh vertices).
 * Without a JIT that took about 2-4 ms per frame for one character on the Switch (FALLENMAGE), plus 5-8 ms
 * every frame to render all of its SimpleMesh children. Once a model's update costs more than AUTO_MS on
 * average, it is posed on every other frame (the skipped time is added to the next update so animations keep
 * their speed). On PIXI v5 WebGL, the posed frame is also cached into a RenderTexture so skipped frames draw
 * a single textured quad and skip child updateTransform (~0.05 ms instead of 7+ ms). Repeated updates within
 * one frame (plugins call update(0) after setting an animation) always run and invalidate the cache.
 * "live2dUpdateRate" in the game's sw2rpgmgl.json: "full" never skips (this is not installed), "half" always does.
 */
type LogFn = (msg: string) => void;

const AUTO_MS = 2;
const CACHE_PAD = 24;

interface SpineCache {
  rt: any;
  sprite: any;
  bx: number;
  by: number;
  bw: number;
  bh: number;
  wt: [number, number, number, number, number, number];
  alpha: number;
  valid: boolean;
}

function wtMatches(m: any, saved: [number, number, number, number, number, number]): boolean {
  return (
    m.a === saved[0] &&
    m.b === saved[1] &&
    m.c === saved[2] &&
    m.d === saved[3] &&
    m.tx === saved[4] &&
    m.ty === saved[5]
  );
}

function copyWt(m: any, out: [number, number, number, number, number, number]): void {
  out[0] = m.a;
  out[1] = m.b;
  out[2] = m.c;
  out[3] = m.d;
  out[4] = m.tx;
  out[5] = m.ty;
}

export function installSpineHalfRate(
  runtime: Record<string, any>,
  log: LogFn,
  mode: 'auto' | 'half' | 'full' = 'auto',
): boolean {
  const PIXI = runtime.PIXI;
  const Spine = PIXI?.spine?.Spine;
  const proto = Spine?.prototype;
  if (!proto || proto.__drSpineRate || typeof proto.update !== 'function') return false;
  if (mode === 'full') {
    log('[compat] Spine model update -> every frame (live2dUpdateRate: full)');
    return false;
  }
  proto.__drSpineRate = true;
  const frameNow = (): number => runtime.Graphics?.frameCount | 0;
  let half = mode === 'half';
  let samples = 0;
  let sum = 0;
  let cacheLogged = false;
  const orig = proto.update;

  proto.update = function (this: any, dt: number) {
    const frame = frameNow();
    const last = this.__drSpineFrame;
    if (half && last !== undefined && frame - last === 1 && !this.__drSpineSkipped) {
      this.__drSpinePend = (this.__drSpinePend || 0) + (dt || 0);
      this.__drSpineSkipped = true;
      return undefined;
    }
    const pend = this.__drSpinePend || 0;
    this.__drSpinePend = 0;
    this.__drSpineSkipped = false;
    this.__drSpineFrame = frame;
    this.__drSpineDirty = true;
    const t0 = performance.now();
    const r = orig.call(this, (dt || 0) + pend);
    if (mode === 'auto' && dt > 0) {
      sum += performance.now() - t0;
      if (++samples >= 30) {
        const avg = sum / samples;
        const next = half ? avg > AUTO_MS * 0.6 : avg > AUTO_MS;
        if (next !== half) {
          half = next;
          log(`[compat] Spine model update -> ${half ? 'every other frame' : 'every frame'} (avg ${avg.toFixed(1)}ms per update)`);
        }
        samples = 0;
        sum = 0;
      }
    }
    return r;
  };

  // PIXI v5 WebGL RenderTexture cache for skipped frames
  const canCache =
    typeof PIXI?.RenderTexture?.create === 'function' &&
    typeof PIXI?.Sprite === 'function' &&
    typeof PIXI?.Rectangle === 'function' &&
    Boolean(PIXI?.Transform?.IDENTITY) &&
    typeof PIXI?.Container?.prototype?.updateTransform === 'function' &&
    typeof proto.render === 'function';

  if (canCache) {
    const containerUT = PIXI.Container.prototype.updateTransform;
    const srcRect = new PIXI.Rectangle();
    const dstRect = new PIXI.Rectangle();
    const idTransform = PIXI.Transform.IDENTITY;

    if (typeof proto.autoUpdateTransform === 'function') {
      const origAutoUT = proto.autoUpdateTransform;
      proto.autoUpdateTransform = function (this: any) {
        if (!half || !this.__drSpineCache?.valid) {
          this.__drChildUtSkipped = false;
          return origAutoUT.call(this);
        }
        if (Spine.globalAutoUpdate) {
          this.lastTime = this.lastTime || Date.now();
          const timeDelta = (Date.now() - this.lastTime) * 0.001;
          this.lastTime = Date.now();
          this.update(timeDelta);
        } else {
          this.lastTime = 0;
        }
        const cache: SpineCache | undefined = this.__drSpineCache;
        // Stagger: on a pose frame (__drSpineDirty && !__drSpineSkipped) when a valid cache already exists,
        // blit the previous cache this frame and defer child updateTransform + RT re-render to the next
        // (skipped-update) frame so update (3-4ms) and render (7-8ms) never stack on the same frame.
        const canReuseThisFrame =
          cache?.valid &&
          ((this.__drSpineSkipped && !this.__drSpineDirty) || (!this.__drSpineSkipped && this.__drSpineDirty));
        if (canReuseThisFrame && this.parent?.transform) {
          this.transform.updateTransform(this.parent.transform);
          this.worldAlpha = this.alpha * this.parent.worldAlpha;
          if (cache.alpha === this.worldAlpha && wtMatches(this.worldTransform, cache.wt)) {
            this.__drChildUtSkipped = true;
            return;
          }
          cache.valid = false;
        }
        this.__drChildUtSkipped = false;
        containerUT.call(this);
      };
    }

    const origRender = proto.render;
    const blitCache = (cache: SpineCache, renderer: any) => {
      const sp = cache.sprite;
      sp.transform.position.set(cache.bx, cache.by);
      sp.transform.updateTransform(idTransform);
      sp.worldAlpha = 1;
      sp._textureID = -1;
      if (typeof sp.calculateVertices === 'function') sp.calculateVertices();
      sp._render(renderer);
    };

    proto.render = function (this: any, renderer: any) {
      if (!this.visible || this.worldAlpha <= 0 || !this.renderable) return;
      const rtSys = renderer?.renderTexture;
      const batch = renderer?.batch;
      if (!half || !rtSys || !batch || rtSys.current !== null || this.__drInCacheRender) {
        if (this.__drChildUtSkipped) {
          this.__drChildUtSkipped = false;
          containerUT.call(this);
        }
        return origRender.call(this, renderer);
      }

      let cache: SpineCache | undefined = this.__drSpineCache;
      // Reuse cached RT on (a) skipped-update frames when clean, OR (b) pose frames when we already have
      // a valid cache (deferring the RT re-render to the next skipped-update frame to stagger the work).
      const reuseCache =
        cache?.valid &&
        cache.alpha === this.worldAlpha &&
        wtMatches(this.worldTransform, cache.wt) &&
        ((this.__drSpineSkipped && !this.__drSpineDirty) || (!this.__drSpineSkipped && this.__drSpineDirty));
      if (reuseCache) {
        blitCache(cache!, renderer);
        return;
      }

      if (this.__drChildUtSkipped) {
        this.__drChildUtSkipped = false;
        containerUT.call(this);
      }

      const sw = renderer.screen?.width || renderer.width || 1600;
      const sh = renderer.screen?.height || renderer.height || 900;
      const b = typeof this.getBounds === 'function' ? this.getBounds(true) : null;
      if (!b || b.width <= 0 || b.height <= 0) {
        return origRender.call(this, renderer);
      }
      const x0 = Math.max(0, Math.floor(b.x - CACHE_PAD));
      const y0 = Math.max(0, Math.floor(b.y - CACHE_PAD));
      const x1 = Math.min(sw, Math.ceil(b.x + b.width + CACHE_PAD));
      const y1 = Math.min(sh, Math.ceil(b.y + b.height + CACHE_PAD));
      const bw = x1 - x0;
      const bh = y1 - y0;
      if (bw <= 0 || bh <= 0) return;

      if (!cache) {
        const rt = PIXI.RenderTexture.create({ width: bw, height: bh, resolution: 1 });
        const sprite = new PIXI.Sprite(rt);
        cache = {
          rt,
          sprite,
          bx: x0,
          by: y0,
          bw,
          bh,
          wt: [1, 0, 0, 1, 0, 0],
          alpha: this.worldAlpha,
          valid: false,
        };
        this.__drSpineCache = cache;
      } else if (bw > cache.bw || bh > cache.bh) {
        const nw = Math.max(bw, cache.bw);
        const nh = Math.max(bh, cache.bh);
        if (typeof cache.rt.resize === 'function') {
          cache.rt.resize(nw, nh, true);
        } else {
          try { cache.rt.destroy(true); } catch { /* ignore */ }
          cache.rt = PIXI.RenderTexture.create({ width: nw, height: nh, resolution: 1 });
          cache.sprite.texture = cache.rt;
        }
        cache.bw = nw;
        cache.bh = nh;
      }

      batch.flush();
      srcRect.x = x0;
      srcRect.y = y0;
      srcRect.width = cache.bw;
      srcRect.height = cache.bh;
      dstRect.x = 0;
      dstRect.y = 0;
      dstRect.width = cache.bw;
      dstRect.height = cache.bh;
      rtSys.bind(cache.rt, srcRect, dstRect);
      rtSys.clear();
      this.__drInCacheRender = true;
      try {
        origRender.call(this, renderer);
        batch.flush();
      } finally {
        this.__drInCacheRender = false;
        rtSys.bind(null);
      }

      cache.bx = x0;
      cache.by = y0;
      cache.alpha = this.worldAlpha;
      copyWt(this.worldTransform, cache.wt);
      cache.valid = true;
      this.__drSpineDirty = false;
      if (!cacheLogged) {
        cacheLogged = true;
        log(`[compat] Spine render cache active (${cache.bw}x${cache.bh}, reused on skipped frames)`);
      }
      blitCache(cache, renderer);
    };

    if (typeof proto.destroy === 'function') {
      const origDestroy = proto.destroy;
      proto.destroy = function (this: any) {
        const cache: SpineCache | undefined = this.__drSpineCache;
        if (cache) {
          this.__drSpineCache = null;
          try { cache.sprite?.destroy?.(false); } catch { /* ignore */ }
          try { cache.rt?.destroy?.(true); } catch { /* ignore */ }
        }
        return origDestroy.apply(this, arguments as any);
      };
    }
  }

  return true;
}
