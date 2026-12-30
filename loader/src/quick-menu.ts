/**
 * The Minus (-) Quick Menu of MV and MZ: rows, navigation, the Controls page and drawing. Showing it on screen
 * (2D canvas or WebGL) and the performance HUD stay with each engine.
 */
import { FILTER_LABELS, type BrowserHost, type DisplayMode, type FilterMode } from './browser-host';
import type { GameEntry } from './games';
import type { InputBridge } from './input';
import { getSwitch, isAdvancedLog, log } from './log';
import { HUD_MODE_LABELS, nextHudMode, type HudMode } from './perf-hud';
import { createControlsPage, drawQuickMenuPanel, edgeKeys, readMenuKeys } from './quick-menu-ui';
import { nextStickMouseMode, releaseStickMouse, saveStickMouseSettings, STICK_MOUSE_LABELS, stickMouse } from './stick-mouse';
import { changeVolume, saveVolume, toggleMute, volume, volumeAvailable } from './volume';

const DISPLAY_MODES: DisplayMode[] = ['fit', 'pixel', 'stretch'];

export interface QuickMenuOptions {
  engine: 'MV' | 'MZ';
  runtime: Record<string, any>;
  host: BrowserHost;
  input: InputBridge;
  game: GameEntry;
  returnNroPath?: string | null;
  filterModes: FilterMode[];
  hint: string;
  accent: string;
  highlight: string;
  /** A setting changed: cached overlay pictures are out of date. */
  onChange?: () => void;
  onHudMode?: (mode: HudMode) => void;
  onClose?: () => void;
}

export interface QuickMenu {
  isOpen(): boolean;
  hudMode(): HudMode;
  toggle(): void;
  /** Once per frame, open or not. */
  handleInput(): void;
  /** Changes whenever the menu looks different. */
  key(): string;
  draw(ctx: any, w: number, h: number, ui: number): void;
}

const allKeys = (down: boolean) => ({ up: down, down, left: down, right: down, a: down, b: down, x: down });

