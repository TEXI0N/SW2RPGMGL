/**
 * MZ: sprites outside the picture are not sent to the graphics chip.
 *
 * PIXI puts every visible sprite into its vertex buffer, also the events far away from the camera on a big map.
 * Only what is certain is skipped: a plain sprite (stock _render, the "batch" plugin) whose four corners are all
 * beyond the same edge of the area being drawn. A sprite whose picture is not on the graphics chip yet (or has
 * changed) is drawn as before, so its upload still happens at map start and not later while walking.
 */

const squash = (fn: unknown): string =>
  typeof fn === 'function' ? Function.prototype.toString.call(fn).replace(/\s+/g, '') : '';

const STOCK_RENDER =
  /^function(?:_render)?\((\w+)\)\{this\.calculateVertices\(\);\1\.batch\.setObjectRenderer\(\1\.plugins\[this\.pluginName\]\);\1\.plugins\[this\.pluginName\]\.render\(this\);?\}$/;

/** All four corners beyond the same edge of `f` (a pixel of room for smoothed edges). NaN counts as inside. */
export function isOutside(v: ArrayLike<number>, f: { x: number; y: number; width: number; height: number }): boolean {
  const l = f.x - 1;
  if (v[0] < l && v[2] < l && v[4] < l && v[6] < l) return true;
  const r = f.x + f.width + 1;
  if (v[0] > r && v[2] > r && v[4] > r && v[6] > r) return true;
  const t = f.y - 1;
  if (v[1] < t && v[3] < t && v[5] < t && v[7] < t) return true;
  const b = f.y + f.height + 1;
  return v[1] > b && v[3] > b && v[5] > b && v[7] > b;
}

export function installSpriteCulling(PIXI: any, log?: (msg: string) => void): boolean {
  const proto = PIXI?.Sprite?.prototype;
  if (!proto || proto.__drCull || !STOCK_RENDER.test(squash(proto._render))) return false;
  proto.__drCull = true;
  let logged = false;
  proto._render = function (this: any, renderer: any) {
    this.calculateVertices();
    const name = this.pluginName;
    const plugin = renderer.plugins[name];
    const frame = renderer.renderTexture?.sourceFrame;
    // projection.transform: the whole drawing is moved on the chip, so the corners here say nothing
    if (
      name === 'batch' && frame && frame.width > 0 && frame.height > 0 &&
      !renderer.projection.transform && isOutside(this.vertexData, frame)
    ) {
      const base = this._texture.baseTexture;
      const gl = base?._glTextures?.[renderer.CONTEXT_UID];
      if (gl && gl.dirtyId === base.dirtyId) {
        base.touched = renderer.textureGC.count; // still in use: PIXI must not unload it
        if (!logged) {
          logged = true;
          log?.('[mz-compat] sprites outside the screen are not drawn');
        }
        return;
      }
    }
    renderer.batch.setObjectRenderer(plugin);
    plugin.render(this);
  };
  return true;
}
