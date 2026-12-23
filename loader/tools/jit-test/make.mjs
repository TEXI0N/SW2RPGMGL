// Packs the JIT test for the console: dist/jit-test/switch/SW2RPGMGL-jit-test/{1-jitless,2-baseline,3-maglev,4-turbofan}.nro
//   node loader/tools/jit-test/make.mjs [--base <nxjs-switch2.nro>]     (the default is upstream/nx.js/nxjs-switch2.nro)
//   node loader/tools/jit-test/make.mjs --expected                      only prints the checksums
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const project = resolve(here, '..', '..', '..');
const bench = readFileSync(join(here, 'bench.js'), 'utf8');
const expected = {};
await vm.runInThisContext(`(report => { ${bench}\nreturn runAll(() => performance.now(), report); })`)((n, f, b, s) => {
  expected[n] = s;
  console.log(n.padEnd(11), b.toFixed(1), 'ms', s);
});
if (process.argv.includes('--expected')) process.exit(0);

const baseArg = process.argv.indexOf('--base');
const basePath = baseArg > 0 ? resolve(process.argv[baseArg + 1]) : join(project, 'upstream', 'nx.js', 'nxjs-switch2.nro');
const { NACP } = await import('@tootallnate/nacp');
const NRO = await import('@tootallnate/nro');
const RomFS = await import('@tootallnate/romfs');
const decoded = await NRO.decode(new Blob([readFileSync(basePath)]));

const ini = readFileSync(join(project, 'loader', 'romfs', 'nxjs.ini'), 'utf8');
const flags = /^flags = (.*)$/m.exec(ini)[1].trim();
const modes = {
  '1-jitless': ['off', flags],
  '2-baseline': ['on', `${flags} --no-maglev`],
  '3-maglev': ['on', flags],
  '4-turbofan': ['on', `${flags} --turbofan`],
};
const main = readFileSync(join(here, 'main.js'), 'utf8');
const outDir = join(project, 'dist', 'jit-test', 'switch', 'SW2RPGMGL-jit-test');
mkdirSync(outDir, { recursive: true });
let id = 0x016a697474650000n;
for (const [name, [jit, v8flags]] of Object.entries(modes)) {
  const nacp = new NACP(await decoded.nacp.arrayBuffer());
  nacp.title = `JIT test ${name}`;
  nacp.author = 'SW2RPGMGL';
  nacp.id = id += 0x1000n;
  new Uint8Array(nacp.buffer)[0x3025] = 0; // no profile selection
  const romfs = decoded.romfs ? await RomFS.decode(decoded.romfs) : Object.create(null);
  romfs['main.js'] = new Blob([main.replace('/* BENCH */', () => bench)
    .replace("{}; /* EXPECTED */", () => `${JSON.stringify(expected)};`)
    .replace("''; /* MODE */", () => `${JSON.stringify(name)};`)]);
  romfs['nxjs.ini'] = new Blob([`[v8]\njit = ${jit}\nwasm = off\nflags = ${v8flags}\n\n[memory]\nheap_limit = 512MiB\n\n[renderer]\nmode = auto\n`]);
  const out = await NRO.encode({ ...decoded, nacp: new Blob([new Uint8Array(nacp.buffer)]), romfs: await RomFS.encode(romfs) });
  writeFileSync(join(outDir, `${name}.nro`), Buffer.from(await out.arrayBuffer()));
  console.log(`wrote ${join(outDir, `${name}.nro`)}`);
}
