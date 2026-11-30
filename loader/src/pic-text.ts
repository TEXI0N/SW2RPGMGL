import { log } from './log';

const src = (fn: unknown): string => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');
// Control codes whose result never changes while the game runs
const STATIC_CODES = /\\(?:weaponico|weaponname|weapon|itemico|itemname|item|armor|skill|c|i)\[\d+\]|\\[{}]/gi;

/**
 * Ruins Seeker (NupuCommonEv) shows about a dozen HUD texts again on every frame through plugin commands; each runs
 * through some 20 plugins. A text that is already on screen unchanged does not need that. Also two scans that run
 * many times per tick. Only stock functions are replaced.
 */
export function installFastPicText(runtime: any): string[] {
  const done: string[] = [];
  const Interp = runtime.Game_Interpreter?.prototype;
  const picSrc = src(Interp?.SetPicStr);
  if (
    Interp && !Interp.__drPicText && picSrc.includes('"D_TEXT_SETTING", ["FONT"') && picSrc.includes('"D_TEXT", args') &&
    /showPicture\(PicNo, "", 0, setx, sety, 100, 100, opi, 0\)/.test(picSrc) &&
    typeof runtime.Game_Screen?.prototype?.clearDTextPicture === 'function'
  ) {
    Interp.__drPicText = true;
    const orig = Interp.SetPicStr;
    const shown = new WeakMap<object, string>(); // picture object -> what it was shown with
    Interp.SetPicStr = function (no: any, text: any, size: any, x: any, y: any, opacity: any) {
      const screen = runtime.$gameScreen;
      const o = opacity !== undefined ? opacity : 255;
      const s = String(text);
      const fixed = !s.includes('\\') || !s.replace(STATIC_CODES, '').includes('\\');
      // Settings made for this text before (background color, alignment, ...)
      const plain = fixed && screen && !screen.dTextValue && !screen.dTextBackColor && !screen.dTextAlign &&
        !screen.dTextRealTime && !screen.dWindowFrame;
      if (!plain) return orig.apply(this, arguments);
      const key = `${s}|${size}|${x}|${y}|${o}`;
      const old = screen.picture(no);
      if (
        old && shown.get(old) === key && old._x === x && old._y === y && old._opacity === o && old._scaleX === 100 &&
        old._scaleY === 100 && old._duration === 0 && old._blendMode === 0 && old._origin === 0 && !old._tone &&
        old._rotationSpeed === 0 && old._angle === 0
      ) {
        screen.clearDTextPicture();
        return undefined;
      }
      const res = orig.apply(this, arguments);
      const now = screen.picture(no);
      if (now && now !== old) shown.set(now, key);
      return res;
    };
    done.push('SetPicStr');
  }

  // Game_Map.isAnyEventStarting builds the event list and calls two functions per event
  const GMap = runtime.Game_Map?.prototype;
  const anySrc = src(GMap?.isAnyEventStarting).replace(/\s+/g, '');
  if (
    GMap && !GMap.__drAnyStarting &&
    /^function(?:isAnyEventStarting)?\(\)\{returnthis\.events\(\)\.some\(function\(event\)\{returnevent\.isStarting\(\);\}\);\}$/.test(anySrc) &&
    /^function(?:isStarting)?\(\)\{returnthis\._starting;\}$/.test(src(runtime.Game_Event?.prototype?.isStarting).replace(/\s+/g, ''))
  ) {
    GMap.__drAnyStarting = true;
    GMap.isAnyEventStarting = function () {
      const list = this._events;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e && e._starting) return true;
      }
      return false;
    };
    done.push('isAnyEventStarting');
  }

  // Game_Interpreter.requestImages walks a whole command list each time a common event is called
  const GI = runtime.Game_Interpreter;
  if (GI && typeof GI.requestImages === 'function' && !GI.__drRequestImages && src(GI.requestImages).includes('requestFace')) {
    GI.__drRequestImages = true;
    const orig = GI.requestImages;
    const last = new WeakMap<object, number>();
    GI.requestImages = function (list: any, common: any) {
      if (!list || typeof list !== 'object' || common) return orig.apply(this, arguments);
      const now = runtime.Graphics?.frameCount ?? 0;
      const at = last.get(list);
      if (at !== undefined && now >= at && now - at < 120) return undefined;
      last.set(list, now);
      return orig.apply(this, arguments);
    };
    done.push('requestImages');
  }
  if (done.includes('SetPicStr')) log(`[compat] unchanged HUD texts are not set up again (${done.join(', ')})`);
  return done;
}
