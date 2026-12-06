/**
 * Switch 2 in-game Quick Overlay Menu (Minus button) + optional FPS/Memory HUD.
 */
import { FILTER_LABELS, type BrowserHost, type DisplayMode, type FilterMode } from './browser-host';
import type { GameEntry } from './games';
import type { InputBridge } from './input';
import { getSwitch, log } from './log';
import { drawPointerArrow, nextStickMouseMode, releaseStickMouse, renderPointerPixi, saveStickMouseSettings, STICK_MOUSE_LABELS, stickMouse } from './stick-mouse';
import { uiScale } from './output-size';
import { drawMinusHoldHint, drawPerfHud, HUD_MODE_LABELS, nextHudMode, type HudMode, type PerfHudSnapshot } from './perf-hud';
import { edgeKeys, createControlsPage, createScreenOverlay, drawQuickMenuPanel, readMenuKeys, renderOver } from './quick-menu-ui';

export interface OverlayController {
  isOpen(): boolean;
  tickAndDraw(): void;
}

const DISPLAY_MODES: DisplayMode[] = ['fit', 'pixel', 'stretch'];
const FILTER_MODES: FilterMode[] = ['auto', 'nearest', 'bilinear', 'trilinear', 'bicubic'];

function relaunchLoader(returnNroPath?: string | null): void {
  const sw = getSwitch();
  try {
    if (returnNroPath && typeof sw?.Application === 'function') {
      log(`[overlay] returning to launcher NRO -> ${returnNroPath}`);
      const app = new sw.Application(returnNroPath);
      app.launch();
      return;
    }
    const selfApp = sw?.Application?.self;
    if (selfApp && typeof selfApp.launch === 'function') {
      log('[overlay] relaunching SW2RPGMGL -> Game Select');
      selfApp.launch();
      return;
    }
  } catch (err) {
    log(`[overlay] launcher handoff failed (${String(err)}), falling back to exit()`);
  }
  sw?.exit();
}

