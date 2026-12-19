/**
 * SAN_MapGenerator (random dungeons): a parallel common event calls `$gameMap.pickel()` every few frames
 * ("pickaxe": the tile in front of the player becomes floor). Each call rebuilds the walls and all six
 * tile layers of the whole map (refreshWallAndRoof + makeData): about 70 ms on the Switch, a stutter
 * every 3 frames, also when the tile in front was floor already.
 *
 * - Nothing changed: when the symbol map is exactly what the tile data was last built from, and the wall
 *   pass left it unchanged then, a new rebuild would write the same walls and tiles: it is skipped.
 * - A tile changed (digging): the wall pass runs over the whole map as before. The tile data of one cell
 *   (autoTileId, shadow) only reads symbols in its own column and the columns left and right of it, so only
 *   the columns next to a changed symbol get new tile data, with the plugin's own autoTileId.
 * Before anything is known (first call, new map, replaced data) the plugin's full rebuild runs.
 */

import { isStock } from './stock-source';

type LogFn = (msg: string) => void;

interface Built {
  snap: string[];   // symbol map, column by column, that the tile data was built from
  cols: number;
  rows: number;
  stable: boolean;  // the wall pass left the symbol map unchanged that time
  table: unknown;
  data: unknown;
  dataMap: unknown;
}

function snapshot(map: any[][], rows: number): string[] {
  const out: string[] = new Array(map.length * rows);
  let i = 0;
  for (let x = 0; x < map.length; x++) {
    const col = map[x];
    for (let y = 0; y < rows; y++) out[i++] = col[y];
  }
  return out;
}

/** Same size (rectangular, rows tall) as the snapshot? */
function sameShape(map: any[][], b: Built): boolean {
  if (map.length !== b.cols) return false;
  for (let x = 0; x < map.length; x++) if (!map[x] || map[x].length !== b.rows) return false;
  return true;
}

function sameAs(map: any[][], b: Built): boolean {
  let i = 0;
  for (let x = 0; x < map.length; x++) {
    const col = map[x];
    for (let y = 0; y < b.rows; y++) if (col[y] !== b.snap[i++]) return false;
  }
  return true;
}

export function installMapGenPickelSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.Game_MapGenerator?.prototype;
  if (!P || runtime.Imported?.SAN_AnalogMove) return false;
  for (const name of ['pickel', 'makeData', 'refreshWallAndRoof', 'autoTileId', 'shadow'] as const) {
    if (!isStock(`Game_MapGenerator.${name}`, P[name])) return false;
  }
  replacePickel(runtime, P, log);
  return true;
}

/** The replacement itself, without the stock checks (tests use their own small generator). */
export function replacePickel(runtime: Record<string, any>, P: any, log?: LogFn): void {
  const built = new WeakMap<object, Built>();
  let loggedSkip = false;
  let loggedCols = false;
  const rectRows = (map: any): number => {
    if (!Array.isArray(map) || map.length === 0 || !Array.isArray(map[0])) return -1;
    const rows = map[0].length;
    for (let x = 1; x < map.length; x++) if (!Array.isArray(map[x]) || map[x].length !== rows) return -1;
    return rows;
  };
  P.pickel = function (this: any) {
    const gm = runtime.$gameMap;
    const pl = runtime.$gamePlayer;
    this.notGroundToPass(gm.xWithDirection(pl.x, pl.direction()), gm.yWithDirection(pl.y, pl.direction()));
    const map = this._symbolMap;
    const dm = runtime.$dataMap;
    const prev = built.get(this);
    const known = Boolean(prev && prev.table === this._symbolTable && prev.data === this._data && prev.dataMap === dm
      && Array.isArray(map) && sameShape(map, prev) && dm && dm.width === prev.cols && dm.height === prev.rows);
    if (known && prev!.stable && sameAs(map, prev!)) {
      if (!loggedSkip) {
        loggedSkip = true;
        log?.('[compat] SAN_MapGenerator: pickaxe on an unchanged map skips the rebuild of the whole map');
      }
      return;
    }
    const rows = rectRows(map);
    const before = rows >= 0 ? snapshot(map, rows) : null;
    this.refreshWallAndRoof();
    const after = rows >= 0 && rectRows(map) === rows ? snapshot(map, rows) : null;
    if (known && after) {
      // columns with a changed symbol since the tile data was built
      const cols = map.length;
      const dirty = new Uint8Array(cols);
      let any = false;
      for (let x = 0; x < cols; x++) {
        const base = x * rows;
        for (let y = 0; y < rows; y++) {
          if (after[base + y] !== prev!.snap[base + y]) { dirty[x] = 1; any = true; break; }
        }
      }
      if (any) {
        const width = dm.width;
        const height = dm.height;
        const data = this._data;
        for (let x = 0; x < cols; x++) {
          if (!(dirty[x] || (x > 0 && dirty[x - 1]) || (x + 1 < cols && dirty[x + 1]))) continue;
          for (let y = 0; y < rows; y++) {
            for (let z = 0; z < 6; z++) data[(z * height + y) * width + x] = this.autoTileId(x, y, z);
          }
        }
        if (!loggedCols) {
          loggedCols = true;
          log?.('[compat] SAN_MapGenerator: digging rebuilds only the map columns next to the dug tile');
        }
      }
    } else {
      this.makeData();
    }
    if (after && before) {
      let stable = true;
      for (let i = 0; i < after.length; i++) if (after[i] !== before[i]) { stable = false; break; }
      built.set(this, { snap: after, cols: map.length, rows, stable, table: this._symbolTable, data: this._data, dataMap: dm });
    } else {
      built.delete(this);
    }
  };
}
