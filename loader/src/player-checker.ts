/**
 * MZ: speed up inazuma/PlayerEventChecker's per-frame pre-checks.
 *
 * PlayerEventChecker.js calls checkEventTriggerHerePrev, checkEventTriggerTherePrev, and
 * checkEventTriggerTalkPrev every frame in Game_Player.updateVehicle (even commented by the author:
 * "NOTE: 事前チェックの処理は重いので改善したい"). Each frame it allocates 6 full-map event arrays via
 * $gameMap.events().filter()/forEach() just to collect 0-1 events whose start() was flagged.
 *
 * Here we collect flagged events directly in Game_Event.prototype.start (zero full-map scans) and
 * reject out-of-range events in checkEventTriggerTalkPrev with cheap coordinate math before calling
 * Iz.GlobalMap.IsNPC(e).
 */

type LogFn = (msg: string) => void;

export function installFastPlayerEventChecker(runtime: Record<string, any>, log?: LogFn): boolean {
  const GP = runtime.Game_Player?.prototype;
  const GE = runtime.Game_Event?.prototype;
  if (
    !GP || !GE || GP.__drFastEventChecker ||
    typeof GP.checkEventTriggerHerePrev !== 'function' ||
    typeof GP.checkEventTriggerTherePrev !== 'function' ||
    typeof GP.checkEventTriggerTalkPrev !== 'function' ||
    typeof GE.start !== 'function'
  ) {
    return false;
  }
  const hereSrc = Function.prototype.toString.call(GP.checkEventTriggerHerePrev).replace(/\s+/g, '');
  const thereSrc = Function.prototype.toString.call(GP.checkEventTriggerTherePrev).replace(/\s+/g, '');
  const talkSrc = Function.prototype.toString.call(GP.checkEventTriggerTalkPrev).replace(/\s+/g, '');
  if (
    !hereSrc.includes('_canStartEventOnlyHere') ||
    !thereSrc.includes('_canStartEventOnlyThere') ||
    !talkSrc.includes('Iz.GlobalMap.IsNPC')
  ) {
    return false;
  }

  GP.__drFastEventChecker = true;
  let collecting: any[] | null = null;

  const origStart = GE.start;
  GE.start = function (this: any) {
    const r = origStart.apply(this, arguments as any);
    if (collecting && this._canStart && !collecting.includes(this)) {
      collecting.push(this);
    }
    return r;
  };

  GP.checkEventTriggerHerePrev = function (this: any, triggers: number[]) {
    const gm = runtime.$gameMap;
    const found: any[] = [];
    const prev = collecting;
    collecting = found;
    gm._canStartEventOnlyHere = true;
    try {
      this.checkEventTriggerHere(triggers);
    } finally {
      gm._canStartEventOnlyHere = false;
      collecting = prev;
      for (let i = 0; i < found.length; i++) found[i]._canStart = false;
    }
    return found;
  };

  GP.checkEventTriggerTherePrev = function (this: any, triggers: number[]) {
    const gm = runtime.$gameMap;
    const found: any[] = [];
    const prev = collecting;
    collecting = found;
    gm._canStartEventOnlyThere = true;
    try {
      this.checkEventTriggerThere(triggers);
    } finally {
      gm._canStartEventOnlyThere = false;
      collecting = prev;
      for (let i = 0; i < found.length; i++) found[i]._canStart = false;
    }
    return found;
  };

  GP.checkEventTriggerTalkPrev = function (this: any) {
    const gm = runtime.$gameMap;
    const gp = runtime.$gamePlayer;
    const isNpc = runtime.Iz?.GlobalMap?.IsNPC;
    if (!gm?._events || !gp || typeof isNpc !== 'function') return [];
    const px = gp.x;
    const py = gp.y;
    const d = gp.direction();
    const evs = gm._events;
    const out: any[] = [];
    const maxDistSq = 1.3 * 1.3;
    for (let i = 0, len = evs.length; i < len; i++) {
      const e = evs[i];
      if (!e) continue;
      const ex = e.x;
      const ey = e.y;
      const dx = px - ex;
      const dy = py - ey;
      if (dx * dx + dy * dy > maxDistSq) continue;
      if (d === 4 || d === 6) {
        if (ey < py - 0.5 || ey > py + 0.5) continue;
        if (d === 4 ? dx < 0 : ex - px < 0) continue;
      } else if (d === 2 || d === 8) {
        if (ex < px - 0.5 || ex > px + 0.5) continue;
        if (d === 2 ? ey - py < 0 : dy < 0) continue;
      }
      if (isNpc(e)) out.push(e);
    }
    return out;
  };

  log?.('[mz-compat] PlayerEventChecker: fast zero-scan pre-check enabled');
  return true;
}
