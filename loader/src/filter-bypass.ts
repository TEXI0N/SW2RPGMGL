/**
 * MZ / PIXI v5: automatically bypass identity ColorMatrixFilters.
 *
 * Some plugins (e.g. Hakubox_Module_Spine) attach a ColorMatrixFilter permanently to a container
 * and only change its brightness occasionally. In PIXI v5, an enabled filter forces getBounds()
 * across every child mesh + an offscreen FBO render + a full-quad filter pass every frame even when
 * the matrix is identity (brightness 1.0).
 *
 * Here, any ColorMatrixFilter whose 20-element matrix is identity (or alpha <= 0) has `enabled`
 * temporarily set to `false` (marked `__drAutoDisabled = true`), and automatically restored to
 * `true` as soon as its matrix or alpha becomes non-identity. Explicit `enabled = false` by game
 * code is preserved.
 */

type LogFn = (msg: string) => void;

const EPS = 1e-4;

export function isIdentityColorMatrix(m: ArrayLike<number> | null | undefined): boolean {
  if (!m || m.length < 20) return false;
  for (let i = 0; i < 20; i++) {
    const expected = (i === 0 || i === 6 || i === 12 || i === 18) ? 1 : 0;
    if (Math.abs(m[i] - expected) > EPS) return false;
  }
  return true;
}

export function installColorMatrixBypass(runtime: Record<string, any>, log?: LogFn): boolean {
  const PIXI = runtime.PIXI;
  const CMF = PIXI?.filters?.ColorMatrixFilter;
  const proto = CMF?.prototype;
  if (!proto || proto.__drIdentityBypass || typeof proto._loadMatrix !== 'function') return false;
  proto.__drIdentityBypass = true;

  let logged = false;
  let bypassedCount = 0;

  const sync = (filter: any) => {
    if (!filter) return;
    filter.__drBypassChecked = true;
    const m = filter.uniforms?.m ?? filter.matrix;
    const alpha = filter.uniforms?.uAlpha ?? filter.alpha ?? 1;
    const noop = (typeof alpha === 'number' && alpha <= EPS) || isIdentityColorMatrix(m);
    if (noop) {
      if (filter.enabled) {
        filter.enabled = false;
        filter.__drAutoDisabled = true;
        bypassedCount++;
        if (!logged) {
          logged = true;
          log?.('[mz-compat] identity ColorMatrixFilter bypassed (no offscreen FBO pass when neutral)');
        }
      }
    } else if (filter.__drAutoDisabled) {
      filter.__drAutoDisabled = false;
      filter.enabled = true;
    }
  };

  const origLoadMatrix = proto._loadMatrix;
  proto._loadMatrix = function (this: any) {
    const r = origLoadMatrix.apply(this, arguments as any);
    sync(this);
    return r;
  };

  if (typeof proto.reset === 'function') {
    const origReset = proto.reset;
    proto.reset = function (this: any) {
      const r = origReset.apply(this, arguments as any);
      sync(this);
      return r;
    };
  }

  const matDesc = Object.getOwnPropertyDescriptor(proto, 'matrix');
  if (matDesc?.set) {
    Object.defineProperty(proto, 'matrix', {
      configurable: true,
      get: matDesc.get,
      set(this: any, value: any) {
        matDesc.set!.call(this, value);
        sync(this);
      },
    });
  }

  const alphaDesc = Object.getOwnPropertyDescriptor(proto, 'alpha');
  if (alphaDesc?.set) {
    Object.defineProperty(proto, 'alpha', {
      configurable: true,
      get: alphaDesc.get,
      set(this: any, value: any) {
        alphaDesc.set!.call(this, value);
        sync(this);
      },
    });
  }

  // Catch freshly constructed filters (even if never mutated yet) right before PIXI checks `filter.enabled`.
  const CP = PIXI?.Container?.prototype;
  if (CP && typeof CP.renderAdvanced === 'function' && !CP.__drCmfSync) {
    CP.__drCmfSync = true;
    const origRenderAdv = CP.renderAdvanced;
    CP.renderAdvanced = function (this: any, renderer: any) {
      const filters = this.filters;
      if (filters && filters.length) {
        for (let i = 0; i < filters.length; i++) {
          const f = filters[i];
          if (f && !f.__drBypassChecked && f instanceof CMF) {
            sync(f);
          }
        }
      }
      return origRenderAdv.apply(this, arguments as any);
    };
  }

  CMF.__drBypassStats = () => ({ bypassedCount });
  return true;
}
