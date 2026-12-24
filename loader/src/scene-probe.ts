/**
 * Advanced log, MZ: which functions take the time when a scene is built, and in the frames right after a stall.
 * Methods of the game's classes are wrapped only while something is measured (wrapping them for good would slow
 * every frame). Measuring makes a scene take up to twice as long, so only every second scene is measured: the
 * [mz-hitch] lines of the others show the real time. Off after a few reports.
 */

type Item = { self: number; total: number; n: number; open: number };
type Hook = { obj: any; key: string; orig: any; w: any };

const CLASS_RE = /^(?:Scene_|Spriteset_|Sprite_|Window_|Game_)\w+$|^(?:Sprite|Window|Bitmap|Tilemap|WindowLayer)$/;
const MANAGERS = ['DataManager', 'ImageManager', 'AudioManager', 'ConfigManager', 'PluginManager', 'EffectManager', 'JsonEx'];
const MIN_SCENE_MS = 150;
const FRAME_REPORT_GAP_MS = 5000;

export interface SceneProbe {
  /** Around SceneManager.updateMain. */
  run<T>(fn: () => T): T;
  /** The next frames are measured too (called after a stall). */
  armFrames(n: number): void;
}

export function createSceneProbe(runtime: any, log: (msg: string) => void, now: () => number = () => performance.now()): SceneProbe {
  let hooks: Hook[] | null = null;
  let scenesLeft = 10;
  let framesLeft = 0;
  let frameReportsLeft = 12;
  let lastArmed = -Infinity;
  let lastScene: any = null;
  let sceneCount = 0;
  let items = new Map<string, Item>();
  const children: number[] = [];

  const build = (): Hook[] => {
    const out: Hook[] = [];
    const seen = new Set<any>();
    const add = (obj: any, owner: string) => {
      if (!obj || seen.has(obj)) return;
      seen.add(obj);
      for (const key of Object.getOwnPropertyNames(obj)) {
        if (key === 'constructor' || key.startsWith('__dr')) continue;
        const d = Object.getOwnPropertyDescriptor(obj, key);
        if (!d || typeof d.value !== 'function' || !d.writable || !d.configurable) continue;
        const orig = d.value;
        if (orig.prototype && Object.getOwnPropertyNames(orig.prototype).length > 1) continue; // a class, not a method
        const label = `${owner}.${key}`;
        const w = function (this: any) {
          const depth = children.length;
          let it = items.get(label);
          if (!it) items.set(label, (it = { self: 0, total: 0, n: 0, open: 0 }));
          it.open++;
          children.push(0);
          const t = now();
          try {
            return orig.apply(this, arguments);
          } finally {
            const dt = now() - t;
            const inner = children.pop() || 0;
            if (depth > 0) children[depth - 1] += dt;
            it.open--;
            it.self += Math.max(0, dt - inner);
            if (it.open === 0) it.total += dt; // not twice for a function that calls itself
            it.n++;
          }
        };
        out.push({ obj, key, orig, w });
      }
    };
    for (const name of Object.getOwnPropertyNames(runtime)) {
      if (!CLASS_RE.test(name)) continue;
      let C: any;
      try { C = runtime[name]; } catch { continue; }
      if (typeof C === 'function') add(C.prototype, name);
    }
    for (const name of MANAGERS) add(runtime[name], name);
    return out;
  };

  const measure = <T>(fn: () => T, report: (ms: number) => void): T => {
    hooks ??= build();
    items = new Map();
    children.length = 0;
    const list = hooks;
    // the method as it is now: a plugin may have replaced it since the last time
    for (const h of list) if (h.obj[h.key] === h.orig) h.obj[h.key] = h.w;
    const t = now();
    try {
      return fn();
    } finally {
      const ms = now() - t;
      for (const h of list) if (h.obj[h.key] === h.w) h.obj[h.key] = h.orig;
      children.length = 0;
      report(ms);
    }
  };

  const fmt = (key: 'self' | 'total', min: number, limit: number): string =>
    [...items.entries()].filter(([, v]) => v[key] >= min).sort((a, b) => b[1][key] - a[1][key]).slice(0, limit)
      .map(([k, v]) => `${k}=${v[key].toFixed(1)}${v.n > 1 ? `x${v.n}` : ''}`).join(' ');

  return {
    run(fn) {
      const sm = runtime.SceneManager;
      const scene = sm?._scene;
      const building = Boolean(sm?._nextScene) || Boolean(scene && typeof scene.isStarted === 'function' && !scene.isStarted());
      const boot = !scene || scene.constructor?.name === 'Scene_Boot';
      const target = sm?._nextScene || scene;
      if (building && target !== lastScene) {
        lastScene = target;
        if (!boot) sceneCount++;
      }
      if (building && !boot && scenesLeft > 0 && sceneCount % 2 === 1) {
        return measure(fn, (ms) => {
          if (ms < MIN_SCENE_MS) return;
          scenesLeft--;
          log(`[mz-scene] ${sm._scene?.constructor?.name || '?'} built in ${ms.toFixed(0)}ms (slower while measured) | with inner calls: ${fmt('total', 10, 24)}`);
          log(`[mz-scene]   own time: ${fmt('self', 3, 16)}`);
        });
      }
      if (framesLeft > 0 && !building && !boot) {
        framesLeft--;
        return measure(fn, (ms) => {
          if (ms < 12 || frameReportsLeft <= 0) return;
          frameReportsLeft--;
          log(`[mz-scene] frame of ${scene.constructor.name} took ${ms.toFixed(0)}ms | own time: ${fmt('self', 0.4, 16)}`);
        });
      }
      return fn();
    },
    armFrames(n) {
      const t = now();
      if (frameReportsLeft <= 0 || t - lastArmed < FRAME_REPORT_GAP_MS) return;
      lastArmed = t;
      framesLeft = n;
    },
  };
}
