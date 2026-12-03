/**
 * Quick Menu panel and its Controls page, shared by the MV and MZ engines. The panel is laid out in 1280x720
 * units and drawn at `ui` canvas pixels per unit, so it has the same size on screen whatever the game's
 * resolution (games drawn through WebGL render it into their own, often small, canvas).
 */
import {
  BUTTON_LABELS,
  BUTTON_NAMES,
  getButtonMap,
  parseButtonMap,
  saveButtonMap,
  setButtonMap,
  type ButtonMap,
  type ButtonName,
} from './button-map';
import type { ViewportRect } from './browser-host';

export interface QuickMenuPanel {
  title: string;
  hint: string;
  rows: string[];
  selected: number;
  footer?: string;
  /** Border colour */
  accent: string;
  /** Selected row background */
  highlight: string;
}

/**
 * Canvas pixels per 720p unit for a canvas of the game's size shown in `vp` (the panel then has the size it
 * has on a 1280x720 screen, scaled like the rest of the interface to the output size).
 */
export function gameCanvasUiScale(vp: ViewportRect | null | undefined, gw: number): number {
  const screenW = Number((globalThis as any).screen?.width) || 1280;
  if (!vp || !vp.w || !gw) return 1;
  return (screenW / 1280) * (gw / vp.w);
}

/**
 * A screen-sized canvas shown over the whole screen through PIXI (WebGL games), so the Quick Menu is drawn at
 * screen resolution instead of the game's. `render` falls back to the game's area when the host lacks support.
 */
export function createScreenOverlay(PIXI: any) {
  let canvas: any = null;
  let ctx: any = null;
  let tex: any = null;
  let sprite: any = null;
  let container: any = null;
  return {
    /** The canvas to draw on (screen size), or null. */
    canvasFor(sw: number, sh: number): { canvas: any; ctx: any; fresh: boolean } | null {
      if (!PIXI || typeof OffscreenCanvas === 'undefined') return null;
      let fresh = false;
      if (!canvas || canvas.width !== sw || canvas.height !== sh) {
        canvas = new OffscreenCanvas(sw, sh);
        ctx = canvas.getContext('2d');
        const isPixiV5Plus = /^([5-9]|\d{2,})\./.test(String(PIXI.VERSION ?? ''));
        tex = !isPixiV5Plus && typeof PIXI.Texture?.fromCanvas === 'function'
          ? PIXI.Texture.fromCanvas(canvas)
          : PIXI.Texture.from(canvas);
        sprite = new PIXI.Sprite(tex);
        container = new PIXI.Container();
        container.addChild(sprite);
        fresh = true;
      }
      return ctx ? { canvas, ctx, fresh } : null;
    },
    upload(): void {
      tex?.baseTexture?.update?.();
    },
    /**
     * Shows the canvas at the top left of the screen, one canvas pixel per screen pixel (a screen-sized canvas
     * covers it). gw x gh is the game's coordinate space PIXI renders in, sw x sh the screen's size.
     */
    render(renderer: any, gl: any, gw: number, gh: number, sw: number, sh: number): void {
      if (!sprite || !container || !canvas) return;
      sprite.width = (canvas.width * gw) / sw;
      sprite.height = (canvas.height * gh) / sh;
      const draw = () => renderer.render(container, undefined, false);
      if (typeof gl?.__drWithFullScreenViewport === 'function') gl.__drWithFullScreenViewport(draw);
      else draw();
    },
  };
}

