/**
 * TSR_Mirror 1.14 looks for a mirror for every character in every frame: up the whole column of the map, and 25
 * tiles around it, reading the map note each time (125 events: 11,000 tile lookups, 35 ms per frame). The answer
 * depends only on the tile: it is kept per tile, until the map or its regions change.
 */
import { normalizedSource } from './stock-source';

/** The plugin's functions (string table resolved, names of variables left out). */
const PLUGIN: Record<string, string> = {
  checkMirrorTiles: "function(_,_){const_=_;if(this.isFrontOfMirror(_,_)){const_=this.calcMirrorHeight(_,_);returnthis.isNearMirrorTile(_,_,_);}return![];}",
  isFrontOfMirror: "function(_,_){const_=_;returnthis.isMirrorColumn(_,_);}",
  isMirrorColumn: "function(_,_){const_=_;for(let_=_;_>0x0;_--){if($gameMap.isFrontMirrorTile(_,_))return!![];}return![];}",
  isNearReflectTile: "function(_,_){const_=_,_=$gameMap.roundXWithDirection(_,0x4),_=$gameMap.roundXWithDirection(_,0x6),_=$gameMap.roundXWithDirection(_,0x4),_=$gameMap.roundXWithDirection(_,0x6);returnthis.checkReflectY(_,_)||this.checkReflectY(_,_)||this.checkReflectY(_,_)||this.checkReflectY(_,_)||this.checkReflectY(_,_);}",
  checkReflectY: "function(_,_){const_=_,_=this.checkMapMirrorInfos(_,_),_=_?\"regionId\":TSR.mirror._reflectInfo[0x0],_=_?parseInt(_[0x0]):TSR.mirror._reflectInfo[0x1];return$gameMap[_](_,_)===_||$gameMap[_](_,_-0x1)===_||$gameMap[_](_,_-0x2)===_||$gameMap[_](_,_+0x1)===_||$gameMap[_](_,_+0x2)===_;}",
  checkMapMirrorInfos: "function(_,_){const_=_;for(let_=-0x2;_<0x2;_++){ar=DataManager.getMapMirrorInfos($gameMap.regionId(_,_+_));if(ar)returnthis.setCurrentMirrorInfo(ar),ar;}returnthis.setCurrentMirrorInfo(![]),![];}",
  setCurrentMirrorInfo: "function(_){const_=_;this._currentMirrorInfo=_;}",
  isFrontMirrorTile: "function(_,_){const_=_,_=TSR.mirror._mirrorInfo[0x0],_=TSR.mirror._mirrorInfo[0x1];returnthis[_](_-0x1,_)===_||this[_](_+0x1,_)===_||this[_](_,_)===_;}",
  getMapMirrorInfos: "function(_){const_=_;if(!$dataMap)return0x0;const_=/<(?:FLOORMIRRORINFO|FLOORMIRROR):[]*(.*(?:\\s*,\\s*\\d+)*)>/i,_=$dataMap.note.toString().split(/[\\r\\n]+/);for(let_=0x0;_<_.length;_++){const_=_[_];if(_.match(_)&&parseInt(RegExp['$1'])===_){const_=_[_].slice(_[_].indexOf(':')+0x1,_[_].indexOf('>')).split(',');if(parseInt(_[0x0])===_)return_;}}return0x0;}",
};
const STOCK: Record<string, string> = {
  regionId: 'function(x,y){returnthis.isValid(x,y)?this.tileId(x,y,5):0;}',
  isValid: 'function(x,y){returnx>=0&&x<this.width()&&y>=0&&y<this.height();}',
  width: 'function(){return$dataMap.width;}',
  height: 'function(){return$dataMap.height;}',
  roundX: 'x=>this.isLoopHorizontal()?x.mod(this.width()):x',
  roundXWithDirection: 'function(x,d){returnthis.roundX(x+(d===6?1:d===4?-1:0));}',
};
const TILE_ID = [
  'function(x,y,z){width=$dataMap.width;height=$dataMap.height;return$dataMap.data[(z*height+y)*width+x]||0;}',
  // SAN_MapGenerator: the generated maps keep the old way
  'function(x,y,z){if(this.isGenegratedMap()){returnthis._mapGenerator.tileId(x,y,z);}returnSanshiro.Game_MapGenerator.Game_Map_tileId.call(this,x,y,z);}',
];

