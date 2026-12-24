/**
 * MZ: a video's picture is only sent to the GPU when the video shows a new frame.
 *
 * PIXI uploads a playing video in every tick, a plugin like MoviePicture often once more: a 30 fps video of 911x691
 * was uploaded 111 times a second, 15 ms of every frame.
 */
type LogFn = (msg: string) => void;

export function installVideoFrameSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.PIXI?.resources?.BaseImageResource?.prototype;
  if (!P || P.__drVideoFrames || typeof P.upload !== 'function') return false;
  P.__drVideoFrames = true;
  let logged = false;
  const orig = P.upload;
  P.upload = function (this: any, _renderer: any, baseTexture: any, glTexture: any, source?: any) {
    const video = source || this.source;
    const player = video?.nativeVideo;
    const frame = player ? video.frameNumber : -1;
    if (!(frame > 0) || !glTexture) return orig.apply(this, arguments as any);
    if (
      glTexture.__drVideo === player && glTexture.__drFrame === frame &&
      glTexture.width === baseTexture.realWidth && glTexture.height === baseTexture.realHeight
    ) {
      if (!logged) {
        logged = true;
        log?.('[mz-compat] video pictures: only new video frames are uploaded');
      }
      return true;
    }
    const r = orig.apply(this, arguments as any);
    glTexture.__drVideo = player;
    glTexture.__drFrame = frame;
    return r;
  };
  return true;
}
