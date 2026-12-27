/**
 * MZ closes the target / skill / item windows of a battle again in every update while a message is shown, although
 * they are closed already. Plugins redraw a lot each time a window's selection is set (Moonlight Cornelia: target
 * cursor names and turn order list, 26 ms per frame). Closing a window that is still closed is skipped; other windows
 * plugins close in the same place run as before.
 */
const CLASSES = ['Window_BattleActor', 'Window_BattleEnemy', 'Window_BattleSkill', 'Window_BattleItem'];

export function installClosedBattleWindows(runtime: any, log: (msg: string) => void): boolean {
  const SP = runtime.Scene_Battle?.prototype;
  if (!SP || typeof SP.hideSubInputWindows !== 'function' || SP.__drClosedWindows) return false;
  const protos = CLASSES.map((c) => runtime[c]?.prototype);
  if (protos.some((p) => !p || typeof p.hide !== 'function' || typeof p.deactivate !== 'function')) return false;
  SP.__drClosedWindows = true;

  let closing = false;
  let said = false;
  /** Window -> its selection after it was closed */
  const closed = new WeakMap<object, unknown>();
  const still = (w: any): boolean =>
    closing && !w.active && w.visible === false && closed.has(w) && closed.get(w) === w._index;

  for (const P of protos) {
    for (const key of ['deactivate', 'hide']) {
      const own = Object.prototype.hasOwnProperty.call(P, key) ? P[key] : null;
      const base = Object.getPrototypeOf(P);
      P[key] = function (this: any) {
        if (still(this)) {
          if (!said) {
            said = true;
            log('[mz-compat] battle windows that are closed already are not closed again');
          }
          return undefined;
        }
        return (own ?? base[key]).apply(this, arguments);
      };
    }
    // opened or used in between: the next closing runs in full
    const show = P.show;
    P.show = function (this: any) {
      closed.delete(this);
      return show.apply(this, arguments);
    };
  }

  const orig = SP.hideSubInputWindows;
  SP.hideSubInputWindows = function (this: any) {
    const outer = closing;
    closing = true;
    try {
      return orig.apply(this, arguments);
    } finally {
      closing = outer;
      for (const w of [this._actorWindow, this._enemyWindow, this._skillWindow, this._itemWindow]) {
        if (!w) continue;
        if (!w.active && w.visible === false) closed.set(w, w._index);
        else closed.delete(w);
      }
      // what hide() of the target windows does besides closing: nobody stays selected
      runtime.$gameParty?.select?.(null);
      runtime.$gameTroop?.select?.(null);
    }
  };
  return true;
}
