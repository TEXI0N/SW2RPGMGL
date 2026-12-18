/**
 * Plugin settings that cost far more on the Switch than on a PC, changed before the plugins run.
 *
 * LL_StandingPicture's "catheBootPicture" (default on; "bootCachePictures" in newer versions) loads every standing picture in its list at boot and again
 * whenever a map scene is made: MZ empties its image cache on every map change, so each map change waited until all
 * of them were read from the SD card and decoded (200 pictures of 1200x1600 = 1.5 GB of pixels and 4 s in one game,
 * 1.3 s in another). A browser decodes such pictures only when they are shown; here they are loaded when first
 * shown, as with the setting off.
 */

type LogFn = (msg: string) => void;

export function relaxHeavyPluginSettings(plugins: any[], log?: LogFn): string[] {
  const changed: string[] = [];
  if (!Array.isArray(plugins)) return changed;
  for (const p of plugins) {
    if (!p?.status || typeof p.name !== 'string') continue;
    if (/^LL_StandingPicture(MV)?$/.test(p.name)) {
      p.parameters = p.parameters || {};
      const keys: string[] = [];
      if (String(p.parameters.catheBootPicture ?? 'true') !== 'false') keys.push('catheBootPicture'); // older: default on
      if (String(p.parameters.bootCachePictures ?? 'false') === 'true') keys.push('bootCachePictures'); // newer: default off
      for (const k of keys) {
        p.parameters[k] = 'false';
        changed.push(`${p.name}: ${k}`);
      }
      if (keys.length) {
        log?.(`[compat] ${p.name}: standing pictures loaded when first shown, not all at every map change`);
      }
    }
  }
  return changed;
}
