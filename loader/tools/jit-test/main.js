/* BENCH */
const EXPECTED = {}; /* EXPECTED */
const MODE = ''; /* MODE */
const DIR = 'sdmc:/switch/SW2RPGMGL-jit-test';
const lines = [];
function log(s) {
  console.log(s);
  lines.push(s);
  try { Switch.mkdirSync(DIR); Switch.writeFileSync(`${DIR}/${MODE}.log`, lines.join('\n') + '\n'); } catch {}
}
log(`JIT test: ${MODE}`);
log(`v8=${Switch.version && Switch.version.v8} mode=${MODE}`);
// Parts run between frames, so the screen shows how far it got.
setTimeout(() => {
  let wrong = 0, total = 0;
  const start = performance.now();
  try {
    runAll(() => performance.now(), (name, first, best, sum) => {
      const ok = sum === EXPECTED[name];
      if (!ok) wrong++;
      total += best;
      log(`${name.padEnd(11)} first ${first.toFixed(1).padStart(8)} ms   best ${best.toFixed(1).padStart(8)} ms   ${ok ? 'ok' : `WRONG ${sum}, expected ${EXPECTED[name]}`}`);
    });
    log(`TOTAL best ${total.toFixed(1)} ms, whole run ${(performance.now() - start).toFixed(0)} ms, ${wrong ? `${wrong} WRONG` : 'all results right'}`);
  } catch (e) {
    log(`FAILED: ${e && e.stack || e}`);
  }
  try {
    let raw = null; // the runtime writes it to its start folder
    for (const d of [DIR, 'sdmc:/switch', 'sdmc:']) if (!raw) try { raw = Switch.readFileSync(`${d}/nxjs-debug.log`); } catch {}
    if (raw) for (const l of new TextDecoder().decode(raw).split('\n')) if (/\[(jit|v8|boot|config)\]/.test(l)) log(l);
  } catch {}
  log('Done. Press + to exit.');
}, 300);
