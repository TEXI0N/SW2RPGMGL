/**
 * Fast Game_Map.events / eventsXy / eventsXyNt / tileEventsXy / updateEvents, for MV and MZ. Stock code filters
 * the whole event list on every call, dozens of times per frame on maps with hundreds of events. Positions are
 * kept in a table per frame instead. Only stock functions are replaced (stock-source.ts), and:
 * - event positions changed by a plugin (bigger hitboxes: own pos / posNt) are asked through those functions;
 * - a plugin's own events() list is used instead of _events.
 */
import { isStock } from './stock-source';

interface Table {
  cells: Map<number, number[]>; // tile -> indexes into list, in list order
  list: any[];
  events: any[];
  length: number;
  frame: number;
}

const cellKey = (x: number, y: number): number => ((x & 0xffff) << 16) | (y & 0xffff);

/** Returns what was replaced, for the log. */
export function installFastEventLookup(runtime: any): string[] {
  const Map_ = runtime.Game_Map?.prototype;
  const Base = runtime.Game_CharacterBase?.prototype;
  if (!Map_ || Map_.__drEventLookup) return [];
  Map_.__drEventLookup = true;
  const Ev = runtime.Game_Event?.prototype;
  const done: string[] = [];

  const stockEvents = isStock('Game_Map.events', Map_.events);
  const stockXy = isStock('Game_Map.eventsXy', Map_.eventsXy);
  const stockXyNt = isStock('Game_Map.eventsXyNt', Map_.eventsXyNt);
  const stockPos = Boolean(Base) && isStock('Game_CharacterBase.pos', Base.pos) && (!Ev || Ev.pos === Base.pos);
  const stockPosNt = stockPos && isStock('Game_CharacterBase.posNt', Base.posNt) && (!Ev || Ev.posNt === Base.posNt);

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
  const place = (t: Table, ev: any, index: number): void => {
    const key = cellKey(ev._x, ev._y);
    const cell = t.cells.get(key);
    if (!cell) {
      t.cells.set(key, [index]);
      return;
    }
    let at = cell.length;
    while (at > 0 && cell[at - 1] > index) at--;
    if (at === 0 || cell[at - 1] !== index) cell.splice(at, 0, index);
  };
  const isCurrent = (t: Table, gm: any): boolean =>
    t.frame === (runtime.Graphics?.frameCount ?? 0) && t.events === gm._events && t.length === gm._events.length;
  const tableOf = (gm: any): Table => {
    let t = tables.get(gm);
    if (t && isCurrent(t, gm)) return t;
    if (!t) {
      t = { cells: new Map(), list: [], events: [], length: 0, frame: -1 };
      tables.set(gm, t);
    }
    t.cells.clear();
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

  if (stockPos && (stockXy || stockXyNt)) {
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
      const cell = t.cells.get(cellKey(x, y));
      if (cell) {
        for (let i = 0; i < cell.length; i++) {
          const ev = t.list[cell[i]];
          if (ev && ev._x === x && ev._y === y && (through || !ev.isThrough())) out.push(ev);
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
    done.push(stockPos ? 'eventsXy (table)' : 'eventsXy');
    Map_.eventsXy = lookup(stockPos, true);
  }
  if (stockXyNt) {
    done.push(stockPosNt ? 'eventsXyNt (table)' : 'eventsXyNt');
    Map_.eventsXyNt = lookup(stockPosNt, false);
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
  if (stockEvents && isStock('Game_Map.updateEvents', Map_.updateEvents)) {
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
  return done;
}
