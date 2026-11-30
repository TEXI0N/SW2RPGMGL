import { log } from './log';

const src = (fn: unknown): string => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');

/**
 * VisuStella / NEO battle plugins (Haven: 6 enemies, 3 actors, a 12-node battle grid): work that is repeated on every
 * update for things that are not visible. Profiled with the real game on a PC without JIT: about a third of an update.
 * Only replaces or skips what the game's own code shows to have no effect.
 */
export function installFastBattle(runtime: any): string[] {
  const done: string[] = [];
  const frame = (): number => runtime.Graphics?.frameCount ?? -1;

  // Battle grid nodes: a hidden node (opacity 0) stays hidden; its maximum opacity checks states, skills and every
  // battler's position.
  const Node = runtime.Sprite_BattleGridNode?.prototype;
  const nodeSrc = src(Node?.updateOpacity);
  if (
    Node && !Node.__drFastOpacity && typeof Node.visibilityState === 'function' &&
    nodeSrc.includes('visibilityState') && nodeSrc.includes('maxOpacity') && nodeSrc.includes('clamp')
  ) {
    Node.__drFastOpacity = true;
    const orig = Node.updateOpacity;
    Node.updateOpacity = function () {
      if (this.opacity === 0 && !this.visibilityState()) return undefined;
      return orig.apply(this, arguments);
    };
    done.push('grid nodes');
  }

  // Passive state / trigger icons of nodes that have none: only an invisible sprite's opacity changes.
  const Passives = runtime.Sprite_BattleGridPassives?.prototype;
  const passSrc = src(Passives?.updateOpacity);
  if (
    Passives && !Passives.__drFastOpacity && typeof Passives.stateIDs === 'function' &&
    passSrc.includes('visibilityState') && passSrc.includes('updateOpacityFluc')
  ) {
    Passives.__drFastOpacity = true;
    const orig = Passives.updateOpacity;
    Passives.updateOpacity = function () {
      const ids = this.stateIDs();
      if ((!ids || ids.length === 0) && (frame() & 3) !== 0) return undefined;
      return orig.apply(this, arguments);
    };
    done.push('grid passives');
  }
  const Trigger = runtime.Sprite_BattleGridTrigger?.prototype;
  const trigSrc = src(Trigger?.updateOpacity);
  if (
    Trigger && !Trigger.__drFastOpacity && trigSrc.includes('visibilityState') && trigSrc.includes('updateOpacityFluc') &&
    typeof runtime.Game_Troop?.prototype?.getBattleGridNodeTrigger === 'function'
  ) {
    Trigger.__drFastOpacity = true;
    const orig = Trigger.updateOpacity;
    Trigger.updateOpacity = function () {
      if ((frame() & 3) !== 0 && !runtime.$gameTroop.getBattleGridNodeTrigger(this.forActor(), this.rank(), this.flank())) {
        return undefined;
      }
      return orig.apply(this, arguments);
    };
    done.push('grid triggers');
  }

  // NEO_Ext_GridBattle filters a node's states by the battlers on it, also when the node has no states. The first
  // calls compare with the original.
  const Troop = runtime.Game_Troop?.prototype;
  const idsSrc = src(Troop?.getBattleGridNodePassiveStateIDs);
  if (
    Troop && !Troop.__drFastNodeStates && typeof Troop.getBattleGridUnitNodePassiveStateData === 'function' &&
    idsSrc.includes('isGridNodeOccupied') && idsSrc.includes('gridNodeForceShow')
  ) {
    Troop.__drFastNodeStates = true;
    const orig = Troop.getBattleGridNodePassiveStateIDs;
    let checks = 100;
    Troop.getBattleGridNodePassiveStateIDs = function (isActor: boolean, rank: number, flank: number) {
      const ids = this.getBattleGridUnitNodePassiveStateData(isActor)?.[`${rank},${flank}`];
      if (ids && ids.length > 0) return orig.apply(this, arguments);
      if (checks > 0) {
        checks--;
        const res = orig.apply(this, arguments);
        if (res && res.length > 0) {
          Troop.getBattleGridNodePassiveStateIDs = orig;
          log('[compat] battle grid: node states differ, original code stays');
        }
        return res;
      }
      return [];
    };
    done.push('node states');
  }

  // '%1,%2'.format(a, b): the keys of the grid data
  const Str = (runtime.String ?? String).prototype as any;
  if (typeof Str.format === 'function' && !Str.__drFastFormat && src(Str.format).includes('arguments')) {
    Object.defineProperty(Str, '__drFastFormat', { value: true, configurable: true });
    const orig = Str.format;
    const key = '%1,%2';
    Str.format = function (this: any, a: any, b: any) {
      if (this.length === 5 && String(this) === key) return `${a},${b}`;
      return orig.apply(this, arguments);
    };
    done.push('format');
  }

  // VisuMZ_2_PartySystem: Game_Unit.inBattle asks for the party scene first (about 400 calls per update)
  const Unit = runtime.Game_Unit?.prototype;
  const inner = runtime.VisuMZ?.PartySystem?.Game_Unit_inBattle;
  const inSrc = src(Unit?.inBattle);
  if (
    Unit && !Unit.__drFastInBattle && inSrc.includes('isSceneParty') && inSrc.includes('Game_Unit_inBattle') &&
    /^[^{]*\{\s*return this\._inBattle;?\s*\}$/.test(src(inner)) &&
    src(runtime.SceneManager?.isSceneParty).includes('constructor')
  ) {
    Unit.__drFastInBattle = true;
    Unit.inBattle = function () {
      const scene = runtime.SceneManager._scene;
      if (scene && scene.constructor === runtime.Scene_Party) return false;
      return this._inBattle;
    };
    done.push('inBattle');
  }

  // <BATTLER SPRITE GROUNDED> is searched in the enemy's note text several times per update
  const Enemy = runtime.Game_Enemy?.prototype;
  const groundSrc = src(Enemy?.isBattlerGrounded);
  if (Enemy && !Enemy.__drFastGrounded && groundSrc.includes('BATTLER SPRITE GROUNDED') && groundSrc.length < 400) {
    Enemy.__drFastGrounded = true;
    const orig = Enemy.isBattlerGrounded;
    const known = new WeakMap<object, boolean>();
    Enemy.isBattlerGrounded = function () {
      const data = this.enemy();
      if (!data || typeof data !== 'object') return orig.call(this);
      let v = known.get(data);
      if (v === undefined) known.set(data, (v = orig.call(this) as boolean));
      return v;
    };
    done.push('grounded');
  }

  // Every enemy sprite also has a side-view actor sprite; without a side-view battler it shows nothing
  const SvEnemy = runtime.Sprite_SvEnemy?.prototype;
  if (
    SvEnemy && !SvEnemy.__drFastSv && typeof SvEnemy.update === 'function' && typeof Enemy?.hasSvBattler === 'function' &&
    src(SvEnemy.updateBitmap).includes('svBattlerName')
  ) {
    SvEnemy.__drFastSv = true;
    const orig = SvEnemy.update;
    SvEnemy.update = function () {
      const battler = this._battler;
      if (battler && this._battlerName === '' && this._drSvUpdates >= 2 && !battler.hasSvBattler()) return undefined;
      this._drSvUpdates = (this._drSvUpdates | 0) + 1;
      return orig.apply(this, arguments);
    };
    done.push('empty side-view enemies');
  }

  // Selection cursors of battlers that are not selected
  const Cursor = runtime.Sprite_BattleSelectCursor?.prototype;
  if (
    Cursor && !Cursor.__drFastCursor && typeof Cursor.updatePosition === 'function' &&
    /updateOpacity[^]*updatePosition/.test(src(Cursor.update))
  ) {
    Cursor.__drFastCursor = true;
    const orig = Cursor.updatePosition;
    Cursor.updatePosition = function () {
      if (this.opacity <= 0) return undefined;
      return orig.apply(this, arguments);
    };
    done.push('cursors');
  }

  // Faded-out weakness icons (21 per enemy) and enemy names: drawing skips them, but their transforms were updated
  for (const name of ['Sprite_WeaknessContainer', 'Sprite_EnemyName']) {
    const proto = runtime[name]?.prototype;
    if (!proto || proto.__drHiddenTransform || typeof proto.updateTransform !== 'function') continue;
    proto.__drHiddenTransform = true;
    const orig = proto.updateTransform;
    proto.updateTransform = function () {
      if (this.alpha <= 0 && this.worldAlpha === 0) return undefined;
      return orig.apply(this, arguments);
    };
    done.push(name);
  }

  if (done.length > 1) log(`[compat] battle: ${done.join(', ')}`);
  return done;
}
