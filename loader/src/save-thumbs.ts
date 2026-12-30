/**
 * GOSSSave (MZ): while a save picture is still being read, the plugin's list holds a Promise in its place. Opening the
 * load screen in that moment stopped the game ("url.includes is not a function"). Now the entry shows no picture
 * until it is there, and is drawn again then.
 */
export function installSaveThumbs(runtime: Record<string, any>, log: (msg: string) => void): boolean {
  const DM = runtime.DataManager;
  if (typeof DM?.getThumbnail !== 'function' || !DM._snapUrls || typeof runtime.ImageManager?.loadThumbnailFromUrl !== 'function') return false;
  if (DM.__drSaveThumbs) return false;
  DM.__drSaveThumbs = true;
  const waiting = new WeakSet<object>();
  const getThumbnail = DM.getThumbnail;
  DM.getThumbnail = function (this: any, id: number) {
    const url = getThumbnail.call(this, id);
    if (typeof url?.then !== 'function') return url;
    if (!waiting.has(url)) {
      waiting.add(url);
      url.then(() => {
        const win = runtime.SceneManager?._scene?._statusWindow;
        if (win?._id === id && DM._snapUrls[id] && typeof win.drawSnappedImage === 'function') win.refresh();
      }, () => {
        if (DM._snapUrls[id] === url) DM._snapUrls[id] = null; // unreadable: no picture
      });
    }
    return null;
  };
  log('[mz-compat] GOSSSave: save pictures that are still loading are waited for');
  return true;
}
