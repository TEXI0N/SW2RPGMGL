/**
 * MV: pace large ImageManager.reserveBitmap preload bursts (e.g. Galv_ImageCache CommonEvents).
 *
 * Some MV games call Galv.CACHE.load / ImageManager.reserveBitmap 300-600 times in a single frame
 * during gameplay. Doing all of them at once causes:
 *  1. A 200-400 ms synchronous freeze (O(N^2) ImageCache._truncateCache scans + 500 Image/XHR setups).
 *  2. 5-8 seconds of 40-120 ms `other=` frame hitches while hundreds of encrypted PNGs read, decrypt,
 *     and decode on the main thread / libuv event loop simultaneously.
 *
 * Here, once a scene is running and a single frame queues more than BURST_THRESHOLD uncached
 * reservations, extra bitmaps stay in 'pending' state in ImageCache and their _requestImage() work is
 * drained smoothly across subsequent frames (max MAX_IN_FLIGHT concurrent). Any bitmap actually needed
 * for display (loadNormalBitmap outside reserve, decode(), addLoadListener()) is promoted immediately,
 * and ImageManager.clear() drops unstarted queued preloads.
 */

type LogFn = (msg: string) => void;

/** Uncached reservations in a single frame before pacing kicks in. */
export const BURST_THRESHOLD = 6;
/** Maximum concurrent paced preload requests in flight. */
export const MAX_IN_FLIGHT = 2;
/** Maximum new paced preloads started per frame during normal gameplay. */
export const MAX_PER_FRAME = 2;
/** Extra preloads started per poll if a caller actively waits on ImageManager.isReady(). */
export const READY_POLL_BATCH = 6;

