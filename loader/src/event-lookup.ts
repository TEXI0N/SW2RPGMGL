/**
 * Fast Game_Map.events / eventsXy / eventsXyNt / tileEventsXy / updateEvents, for MV and MZ. Stock code filters
 * the whole event list on every call, dozens of times per frame on maps with hundreds of events. Positions are
 * kept in a table per frame instead. Only stock functions are replaced (stock-source.ts), and:
 * - event positions changed by a plugin (bigger hitboxes: own pos / posNt) are asked through those functions;
 * - a plugin's own events() list is used instead of _events.
 */
import { isStock } from './stock-source';

interface Table {
  cells: Map<number, number[]>; // tile (or half-tile) -> indexes into list, in list order
  wide: number[]; // indexes of multi-tile events (_eventWidth > 1 || _eventHeight > 1), in list order
  list: any[];
  events: any[];
  length: number;
  frame: number;
}

const cellKey = (x: number, y: number): number => ((x & 0xffff) << 16) | (y & 0xffff);
const halfCellKey = (x: number, y: number): number =>
  (((Math.round(x * 2)) & 0xffff) << 16) | ((Math.round(y * 2)) & 0xffff);

function isHalfMovePos(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  const s = Function.prototype.toString.call(fn).replace(/\s+/g, '');
  return (
    s.includes('this._eventWidth||this._eventHeight') &&
    s.includes('_Game_CharacterBase_pos.apply(this,arguments)')
  );
}

