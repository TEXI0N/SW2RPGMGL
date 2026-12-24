/**
 * MZ: maps with hundreds of events (one had 917: 34 ms of game code per update, 25 fps).
 *
 * - An event that stands still, without a route, a parallel script or an autorun trigger, only counts its standing
 *   time and its stepping animation: done directly instead of through some 20 small functions.
 * - The sprite of an event that is far outside the picture is not brought up to date until it comes near.
 *
 * Both only when every function involved is the one RPG Maker ships; a plugin that changes one keeps the old way.
 */
import { normalizedSource } from './stock-source';

type LogFn = (msg: string) => void;

const EVENT_STOCK: Record<string, string> = {
  'Game_CharacterBase.isStopping': 'function(){return!this.isMoving()&&!this.isJumping();}',
  'Game_CharacterBase.isMoving': 'function(){returnthis._realX!==this._x||this._realY!==this._y;}',
  'Game_CharacterBase.isJumping': 'function(){returnthis._jumpCount>0;}',
  'Game_CharacterBase.update': 'function(){if(this.isStopping()){this.updateStop();}if(this.isJumping()){this.updateJump();}elseif(this.isMoving()){this.updateMove();}this.updateAnimation();}',
  'Game_CharacterBase.updateStop': 'function(){this._stopCount++;}',
  'Game_CharacterBase.resetStopCount': 'function(){this._stopCount=0;}',
  'Game_CharacterBase.updateAnimation': 'function(){this.updateAnimationCount();if(this._animationCount>=this.animationWait()){this.updatePattern();this._animationCount=0;}}',
  'Game_CharacterBase.animationWait': 'function(){return(9-this.realMoveSpeed())*3;}',
  'Game_CharacterBase.updateAnimationCount': 'function(){if(this.isMoving()&&this.hasWalkAnime()){this._animationCount+=1.5;}elseif(this.hasStepAnime()||!this.isOriginalPattern()){this._animationCount++;}}',
  'Game_CharacterBase.updatePattern': 'function(){if(!this.hasStepAnime()&&this._stopCount>0){this.resetPattern();}else{this._pattern=(this._pattern+1)%this.maxPattern();}}',
  'Game_CharacterBase.hasStepAnime': 'function(){returnthis._stepAnime;}',
  'Game_CharacterBase.realMoveSpeed': 'function(){returnthis._moveSpeed+(this.isDashing()?1:0);}',
  'Game_CharacterBase.isDashing': 'function(){returnfalse;}',
  'Game_CharacterBase.maxPattern': 'function(){return4;}',
  'Game_CharacterBase.pattern': 'function(){returnthis._pattern<3?this._pattern:1;}',
  'Game_CharacterBase.setPattern': 'function(pattern){this._pattern=pattern;}',
  'Game_CharacterBase.checkStop': 'threshold=>this._stopCount>threshold',
  'Game_CharacterBase.isNearTheScreen': 'function(){gw=Graphics.width;gh=Graphics.height;tw=$gameMap.tileWidth();th=$gameMap.tileHeight();px=this.scrolledX()*tw+tw/2-gw/2;py=this.scrolledY()*th+th/2-gh/2;returnpx>=-gw&&px<=gw&&py>=-gh&&py<=gh;}',
  'Game_Character.updateStop': 'function(){Game_CharacterBase.prototype.updateStop.call(this);if(this._moveRouteForcing){this.updateRoutineMove();}}',
  'Game_Character.isMoveRouteForcing': 'function(){returnthis._moveRouteForcing;}',
  'Game_Event.updateStop': 'function(){if(this._locked){this.resetStopCount();}Game_Character.prototype.updateStop.call(this);if(!this.isMoveRouteForcing()){this.updateSelfMovement();}}',
  'Game_Event.updateSelfMovement': 'function(){if(!this._locked&&this.isNearTheScreen()&&this.checkStop(this.stopCountThreshold())){switch(this._moveType){case1:this.moveTypeRandom();break;case2:this.moveTypeTowardPlayer();break;case3:this.moveTypeCustom();break;}}}',
  'Game_Event.stopCountThreshold': 'function(){return30*(5-this.moveFrequency());}',
  'Game_Event.isOriginalPattern': 'function(){returnthis.pattern()===this._originalPattern;}',
  'Game_Event.resetPattern': 'function(){this.setPattern(this._originalPattern);}',
  'Game_Event.checkEventTriggerAuto': 'function(){if(this._trigger===3){this.start();}}',
  'Game_Event.update': 'function(){Game_Character.prototype.update.call(this);this.checkEventTriggerAuto();this.updateParallel();}',
  'Game_Event.updateParallel': 'function(){if(this._interpreter){if(!this._interpreter.isRunning()){this._interpreter.setup(this.list(),this._eventId);}this._interpreter.update();}}',
};

