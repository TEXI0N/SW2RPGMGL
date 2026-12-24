/**
 * MZ: ExtraWindow's scrolling texts are only drawn when they moved and can be seen.
 *
 * The translated version of this plugin scrolls lines that are too long. A window with such a line cleared and drew
 * all its text again in every update: also while the window is closed (the game opens it with a switch) and while
 * the text waits at either end. Sister Compass has 14 of them on the map, all but a few closed: 43 of 46 ms per
 * update, 16-21 fps. The scroll position is counted on as before; line widths are measured once per text.
 */
import { normalizedSource } from './stock-source';

type LogFn = (msg: string) => void;

const DRAW_ALL = "function(){newText=PluginManagerEx.convertEscapeCharacters(this._data.Text);if(this._text!==newText){this._text=newText;this._marqueeFrame=0;this._hasMarqueeText=this.hasMarqueeText(newText);this.contents.clear();this.drawAllTextWithMarquee(newText);}elseif(this._hasMarqueeText){this._marqueeFrame++;this.contents.clear();this.drawAllTextWithMarquee(newText);}}";
const LINE_MAX = 'function(line,width){textWidth=this.textSizeEx(line).width;if(textWidth<=width){return0;}returnMath.max(0,textWidth-width+this.marqueeEndPadding());}';
const DRAW_LINES = 'function(lines,x,y,width,blockMaxOffset){endPadding=this.marqueeEndPadding();lineHeight=this.lineHeight();lines.forEach((line,index)=>{lineY=y+index*lineHeight;maxOffset=this.marqueeLineMaxOffset(line,width);offset=this.marqueeLineOffset(maxOffset,blockMaxOffset);this.drawMarqueeLine(line,x,lineY,width,lineHeight,offset,endPadding);});}';

/** Source of a class method in the form of the texts above (`name(args){` counts as `function(args){`). */
const methodSource = (fn: unknown, name: string): string => {
  const s = normalizedSource(fn);
  return s.startsWith(`${name}(`) ? `function${s.slice(name.length)}` : s;
};

export function installMarqueeWindows(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.Window_SceneExtra?.prototype;
  if (!P || P.__drMarquee) return false;
  if (
    methodSource(P.drawAllText, 'drawAllText') !== DRAW_ALL ||
    methodSource(P.marqueeLineMaxOffset, 'marqueeLineMaxOffset') !== LINE_MAX ||
    methodSource(P.drawMarqueeLines, 'drawMarqueeLines') !== DRAW_LINES
  ) return false;
  P.__drMarquee = true;

  const origMax = P.marqueeLineMaxOffset;
  P.marqueeLineMaxOffset = function (this: any, line: string, width: number) {
    if (this.__drMarqueeText !== this._text) {
      this.__drMarqueeText = this._text;
      this.__drMarqueeMax = new Map<string, number>();
    }
    const key = `${width}|${line}`;
    let max = this.__drMarqueeMax.get(key);
    if (max === undefined) {
      max = origMax.call(this, line, width) as number;
      this.__drMarqueeMax.set(key, max);
    }
    return max;
  };

  const origDraw = P.drawAllText;
  P.drawAllText = function (this: any) {
    const text = runtime.PluginManagerEx.convertEscapeCharacters(this._data.Text);
    if (this._text !== text || !this._hasMarqueeText) {
      this.__drMarqueeDrawn = null;
      return origDraw.call(this);
    }
    this._marqueeFrame++;
    if (this.openness <= 0) return; // closed: drawn in the update that opens it
    const width = this.marqueeTextWidth();
    const lines = text.split('\n');
    const block = this.marqueeMaxOffset(lines, width);
    let state = this.windowskin?.isReady?.() === false ? 'skin loading' : '';
    for (const line of lines) state += `|${this.marqueeLineOffset(this.marqueeLineMaxOffset(line, width), block)}`;
    if (state === this.__drMarqueeDrawn && this.contents === this.__drMarqueeContents) return;
    this.contents.clear();
    this.drawAllTextWithMarquee(text);
    this.__drMarqueeDrawn = state;
    this.__drMarqueeContents = this.contents;
  };
  log?.('[mz-compat] ExtraWindow: scrolling texts only drawn when they moved and can be seen');
  return true;
}
