/**
 * Fewer map refreshes for a variable that changes every frame (MV / MZ).
 *
 * Every variable change refreshes the whole map (stock Game_Variables#onChange -> $gameMap.requestRefresh()): each
 * event checks all its pages again. A game that keeps a clock in a variable (one game: the time of day in ms, set
 * every frame) refreshes the map every frame. Here a variable that has changed in every frame for half a second and
 * is used by no page condition on the current map only marks the refresh as pending; it is done at most every 10th
 * frame. Every other refresh (switches, other variables, a plugin's own requestRefresh) still happens at once, and
 * counts as the pending one. Plugins that hide or show events in Game_Event#refresh by their own state still see a
 * refresh several times a second.
 */

type LogFn = (msg: string) => void;

/** Frames in a row a variable must change in before its refreshes are spread out. */
export const HOT_STREAK = 30;
/** At most one refresh for such variables per this many frames. */
export const REFRESH_EVERY = 10;

const STOCK_ON_CHANGE = /^function\(\)\{\$gameMap\.requestRefresh\(\);?\}$/;

function normalized(fn: unknown): string {
  return typeof fn === 'function' ? Function.prototype.toString.call(fn).replace(/\s+/g, '') : '';
}

/** Variable ids used by page conditions of the map's events. */
export function conditionVariables(dataMap: any): Set<number> {
  const out = new Set<number>();
  for (const ev of dataMap?.events ?? []) {
    for (const page of ev?.pages ?? []) {
      const c = page?.conditions;
      if (c?.variableValid) out.add(Number(c.variableId));
    }
  }
  return out;
}

export function installMapRefreshThrottle(runtime: Record<string, any>, log?: LogFn): boolean {
  const GV = runtime.Game_Variables?.prototype;
  const GM = runtime.Game_Map?.prototype;
  if (!GV || !GM || GV.__drRefreshThrottle) return false;
  if (!STOCK_ON_CHANGE.test(normalized(GV.onChange))) return false; // a plugin's own onChange: left alone
  if (typeof GV.setValue !== 'function' || typeof GM.update !== 'function' || typeof GM.refresh !== 'function') return false;
  GV.__drRefreshThrottle = true;

  const frame = (): number => Number(runtime.Graphics?.frameCount) || 0;
  let current = 0; // the variable being set (setValue -> onChange)
  const lastFrame = new Map<number, number>();
  const streak = new Map<number, number>();
  const logged = new Set<number>();
  let pending = false;
  let lastRefresh = -1e9;
  let condMap: any = null;
  let condVars = new Set<number>();

  const throttled = (id: number): boolean => {
    const f = frame();
    const prev = lastFrame.get(id);
    if (prev !== f) {
      streak.set(id, prev === f - 1 ? (streak.get(id) ?? 0) + 1 : 1);
      lastFrame.set(id, f);
    }
    if ((streak.get(id) ?? 0) < HOT_STREAK) return false;
    const dataMap = runtime.$dataMap;
    if (dataMap !== condMap) {
      condMap = dataMap;
      condVars = conditionVariables(dataMap);
    }
    if (condVars.has(id)) return false;
    if (!logged.has(id) && logged.size < 4) {
      logged.add(id);
      const name = runtime.$dataSystem?.variables?.[id];
      log?.(`[compat] map refresh: variable ${id}${name ? ` (${name})` : ''} changes every frame and is in no page ` +
        `condition: its map refresh at most every ${REFRESH_EVERY} frames`);
    }
    return true;
  };

  const origSet = GV.setValue;
  GV.setValue = function (this: any, id: any, value: any) {
    const prev = current;
    current = Number(id) || 0;
    try {
      return origSet.apply(this, arguments as any);
    } finally {
      current = prev;
    }
  };
  GV.onChange = function () {
    if (current && throttled(current)) {
      pending = true;
      return;
    }
    runtime.$gameMap?.requestRefresh?.();
  };

  const origRefresh = GM.refresh;
  GM.refresh = function (this: any) {
    pending = false;
    lastRefresh = frame();
    return origRefresh.apply(this, arguments as any);
  };
  const origUpdate = GM.update;
  GM.update = function (this: any) {
    if (pending && frame() - lastRefresh >= REFRESH_EVERY) {
      pending = false;
      this.requestRefresh();
    }
    return origUpdate.apply(this, arguments as any);
  };
  return true;
}