export function drawQuickMenuPanel(ctx: any, w: number, h: number, ui: number, p: QuickMenuPanel): void {
  const sw = w / ui;
  const sh = h / ui;
  ctx.save();
  if (typeof ctx.setTransform === 'function') ctx.setTransform(ui, 0, 0, ui, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
  ctx.fillRect(0, 0, sw, sh);

  const rowH = p.rows.length > 10 ? 32 : 42;
  const boxW = Math.min(580, sw - 24);
  const boxH = 112 + p.rows.length * rowH + (p.footer ? 46 : 16);
  const bx = Math.floor((sw - boxW) / 2);
  const by = Math.max(6, Math.floor((sh - boxH) / 2));

  ctx.fillStyle = '#141926';
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.strokeStyle = p.accent;
  ctx.lineWidth = 3;
  ctx.strokeRect(bx, by, boxW, boxH);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#ffffff';
  ctx.font = '23px sans-serif';
  ctx.fillText(p.title.length > 42 ? p.title.slice(0, 41) + '…' : p.title, bx + 28, by + 20);

  ctx.fillStyle = '#9aa8c7';
  ctx.font = '13px sans-serif';
  ctx.fillText(p.hint, bx + 28, by + 56);

  for (let i = 0; i < p.rows.length; i++) {
    const y = by + 98 + i * rowH;
    const on = i === p.selected;
    if (on) {
      ctx.fillStyle = p.highlight;
      ctx.fillRect(bx + 20, y - 5, boxW - 40, rowH - 7);
    }
    ctx.fillStyle = on ? '#ffffff' : '#c7d1e8';
    ctx.font = on ? '19px sans-serif' : '18px sans-serif';
    ctx.fillText(`${on ? '> ' : '  '}${p.rows[i]}`, bx + 32, y + (rowH > 36 ? 3 : 0));
  }

  if (p.footer) {
    ctx.fillStyle = '#7f8ca8';
    ctx.font = '13px sans-serif';
    ctx.fillText(p.footer.length > 74 ? p.footer.slice(0, 73) + '…' : p.footer, bx + 28, by + boxH - 32);
  }
  ctx.restore();
}

export interface MenuKeys {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  a: boolean;
  b: boolean;
  x: boolean;
}

/** Edge-triggered keys from the real pad (D-pad / left stick, A, B, X). */
export function readMenuKeys(pad: any): MenuKeys {
  const ax = pad?.axes ?? [];
  const btn = (i: number) => Boolean(pad?.buttons?.[i]?.pressed);
  return {
    up: btn(12) || (ax[1] ?? 0) < -0.5,
    down: btn(13) || (ax[1] ?? 0) > 0.5,
    left: btn(14) || (ax[0] ?? 0) < -0.5,
    right: btn(15) || (ax[0] ?? 0) > 0.5,
    a: btn(1),
    b: btn(0),
    x: btn(3),
  };
}

/** Controls page: what each button does in this game, saved in the game's sw2rpgmgl.json. */
export function createControlsPage(gameDir: string, log?: (msg: string) => void) {
  let selected = 0;
  const OPTIONS: (ButtonName | 'None')[] = [...BUTTON_NAMES, 'None'];
  const resetRow = BUTTON_NAMES.length;
  const backRow = resetRow + 1;

  const valueOf = (name: ButtonName): string => {
    const t = getButtonMap()?.[name];
    if (!t || t === name) return 'Default';
    return t === 'None' ? 'Nothing' : BUTTON_LABELS[t];
  };

  const apply = (next: ButtonMap) => {
    const clean = parseButtonMap(next);
    setButtonMap(clean);
    saveButtonMap(gameDir, clean, log);
  };

  const change = (dir: number) => {
    if (selected >= BUTTON_NAMES.length) return;
    const name = BUTTON_NAMES[selected];
    const map: ButtonMap = { ...(getButtonMap() ?? {}) };
    const cur = map[name] ?? name;
    const idx = (OPTIONS.indexOf(cur) + dir + OPTIONS.length) % OPTIONS.length;
    map[name] = OPTIONS[idx];
    apply(map);
  };

  return {
    reset() {
      selected = 0;
    },
    panel(accent: string, highlight: string): QuickMenuPanel {
      const rows = BUTTON_NAMES.map((n, i) => {
        const v = valueOf(n);
        return `${BUTTON_LABELS[n]}:  ${i === selected ? `<  ${v}  >` : v}`;
      });
      rows.push('Reset Controls to Default', 'Back');
      return {
        title: 'Controls',
        hint: 'Each button does what you pick. (-) always opens this menu.  X: Default  B: Back',
        rows,
        selected,
        accent,
        highlight,
      };
    },
    /** Returns 'back' when the page should close. */
    handle(k: MenuKeys): 'back' | undefined {
      const n = backRow + 1;
      if (k.up) selected = (selected + n - 1) % n;
      else if (k.down) selected = (selected + 1) % n;
      else if (k.b) return 'back';
      else if (k.left) change(-1);
      else if (k.right) change(1);
      else if (k.x && selected < BUTTON_NAMES.length) {
        const map: ButtonMap = { ...(getButtonMap() ?? {}) };
        delete map[BUTTON_NAMES[selected]];
        apply(map);
      } else if (k.a) {
        if (selected === backRow) return 'back';
        if (selected === resetRow) apply({});
        else change(1);
      }
      return undefined;
    },
    key(): string {
      return `ctl|${selected}|${JSON.stringify(getButtonMap() ?? {})}`;
    },
  };
}
