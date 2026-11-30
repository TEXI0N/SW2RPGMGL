import { log } from './log';

const src = (fn: unknown): string =>
  (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '').replace(/\s+/g, '');

/** Right after rmmz_core.js: lets the code below replace Tilemap.updateTransform even if a plugin wraps it. */
export function installMzTilemapTrampoline(runtime: any): void {
  const proto = runtime.Tilemap?.prototype;
  if (!proto || runtime.__drMzTmTrampoline || !Object.prototype.hasOwnProperty.call(proto, 'updateTransform')) return;
  const tramp: any = { impl: proto.updateTransform, fn: null };
  tramp.fn = proto.updateTransform = function () {
    return tramp.impl.apply(this, arguments);
  };
  runtime.__drMzTmTrampoline = tramp;
}

interface AnimTile { layer: any; at: number; n: number; tileId: number; dx: number; dy: number }

/** Paint an animated (A1) autotile and remember where its rects are, see updateAnimated. */
export function addAnimated(tm: any, layer: any, tileId: number, dx: number, dy: number, paint: any): any {
  if (tm._drCollect) return paint.call(tm, layer, tileId, dx, dy);
  const kids = layer.children && layer.children.length ? layer.children : null;
  const target = kids ? kids.find((k: any) => k.size() + 8 < runtimeMax(k)) : layer;
  const at = target ? target.size() : 0;
  const res = paint.call(tm, layer, tileId, dx, dy);
  const n = target ? target.size() - at : 0;
  if (n > 0 && tm._drAnim) tm._drAnim.push({ layer: target, at, n, tileId, dx, dy });
  else tm._drAnim = null; // unknown: full repaint
  return res;
}
const runtimeMax = (layer: any): number => layer.constructor?.MAX_SIZE ?? 16000;

/** The next animation frame of the water tiles: new source positions for their rects. false: paint everything. */
function updateAnimated(tm: any): boolean {
  const list: AnimTile[] | null = tm._drAnim;
  if (!list) return false;
  const out: number[][] = [];
  const collect = { children: [], size: () => 0, addRect: (...r: number[]) => { out.push(r); } };
  const keep = tm._drAnim;
  tm._drAnim = [];
  try {
    for (const t of list) {
      out.length = 0;
      tm._drCollect = true;
      tm._addAutotile(collect, t.tileId, t.dx, t.dy);
      if (out.length !== t.n || typeof t.layer._drTouch !== 'function' || t.at + t.n > t.layer.size()) return false;
      const rects: Float32Array = t.layer._drRects;
      for (let k = 0; k < t.n; k++) {
        const base = (t.at + k) * 7;
        const r = out[k];
        if (rects[base + 1] === r[1] && rects[base + 2] === r[2]) continue;
        rects[base + 1] = r[1];
        rects[base + 2] = r[2];
        t.layer._drTouch(t.at + k);
      }
    }
  } finally {
    tm._drCollect = false;
    tm._drAnim = keep;
  }
  return true;
}

const MAX_AREA_SCREENS = 3;
const MAX_LAYER_RECTS = 12000;

/**
 * MZ paints the whole visible map again whenever the camera crosses a tile (Haven: 33-38 ms per step). Painted tiles
 * stay valid when the layers are moved along, so only new rows and columns are painted; everything is painted again
 * on refresh, for animated tiles, or after about three screens. TF_Billboard's layers (one per screen row, sorted
 * between the characters) get a fixed map row each.
 */
