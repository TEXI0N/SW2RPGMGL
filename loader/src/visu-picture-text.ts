/**
 * VisuMZ_1_MessageCore can write text on pictures. For that it gives every picture sprite (100 per map) its own
 * hidden Window_Base when the sprite is made, so every map change builds 100 windows that almost no game uses
 * (about half of the map change in The Beggar's Keep). Here the window is made when the picture first has text.
 */

const PICTURE_FNS = ['createPictureText', 'updatePictureText', 'resizePictureText', 'anchorPictureText',
  'drawPictureText', 'anyPictureTextChanges', 'attachPictureText'];
const SCREEN_FNS = ['getPictureText', 'getPictureTextData', 'setPictureText', 'needsPictureTextRefresh', 'clearPictureTextRefresh'];

/** The string decoder of an obfuscated plugin function (`const _0xa=_0xDecoder;` at its start), '' for other code. */
function decoderOf(fn: unknown): string {
  if (typeof fn !== 'function') return '';
  return /^[^{]*\{\s*(?:const|var|let)\s+_0x[0-9a-f]+\s*=\s*(_0x[0-9a-f]+)\s*[,;]/.exec(Function.prototype.toString.call(fn))?.[1] ?? '';
}

export function installLazyPictureText(runtime: any, log: (msg: string) => void = () => {}): boolean {
  const Pic = runtime.Sprite_Picture?.prototype;
  const Screen = runtime.Game_Screen?.prototype;
  if (!Pic || !Screen || Pic.__drLazyPicText) return false;
  // all of them must still be MessageCore's own: another plugin's version may expect the window to be there
  const own = decoderOf(Pic.createPictureText);
  if (!own || !PICTURE_FNS.every((n) => decoderOf(Pic[n]) === own) || !SCREEN_FNS.every((n) => decoderOf(Screen[n]) === own)) return false;
  if (typeof Screen.realPictureId !== 'function') return false;
  Pic.__drLazyPicText = true;
  const orig = Pic.createPictureText;
  Pic.createPictureText = function () {
    if (this._pictureTextWindow) return;
    const screen = runtime.$gameScreen;
    if (!screen) return orig.apply(this, arguments);
    const id = this._pictureId;
    const texts = screen._pictureText?.[screen.realPictureId(id)];
    if (texts) {
      for (const zone in texts) {
        if (texts[zone]) return orig.apply(this, arguments);
      }
    }
    // Erasing a picture asks for a redraw. The window's draw step takes that request off the (saved) list.
    if (this.visible && screen._pictureTextRefresh?.length && screen.needsPictureTextRefresh(id)) screen.clearPictureTextRefresh(id);
  };
  log('[mz-compat] VisuMZ MessageCore: text windows of pictures are only made for pictures with text');
  return true;
}
