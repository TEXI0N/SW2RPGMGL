// Counters of the native text drawing (nxjs-switch2/source/text-switch.h) for the [*-hitch] lines of the log.
const cur = new Float64Array(15);
const last = new Float64Array(15);

const read = (): boolean => {
  const fn = (globalThis as any).__drNative?.textStats;
  if (typeof fn !== 'function') return false;
  const n = fn(cur);
  return n === cur.length || n === 13; // 13: a runtime without the mask counters
};

/** Once per frame: what text drawing took since the last call, when `describe`d. */
export function textStatsSinceLast(describe: boolean): string {
  if (!read()) return '';
  let out = '';
  if (describe && cur[0] + cur[2] > last[0] + last[2]) {
    const d = (i: number): number => cur[i] - last[i];
    out = ` text[fill=${d(1).toFixed(1)}msx${d(0)} outline=${d(3).toFixed(1)}msx${d(2)} shape=${d(5).toFixed(1)}msx${d(4)}+${d(6)}` +
      ` stroker=${d(8).toFixed(1)}msx${d(7)}+${d(9)} check=${cur[10]}/${cur[11]}${cur[12] ? ' OFF' : ''} mask=${d(13)}+${d(14)}]`;
  }
  last.set(cur);
  return out;
}