const SPRITE_STOCK: Record<string, string> = {
  'Sprite.update': 'function(){for(childofthis.children){if(child.update){child.update();}}}',
  'Sprite_Character.update': 'function(){Sprite.prototype.update.call(this);this.updateBitmap();this.updateFrame();this.updatePosition();this.updateOther();this.updateVisibility();}',
  'Sprite_Character.updateVisibility': 'function(){Sprite.prototype.updateVisibility.call(this);if(this.isEmptyCharacter()||this._character.isTransparent()){this.visible=false;}}',
  'Sprite_Character.updateBitmap': 'function(){if(this.isImageChanged()){this._tilesetId=$gameMap.tilesetId();this._tileId=this._character.tileId();this._characterName=this._character.characterName();this._characterIndex=this._character.characterIndex();if(this._tileId>0){this.setTileBitmap();}else{this.setCharacterBitmap();}}}',
  'Sprite_Character.isImageChanged': 'function(){return(this._tilesetId!==$gameMap.tilesetId()||this._tileId!==this._character.tileId()||this._characterName!==this._character.characterName()||this._characterIndex!==this._character.characterIndex());}',
  'Sprite_Character.updateFrame': 'function(){if(this._tileId>0){this.updateTileFrame();}else{this.updateCharacterFrame();}}',
  'Sprite_Character.updatePosition': 'function(){this.x=this._character.screenX();this.y=this._character.screenY();this.z=this._character.screenZ();}',
  'Sprite_Character.updateOther': 'function(){this.opacity=this._character.opacity();this.blendMode=this._character.blendMode();this._bushDepth=this._character.bushDepth();}',
  'Game_CharacterBase.screenX': 'function(){tw=$gameMap.tileWidth();returnMath.floor(this.scrolledX()*tw+tw/2);}',
  'Game_CharacterBase.screenY': 'function(){th=$gameMap.tileHeight();returnMath.floor(this.scrolledY()*th+th-this.shiftY()-this.jumpHeight());}',
  'Game_CharacterBase.scrolledX': 'function(){return$gameMap.adjustX(this._realX);}',
  'Game_CharacterBase.scrolledY': 'function(){return$gameMap.adjustY(this._realY);}',
  'Game_CharacterBase.tileId': 'function(){returnthis._tileId;}',
  'Game_CharacterBase.characterName': 'function(){returnthis._characterName;}',
  'Game_CharacterBase.characterIndex': 'function(){returnthis._characterIndex;}',
};

/** Names that are not the shipped code. A subclass that has its own version of a base function counts too. */
export function changedFunctions(runtime: Record<string, any>, table: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [name, src] of Object.entries(table)) {
    const [cls, method] = name.split('.');
    const proto = runtime[cls]?.prototype;
    if (proto?.[method]?.__drSameAsStock) continue; // our own faster version, same result
    // the closing `;` before a `}` is optional in minified copies
    if (!proto || normalizedSource(proto[method]).replace(/;\}/g, '}') !== src.replace(/;\}/g, '}')) bad.push(name);
    if (cls === 'Game_CharacterBase') {
      for (const sub of ['Game_Character', 'Game_Event']) {
        const own = runtime[sub]?.prototype;
        if (own && Object.prototype.hasOwnProperty.call(own, method) && !(`${sub}.${method}` in table)) bad.push(`${sub}.${method}`);
      }
    }
  }
  return bad;
}

