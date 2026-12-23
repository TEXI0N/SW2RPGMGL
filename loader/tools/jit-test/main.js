/* BENCH */
const EXPECTED = {}; /* EXPECTED */
const MODE = ''; /* MODE */
const DIR = 'sdmc:/switch/SW2RPGMGL-jit-test';
const ctx = screen.getContext('2d');
const lines = []; // [text or columns, color]
const COLUMNS = [0, 0.2, 0.36, 0.52]; // parts of the screen width
let status = '';

// Everything is drawn again every frame, so nothing depends on what the screen kept.
function draw() {
  ctx.fillStyle = '#101624';
  ctx.fillRect(0, 0, screen.width, screen.height);
  const h = screen.height / 26;
  ctx.font = `${Math.floor(h * 0.72)}px sans-serif`;
  ctx.textBaseline = 'top';
  lines.forEach(([text, color], i) => {
    ctx.fillStyle = color;
    [].concat(text).forEach((t, c) => ctx.fillText(t, h + COLUMNS[c] * screen.width, h * (i + 0.7)));
  });
  ctx.fillStyle = '#ffd479';
  ctx.fillText(status, h, h * (lines.length + 1.2));
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
const frames = n => new Promise(done => { const f = () => (n-- > 0 ? requestAnimationFrame(f) : done()); f(); });

const saved = [];
function log(text, color = '#e8ecf4') {
  lines.push([text, color]);
  save([].concat(text).map(t => t.padEnd(14)).join(' '));
}
function save(text) {
  saved.push(text);
  try { Switch.mkdirSync(DIR); Switch.writeFileSync(`${DIR}/${MODE}.log`, saved.join('\n') + '\n'); } catch {}
}

(async () => {
  log(`JIT test ${MODE}    v8 ${Switch.version && Switch.version.v8}`, '#7fc8ff');
  log(['part', 'first', 'best'], '#8a94a8');
  let wrong = 0, total = 0, normal = 0;
  try {
    await runAll(() => performance.now(), (name, first, best, sum) => {
      const ok = sum === EXPECTED[name];
      if (!ok) wrong++;
      total += best;
      if (name !== 'codeChurn') normal += best;
      log([name, `${first.toFixed(1)} ms`, `${best.toFixed(1)} ms`, ok ? 'ok' : `WRONG ${sum}, expected ${EXPECTED[name]}`],
        ok ? '#a8e6a1' : '#ff7b7b');
    }, name => { status = `running ${name} ...`; return frames(3); });
    log(`8 normal parts ${normal.toFixed(1)} ms, with codeChurn ${total.toFixed(1)} ms`);
    log(wrong ? `${wrong} WRONG` : 'all results right', wrong ? '#ff7b7b' : '#a8e6a1');
  } catch (e) {
    log(`FAILED: ${e && e.stack || e}`, '#ff7b7b');
  }
  status = 'DONE. Press + to exit.';
  save('Done.');
})();