export function createQuickMenu(o: QuickMenuOptions): QuickMenu {
  const { host, input, game } = o;
  const tag = o.engine === 'MZ' ? '[mz-overlay]' : '[overlay]';
  const controls = createControlsPage(game.gameDir, log);
  let open = false;
  let hudMode: HudMode = 'off';
  let selected = 0;
  let page: 'main' | 'controls' = 'main';
  // keys held when the menu opened (or on the last frame) do nothing until released
  let prevKeys = allKeys(true);

  let openedAt = 0;
  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    // Advanced log: the game is paused meanwhile, so a long frame right after "closed" is this time (MV counts it
    // as "other" in [mv-hitch]); MZ does not time the frames while it is open.
    if (isAdvancedLog()) {
      if (open) {
        openedAt = Date.now();
        log(`${tag} quick menu opened`);
      } else {
        log(`${tag} quick menu closed after ${((Date.now() - openedAt) / 1000).toFixed(1)} s`);
      }
    }
    input.setOverlayOpen(open);
    page = 'main';
    if (open) prevKeys = allKeys(true);
    else {
      saveVolume(game.gameDir, log);
      o.onClose?.();
    }
    o.onChange?.();
  }

  const filter = (): FilterMode => (o.filterModes.includes(host.getFilterMode()) ? host.getFilterMode() : 'auto');

  function returnToLauncher(): void {
    const sw = getSwitch();
    try {
      if (o.returnNroPath && typeof sw?.Application === 'function') {
        log(`${tag} returning to launcher NRO -> ${o.returnNroPath}`);
        new sw.Application(o.returnNroPath).launch();
        return;
      }
      if (typeof sw?.Application?.self?.launch === 'function') {
        log(`${tag} relaunching SW2RPGMGL -> Game Select`);
        sw.Application.self.launch();
        return;
      }
    } catch (err) {
      log(`${tag} launcher handoff failed (${String(err)}), exiting`);
    }
    sw?.exit();
  }

  interface Row {
    label: string;
    /** A */
    run: () => void;
    /** Left (-1) / Right (1) */
    change?: (dir: number) => void;
    hint?: string;
  }

  const volumeRow = (at: number): Row => {
    const v = volume.percent ? `${volume.percent}%` : 'Off';
    return {
      label: `Volume: ${selected === at ? `<  ${v}  >` : v}`,
      run: toggleMute,
      change: changeVolume,
      hint: 'Left / Right: Volume  •  A: Mute  •  B / Minus: Resume',
    };
  };

  const items = (): Row[] => [
    { label: 'Resume Game', run: () => setOpen(false) },
    {
      label: `Display Mode: ${host.getDisplayMode().toUpperCase()}`,
      run: () => {
        const next = DISPLAY_MODES[(DISPLAY_MODES.indexOf(host.getDisplayMode()) + 1) % DISPLAY_MODES.length];
        host.setDisplayMode(next);
        log(`${tag} displayMode -> ${next}`);
      },
    },
    {
      // WebGL games: Auto (the game's own choice), Crisp or Smooth (browser-host.ts texParameteri)
      label: `Scaling Filter: ${FILTER_LABELS[filter()]}`,
      run: () => {
        const next = o.filterModes[(o.filterModes.indexOf(host.getFilterMode()) + 1) % o.filterModes.length];
        host.setFilterMode(next);
        log(`${tag} filterMode -> ${next}`);
      },
    },
    ...(volumeAvailable() ? [volumeRow(3)] : []),
    {
      label: `Input: ${STICK_MOUSE_LABELS[stickMouse.mode]}`,
      run: () => {
        releaseStickMouse(stickMouse, o.runtime.TouchInput);
        stickMouse.mode = nextStickMouseMode(stickMouse.mode);
        saveStickMouseSettings(game.gameDir, stickMouse, log);
        log(`${tag} input -> ${STICK_MOUSE_LABELS[stickMouse.mode]}`);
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
        o.onHudMode?.(hudMode);
      },
    },
    {
      label: 'Run Garbage Collector (gc)',
      run: () => {
        try { o.runtime.gc?.(); log(`${tag} manual gc() triggered`); } catch { /* ignore */ }
      },
    },
    { label: 'Return to Game Select', run: returnToLauncher },
    {
      label: 'Exit to hbmenu (kaiHEN)',
      run: () => {
        log(`${tag} clean exit requested`);
        getSwitch()?.exit();
      },
    },
  ];

  return {
    isOpen: () => open,
    hudMode: () => hudMode,
    toggle() {
      setOpen(!open);
      selected = 0;
    },
    handleInput() {
      if (!open) {
        prevKeys = allKeys(false);
        return;
      }
      const held = readMenuKeys(input.pollGamepadRaw());
      const k = edgeKeys(held, prevKeys);
      prevKeys = held as typeof prevKeys;
      if (page === 'controls') {
        if (controls.handle(k) === 'back') page = 'main';
        return;
      }
      const list = items();
      if (k.up) selected = (selected + list.length - 1) % list.length;
      if (k.down) selected = (selected + 1) % list.length;
      if (k.up || k.down || (k.a && !list[selected]?.change)) saveVolume(game.gameDir, log);
      if (k.b) setOpen(false);
      else if ((k.left || k.right) && list[selected]?.change) {
        list[selected].change!(k.left ? -1 : 1);
        o.onChange?.();
      } else if (k.a) {
        list[selected]?.run();
        o.onChange?.();
      }
    },
    // every row's text is part of the key, so changing any setting redraws the menu
    key: () => `menu|${page}|${selected}|${controls.key()}|${items().map((it) => it.label).join('|')}`,
    draw(ctx, w, h, ui) {
      drawQuickMenuPanel(ctx, w, h, ui, page === 'controls'
        ? controls.panel(o.accent, o.highlight)
        : {
            title: `${game.title} - Switch 2 (${o.engine})`,
            hint: items()[selected]?.hint ?? o.hint,
            rows: items().map((it) => it.label),
            selected,
            footer: `Saves: ${game.saveDir}/`,
            accent: o.accent,
            highlight: o.highlight,
          });
    },
  };
}