const pluginSource = (fn: unknown): string => typeof fn !== 'function' ? '' : Function.prototype.toString.call(fn)
  .replace(/\[(['"])(\w+)\1\]/g, '.$2').replace(/_0x\w+/g, '_').replace(/\s+/g, '');
const loose = (s: string): string => s.replace(/;\}/g, '}');

type Tables = {
  map: any; data: any; note: any; w: number; h: number; scroll: any; params: string; frame: any;
  regions: ArrayLike<number>;
  /** 0 = not known, 1 = no mirror in this column, 2 = there is one (the plugin's own way) */
  column: Uint8Array;
  /** 0 = not known, 1 = the plugin's own way, 2 = no floor mirror, 3 = floor mirror without map settings */
  floor: Uint8Array;
};

export function installMirrorCheck(runtime: any, log: (msg: string) => void): boolean {
  const T = runtime.TSR?.mirror;
  const CP = runtime.Game_Character?.prototype;
  const MP = runtime.Game_Map?.prototype;
  if (!T || typeof CP?.checkMirrorTiles !== 'function' || !MP || CP.__drMirrorCheck) return false;
  const changed = Object.keys(PLUGIN).filter((k) => {
    const owner = k === 'isFrontMirrorTile' ? MP : k === 'getMapMirrorInfos' ? runtime.DataManager : CP;
    return pluginSource(owner?.[k]) !== PLUGIN[k];
  });
  for (const k of Object.keys(STOCK)) if (loose(normalizedSource(MP[k])) !== loose(STOCK[k])) changed.push(k);
  if (!TILE_ID.some((s) => loose(s) === loose(normalizedSource(MP.tileId)))) changed.push('tileId');
  if (changed.length) {
    log(`[mz-compat] TSR_Mirror: normal way, other version or changed: ${changed.join(', ')}`);
    return false;
  }
  CP.__drMirrorCheck = true;

  let cur: Tables | null = null;
  const tables = (x: number, y: number): Tables | null => {
    const d = runtime.$dataMap;
    const g = runtime.$gameMap;
    if (!d || !d.data || !g || (typeof g.isGenegratedMap === 'function' && g.isGenegratedMap())) return null;
    const w = d.width;
    const h = d.height;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= w || y >= h) return null;
    const frame = runtime.Graphics?.frameCount;
    if (cur && cur.map === d && cur.data === d.data && cur.frame === frame && frame !== undefined) return cur;
    const m = T._mirrorInfo;
    const r = T._reflectInfo;
    if (m?.[0] !== 'regionId' || r?.[0] !== 'regionId') return null; // terrain tags depend on more than the map
    const params = `${m[1]},${r[1]}`;
    const from = 5 * w * h;
    const n = w * h;
    const data = d.data;
    let same = Boolean(cur) && cur!.map === d && cur!.data === data && cur!.note === d.note && cur!.w === w && cur!.h === h
      && cur!.scroll === d.scrollType && cur!.params === params;
    if (same) {
      const old = cur!.regions;
      for (let i = 0; i < n; i++) if (old[i] !== data[from + i]) { same = false; break; }
    }
    if (!same) {
      cur = {
        map: d, data, note: d.note, w, h, scroll: d.scrollType, params, frame,
        regions: data.slice(from, from + n), column: new Uint8Array(n), floor: new Uint8Array(n),
      };
    }
    cur!.frame = frame;
    return cur;
  };

  const checkMirrorTiles = CP.checkMirrorTiles;
  CP.checkMirrorTiles = function (this: any, x: number, y: number) {
    const t = tables(x, y);
    if (t) {
      const i = y * t.w + x;
      if (t.column[i] === 0) t.column[i] = this.isFrontOfMirror(x, y) ? 2 : 1;
      if (t.column[i] === 1) return false;
    }
    return checkMirrorTiles.call(this, x, y);
  };
  const isNearReflectTile = CP.isNearReflectTile;
  CP.isNearReflectTile = function (this: any, x: number, y: number) {
    const t = tables(x, y);
    if (!t) return isNearReflectTile.call(this, x, y);
    const i = y * t.w + x;
    if (t.floor[i] >= 2) {
      this.setCurrentMirrorInfo(false);
      return t.floor[i] === 3;
    }
    const res = isNearReflectTile.call(this, x, y);
    if (t.floor[i] === 0) t.floor[i] = this._currentMirrorInfo === false ? (res ? 3 : 2) : 1;
    return res;
  };
  log('[mz-compat] TSR_Mirror: mirrors are looked up once per tile');
  return true;
}
