/**
 * Faster JsonEx for MZ (saves, loads, makeDeepCopy); same save files and same objects as the stock code.
 * Stock _encode / _decode call themselves for every number and string and write each value back; here only
 * objects are visited. Object.setPrototypeOf stays: unlike in MV, MZ objects are not slower to use after it
 * (measured without JIT: Object.create + copy takes 3x longer to build and is no faster afterwards).
 */
export function installMzFastJsonEx(runtime: any, log: (msg: string) => void): boolean {
  const J = runtime.JsonEx;
  if (!J || J.__drFast) return false;
  const src = (fn: any) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');
  const toStr = Object.prototype.toString;
  const encSrc = src(J._encode);
  const decSrc = src(J._decode);
  // A plugin around _encode / _decode (Spine plugins fix their objects there) keeps the stock code.
  const encStock = encSrc.length < 1000 && encSrc.includes('Object too deep') && encSrc.includes('constructor.name') &&
    encSrc.includes('value["@"] = constructorName');
  const decStock = decSrc.length < 700 && decSrc.includes('value["@"]') &&
    decSrc.includes('Object.setPrototypeOf(value, constructor.prototype)');
  if (!encStock && !decStock) {
    log('[mz-compat] JsonEx changed by a plugin; keeping its save/load code');
    return false;
  }
  J.__drFast = true;

  if (encStock) {
    // A plugin may keep a sprite in an actor (IM_BattleStateWindow: actor._stateHook). The stock code stops there
    // with an error and nothing is saved; here the sprite is saved as null.
    const Display = runtime.PIXI?.DisplayObject;
    if (Display?.prototype && !Display.prototype.toJSON) {
      Object.defineProperty(Display.prototype, 'toJSON', { configurable: true, writable: true, value: () => null });
    }
    const mark = (value: any, depth: number, maxDepth: number): void => {
      if (depth >= maxDepth) throw new Error('Object too deep');
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const v = value[i];
          if (v !== null && typeof v === 'object') mark(v, depth + 1, maxDepth);
        }
        return;
      }
      if (toStr.call(value) !== '[object Object]') return;
      if (Display && value instanceof Display) return;
      const name = value.constructor.name;
      // Reflect.set: no error on a frozen object, like the game's non-strict code
      if (name !== 'Object' && name !== 'Array' && value['@'] !== name) Reflect.set(value, '@', name);
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) {
        const v = value[keys[i]];
        if (v !== null && typeof v === 'object') mark(v, depth + 1, maxDepth);
      }
    };
    J._encode = function (value: any, depth: number) {
      if (value !== null && typeof value === 'object') mark(value, depth, this.maxDepth);
      return value;
    };
  }

  if (decStock) {
    const revive = (value: any): void => {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const v = value[i];
          if (v !== null && typeof v === 'object') revive(v);
        }
        return;
      }
      if (toStr.call(value) !== '[object Object]') return;
      const name = value['@'];
      const ctor = name ? runtime[name] : undefined;
      if (ctor) Object.setPrototypeOf(value, ctor.prototype);
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) {
        const v = value[keys[i]];
        if (v !== null && typeof v === 'object') revive(v);
      }
    };
    J._decode = function (value: any) {
      if (value !== null && typeof value === 'object') revive(value);
      return value;
    };
  }
  log(`[mz-compat] fast JsonEx (${[encStock && 'save', decStock && 'load'].filter(Boolean).join(' + ')})`);
  return true;
}
