/**
 * Switch 2 in-game Quick Overlay Menu (Minus button) + optional FPS/Memory HUD.
 */
import type { BrowserHost, FilterMode } from './browser-host';
import type { GameEntry } from './games';
import type { InputBridge } from './input';
import { getSwitch } from './log';
import { uiScale } from './output-size';
import { drawMinusHoldHint, drawPerfHud, type PerfHudSnapshot } from './perf-hud';
import { createQuickMenu } from './quick-menu';
import { createScreenOverlay, renderOver } from './quick-menu-ui';
import { drawPointerArrow, pointerLeavesPicture, renderPointerPixi, stickMouse } from './stick-mouse';

export interface OverlayController {
  isOpen(): boolean;
  tickAndDraw(): void;
}

const FILTER_MODES: FilterMode[] = ['auto', 'nearest', 'bilinear', 'trilinear', 'bicubic'];

export function createOverlay(
  host: BrowserHost,
  input: InputBridge,
  game: GameEntry,
  returnNroPath?: string | null,
): OverlayController {
  const menu = createQuickMenu({
    engine: 'MV', runtime: globalThis as any, host, input, game, returnNroPath,
    filterModes: FILTER_MODES,
    hint: 'A: Confirm  •  B / Minus: Resume  •  X: Menu  •  Y: Dash  •  ZL/ZR: Plugin Hotkeys',
    accent: '#5c7cfa',
    highlight: 'rgba(92, 124, 250, 0.32)',
    onClose: () => host.markLetterboxDirty(),
    onHudMode: (mode) => {
      (globalThis as any).__drHudMode = mode;
      lastGlKey = '';
      host.markLetterboxDirty();
    },
  });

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
      fps: menu.hudMode() === 'pro' ? (st?.fps ?? fpsDisplay) : fpsDisplay,
      frameMs: menu.hudMode() === 'pro' && st?.frameMs ? st.frameMs : (fpsDisplay > 0 ? 1000 / fpsDisplay : 16.7),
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
    if (menu.hudMode() === 'off') return;
    drawPerfHud(ctx, menu.hudMode(), buildHudSnapshot(), ui);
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
    if (menu.hudMode() === 'pro') {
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
    if (menu.hudMode() === 'off' || typeof OffscreenCanvas === 'undefined') return null;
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
    isOpen: () => menu.isOpen(),
    tickAndDraw() {
      const ctx = host.getScreenContext();
      const gl = !ctx ? host.getWebGLContext() : null;
      if (!ctx && !gl) return;

      updateFpsCounter();

      if (input.isMinusJustPressed()) menu.toggle();
      menu.handleInput();
      const open = menu.isOpen();

      const holdProgress = open ? 0 : input.getMinusHoldProgress();
      if (ctx) {
        if (!open && stickMouse.mode !== 'off' && !stickMouse.hidden && stickMouse.x >= 0) {
          const vp = host.getViewport();
          const ui = uiScale(ctx.canvas);
          const px = vp.x + (stickMouse.x * vp.w) / Math.max(1, vp.gw);
          const py = vp.y + (stickMouse.y * vp.h) / Math.max(1, vp.gh);
          drawPointerArrow(ctx, px, py, ui);
          // The game never draws over the bars: have them cleaned next frame, or every arrow stays there.
          if (pointerLeavesPicture(px, py, ui, vp)) host.markLetterboxDirty();
        }
        if (holdProgress > 0) {
          drawMinusHoldHint(ctx, ctx.canvas?.width || 1280, ctx.canvas?.height || 720, holdProgress, uiScale(ctx.canvas));
        }
        // Same for the hold hint and the performance display: both reach into the bars and change their size.
        if (holdProgress > 0 || (!open && menu.hudMode() !== 'off')) host.markLetterboxDirty();
        if (open) {
          menu.draw(ctx, ctx.canvas?.width || 1280, ctx.canvas?.height || 720, uiScale(ctx.canvas));
        } else if (menu.hudMode() !== 'off') {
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
      if (!open && menu.hudMode() === 'off') {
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

      renderScreenOverlay(renderer, gw, gh, menu.key(), (c, ui) => menu.draw(c, c.canvas.width, c.canvas.height, ui));
    },
  };
}
