// Script benchmark for V8 with and without its JIT. Every part returns a checksum that must match EXPECTED
// (made with `node loader/tools/jit-test/make.mjs --expected`): wrong JIT code shows up as WRONG, not as a fast time.
const PARTS = {
  numbers() {
    let a = 1, b = 0;
    for (let i = 0; i < 1500000; i++) { a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff; b = (b + (a >> 7) * 3) | 0; }
    return b;
  },
  floats() {
    let x = 0.5, s = 0;
    for (let i = 1; i < 600000; i++) { x = Math.sin(x) + i * 1e-6; s += x * x - Math.floor(x); }
    return Math.round(s * 1000);
  },
  methods() { // like RPG Maker's sprite / game object updates
    class Obj { constructor(i) { this._x = i; this._y = i * 2; this._n = 0; }
      get x() { return this._x; } set x(v) { this._x = v; }
      isBusy() { return this._n % 7 === 0; }
      update() { this._n++; if (this.isBusy()) this.x = (this.x + this._y) % 1000; else this._y = (this._y + 1) % 977; } }
    class Sub extends Obj { update() { super.update(); this.x = this.x + 1; } }
    const list = []; for (let i = 0; i < 200; i++) list.push(i % 3 ? new Obj(i) : new Sub(i));
    for (let f = 0; f < 500; f++) for (const o of list) o.update();
    return list.reduce((s, o) => s + o.x * 31 + o._y, 0);
  },
  arrays() {
    const n = 40000, a = []; let r = 7;
    for (let i = 0; i < n; i++) { r = (r * 16807) % 2147483647; a.push(r); }
    a.sort((p, q) => p - q);
    return a.filter((v, i) => i % 3 === 0).map(v => v % 1001).reduce((s, v) => s + v, 0);
  },
  strings() {
    let s = '', h = 0;
    for (let i = 0; i < 30000; i++) { s += String.fromCharCode(97 + i % 26); if (i % 50 === 0) s += '\\C[' + i % 9 + '] '; }
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h + s.split(' ').length;
  },
  regexps() { // compiled to native code with the JIT, interpreted without it
    const text = 'if(v[12]>=3&&s[7]){\\V[45] \\N[2] <Note: Fire 20%>} '.repeat(300); let n = 0;
    for (let k = 0; k < 6; k++) {
      n += text.match(/[vs]\[(\d+)\]/gi).length;
      n += text.replace(/\\([VN])\[(\d+)\]/g, (m, a, b) => a + b).length;
      n += (text.match(/<([^<>:]+):\s*(\w+)\s+(\d+)%>/g) || []).length;
    }
    return n;
  },
  exceptions() {
    let n = 0;
    const f = i => { if (i % 5 === 0) throw new Error('x' + i); return i; };
    for (let i = 0; i < 20000; i++) { try { n += f(i); } catch (e) { n += e.message.length; } finally { n++; } }
    return n;
  },
  generators() {
    function* g(n) { for (let i = 0; i < n; i++) yield i ^ 5; }
    let s = 0; for (let k = 0; k < 40; k++) for (const v of g(1500)) s += v; return s;
  },
};

// Many short-lived functions with garbage collections between them: code objects are made, freed and reused.
function codeChurn(round) {
  let s = 0;
  for (let i = 0; i < 60; i++) {
    const f = new Function('n', `let s=${i};for(let i=0;i<n;i++){s=(s*${3 + (i % 9)}+i+${round})%100003;}return s;`);
    for (let k = 0; k < 12; k++) s = (s + f(400)) % 1000003;
    s += new RegExp(`(${i}|a+b)[^c]{${1 + (i % 4)}}`).test(`xx${i}aab-${round}-`) ? 1 : 0;
  }
  if (typeof gc === 'function') gc();
  return s;
}
const CHURN_ROUNDS = 25;

// `pause` runs between the parts (the console test draws a frame there); it is not timed.
async function runAll(now, report, pause = () => {}) {
  for (const name in PARTS) {
    await pause(name);
    const times = []; let sum;
    for (let k = 0; k < 4; k++) { const t = now(); sum = PARTS[name](); times.push(now() - t); }
    report(name, times[0], Math.min(...times), sum);
  }
  await pause('codeChurn');
  const t = now(); let c = 0;
  for (let r = 0; r < CHURN_ROUNDS; r++) c = (c * 7 + codeChurn(r)) % 1000003;
  report('codeChurn', now() - t, now() - t, c);
}