export function installStillEvents(runtime: Record<string, any>, log?: LogFn): boolean {
  const Ev = runtime.Game_Event?.prototype;
  if (!Ev || Ev.__drStill) return false;
  const changed = changedFunctions(runtime, EVENT_STOCK);
  if (changed.length > 0) {
    log?.(`[mz-compat] standing events: normal way, a plugin changes ${changed.slice(0, 4).join(', ')}`);
    return false;
  }
  Ev.__drStill = true;
  const orig = Ev.update;
  Ev.update = function (this: any) {
    if (
      this._interpreter || this._trigger === 3 || this._moveType || this._moveRouteForcing || this._jumpCount > 0 ||
      this._realX !== this._x || this._realY !== this._y || Object.getPrototypeOf(this) !== Ev
    ) {
      return orig.call(this);
    }
    if (this._locked) this._stopCount = 0;
    this._stopCount++;
    const step = this._stepAnime;
    const pattern = this._pattern;
    if (step || (pattern < 3 ? pattern : 1) !== this._originalPattern) this._animationCount++;
    if (this._animationCount >= (9 - this._moveSpeed) * 3) {
      this._pattern = !step && this._stopCount > 0 ? this._originalPattern : (pattern + 1) % 4;
      this._animationCount = 0;
    }
  };
  log?.('[mz-compat] events that stand still are updated with fewer steps');
  return true;
}

/** Room around the picture, in screen pixels, on top of the size of the sprite itself. */
const ROOM = 96;

/**
 * Tells whether a character sprite can be left as it is this time. null: a plugin changed the functions involved.
 * Install before Sprite_Character.update is wrapped.
 */
export function farSpriteCheck(runtime: Record<string, any>, log?: LogFn): ((sprite: any) => boolean) | null {
  const Sc = runtime.Sprite_Character?.prototype;
  const Ev = runtime.Game_Event?.prototype;
  if (!Sc || !Ev) return null;
  const changed = changedFunctions(runtime, SPRITE_STOCK);
  if (changed.length > 0) {
    log?.(`[mz-compat] sprites far outside the picture: normal way, a plugin changes ${changed.slice(0, 4).join(', ')}`);
    return null;
  }
  let logged = false;
  const outside = (t: any, root: any, x: number, y: number, w: number, h: number, G: any): boolean => {
    const a = t.a / root.a;
    const d = t.d / root.d;
    const sx = (t.tx - root.tx) / root.a + a * x;
    const sy = (t.ty - root.ty) / root.d + d * y;
    const mx = w * Math.abs(a) + ROOM;
    const my = h * Math.abs(d) + ROOM;
    return sx < -mx || sx > G.width + mx || sy < -my || sy > G.height + my;
  };
  return (sprite: any): boolean => {
    const ch = sprite._character;
    const gm = runtime.$gameMap;
    const gt = runtime.$gameTemp;
    if (
      !ch || !gm || !sprite.__drSeen || Object.getPrototypeOf(sprite) !== Sc || Object.getPrototypeOf(ch) !== Ev ||
      sprite.children.length > 0 || ch._jumpCount > 0 || ch._animationPlaying || ch._balloonPlaying ||
      sprite._tilesetId !== gm._tilesetId || sprite._tileId !== ch._tileId ||
      sprite._characterName !== ch._characterName || sprite._characterIndex !== ch._characterIndex ||
      gt?._animationQueue?.length > 0 || gt?._balloonQueue?.length > 0
    ) {
      return false;
    }
    const bitmap = sprite.bitmap;
    if (bitmap && !bitmap.isReady()) return false;
    const t = sprite.parent?.worldTransform;
    const root = runtime.Graphics?._app?.stage?.worldTransform;
    // turned or mirrored views are left alone
    if (!t || !root || t.b || t.c || root.b || root.c || !(t.a > 0) || !(t.d > 0) || !(root.a > 0) || !(root.d > 0)) return false;
    const w = sprite.width || 0;
    const h = sprite.height || 0;
    const G = runtime.Graphics;
    // Both where the sprite was left and where the event is now: the view may have moved or zoomed out since.
    if (!outside(t, root, sprite.x, sprite.y, w, h, G)) return false;
    const tw = gm.tileWidth();
    const th = gm.tileHeight();
    if (!outside(t, root, gm.adjustX(ch._realX) * tw + tw / 2, gm.adjustY(ch._realY) * th + th, w, h, G)) return false;
    if (!logged) {
      logged = true;
      log?.('[mz-compat] sprites of events far outside the picture are not updated');
    }
    return true;
  };
}