export function createOverlay(
  host: BrowserHost,
  input: InputBridge,
  game: GameEntry,
  returnNroPath?: string | null,
): OverlayController {
  let open = false;
  let hudMode: HudMode = 'off';
  let selected = 0;

  let page: 'main' | 'controls' = 'main';
  const controls = createControlsPage(game.gameDir, log);
  // keys held when the menu opened (or on the last frame) do nothing until released
  let prevKeys = { up: true, down: true, left: true, right: true, a: true, b: true, x: true };

  // Rolling FPS counter (for Basic HUD & fallback)
  let fpsFrames = 0;
  let fpsLast = performance.now();
  let fpsDisplay = 60;
  let proHudTick = 0;
  let lastProHudDrawMs = 0;

  function updateFpsCounter() {
    fpsFrames++;
    const now = performance.now();
    if (now - fpsLast >= 500) {
      fpsDisplay = Math.round((fpsFrames * 1000) / (now - fpsLast));
      fpsFrames = 0;
      fpsLast = now;
    }
  }

  function buildHudSnapshot(): PerfHudSnapshot {
    const sw = getSwitch();
    let memMiB = 0;
    try {
      const m: any = sw?.memoryUsage?.();
      const used = m?.usedHeapSize ?? m?.used;
      if (used) memMiB = Math.round(used / (1024 * 1024));
    } catch { /* ignore */ }
    const runtime = globalThis as any;
    const st = runtime.__drPerfStats;
    const vp = host.getViewport();
    const isGl = Boolean(host.getWebGLContext());
    const sceneName = st?.sceneName || runtime.SceneManager?._scene?.constructor?.name || 'none';
    return {
      engine: 'MV',
      backend: isGl ? 'WebGL2' : (host.isDirectGpu() ? '2D GPU' : '2D'),
      // __drPerfStats is only refreshed while the Pro HUD is active; Basic must use the live counter or it
      // shows the last Pro value frozen after switching Pro -> Basic.
      fps: hudMode === 'pro' ? (st?.fps ?? fpsDisplay) : fpsDisplay,
      frameMs: hudMode === 'pro' && st?.frameMs ? st.frameMs : (fpsDisplay > 0 ? 1000 / fpsDisplay : 16.7),
      updateMs: st?.updateMs,
      renderMs: st?.renderMs,
      ticksPerFrame: st?.ticksPerFrame,
      sceneName,
      displayMode: host.getDisplayMode(),
      filterMode: isGl ? undefined : host.getFilterMode(),
      gameW: vp.gw,
      gameH: vp.gh,
      vpW: vp.w,
      vpH: vp.h,
      memMiB,
      map: st?.map ?? null,
      gl: st?.gl ?? null,
      frameHistory: st?.frameHistory,
      frameHistoryHead: st?.frameHistoryHead,
    };
  }

  function drawHud(ctx: any, ui = 1) {
    if (hudMode === 'off') return;
    drawPerfHud(ctx, hudMode, buildHudSnapshot(), ui);
  }

  // The HUD only occupies the top-left corner, so it is rasterized into a small cached canvas that is
  // redrawn only when its content changes (Pro: every 250ms, Basic: when the FPS number changes).
  // Previously the 2D path re-rasterized all HUD text every frame and the WebGL path re-uploaded a
  // full game-resolution (e.g. 1024x768) canvas 4x/sec, which cost 10-30 FPS while the HUD was visible.
  const HUD_MAX_W = 640;
  const HUD_MAX_H = 176;
  let hudCanvas: any = null;
  let hudCtx: any = null;
  let hudKey = '';

  function hudContentKey(): string {
    if (hudMode === 'pro') {
      const now = performance.now();
      if (now - lastProHudDrawMs >= 250) {
        lastProHudDrawMs = now;
        proHudTick++;
      }
      return `pro|${proHudTick}|${host.getDisplayMode()}`;
    }
    return `basic|${fpsDisplay}|${host.getDisplayMode()}`;
  }

  /** Returns the cached HUD canvas (at `ui` pixels per 720p unit), redrawn only when its content changed. */
  function renderHudCached(ui: number): { canvas: any; changed: boolean } | null {
    if (hudMode === 'off' || typeof OffscreenCanvas === 'undefined') return null;
    const w = Math.ceil(HUD_MAX_W * ui);
    const h = Math.ceil(HUD_MAX_H * ui);
    if (!hudCanvas || hudCanvas.width !== w || hudCanvas.height !== h) {
      hudCanvas = new OffscreenCanvas(w, h);
      hudCtx = hudCanvas.getContext('2d');
      hudKey = '';
    }
    if (!hudCtx) return null;
    const key = hudContentKey();
    if (key === hudKey) return { canvas: hudCanvas, changed: false };
    hudKey = key;
    hudCtx.clearRect(0, 0, hudCanvas.width, hudCanvas.height);
    drawHud(hudCtx, ui);
    return { canvas: hudCanvas, changed: true };
  }

  function setOpen(next: boolean) {
    if (open === next) return;
    open = next;
    input.setOverlayOpen(open);
    page = 'main';
    if (open) {
      prevKeys = { up: true, down: true, left: true, right: true, a: true, b: true, x: true };
    } else {
      host.markLetterboxDirty();
    }
  }

  function items() {
    return [
      { label: 'Resume Game', run: () => { setOpen(false); } },
      {
        label: `Display Mode: ${host.getDisplayMode().toUpperCase()}`,
        run: () => {
          const idx = (DISPLAY_MODES.indexOf(host.getDisplayMode()) + 1) % DISPLAY_MODES.length;
          host.setDisplayMode(DISPLAY_MODES[idx]);
          log(`[overlay] displayMode -> ${DISPLAY_MODES[idx]}`);
        },
      },
      {
        label: `Scaling Filter: ${FILTER_LABELS[host.getFilterMode()]}`,
        run: () => {
          const idx = (FILTER_MODES.indexOf(host.getFilterMode()) + 1) % FILTER_MODES.length;
          host.setFilterMode(FILTER_MODES[idx]);
          log(`[overlay] filterMode -> ${FILTER_MODES[idx]}`);
        },
      },
      {
        label: `Input: ${STICK_MOUSE_LABELS[stickMouse.mode]}`,
        run: () => {
          releaseStickMouse(stickMouse, (globalThis as any).TouchInput);
          stickMouse.mode = nextStickMouseMode(stickMouse.mode);
          saveStickMouseSettings(game.gameDir, stickMouse, log);
          log(`[overlay] input -> ${STICK_MOUSE_LABELS[stickMouse.mode]}`);
        },
      },
      {
        label: 'Controls…',
        run: () => {
          page = 'controls';
          controls.reset();
        },
      },
      {
        label: `Performance HUD: ${HUD_MODE_LABELS[hudMode]}`,
        run: () => {
          hudMode = nextHudMode(hudMode);
          (globalThis as any).__drHudMode = hudMode;
          lastGlKey = '';
          host.markLetterboxDirty();
        },
      },
      {
        label: 'Run Garbage Collector (gc)',
        run: () => {
          try { (globalThis as any).gc?.(); log('[overlay] manual gc() triggered'); } catch { /* ignore */ }
        },
      },
      {
        label: 'Return to Game Select',
        run: () => {
          relaunchLoader(returnNroPath);
        },
      },
      {
        label: 'Exit to hbmenu (kaiHEN)',
        run: () => {
          log('[overlay] clean exit requested');
          getSwitch()?.exit();
        },
      },
    ];
  }

  /** ui: canvas pixels per 720p unit (the screen canvas: uiScale; the game canvas in WebGL: gameCanvasUiScale). */
  function drawMenu(ctx: any, ui: number) {
    const w = ctx.canvas?.width || 1280;
    const h = ctx.canvas?.height || 720;
    const accent = '#5c7cfa';
    const highlight = 'rgba(92, 124, 250, 0.32)';
    if (page === 'controls') {
      drawQuickMenuPanel(ctx, w, h, ui, controls.panel(accent, highlight));
      return;
    }
    drawQuickMenuPanel(ctx, w, h, ui, {
      title: `${game.title} - Switch 2 (MV)`,
      hint: 'A: Confirm  •  B / Minus: Resume  •  X: Menu  •  Y: Dash  •  ZL/ZR: Plugin Hotkeys',
      rows: items().map((it) => it.label),
      selected,
      footer: `Saves: ${game.saveDir}/`,
      accent,
      highlight,
    });
  }

  // WebGL games: the menu and the hold hint are drawn at screen resolution and shown over the whole screen
  let screenOverlay: ReturnType<typeof createScreenOverlay> | null = null;
  let lastGlKey = '';

  /** Draws (when `key` changed) and shows the screen-sized overlay. */
  function renderScreenOverlay(renderer: any, gw: number, gh: number, key: string, draw: (ctx: any, ui: number) => void) {
    const gl = host.getWebGLContext();
    const sw = gl?.drawingBufferWidth || (globalThis as any).screen?.width || 1280;
    const sh = gl?.drawingBufferHeight || (globalThis as any).screen?.height || 720;
    screenOverlay ??= createScreenOverlay((globalThis as any).PIXI);
    const so = screenOverlay.canvasFor(sw, sh);
    if (!so) return;
    if (so.fresh || key !== lastGlKey) {
      lastGlKey = key;
      so.ctx.clearRect(0, 0, sw, sh);
      draw(so.ctx, sw / 1280);
      screenOverlay.upload();
    }
    try { screenOverlay.render(renderer, gl, gw, gh, sw, sh); } catch { /* ignore */ }
  }

  // WebGL games: the HUD at screen resolution in the top-left corner
  let hudOverlay: ReturnType<typeof createScreenOverlay> | null = null;
  function renderHudOverlay(renderer: any, gw: number, gh: number) {
    const gl = host.getWebGLContext();
    const sw = gl?.drawingBufferWidth || (globalThis as any).screen?.width || 1280;
    const sh = gl?.drawingBufferHeight || (globalThis as any).screen?.height || 720;
    const ui = sw / 1280;
    hudOverlay ??= createScreenOverlay((globalThis as any).PIXI);
    const so = hudOverlay.canvasFor(Math.ceil(HUD_MAX_W * ui), Math.ceil(HUD_MAX_H * ui));
    if (!so) return;
    if (so.fresh) hudKey = '';
    const key = hudContentKey();
    if (key !== hudKey) {
      hudKey = key;
      so.ctx.clearRect(0, 0, so.canvas.width, so.canvas.height);
      drawHud(so.ctx, ui);
      hudOverlay.upload();
    }
    try { hudOverlay.render(renderer, gl, gw, gh, sw, sh); } catch { /* ignore */ }
  }

  return {
    isOpen: () => open,
    tickAndDraw() {
      const ctx = host.getScreenContext();
      const gl = !ctx ? host.getWebGLContext() : null;
      if (!ctx && !gl) return;

      updateFpsCounter();

      if (input.isMinusJustPressed()) {
        setOpen(!open);
        selected = 0;
      }

      if (open) {
        const held = readMenuKeys(input.pollGamepadRaw());
        const k = edgeKeys(held, prevKeys);
        prevKeys = held;
        if (page === 'controls') {
          if (controls.handle(k) === 'back') page = 'main';
        } else {
          const list = items();
          if (k.up) selected = (selected + list.length - 1) % list.length;
          if (k.down) selected = (selected + 1) % list.length;
          if (k.b) { setOpen(false); }
          else if (k.a) list[selected]?.run();
        }
      } else {
        prevKeys = { up: false, down: false, left: false, right: false, a: false, b: false, x: false };
      }

      const holdProgress = open ? 0 : input.getMinusHoldProgress();
      if (ctx) {
        if (!open && stickMouse.mode !== 'off' && !stickMouse.hidden && stickMouse.x >= 0) {
          const vp = host.getViewport();
          const ui = uiScale(ctx.canvas);
          drawPointerArrow(ctx, vp.x + (stickMouse.x * vp.w) / Math.max(1, vp.gw),
            vp.y + (stickMouse.y * vp.h) / Math.max(1, vp.gh), ui);
        }
        if (holdProgress > 0) {
          drawMinusHoldHint(ctx, ctx.canvas?.width || 1280, ctx.canvas?.height || 720, holdProgress, uiScale(ctx.canvas));
        }
        if (open) {
          drawMenu(ctx, uiScale(ctx.canvas));
        } else if (hudMode !== 'off') {
          const ui = uiScale(ctx.canvas);
          const cached = renderHudCached(ui);
          if (cached) {
            ctx.save();
            if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
            ctx.drawImage(cached.canvas, 0, 0);
            ctx.restore();
          } else {
            drawHud(ctx, ui);
          }
        }
        return;
      }

      // WebGL2 mode (Live2D / PixiJS v5 MV games): cache overlay texture & only re-upload when menu/HUD state changes
      if (!open && stickMouse.mode !== 'off' && !stickMouse.hidden) {
        const Gp = (globalThis as any).Graphics;
        const vp = host.getViewport();
        const sw = Number((globalThis as any).screen?.width) || 1280;
        if (Gp?._renderer) {
          renderPointerPixi((globalThis as any).PIXI, Gp._renderer, stickMouse,
            ((sw / 1280) * vp.gw) / Math.max(1, vp.w), renderOver);
        }
      }
      if (!open && holdProgress > 0) {
        // WebGL2 mode: draw the hold hint through the cached overlay texture (re-upload in 10 % steps)
        const Gr = (globalThis as any).Graphics;
        const r = Gr?._renderer;
        const gw0 = Gr?.width || 816;
        const gh0 = Gr?.height || 624;
        if (r) {
          renderScreenOverlay(r, gw0, gh0, `hold|${Math.round(holdProgress * 10)}`, (c, ui) =>
            drawMinusHoldHint(c, c.canvas.width, c.canvas.height, holdProgress, ui));
        }
        return;
      }
      if (!open && hudMode === 'off') {
        lastGlKey = '';
        return;
      }
      const Graphics = (globalThis as any).Graphics;
      const renderer = Graphics?._renderer;
      if (!renderer) return;
      const gw = Graphics?.width || 816;
      const gh = Graphics?.height || 624;

      if (!open) {
        // HUD only: small screen-resolution texture, re-uploaded only when its content changes
        lastGlKey = '';
        renderHudOverlay(renderer, gw, gh);
        return;
      }

      const key = `menu|${page}|${selected}|${controls.key()}|${host.getDisplayMode()}|${host.getFilterMode()}|${hudMode}|${stickMouse.mode}`;
      renderScreenOverlay(renderer, gw, gh, key, (c, ui) => drawMenu(c, ui));
    },
  };
}