/** Returns what was replaced, for the log. */
export function installFastEventLookup(runtime: any): string[] {
  const Map_ = runtime.Game_Map?.prototype;
  const Base = runtime.Game_CharacterBase?.prototype;
  if (!Map_ || Map_.__drEventLookup) return [];
  Map_.__drEventLookup = true;
  const Ev = runtime.Game_Event?.prototype;
  const done: string[] = [];

  const stockEvents = isStock('Game_Map.events', Map_.events);
  // the MZ part's per-frame cache around the stock events(): `_events` holds the same events
  const plainEvents = stockEvents || Map_.events?.__drStockEvents === true;
  const stockXy = isStock('Game_Map.eventsXy', Map_.eventsXy);
  const stockXyNt = isStock('Game_Map.eventsXyNt', Map_.eventsXyNt);
  const stockPos = Boolean(Base) && isStock('Game_CharacterBase.pos', Base.pos) && (!Ev || Ev.pos === Base.pos);
  const halfPos = !stockPos && Boolean(Base) && (!Ev || Ev.pos === Base.pos) && isHalfMovePos(Base.pos);
  const tablePos = stockPos || halfPos;
  const tablePosNt = tablePos && isStock('Game_CharacterBase.posNt', Base.posNt) && (!Ev || Ev.posNt === Base.posNt);
  const keyFn = halfPos ? halfCellKey : cellKey;

  if (stockEvents) {
    done.push('events');
    Map_.events = function () {
      const src = this._events;
      const out: any[] = [];
      for (let i = 0, len = src.length; i < len; i++) {
        const ev = src[i];
        if (ev) out.push(ev);
      }
      return out;
    };
  }
  const listOf = (gm: any): any[] => (stockEvents ? gm._events : gm.events());

  // ---- position table (a WeakMap, never on $gameMap: that object is saved) ----
  const tables = new WeakMap<object, Table>();
  const insertSorted = (arr: number[], index: number): void => {
    let at = arr.length;
    while (at > 0 && arr[at - 1] > index) at--;
    if (at === 0 || arr[at - 1] !== index) arr.splice(at, 0, index);
  };
  const place = (t: Table, ev: any, index: number): void => {
    if (halfPos && (ev._eventWidth || ev._eventHeight || ev._triggerExpansion)) {
      insertSorted(t.wide, index);
      return;
    }
    const key = keyFn(ev._x, ev._y);
    const cell = t.cells.get(key);
    if (!cell) {
      t.cells.set(key, [index]);
      return;
    }
    insertSorted(cell, index);
  };
  const isCurrent = (t: Table, gm: any): boolean =>
    t.frame === (runtime.Graphics?.frameCount ?? 0) && t.events === gm._events && t.length === gm._events.length;
  const tableOf = (gm: any): Table => {
    let t = tables.get(gm);
    if (t && isCurrent(t, gm)) return t;
    if (!t) {
      t = { cells: new Map(), wide: [], list: [], events: [], length: 0, frame: -1 };
      tables.set(gm, t);
    }
    t.cells.clear();
    t.wide.length = 0;
    t.events = gm._events;
    t.length = gm._events.length;
    t.list = listOf(gm);
    t.frame = runtime.Graphics?.frameCount ?? 0;
    for (let i = 0; i < t.list.length; i++) {
      const ev = t.list[i];
      if (ev) place(t, ev, i);
    }
    return t;
  };

  if (tablePos && (stockXy || stockXyNt)) {
    // An event that moves is added at its new tile at once, so a second one can't step there in the same frame.
    // (It stays listed at the old tile too; lookups compare the real position.)
    for (const name of ['setPosition', 'copyPosition', 'locate', 'moveStraight', 'moveDiagonally', 'jump']) {
      const orig = Base[name];
      if (typeof orig !== 'function') continue;
      Base[name] = function () {
        const res = orig.apply(this, arguments);
        const gm = runtime.$gameMap;
        const t = gm ? tables.get(gm) : undefined;
        if (t && isCurrent(t, gm)) {
          const i = t.list[this._eventId] === this ? this._eventId : t.list.indexOf(this);
          if (i >= 0) place(t, this, i);
        }
        return res;
      };
    }
  }

  const lookup = (useTable: boolean, through: boolean) => function (this: any, x: number, y: number): any[] {
    const out: any[] = [];
    if (useTable && this._events.length >= 16) {
      const t = tableOf(this);
      const cell = t.cells.get(keyFn(x, y));
      const wide = t.wide;
      if (wide.length === 0) {
        if (cell) {
          for (let i = 0; i < cell.length; i++) {
            const ev = t.list[cell[i]];
            if (ev && ev._x === x && ev._y === y && (through || !ev.isThrough())) out.push(ev);
          }
        }
        return out;
      }
      // Merge cell + wide in list-index order to match stock events().filter(...) order exactly.
      let ci = 0;
      let wi = 0;
      const clen = cell ? cell.length : 0;
      const wlen = wide.length;
      while (ci < clen || wi < wlen) {
        const takeCell = wi >= wlen || (ci < clen && cell![ci] < wide[wi]);
        if (takeCell) {
          const ev = t.list[cell![ci++]];
          if (ev && ev._x === x && ev._y === y && (through || !ev.isThrough())) out.push(ev);
        } else {
          const ev = t.list[wide[wi++]];
          if (ev && (through ? ev.pos(x, y) : ev.posNt(x, y))) out.push(ev);
        }
      }
      return out;
    }
    const list = listOf(this);
    for (let i = 0, len = list.length; i < len; i++) {
      const ev = list[i];
      if (ev && (through ? ev.pos(x, y) : ev.posNt(x, y))) out.push(ev);
    }
    return out;
  };
  if (stockXy) {
    done.push(tablePos ? (halfPos ? 'eventsXy (half-table)' : 'eventsXy (table)') : 'eventsXy');
    Map_.eventsXy = lookup(tablePos, true);
  }
  if (stockXyNt) {
    done.push(tablePosNt ? (halfPos ? 'eventsXyNt (half-table)' : 'eventsXyNt (table)') : 'eventsXyNt');
    Map_.eventsXyNt = lookup(tablePosNt, false);
  }
  // HalfMove.js: Game_Map.prototype.eventsXyUnitNt scans every event with event.posExpansionNt(x, y).
  // Use the half-tile spatial table (3x3 half-tile neighborhood = |dx|,|dy| < 1) + wide/expanded events.
  if (halfPos && typeof Map_.eventsXyUnitNt === 'function') {
    const unitSrc = Function.prototype.toString.call(Map_.eventsXyUnitNt).replace(/\s+/g, '');
    if (unitSrc.includes('posExpansionNt(x,y)') && unitSrc.includes('this.events().filter')) {
      done.push('eventsXyUnitNt (half-table)');
      Map_.eventsXyUnitNt = function (this: any, x: number, y: number): any[] {
        const out: any[] = [];
        if (this._events.length < 16) {
          const list = listOf(this);
          for (let i = 0, len = list.length; i < len; i++) {
            const ev = list[i];
            if (ev && ev.posExpansionNt(x, y)) out.push(ev);
          }
          return out;
        }
        const t = tableOf(this);
        const hx = Math.round(x * 2);
        const hy = Math.round(y * 2);
        const idxs: number[] = [];
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const cell = t.cells.get((((hx + dx) & 0xffff) << 16) | ((hy + dy) & 0xffff));
            if (cell) {
              for (let i = 0; i < cell.length; i++) idxs.push(cell[i]);
            }
          }
        }
        for (let i = 0; i < t.wide.length; i++) idxs.push(t.wide[i]);
        if (idxs.length > 1) idxs.sort((a, b) => a - b);
        let prev = -1;
        for (let i = 0; i < idxs.length; i++) {
          const idx = idxs[i];
          if (idx === prev) continue;
          prev = idx;
          const ev = t.list[idx];
          if (ev && ev.posExpansionNt(x, y)) out.push(ev);
        }
        return out;
      };
    }
  }

  if (isStock('Game_Map.tileEventsXy', Map_.tileEventsXy)) {
    done.push('tileEventsXy');
    Map_.tileEventsXy = function (x: number, y: number) {
      const src = this.tileEvents;
      const out: any[] = [];
      for (let i = 0, len = src.length; i < len; i++) {
        if (src[i].posNt(x, y)) out.push(src[i]);
      }
      return out;
    };
  }
  if (plainEvents && isStock('Game_Map.updateEvents', Map_.updateEvents)) {
    done.push('updateEvents');
    Map_.updateEvents = function () {
      const evs = this._events;
      // like the stock events() copy: an event added during the loop waits for the next frame
      for (let i = 0, len = evs.length; i < len; i++) {
        const ev = evs[i];
        if (ev) ev.update();
      }
      const ces = this._commonEvents;
      for (let i = 0, len = ces.length; i < len; i++) ces[i].update();
    };
  }
  // Asked several times per frame (may the player move, is an event running?): the stock code copies the whole
  // event list and calls a function per event each time.
  const stockStarting = Ev && isStock('Game_Event.isStarting', Ev.isStarting) ? Ev.isStarting : null;
  const starting = (ev: any): boolean => (ev.isStarting === stockStarting ? ev._starting : ev.isStarting());
  if (plainEvents && isStock('Game_Map.isAnyEventStarting', Map_.isAnyEventStarting)) {
    done.push('isAnyEventStarting');
    Map_.isAnyEventStarting = function () {
      const evs = this._events;
      for (let i = 0, len = evs.length; i < len; i++) {
        const ev = evs[i];
        if (ev && (ev.isStarting === stockStarting ? ev._starting : ev.isStarting())) return true;
      }
      return false;
    };
  }
  if (plainEvents && isStock('Game_Map.setupStartingMapEvent', Map_.setupStartingMapEvent)) {
    done.push('setupStartingMapEvent');
    Map_.setupStartingMapEvent = function () {
      const evs = this._events;
      for (let i = 0, len = evs.length; i < len; i++) {
        const ev = evs[i];
        if (ev && starting(ev)) {
          ev.clearStartingFlag();
          this._interpreter.setup(ev.list(), ev.eventId());
          return true;
        }
      }
      return false;
    };
  }
  return done;
}