export function installMzIncrementalTilemap(runtime: any): boolean {
  const proto = runtime.Tilemap?.prototype;
  const tramp = runtime.__drMzTmTrampoline;
  const ContainerUT = runtime.PIXI?.Container?.prototype?.updateTransform;
  // Stock layers (a plugin draws them itself) do not notice rects that are added later
  if (!runtime.Tilemap?.Layer?.prototype?.__drFastLayer) return false;
  if (!proto || !tramp || proto.__drMzIncPaint || typeof ContainerUT !== 'function') return false;
  const core = src(tramp.impl);
  const coreStock = core.includes('Math.ceil(this.origin.x)') && core.includes('this._lastStartX!==startX') &&
    core.includes('this._addAllSpots(startX,startY)') && core.includes('this._lowerLayer.x=startX*this.tileWidth-ox');
  const outer = proto.updateTransform;
  const outerSrc = src(outer);
  const tf = outer !== tramp.fn && outerSrc.includes('this._billboards[i]') &&
    outerSrc.includes('curItem.y=posY+$gameMap.tileHeight()*(i+1)') && outerSrc.includes('_Tilemap_updateTransform.apply(this,arguments)');
  if (!coreStock || (outer !== tramp.fn && !tf)) return false;
  const allSrc = src(proto._addAllSpots);
  const allStock = allSrc.includes('this._lowerLayer.clear()') && allSrc.includes('this._addSpot(startX,startY,x,y)');
  const allTf = tf && allSrc.includes('curItem.clear()') && allSrc.includes('_Tilemap_addAllSpots.apply(this,arguments)');
  if (!(allStock || allTf) || !src(proto._addSpot).includes('startX+x')) return false;
  proto.__drMzIncPaint = true;

  // Plugins ask for the map position of a tile that is being painted as if it were a point on the screen
  const withMap = (tm: any, originX: number, originY: number, paint: () => void) => {
    const gm = runtime.$gameMap;
    if (!gm || typeof gm.canvasToMapX !== 'function' || Object.prototype.hasOwnProperty.call(gm, 'canvasToMapX')) {
      paint();
      return;
    }
    const tw = tm.tileWidth;
    const th = tm.tileHeight;
    gm.canvasToMapX = (x: number) => gm.roundX(originX + Math.floor(x / tw));
    gm.canvasToMapY = (y: number) => gm.roundY(originY + Math.floor(y / th));
    try {
      paint();
    } finally {
      delete gm.canvasToMapX;
      delete gm.canvasToMapY;
    }
  };
  const full = (layer: any): boolean => {
    const kids = layer?.children;
    if (kids) for (let i = 0; i < kids.length; i++) if (kids[i].size?.() > MAX_LAYER_RECTS) return true;
    return false;
  };
  const addBillboard = (tm: any): any => {
    const like = tm._billboards[0];
    const b = new runtime.Tilemap.Layer();
    b.z = like.z;
    b.spriteId = like.spriteId;
    tm.addChild(b);
    tm._billboards.push(b);
    return b;
  };
  const billboard = (tm: any, p: any, row: number): any => {
    let b = p.rows.get(row);
    if (b) return b;
    b = tm._billboards.find((x: any) => x.__drRow === undefined) ?? addBillboard(tm);
    b.clear();
    b.__drRow = row;
    p.rows.set(row, b);
    return b;
  };

  tramp.impl = function (this: any) {
    const tw = this.tileWidth;
    const th = this.tileHeight;
    const ox = Math.ceil(this.origin.x);
    const oy = Math.ceil(this.origin.y);
    const startX = Math.floor((ox - this._margin) / tw);
    const startY = Math.floor((oy - this._margin) / th);
    const cols = Math.ceil((this.width + this._margin * 2) / tw) + 1;
    const rows = Math.ceil((this.height + this._margin * 2) / th) + 1;
    const boards = tf && Array.isArray(this._billboards) && this._billboards.length > 0;
    let p = this.__drPaint;
    const paintAll = () => {
      if (boards) {
        // The plugin has none for the rows below the screen, which stay painted here
        while (this._billboards.length < rows) addBillboard(this);
        for (const b of this._billboards) {
          b.clear();
          b.__drRow = undefined;
        }
      }
      withMap(this, startX, startY, () => this._addAllSpots(startX, startY));
      p = this.__drPaint = {
        ox: startX, oy: startY, x0: startX, y0: startY, x1: startX + cols, y1: startY + rows, cols, rows_: rows, rows: new Map(),
      };
      if (boards) {
        for (let i = 0; i < this._billboards.length && i < rows; i++) {
          this._billboards[i].__drRow = startY + i;
          p.rows.set(startY + i, this._billboards[i]);
        }
      }
      this._needsRepaint = false;
    };
    const animated = this._lastAnimationFrame !== this.animationFrame && this._drHasAnimTiles !== false &&
      (this._needsRepaint || !p || !updateAnimated(this));
    if (this._needsRepaint || !p || p.cols !== cols || p.rows_ !== rows || animated) {
      paintAll();
    } else if (startX < p.x0 || startY < p.y0 || startX + cols > p.x1 || startY + rows > p.y1) {
      const x0 = Math.min(p.x0, startX);
      const y0 = Math.min(p.y0, startY);
      const x1 = Math.max(p.x1, startX + cols);
      const y1 = Math.max(p.y1, startY + rows);
      if ((x1 - x0) * (y1 - y0) > cols * rows * MAX_AREA_SCREENS || full(this._lowerLayer) || full(this._upperLayer)) {
        paintAll();
      } else {
        const own = this._billboards;
        withMap(this, p.ox, p.oy, () => {
          try {
            for (let my = y0; my < y1; my++) {
              const painted = my >= p.y0 && my < p.y1;
              if (boards) {
                this._billboards = own;
                const only: any[] = [];
                only[my - p.oy] = billboard(this, p, my);
                this._billboards = only;
              }
              for (let mx = x0; mx < x1; mx++) {
                if (painted && mx >= p.x0 && mx < p.x1) {
                  mx = p.x1 - 1; // skip what is painted already
                  continue;
                }
                this._addSpot(p.ox, p.oy, mx - p.ox, my - p.oy);
              }
            }
          } finally {
            if (boards) this._billboards = own;
          }
        });
        p.x0 = x0;
        p.y0 = y0;
        p.x1 = x1;
        p.y1 = y1;
      }
    }
    this._lastAnimationFrame = this.animationFrame;
    this._lastStartX = startX;
    this._lastStartY = startY;
    const lx = p.ox * tw - ox;
    const ly = p.oy * th - oy;
    this._lowerLayer.x = lx;
    this._lowerLayer.y = ly;
    this._upperLayer.x = lx;
    this._upperLayer.y = ly;
    if (boards) {
      for (let i = 0; i < this._billboards.length; i++) {
        const b = this._billboards[i];
        const row = b.__drRow;
        if (row === undefined) continue; // empty (Tilemap.Layer draws whether it is visible or not)
        b.x = lx;
        b.y = (row + 1) * th - oy;
      }
    }
    this._sortChildren();
    ContainerUT.call(this);
  };
  log(`[compat] incremental tilemap painting enabled (MZ${tf ? ', TF_Billboard' : ''})`);
  return true;
}
