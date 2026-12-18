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

const STOCK = {
  'Game_CharacterBase.pos': /^function\(x,y\)\{returnthis\._x===x&&this\._y===y;?\}$/,
  'Game_CharacterBase.posNt': /^function\(x,y\)\{returnthis\.pos\(x,y\)&&!this\.isThrough\(\);?\}$/,
  'Game_Map.events': /^function\(\)\{returnthis\._events\.filter\((\w+)=>!!\1\);?\}$/,
  'Game_Map.eventsXy': /^function\(x,y\)\{returnthis\.events\(\)\.filter\((\w+)=>\1\.pos\(x,y\)\);?\}$/,
  'Game_Map.eventsXyNt': /^function\(x,y\)\{returnthis\.events\(\)\.filter\((\w+)=>\1\.posNt\(x,y\)\);?\}$/,
  'Game_Map.tileEventsXy': /^function\(x,y\)\{returnthis\.tileEvents\.filter\((\w+)=>\1\.posNt\(x,y\)\);?\}$/,
  // MV
  'Game_Map.updateEvents': /^function\(\)\{this\.events\(\)\.forEach\(function\((\w+)\)\{\1\.update\(\);?\}\);this\._commonEvents\.forEach\(function\((\w+)\)\{\2\.update\(\);?\}\);?\}$/,
  'Scene_Base.fadeSpeed': /^function\(\)\{return24;?\}$/,
  'Window.width.set': /^function\((\w+)\)\{this\._width=\1;this\._refreshAllParts\(\);?\}$/,
  'Window.height.set': /^function\((\w+)\)\{this\._height=\1;this\._refreshAllParts\(\);?\}$/,
  'Tilemap._sortChildren': /^function\(\)\{this\.children\.sort\(this\._compareChildOrder\.bind\(this\)\);?\}$/,
  'Tilemap._compareChildOrder': /^function\(a,b\)\{(?:if\(a\.z!==b\.z\)\{returna\.z-b\.z;\}elseif\(a\.y!==b\.y\)\{returna\.y-b\.y;\}else\{returna\.spriteId-b\.spriteId;\}|if\(a\.z===b\.z\)\{if\(a\.y===b\.y\)\{returna\.spriteId-b\.spriteId;\}returna\.y-b\.y;\}returna\.z-b\.z;)\}$/,
  'Game_Interpreter.executeCommand': /^function\(\)\{command=this\.currentCommand\(\);if\(command\)\{this\._params=command\.parameters;this\._indent=command\.indent;methodName='command'\+command\.code;if\(typeofthis\[methodName\]==='function'\)\{if\(!this\[methodName\]\(\)\)\{returnfalse;\}\}this\._index\+\+;\}else\{this\.terminate\(\);\}returntrue;\}$/,
  // QJ-MapProjectileMZ (not RPG Maker, but replaced the same way)
  'Scene_Map.preloadImgQJ': /^function\(\)\{if\(!this\._transfer\)return;this\._needPreloadMPMZ=true;loadFunc=ImageManager\.loadProjectileQJ\.bind\(ImageManager\);for\(pathofpreloadImgList\)\{loadFunc\(path\);?\}\}$/,
  'Sprite_Animation.createCellSprites': /^function\(\)\{this\._cellSprites=\[\];for\(i=0;i<16;i\+\+\)\{sprite=newSprite\(\);sprite\.anchor\.x=0\.5;sprite\.anchor\.y=0\.5;this\._cellSprites\.push\(sprite\);this\.addChild\(sprite\);\}\}$/,
} as const;

export function isStock(name: keyof typeof STOCK, fn: unknown): boolean {
  return STOCK[name].test(normalizedSource(fn));
}
