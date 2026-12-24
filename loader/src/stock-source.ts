/**
 * Is a function still the one RPG Maker ships? Fast paths may only replace the stock code: a plugin's version
 * (often a short `alias.call(this); extra();`) must keep running, so its length alone says nothing.
 */

/** Source without comments, spaces and var/let/const; `function(a){return x;}` and `(a)=>x` both become `a=>x`. */
export function normalizedSource(fn: unknown): string {
  if (typeof fn !== 'function') return '';
  return Function.prototype.toString.call(fn)
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    .replace(/\b(?:var|let|const)\s+/g, '')
    .replace(/"/g, "'")
    .replace(/\s+/g, '')
    .replace(/function\((\w+)\)\{return([^;{}]*);?\}/g, '$1=>$2')
    .replace(/\((\w+)\)=>/g, '$1=>');
}

/** A pattern for exactly this normalized source (a trailing `;` after the last `}` optional). */
const exact = (src: string): RegExp => new RegExp(`^${src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};?$`);

const STOCK = {
  'Game_CharacterBase.pos': /^function\(x,y\)\{returnthis\._x===x&&this\._y===y;?\}$/,
  'Game_CharacterBase.posNt': /^function\(x,y\)\{returnthis\.pos\(x,y\)&&!this\.isThrough\(\);?\}$/,
  'Game_Map.events': /^function\(\)\{returnthis\._events\.filter\((\w+)=>!!\1\);?\}$/,
  'Game_Map.eventsXy': /^function\(x,y\)\{returnthis\.events\(\)\.filter\((\w+)=>\1\.pos\(x,y\)\);?\}$/,
  'Game_Map.eventsXyNt': /^function\(x,y\)\{returnthis\.events\(\)\.filter\((\w+)=>\1\.posNt\(x,y\)\);?\}$/,
  'Game_Map.tileEventsXy': /^function\(x,y\)\{returnthis\.tileEvents\.filter\((\w+)=>\1\.posNt\(x,y\)\);?\}$/,
  // MV
  'Game_Map.updateEvents': /^(?:function\(\)\{this\.events\(\)\.forEach\(function\((\w+)\)\{\1\.update\(\);?\}\);this\._commonEvents\.forEach\(function\((\w+)\)\{\2\.update\(\);?\}\);?\}|function\(\)\{for\((\w+)ofthis\.events\(\)\)\{\3\.update\(\);?\}for\((\w+)ofthis\._commonEvents\)\{\4\.update\(\);?\}\})$/,
  'Game_Map.isAnyEventStarting': /^function\(\)\{returnthis\.events\(\)\.some\((\w+)=>\1\.isStarting\(\)\);?\}$/,
  'Game_Map.setupStartingMapEvent': /^function\(\)\{(?:for\(eventofthis\.events\(\)\)\{|events=this\.events\(\);for\(i=0;i<events\.length;i\+\+\)\{event=events\[i\];)if\(event\.isStarting\(\)\)\{event\.clearStartingFlag\(\);this\._interpreter\.setup\(event\.list\(\),event\.eventId\(\)\);returntrue;\}\}returnfalse;\}$/,
  'Game_Event.isStarting': /^function\(\)\{returnthis\._starting;?\}$/,
  'Scene_Base.fadeSpeed': /^function\(\)\{return24;?\}$/,
  'Window.width.set': /^function\((\w+)\)\{this\._width=\1;this\._refreshAllParts\(\);?\}$/,
  'Window.height.set': /^function\((\w+)\)\{this\._height=\1;this\._refreshAllParts\(\);?\}$/,
  'Tilemap._sortChildren': /^function\(\)\{this\.children\.sort\(this\._compareChildOrder\.bind\(this\)\);?\}$/,
  'Tilemap._compareChildOrder': /^function\(a,b\)\{(?:if\(a\.z!==b\.z\)\{returna\.z-b\.z;\}elseif\(a\.y!==b\.y\)\{returna\.y-b\.y;\}else\{returna\.spriteId-b\.spriteId;\}|if\(a\.z===b\.z\)\{if\(a\.y===b\.y\)\{returna\.spriteId-b\.spriteId;\}returna\.y-b\.y;\}returna\.z-b\.z;)\}$/,
  'Game_Interpreter.executeCommand': /^function\(\)\{command=this\.currentCommand\(\);if\(command\)\{this\._params=command\.parameters;this\._indent=command\.indent;methodName='command'\+command\.code;if\(typeofthis\[methodName\]==='function'\)\{if\(!this\[methodName\]\(\)\)\{returnfalse;\}\}this\._index\+\+;\}else\{this\.terminate\(\);\}returntrue;\}$/,
  // QJ-MapProjectileMZ (not RPG Maker, but replaced the same way)
  'Scene_Map.preloadImgQJ': /^function\(\)\{if\(!this\._transfer\)return;this\._needPreloadMPMZ=true;loadFunc=ImageManager\.loadProjectileQJ\.bind\(ImageManager\);for\(pathofpreloadImgList\)\{loadFunc\(path\);?\}\}$/,
  'Sprite_Animation.createCellSprites': /^function\(\)\{this\._cellSprites=\[\];for\(i=0;i<16;i\+\+\)\{sprite=newSprite\(\);sprite\.anchor\.x=0\.5;sprite\.anchor\.y=0\.5;this\._cellSprites\.push\(sprite\);this\.addChild\(sprite\);\}\}$/,
  // SAN_MapGenerator (plugin, replaced the same way)
  'Game_MapGenerator.pickel': exact('function(){this.notGroundToPass($gameMap.xWithDirection($gamePlayer.x,$gamePlayer.direction()),$gameMap.yWithDirection($gamePlayer.y,$gamePlayer.direction()));this.refreshWallAndRoof();this.makeData();if(Imported.SAN_AnalogMove){Game_CollideMap.setup();}}'),
  'Game_MapGenerator.makeData': exact('function(){width=$dataMap.width;height=$dataMap.height;for(x=0;x<this._symbolMap.length;x++){for(y=0;y<this._symbolMap[x].length;y++){for(z=0;z<6;z++){this._data[(z*height+y)*width+x]=this.autoTileId(x,y,z);}}}}'),
  'Game_MapGenerator.refreshWallAndRoof': exact("function(){for(x=0;x<this._symbolMap.length;x++){for(y=0;y<this._symbolMap[x].length;y++){if(!this.isGround(x,y)){continue;}this.refreshWallAndRoofUpperSide(x-1,y-1);this.refreshWallAndRoofUpper(x,y-1);this.refreshWallAndRoofUpperSide(x+1,y-1);this.refreshWallAndRoofSide(x-1,y);this.refreshWallAndRoofSide(x+1,y);this.refreshWallAndRoofDowner(x-1,y+1);this.refreshWallAndRoofDowner(x,y+1);this.refreshWallAndRoofDowner(x+1,y+1);}}for(x=this._symbolMap.length-1;x>=0;x--){for(y=this._symbolMap[x].length-1;y>=0;y--){if(this._symbolMap[x][y]==='roof'&&this._symbolMap[x][y-1]==='wall'){this._symbolMap[x][y-1]='roof';}}}}"),
  'Game_MapGenerator.autoTileId': exact('function(x,y,z){baseTileId=this._symbolTable[this._symbolMap[x][y]].baseTileId[z];if((x<0||x>=$dataMap.width)||(y<0||y>=$dataMap.height)){returnundefined;}elseif(z===4){returnthis.shadow(x,y);}elseif(!Tilemap.isAutotile(baseTileId)){returnbaseTileId;}candidateTileIds=[];if(!Tilemap.isWallSideTile(baseTileId)){candidateTileIds=Game_MapGenerator.tileIdsFloor.candidate.concat();[1,2,3,4,6,7,8,9].forEach(function(direction){dx=x+Math.floor((direction-1)%3)-1;dy=y-Math.floor((direction-1)/3)+1;if((dx<0||dx>=$dataMap.width)||(dy<0||dy>=$dataMap.height)){return;}roundTileId=this._symbolTable[this._symbolMap[dx][dy]].baseTileId[z];if(Tilemap.isSameKindTile(baseTileId,roundTileId)){candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsFloor.connect[direction].indexOf(Id)!==-1);}else{candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsFloor.noConnect[direction].indexOf(Id)!==-1);}},this);}else{candidateTileIds=Game_MapGenerator.tileIdsWall.candidate.concat();for(by=y;this._symbolMap[x][y]===this._symbolMap[x][by+1];by++);for(ty=y;this._symbolMap[x][y]===this._symbolMap[x][ty-1];ty--);[2,8].forEach(function(direction){dx=x+Math.floor((direction-1)%3)-1;dy=y-Math.floor((direction-1)/3)+1;if((dx<0||dx>=$dataMap.width)||(dy<0||dy>=$dataMap.height)){return;}roundTileId=this._symbolTable[this._symbolMap[dx][dy]].baseTileId[z];if(Tilemap.isSameKindTile(baseTileId,roundTileId)){candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsWall.connect[direction].indexOf(Id)!==-1);}else{candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsWall.noConnect[direction].indexOf(Id)!==-1);}},this);[4,6].forEach(function(direction){dx=x+Math.floor((direction-1)%3)-1;dy=y-Math.floor((direction-1)/3)+1;if((dx<0||dx>=$dataMap.width)||(dy<0||dy>=$dataMap.height)){return;}upperSideTileId=this._symbolTable[this._symbolMap[dx][ty]].baseTileId[z];downerSideTileId=this._symbolTable[this._symbolMap[dx][by]].baseTileId[z];if((Tilemap.isWallTile(upperSideTileId)||Tilemap.isRoofTile(upperSideTileId))&&(Tilemap.isWallTile(downerSideTileId)||Tilemap.isRoofTile(downerSideTileId))){candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsWall.connect[direction].indexOf(Id)!==-1);}else{candidateTileIds=candidateTileIds.filter(Id=>Game_MapGenerator.tileIdsWall.noConnect[direction].indexOf(Id)!==-1);}},this);}returnthis._symbolTable[this._symbolMap[x][y]].baseTileId[z]+candidateTileIds[0];}'),
  'Game_MapGenerator.shadow': exact("function(x,y){if(!this._symbolMap[x-1]||this._symbolMap[x][y]==='space'||this._symbolMap[x][y]==='roof'||this._symbolMap[x][y]==='wall'){return0;}elseif(this._symbolMap[x-1][y]==='roof'){if(this._symbolMap[x-1][y-1]==='roof'||this._symbolMap[x-1][y-1]==='wall'){return5;}}elseif(this._symbolMap[x-1][y]==='wall'){return5;}return0;}"),
} as const;

export function isStock(name: keyof typeof STOCK, fn: unknown): boolean {
  return STOCK[name].test(normalizedSource(fn));
}
