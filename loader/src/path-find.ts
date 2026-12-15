/**
 * `Game_Character.prototype.findDirectionTo` (A*) with typed arrays instead of object and array lists, for MV
 * and MZ: both ship the same algorithm. Same neighbour order, tie-breaking and result as the stock code; it
 * still calls the game's own canPass / distance / roundX, so plugins changing those keep working.
 */

/** True for the stock MV / MZ function, false for plugin versions (8 directions, other cost rules). */
export function isStockFindDirectionTo(fn: any): boolean {
  if (typeof fn !== 'function') return false;
  const src = Function.prototype.toString.call(fn);
  return src.length < 3600 && // MV ~2500, MZ ~3150 characters
    src.includes('searchLimit') && src.includes('closedList') && src.includes('roundXWithDirection') &&
    /\bj < 4;/.test(src) && /direction = 2 \+ j \* 2;/.test(src) && !/diagonal/i.test(src);
}

/** Returns true when the stock function was replaced. */
export function installFastPathfinding(runtime: any): boolean {
  const GameCharProto = runtime.Game_Character?.prototype;
  if (!GameCharProto || GameCharProto.__drFastAStar || !isStockFindDirectionTo(GameCharProto.findDirectionTo)) return false;
  GameCharProto.__drFastAStar = true;
  const origFindDir = GameCharProto.findDirectionTo;
  const MAX_ASTAR_NODES = 1024;
  const aNodeX = new Int32Array(MAX_ASTAR_NODES);
  const aNodeY = new Int32Array(MAX_ASTAR_NODES);
  const aNodeG = new Int32Array(MAX_ASTAR_NODES);
  const aNodeF = new Float64Array(MAX_ASTAR_NODES);
  const aNodeParent = new Int32Array(MAX_ASTAR_NODES);
  const aNodePos = new Int32Array(MAX_ASTAR_NODES);
  const aOpenIdx = new Int32Array(MAX_ASTAR_NODES);
  let aClosedStamp = new Int32Array(4096);
  let aOpenNodeAtPos = new Int32Array(4096);
  let aStampGen = 1;

  const search = function (this: any, goalX: number, goalY: number): number {
    const gm = runtime.$gameMap;
    if (!gm || (this.x | 0) !== this.x || (this.y | 0) !== this.y || (goalX | 0) !== goalX || (goalY | 0) !== goalY) {
      return origFindDir.call(this, goalX, goalY);
    }
    const searchLimit = this.searchLimit();
    const mapWidth = gm.width();
    const mapHeight = gm.height();
    if (this.x === goalX && this.y === goalY) return 0;
    const mapCells = mapWidth * mapHeight;
    if (mapCells <= 0 || mapCells > 262144) {
      return origFindDir.call(this, goalX, goalY);
    }
    if (aClosedStamp.length < mapCells) {
      aClosedStamp = new Int32Array(mapCells);
      aOpenNodeAtPos = new Int32Array(mapCells);
      aStampGen = 1;
    } else {
      aStampGen++;
      if (aStampGen >= 0xfffff) {
        aClosedStamp.fill(0);
        aOpenNodeAtPos.fill(0);
        aStampGen = 1;
      }
    }
    const gen = aStampGen;
    const startX = this.x;
    const startY = this.y;
    const startPos = startY * mapWidth + startX;
    aNodeX[0] = startX;
    aNodeY[0] = startY;
    aNodeG[0] = 0;
    aNodeF[0] = gm.distance(startX, startY, goalX, goalY);
    aNodeParent[0] = -1;
    aNodePos[0] = startPos;
    aOpenIdx[0] = 0;
    aOpenNodeAtPos[startPos] = 1 | (gen << 12);
    let nodeCount = 1;
    let openLen = 1;
    let bestIdx = 0;

    while (openLen > 0) {
      let minSlot = 0;
      let minF = aNodeF[aOpenIdx[0]];
      for (let i = 1; i < openLen; i++) {
        const f = aNodeF[aOpenIdx[i]];
        if (f < minF) {
          minF = f;
          minSlot = i;
        }
      }
      const curIdx = aOpenIdx[minSlot];
      openLen--;
      for (let i = minSlot; i < openLen; i++) aOpenIdx[i] = aOpenIdx[i + 1];

      const curPos = aNodePos[curIdx];
      aOpenNodeAtPos[curPos] = 0;
      aClosedStamp[curPos] = gen;

      const x1 = aNodeX[curIdx];
      const y1 = aNodeY[curIdx];
      const g1 = aNodeG[curIdx];

      if (x1 === goalX && y1 === goalY) {
        bestIdx = curIdx;
        break;
      }
      if (g1 >= searchLimit) continue;

      for (let j = 0; j < 4; j++) {
        const direction = 2 + j * 2;
        const x2 = gm.roundXWithDirection(x1, direction);
        const y2 = gm.roundYWithDirection(y1, direction);
        if (x2 < 0 || x2 >= mapWidth || y2 < 0 || y2 >= mapHeight) continue;
        const pos2 = y2 * mapWidth + x2;
        if (aClosedStamp[pos2] === gen) continue;
        if (!this.canPass(x1, y1, direction)) continue;

        const g2 = g1 + 1;
        const encodedOpen = aOpenNodeAtPos[pos2];
        const existingIdx = (encodedOpen !== 0 && (encodedOpen >>> 12) === (gen & 0xfffff))
          ? ((encodedOpen & 0xfff) - 1)
          : -1;

        if (existingIdx < 0 || g2 < aNodeG[existingIdx]) {
          let nIdx = existingIdx;
          if (nIdx < 0) {
            if (nodeCount >= MAX_ASTAR_NODES) return origFindDir.call(this, goalX, goalY);
            nIdx = nodeCount++;
            aOpenIdx[openLen++] = nIdx;
            aOpenNodeAtPos[pos2] = ((nIdx + 1) & 0xfff) | ((gen & 0xfffff) << 12);
          }
          aNodeParent[nIdx] = curIdx;
          aNodeX[nIdx] = x2;
          aNodeY[nIdx] = y2;
          aNodePos[nIdx] = pos2;
          aNodeG[nIdx] = g2;
          const h2 = gm.distance(x2, y2, goalX, goalY);
          aNodeF[nIdx] = g2 + h2;
          if (h2 < aNodeF[bestIdx] - aNodeG[bestIdx]) {
            bestIdx = nIdx;
          }
        }
      }
    }

    let walk = bestIdx;
    while (aNodeParent[walk] >= 0 && aNodeParent[walk] !== 0) {
      walk = aNodeParent[walk];
    }
    const deltaX1 = gm.deltaX(aNodeX[walk], startX);
    const deltaY1 = gm.deltaY(aNodeY[walk], startY);
    if (deltaY1 > 0) return 2;
    if (deltaX1 < 0) return 4;
    if (deltaX1 > 0) return 6;
    if (deltaY1 < 0) return 8;

    const deltaX2 = this.deltaXFrom(goalX);
    const deltaY2 = this.deltaYFrom(goalY);
    if (Math.abs(deltaX2) > Math.abs(deltaY2)) return deltaX2 > 0 ? 4 : 6;
    if (deltaY2 !== 0) return deltaY2 > 0 ? 8 : 2;
    return 0;
  };
  // The arrays are shared: a canPass that itself searches a path gets the stock code.
  let searching = false;
  GameCharProto.findDirectionTo = function (goalX: number, goalY: number) {
    if (searching) return origFindDir.call(this, goalX, goalY);
    searching = true;
    try {
      return search.call(this, goalX, goalY);
    } finally {
      searching = false;
    }
  };
  return true;
}