export function installMvPreloadPace(runtime: Record<string, any>, log?: LogFn): boolean {
  const IM = runtime.ImageManager;
  const B = runtime.Bitmap;
  const BP = B?.prototype;
  const SM = runtime.SceneManager;
  if (
    !IM || IM.__drPreloadPace ||
    typeof IM.reserveNormalBitmap !== 'function' ||
    typeof IM.loadNormalBitmap !== 'function' ||
    !BP || typeof BP._requestImage !== 'function'
  ) {
    return false;
  }
  IM.__drPreloadPace = true;

  const queue: any[] = [];
  let inFlight = 0;
  let inReserve = 0;
  let deferNextRequest = false;
  let burstFrame = -1;
  let reservesThisFrame = 0;
  let truncatePending = false;
  let logged = false;
  let totalPaced = 0;

  const frameNow = (): number => (runtime.Graphics?.frameCount | 0);
  const sceneRunning = (): boolean => Boolean(SM?._sceneStarted);

  const origRequestImage = BP._requestImage;
  const origOnLoad = BP._onLoad;
  const origOnError = BP._onError;
  const origDecode = BP.decode;
  const origAddLoadListener = BP.addLoadListener;

  const finishInFlight = (bmp: any) => {
    if (bmp && bmp.__drPacedActive) {
      bmp.__drPacedActive = false;
      if (inFlight > 0) inFlight--;
    }
  };

  const startBitmap = (bmp: any, trackInFlight: boolean): boolean => {
    if (!bmp || !bmp.__drPaced || bmp._loadingState !== 'pending') return false;
    bmp.__drPaced = false;
    if (trackInFlight) {
      bmp.__drPacedActive = true;
      inFlight++;
    }
    const prevDefer = deferNextRequest;
    deferNextRequest = false;
    try {
      origRequestImage.call(bmp, bmp._url);
    } catch (err) {
      finishInFlight(bmp);
      throw err;
    } finally {
      deferNextRequest = prevDefer;
    }
    return true;
  };

  const drain = (maxStart: number, maxConcurrent: number) => {
    let started = 0;
    while (started < maxStart && inFlight < maxConcurrent && queue.length > 0) {
      const bmp = queue.shift();
      if (startBitmap(bmp, true)) started++;
    }
  };

  // 1. Intercept _requestImage when called inside a reserveNormalBitmap burst
  BP._requestImage = function (this: any, url: string) {
    if (deferNextRequest) {
      deferNextRequest = false;
      this._url = url;
      this._loadingState = 'pending';
      this.__drPaced = true;
      queue.push(this);
      totalPaced++;
      if (!logged) {
        logged = true;
        log?.('[compat] MV preload bursts paced across frames (max 2 in-flight)');
      }
      return;
    }
    if (this.__drPaced) {
      this.__drPaced = false;
    }
    return origRequestImage.call(this, url);
  };

  // 2. Track completion + revoke leaked Decrypter blob: URLs on load
  if (typeof origOnLoad === 'function') {
    BP._onLoad = function (this: any) {
      const src = this._image?.src;
      finishInFlight(this);
      const r = origOnLoad.apply(this, arguments as any);
      if (typeof src === 'string' && src.startsWith('blob:') && typeof (globalThis as any).URL?.revokeObjectURL === 'function') {
        try { (globalThis as any).URL.revokeObjectURL(src); } catch { /* ignore */ }
      }
      return r;
    };
  }

  if (typeof origOnError === 'function') {
    BP._onError = function (this: any) {
      finishInFlight(this);
      return origOnError.apply(this, arguments as any);
    };
  }

  // 3. Immediate promotion if a queued or background-loading bitmap is decoded or awaited outside reserveNormalBitmap
  const promote = (bmp: any): boolean => {
    if (!bmp) return false;
    if (bmp.__drPaced) {
      startBitmap(bmp, false);
      return true;
    }
    if (bmp.__drPacedActive) {
      // Already loading in background: promote to foreground so ImageManager.isReady() waits on it
      finishInFlight(bmp);
    }
    return false;
  };

  if (typeof origDecode === 'function') {
    BP.decode = function (this: any) {
      if (inReserve === 0 && promote(this)) return;
      return origDecode.apply(this, arguments as any);
    };
  }

  if (typeof origAddLoadListener === 'function') {
    BP.addLoadListener = function (this: any, listener: any) {
      if (inReserve === 0) promote(this);
      return origAddLoadListener.call(this, listener);
    };
  }

  // 4. Throttle O(N^2) ImageCache._truncateCache during reservation bursts, and never let
  // unstarted or background-draining speculative preloads block ImageCache.isReady().
  const ICP = runtime.ImageCache?.prototype;
  const origTruncate = ICP?._truncateCache;
  if (ICP && typeof origTruncate === 'function' && !ICP.__drBurstTruncate) {
    ICP.__drBurstTruncate = true;
    ICP._truncateCache = function (this: any) {
      if (inReserve > 0 && reservesThisFrame > BURST_THRESHOLD) {
        truncatePending = true;
        return;
      }
      return origTruncate.apply(this, arguments as any);
    };
  }
  if (ICP && typeof ICP.isReady === 'function' && !ICP.__drPaceReady) {
    ICP.__drPaceReady = true;
    const origCacheReady = ICP.isReady;
    ICP.isReady = function (this: any) {
      if (queue.length === 0 && inFlight === 0) return origCacheReady.apply(this, arguments as any);
      const items = this._items;
      if (!items) return origCacheReady.apply(this, arguments as any);
      return !Object.keys(items).some((key) => {
        const b = items[key]?.bitmap;
        if (!b || b.__drPaced || b.__drPacedActive) return false;
        return !b.isRequestOnly?.() && !b.isReady?.();
      });
    };
  }

  // 5. Wrap ImageManager.reserveNormalBitmap to detect bursts
  const origReserveNormal = IM.reserveNormalBitmap;
  IM.reserveNormalBitmap = function (this: any, path: string, hue: number, reservationId: number) {
    const f = frameNow();
    if (f !== burstFrame) {
      burstFrame = f;
      reservesThisFrame = 0;
    }
    const key = typeof this._generateCacheKey === 'function' ? this._generateCacheKey(path, hue) : null;
    const cached = key && this._imageCache?.get ? this._imageCache.get(key) : null;
    if (!cached) reservesThisFrame++;

    const shouldDefer = !cached && sceneRunning() && reservesThisFrame > BURST_THRESHOLD;
    inReserve++;
    const prevDefer = deferNextRequest;
    if (shouldDefer) deferNextRequest = true;
    try {
      return origReserveNormal.call(this, path, hue, reservationId);
    } finally {
      deferNextRequest = prevDefer;
      inReserve--;
    }
  };

  // 6. Drop unstarted queued preloads when ImageManager.clear() is called
  if (typeof IM.clear === 'function') {
    const origClear = IM.clear;
    IM.clear = function (this: any) {
      for (let i = 0; i < queue.length; i++) {
        if (queue[i]) queue[i].__drPaced = false;
      }
      queue.length = 0;
      truncatePending = false;
      return origClear.apply(this, arguments as any);
    };
  }

  // 7. Drain queue + deferred _truncateCache once per frame in SceneManager.updateScene
  // (updateScene is never replaced by mv-compat, unlike updateMain).
  const tickMethod = typeof SM?.updateScene === 'function' ? 'updateScene' : 'updateMain';
  if (SM && typeof SM[tickMethod] === 'function') {
    const origTick = SM[tickMethod];
    SM[tickMethod] = function (this: any) {
      const r = origTick.apply(this, arguments as any);
      if (truncatePending && IM._imageCache && typeof origTruncate === 'function') {
        truncatePending = false;
        try { origTruncate.call(IM._imageCache); } catch { /* ignore */ }
      }
      if (queue.length > 0 && sceneRunning()) {
        drain(MAX_PER_FRAME, MAX_IN_FLIGHT);
      }
      return r;
    };
  }

  // Expose state for tests
  IM.__drPreloadPaceState = () => ({
    queued: queue.length,
    inFlight,
    totalPaced,
  });

  return true;
}
