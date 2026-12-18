/**
 * MintoMoreSimplyLight (MZ torch and lantern lights) redraws a screen-sized canvas every frame: a dark fill, one
 * radial gradient per light, then a full texture upload. On the Switch that was 11-15 ms of every frame plus a
 * 1280x720 upload (The Beggar's Keep: 18-24 fps on lit maps). The layer is shown with PIXI's ADD blend
 * (ONE, ONE on premultiplied colour), so the dark fill adds nothing; only the lights show. Same picture here on
 * the GPU: one gradient texture, a sprite per light drawn source-over into a render texture, and that texture
 * added to the map like the plugin's sprite. Event notes are parsed once per event instead of every frame.
 */
type LogFn = (msg: string) => void;
type Reader = { readSync(relPath: string): ArrayBuffer | null };

const NOTE_RE = /<torchlight\s*radius:(\d+)\s*color:(#[0-9A-Fa-f]{6})(?:\s*flicker)?>/i;

function hexRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '');
  return [parseInt(c.substring(0, 2), 16), parseInt(c.substring(2, 4), 16), parseInt(c.substring(4, 6), 16)];
}

/** The plugin's hueShift(), returning a PIXI tint (0xRRGGBB) instead of a hex string. */
export function torchHueShift(hex: string, shift: number): number {
  let [r, g, b] = hexRgb(hex).map((x) => x / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  const v = max;
  let h = 0;
  if (max !== min) {
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  h = (h + shift * 0.02) % 1;
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (((i % 6) + 6) % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q; break;
  }
  return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255);
}

/** Constants of the plugin file (player lantern), or null when the file is not the known plugin. */
export function readTorchPluginConstants(text: string): { radius: number; color: string; alpha: number } | null {
  const num = (name: string) => {
    const m = new RegExp(`const\\s+${name}\\s*=\\s*([0-9.]+)\\s*;`).exec(text);
    return m ? Number(m[1]) : NaN;
  };
  const color = /const\s+PLAYER_LIGHT_COLOR\s*=\s*["'](#[0-9A-Fa-f]{6})["']\s*;/.exec(text)?.[1];
  const radius = num('PLAYER_LIGHT_RADIUS');
  const alpha = num('PLAYER_LIGHT_ALPHA');
  if (!color || !(radius > 0) || !(alpha >= 0)) return null;
  // The parts this replacement reproduces must be the plugin's own.
  for (const part of [
    'blendMode = PIXI.BLEND_MODES.ADD', 'grad.addColorStop(0, `rgba(${hexToRgb(color)},${alpha * 1.2})`)',
    'grad.addColorStop(0.6, `rgba(${hexToRgb(color)},${alpha * 0.5})`)', 'grad.addColorStop(1, "rgba(0,0,0,0)")',
    'drawLight(ctx, sx, sy, radius, shifted, 0.4)', 'const py = $gamePlayer.screenY() - 24',
    'const sy = ev.screenY() - 24', 'if (flicker) radius *= ev.updateTorchFlicker()',
  ]) {
    if (!text.includes(part)) return null;
  }
  return { radius, color, alpha };
}

export function installTorchLightGpu(runtime: Record<string, any>, assets: Reader, log: LogFn): boolean {
  const SS = runtime.Spriteset_Map?.prototype;
  const PIXI = runtime.PIXI;
  const doc = runtime.document;
  if (!SS || !PIXI || SS.__drTorchGpu || typeof SS.updateTorchLights !== 'function') return false;
  const src = Function.prototype.toString.call(SS.updateTorchLights);
  if (!src.includes('_torchLightSprite') || !src.includes('drawLight(ctx') || !src.includes('torchlight')) return false;
  let consts: ReturnType<typeof readTorchPluginConstants> = null;
  try {
    const buf = assets.readSync('js/plugins/MintoMoreSimplyLight.js');
    if (buf) consts = readTorchPluginConstants(new TextDecoder().decode(new Uint8Array(buf)));
  } catch { /* not readable */ }
  if (!consts) return false;
  const lanternSwitch = Number(runtime.PluginManager?.parameters?.('MintoMoreSimplyLight')?.LanternSwitch || 22);
  SS.__drTorchGpu = true;
  const [pr, pg, pb] = hexRgb(consts.color);
  const playerTint = (pr << 16) | (pg << 8) | pb;

  // White radial gradient with the plugin's stops (centre alpha 1.2a, 0.6: 0.5a, edge 0), scaled by sprite alpha.
  let gradTex: any = null;
  const gradient = () => {
    if (gradTex) return gradTex;
    const n = 512;
    const c = doc.createElement('canvas');
    c.width = n;
    c.height = n;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.6, `rgba(255,255,255,${0.5 / 1.2})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, n, n);
    gradTex = PIXI.Texture.from(c);
    return gradTex;
  };
  const notes = new WeakMap<object, { radius: number; color: string; flicker: boolean } | null>();
  const noteOf = (ev: any) => {
    const data = ev.event?.();
    if (!data) return null;
    let n = notes.get(data);
    if (n === undefined) {
      const note = String(data.note || '');
      const m = NOTE_RE.exec(note);
      n = m ? { radius: Number(m[1]), color: m[2], flicker: note.toLowerCase().includes('flicker') } : null;
      notes.set(data, n);
    }
    return n;
  };

  SS.updateTorchLights = function (this: any) {
    const sp = this._torchLightSprite;
    if (!sp) return;
    let st = this.__drTorch;
    if (!st) {
      const w = runtime.Graphics.width;
      const h = runtime.Graphics.height;
      const rt = PIXI.RenderTexture.create({ width: w, height: h });
      const shown = new PIXI.Sprite(rt);
      shown.blendMode = sp.blendMode;
      const parent = sp.parent || this;
      parent.addChildAt(shown, parent.children.indexOf(sp) + 1);
      sp.visible = false;
      st = this.__drTorch = { rt, shown, layer: new PIXI.Container(), pool: [] as any[] };
    }
    st.shown.visible = true;
    let used = 0;
    const light = (x: number, y: number, radius: number, tint: number, alpha: number) => {
      let s = st.pool[used];
      if (!s) {
        s = new PIXI.Sprite(gradient());
        s.anchor.set(0.5, 0.5);
        st.pool.push(s);
        st.layer.addChild(s);
      }
      used++;
      s.visible = true;
      s.position.set(x, y);
      s.width = radius * 2;
      s.height = radius * 2;
      s.tint = tint;
      s.alpha = Math.min(1, alpha * 1.2);
    };
    const $gamePlayer = runtime.$gamePlayer;
    if (runtime.$gameSwitches?.value(lanternSwitch)) {
      light($gamePlayer.screenX(), $gamePlayer.screenY() - 24, consts!.radius, playerTint, consts!.alpha);
    }
    for (const ev of runtime.$gameMap.events()) {
      const n = noteOf(ev);
      if (!n) continue;
      let radius = n.radius;
      if (n.flicker) radius *= ev.updateTorchFlicker();
      light(ev.screenX(), ev.screenY() - 24, radius, torchHueShift(n.color, ev._torchHue), 0.4);
    }
    for (let i = used; i < st.pool.length; i++) st.pool[i].visible = false;
    const renderer = runtime.Graphics?._app?.renderer;
    if (renderer) renderer.render(st.layer, st.rt, true);
  };
  const destroy = SS.destroy;
  SS.destroy = function (this: any, ...args: any[]) {
    const st = this.__drTorch;
    if (st) {
      try { st.layer.destroy({ children: true }); st.rt.destroy(true); } catch { /* ignore */ }
      this.__drTorch = null;
    }
    return destroy.apply(this, args);
  };
  log('[mz-compat] torch lights (MintoMoreSimplyLight) drawn on the GPU instead of a canvas redrawn every frame');
  return true;
}
