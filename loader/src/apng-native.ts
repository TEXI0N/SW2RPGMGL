/**
 * Animated PNGs (PixiApngAndGif, used by ApngPicture and similar): the plugin decodes every frame with
 * UPNG + pako in JavaScript, which took 14 s for one game's cut-ins without a JIT. __drNative.apngDecode
 * (nxjs-switch2/source/pixels-switch.cc) decodes the frames with libpng and composites them the same way
 * (UPNG.toRGBA8); the textures are built as the plugin builds them. Files it does not take (16-bit) stay
 * with the plugin's own decoder.
 */
type LogFn = (msg: string) => void;

interface NativeApng { width: number; height: number; delays: number[]; rgba: ArrayBuffer }

export function installNativeApng(runtime: Record<string, any>, log?: LogFn): boolean {
  const Lib = runtime.PixiApngAndGif;
  const proto = Lib?.prototype;
  const decode = runtime.__drNative?.apngDecode;
  const PIXI = runtime.PIXI;
  if (!proto || typeof proto.apngResourceToTextures !== 'function' || proto.__drNativeApng ||
    typeof decode !== 'function' || !PIXI?.Texture || !PIXI?.BaseTexture) return false;
  proto.__drNativeApng = true;
  const orig = proto.apngResourceToTextures;
  let logged = 0;
  proto.apngResourceToTextures = function (this: any, res: any) {
    let out: NativeApng | null = null;
    const t0 = performance.now();
    try {
      out = decode(new Uint8Array(res?.data)) as NativeApng | null;
    } catch { out = null; }
    if (!out || !(out.rgba instanceof ArrayBuffer) || out.delays.length === 0) return orig.call(this, res);
    const { width: w, height: h, delays } = out;
    const frameBytes = w * h * 4;
    const result = { delayTimes: delays.slice(), textures: [] as any[] };
    const doc = runtime.document;
    for (let i = 0; i < delays.length; i++) {
      const canvas = doc.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      const base = PIXI.BaseTexture.fromCanvas ? PIXI.BaseTexture.fromCanvas(canvas) : PIXI.BaseTexture.from(canvas);
      const img = ctx.createImageData(w, h);
      img.data.set(new Uint8ClampedArray(out.rgba, i * frameBytes, frameBytes));
      ctx.putImageData(img, 0, 0);
      result.textures.push(new PIXI.Texture(base, new PIXI.Rectangle(0, 0, w, h)));
    }
    if (logged < 5) {
      logged++;
      log?.(`[apng] ${delays.length} frames ${w}x${h} decoded natively in ${(performance.now() - t0).toFixed(0)}ms`);
    }
    return result;
  };
  return true;
}
