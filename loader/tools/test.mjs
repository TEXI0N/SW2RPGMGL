#!/usr/bin/env node
/**
 * Automated verification of the Universal Switch 2 MV Loader shims, multi-game discovery,
 * auto-font registration, audio format detection, and Demons Roots plugin compatibility.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { build } from 'esbuild';

// Optional read-only checks against real game files: set SW2_TEST_GAMES_DIR to a folder that holds
// the PC game folders (e.g. `OMORI`, `Dragon Conquista`). Those checks are skipped when it's unset.
const REAL_GAMES_DIR = process.env.SW2_TEST_GAMES_DIR || '';
const realGamePath = (...parts) => (REAL_GAMES_DIR ? join(REAL_GAMES_DIR, ...parts) : null);

const __dirname = dirname(fileURLToPath(import.meta.url));
const loaderDir = resolve(__dirname, '..');
const gameWww = resolve(loaderDir, '..', '..', 'Demons Roots', 'www');

// Bundle helper modules in memory for Node test execution
const bundleRes = await build({
  stdin: {
    contents: `
      export * from './src/log.ts';
      export * from './src/asm-native.ts';
      export * from './src/pic-text.ts';
      export * from './src/mz-tilemap.ts';
      export * from './src/mz-battle.ts';
      export * from './src/gradient-wipe.ts';
      export * from './src/assets.ts';
      export * from './src/games.ts';
      export * from './src/mv-compat.ts';
      export * from './src/mz-compat.ts';
      export * from './src/mv-fonts.ts';
      export * from './src/mv-patches.ts';
      export * from './src/script-source.ts';
      export * from './src/node-compat.ts';
      export * from './src/saves.ts';
      export * from './src/browser-host.ts';
      export * from './src/script-cache.ts';
      export * from './src/input.ts';
      export * from './src/stock-source.ts';
      export * from './src/quick-menu.ts';
      export * from './src/event-lookup.ts';
      export * from './src/visu-picture-text.ts';
      export * from './src/scene-probe.ts';
      export * from './src/mirror-check.ts';
      export * from './src/save-thumbs.ts';
      export * from './src/battle-windows.ts';
      export * from './src/sprite-cull.ts';
      export * from './src/perf-hud.ts';
      export * from './src/hires-text.ts';
      export * from './src/map-refresh.ts';
      export * from './src/torch-lights.ts';
      export * from './src/fade-wait.ts';
      export * from './src/picture-swap.ts';
      export * from './src/spine-rate.ts';
      export * from './src/scenery-composite.ts';
      export * from './src/light-mask-half.ts';
      export * from './src/redraw-skip.ts';
      export * from './src/window-size.ts';
      export * from './src/plugin-params.ts';
      export * from './src/mv-image-keep.ts';
      export * from './src/mv-preload-pace.ts';
      export * from './src/filter-bypass.ts';
      export * from './src/hud-refresh-skip.ts';
      export * from './src/battle-ink.ts';
      export * from './src/status-ink.ts';
      export * from './src/still-events.ts';
      export * from './src/gc-policy.ts';
      export * from './src/mv-image-requests.ts';
      export * from './src/mv-buffer-reuse.ts';
      export * from './src/marquee-windows.ts';
      export * from './src/mz-main-object.ts';
      export * from './src/video-frame-skip.ts';
      export * from './src/player-checker.ts';
      export * from './src/map-gen-skip.ts';
      export * from './src/name-keyboard.ts';
      export * from './src/stick-mouse.ts';
      export * from './src/volume.ts';
      export * from './src/apng-native.ts';
      export * from './src/mz-saves.ts';
      export * from './src/native-zlib.ts';
      export * from './src/glyph-fallback.ts';
      export * from './src/path-find.ts';
      export * from './src/audio-cache.ts';
      export * from './src/mz-json.ts';
      export * from './src/woff.ts';
      export * from './src/unicode-props.ts';
    `,
    resolveDir: loaderDir,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
  target: 'es2022',
});
const modUrl = `data:text/javascript;base64,${Buffer.from(bundleRes.outputFiles[0].text).toString('base64')}`;
const mod = await import(modUrl);
mod.allowConsole(); // as after applyOutputSize() in a game: some tests read the log through console.log

// Helper: in-memory mock SwitchApi
function createMockSwitch(initialFiles = {}) {
  const memFiles = new Map();
  for (const [k, v] of Object.entries(initialFiles)) {
    memFiles.set(k, typeof v === 'string' ? new TextEncoder().encode(v).buffer : v);
  }
  const sw = {
    argv: ['sdmc:/switch/switch2-MV-loader/switch2-MV-loader.nro'],
    statSync(p) {
      const clean = p.replace(/\/+$/, '');
      if (memFiles.has(clean)) return { mode: 0o100644, size: memFiles.get(clean).byteLength };
      const prefix = clean + '/';
      for (const k of memFiles.keys()) {
        if (k.startsWith(prefix)) return { mode: 0o040755, size: 0 };
      }
      return null;
    },
    mkdirSync() {},
    readFileSync(p) { return memFiles.get(p.replace(/\/+$/, '')) ?? null; },
    async readFile(p) { return memFiles.get(p.replace(/\/+$/, '')) ?? null; },
    writeFileSync(p, val) {
      memFiles.set(p.replace(/\/+$/, ''), typeof val === 'string' ? new TextEncoder().encode(val).buffer : val);
    },
    removeSync(p) { memFiles.delete(p.replace(/\/+$/, '')); },
    readDirSync(dir) {
      const clean = dir.replace(/\/+$/, '') + '/';
      const names = new Set();
      for (const k of memFiles.keys()) {
        if (k.startsWith(clean)) {
          const seg = k.slice(clean.length).split('/')[0];
          if (seg) names.add(seg);
        }
      }
      return [...names];
    },
    exit() {},
    _files: memFiles,
  };
  return sw;
}

// 1. Verify argv[0] -> loader directory resolution & direct-launch handoff args
assert.equal(
  mod.resolveLoaderDirFromArgv('sdmc:/switch/switch2-MV-loader/switch2-MV-loader.nro'),
  'sdmc:/switch/switch2-MV-loader',
);
assert.equal(
  mod.resolveLoaderDirFromArgv('sdmc:/switch/SW2RPGMGL/engines/mv-engine-switch2.nro'),
  'sdmc:/switch/SW2RPGMGL',
);
assert.equal(
  mod.resolveLoaderDirFromArgv('/switch/custom-mv/loader.nro'),
  'sdmc:/switch/custom-mv',
);
assert.equal(mod.resolveLoaderDirFromArgv(''), 'sdmc:/switch/SW2RPGMGL');
const handoff = mod.resolveLaunchArgs([
  'sdmc:/switch/SW2RPGMGL/engines/mv-engine-switch2.nro',
  'sdmc:/switch/SW2RPGMGL/engines/mv-engine-switch2.nro',
  'sdmc:/switch/SW2RPGMGL/demons-roots',
  'sdmc:/switch/SW2RPGMGL/SW2RPGMGL.nro',
]);
assert.equal(handoff.loaderDir, 'sdmc:/switch/SW2RPGMGL');
assert.equal(handoff.directGameDir, 'sdmc:/switch/SW2RPGMGL/demons-roots');
assert.equal(handoff.returnNroPath, 'sdmc:/switch/SW2RPGMGL/SW2RPGMGL.nro');
console.log('[PASS] Dynamic loader directory resolution & modular engine handoff args');

// 2. Verify multi-game discovery (standard www/, flat web export, mv-loader.json overrides, save counts)
const multiSw = createMockSwitch({
  'sdmc:/switch/switch2-MV-loader/demons-roots/www/index.html': '<html><title>DR</title></html>',
  'sdmc:/switch/switch2-MV-loader/demons-roots/www/data/System.json': JSON.stringify({
    gameTitle: 'Demons Roots v1.03',
    locale: 'ja_JP',
    hasEncryptedImages: true,
    hasEncryptedAudio: true,
  }),
  'sdmc:/switch/switch2-MV-loader/demons-roots/www/js/plugins.js': '{"name":"A","status":true},{"name":"B","status":true}',
  'sdmc:/switch/switch2-MV-loader/demons-roots/www/icon/icon.png': new Uint8Array([137, 80, 78, 71]).buffer,
  'sdmc:/switch/switch2-MV-loader/demons-roots/save/file1.rpgsave': 'abc',
  'sdmc:/switch/switch2-MV-loader/demons-roots/save/file2.rpgsave': 'def',
  'sdmc:/switch/switch2-MV-loader/demons-roots/save/global.rpgsave': 'ghi',

  'sdmc:/switch/switch2-MV-loader/another-rpg/www/index.html': '<html><title>Another RPG</title></html>',
  'sdmc:/switch/switch2-MV-loader/another-rpg/mv-loader.json': JSON.stringify({
    title: 'Another RPG (HD)',
    skipPlugins: ['MyBrokenPCPlugin'],
    audioFormat: 'm4a',
  }),

  'sdmc:/switch/switch2-MV-loader/flat-game/index.html': '<html><title>Flat Export RPG</title></html>',
  'sdmc:/switch/switch2-MV-loader/flat-game/js/rpg_core.js': '// core',
  // the new name wins over the old one
  'sdmc:/switch/switch2-MV-loader/flat-game/sw2rpgmgl.json': JSON.stringify({ title: 'Zeta (new file)' }),
  'sdmc:/switch/switch2-MV-loader/flat-game/mv-loader.json': JSON.stringify({ title: 'Old name' }),

  'sdmc:/switch/switch2-MV-loader/Black Souls 2/Game.ini': '[Game]\r\nLibrary=System\\RGSS301.dll\r\nTitle=BLACK SOULS 2\r\n',
  'sdmc:/switch/switch2-MV-loader/Black Souls 2/Game.rgss3a': 'RGSSAD',
  'sdmc:/switch/switch2-MV-loader/Black Souls 2/Save01.rvdata2': 'save1',
  'sdmc:/switch/switch2-MV-loader/mkxp-z-switch2.nro': 'NRO',
});

const found = mod.discoverGames(multiSw, 'sdmc:/switch/switch2-MV-loader');
assert.equal(found.length, 4);
assert.equal(found[0].title, 'Another RPG (HD)');
assert.equal(found[0].engine, 'mv');
assert.equal(found[0].config.audioFormat, 'm4a');
assert.deepEqual(found[0].config.skipPlugins, ['MyBrokenPCPlugin']);
assert.equal(found[1].title, 'BLACK SOULS 2');
assert.equal(found[1].engine, 'vxace');
assert.equal(found[1].encrypted, true);
assert.equal(found[1].saveCount, 1);
assert.equal(found[2].title, 'Demons Roots v1.03');
assert.equal(found[2].engine, 'mv');
assert.equal(found[2].saveCount, 2); // excludes global.rpgsave
assert.equal(found[2].pluginCount, 2);
assert.equal(found[2].encrypted, true);
assert.equal(found[2].iconPath, 'sdmc:/switch/switch2-MV-loader/demons-roots/www/icon/icon.png');
assert.equal(found[3].title, 'Zeta (new file)');
assert.equal(found[3].wwwRoot, 'sdmc:/switch/switch2-MV-loader/flat-game');
assert.equal(
  mod.findMkxpzNroPath(multiSw, 'sdmc:/switch/switch2-MV-loader'),
  'sdmc:/switch/switch2-MV-loader/mkxp-z-switch2.nro',
);
mod.saveLastSelectedGameId(multiSw, 'sdmc:/switch/switch2-MV-loader', 'demons-roots');
assert.equal(mod.loadLastSelectedGameId(multiSw, 'sdmc:/switch/switch2-MV-loader'), 'demons-roots');
console.log('[PASS] Multi-game SD discovery, metadata parsing, sw2rpgmgl.json / mv-loader.json & last-selected state');

// 3. Verify auto-font CSS parsing + FontFace registration + missing FontLoad alias
const cssParsed = mod.parseGameFontCss(`
  /* comment */
  @font-face {
    font-family: GameFont;
    src: url("Amarante-Regular.ttf");
  }
  @font-face {
    font-family: 'Sub Font';
    src: url('./mplus-1m-regular.ttf');
  }
`);
assert.deepEqual(cssParsed, [
  { family: 'GameFont', file: 'fonts/Amarante-Regular.ttf' },
  { family: 'Sub Font', file: 'fonts/mplus-1m-regular.ttf' },
]);

const fontSw = createMockSwitch({
  'sdmc:/g/www/fonts/gamefont.css': '@font-face { font-family: GameFont; src: url("Amarante-Regular.ttf"); }',
  'sdmc:/g/www/fonts/Amarante-Regular.ttf': new Uint8Array([1, 2, 3, 4]).buffer,
  'sdmc:/g/www/fonts/ship.otf': new Uint8Array([5, 6, 7, 8]).buffer,
  'sdmc:/g/www/js/plugins.js': 'var $plugins = [{"name":"FontLoad","status":true,"parameters":{"fontName":"FOT-SkipStd-D"}}];',
});
const registeredFonts = [];
globalThis.FontFace = class {
  constructor(family, bytes) {
    this.family = family;
    this.bytes = bytes;
  }
};
globalThis.fonts = {
  add(face) { registeredFonts.push(face.family); },
};
const fontAssets = mod.createAssetReader('sdmc:/g/www', fontSw);
await mod.registerGameFonts(fontAssets);
assert.ok(registeredFonts.includes('GameFont'));
assert.ok(registeredFonts.includes('Amarante-Regular'));
assert.ok(registeredFonts.includes('ship'));
assert.ok(registeredFonts.includes('FOT-SkipStd-D'));
console.log(`[PASS] Automatic font discovery & FontLoad aliasing (${registeredFonts.join(', ')})`);

{
  const fs = 'precision mediump float;' + String.fromCharCode(10) + 'varying lowp vec4 vColor; uniform mediump sampler2D s;';
  assert.equal(mod.promoteShaderPrecision(fs), 'precision highp float;' + String.fromCharCode(10) + 'varying highp vec4 vColor; uniform highp sampler2D s;');
  assert.equal(mod.promoteShaderPrecision('float mediumpx = 1.0; // lowpass'), 'float mediumpx = 1.0; // lowpass', 'only whole-word qualifiers');
  console.log('  ✓ shader precision promoted to highp');
}
{
  // Stock MV encounter speed is capped; plugin replacements (MPP_EncounterEffect) keep their own timing
  assert.equal(mod.isStockEncounterEffectSpeed(function() { return 60; }), true);
  assert.equal(mod.isStockEncounterEffectSpeed(function() {
    if ($gameSystem.encEffType < 0) { return Alias.ScMa_encounterEffectSpeed.call(this); } else { return MPPlugin.EffectDuration; }
  }), false);
  // Scene-change GC only while the outgoing scene is hidden
  const rt = { $gameScreen: { brightness: () => 255 } };
  class Scene_Map {}
  class Scene_Boot {}
  const mapShatter = new Scene_Map(); mapShatter._fadeSprite = { opacity: 0 };
  assert.equal(mod.isSceneHiddenForGc(mapShatter, rt), false, 'no GC during a visible battle-start effect');
  const mapFaded = new Scene_Map(); mapFaded._fadeSprite = { opacity: 255 };
  assert.equal(mod.isSceneHiddenForGc(mapFaded, rt), true, 'GC when faded out (MV)');
  const mzFaded = new Scene_Map(); mzFaded._fadeOpacity = 255;
  assert.equal(mod.isSceneHiddenForGc(mzFaded, rt), true, 'GC when faded out (MZ)');
  assert.equal(mod.isSceneHiddenForGc(new Scene_Map(), { $gameScreen: { brightness: () => 0 } }), true, 'GC when screen is dark');
  assert.equal(mod.isSceneHiddenForGc(new Scene_Boot(), rt), true, 'GC after boot');
  console.log('  ✓ encounter-effect timing kept & scene GC only on hidden transitions');
}
{
  // RetryBattle snapshot: no LZString pass at battle start, plugin load logic untouched
  let compressCalls = 0;
  const LZString = {
    compressToBase64: (s) => { compressCalls++; return 'LZ:' + s; },
    decompressFromBase64: (s) => s.slice(3),
  };
  const JsonEx = { stringify: JSON.stringify, parse: JSON.parse };
  let state = { gold: 10 };
  let restoredMap = false;
  const DataManager = {
    makeSaveContents() { return { ...state }; },
    extractSaveContents(c) { state = c; },
    saveGameForRetry: function() {
      var json = JsonEx.stringify(this.makeSaveContents());
      this._retryData = LZString.compressToBase64(json);
    },
    loadGameForRetry: function() {
      if (this._retryData) {
        var json = LZString.decompressFromBase64(this._retryData);
        this.extractSaveContents(JsonEx.parse(json));
        restoredMap = true; // e.g. Nightmare Knight's prevGameMap.restoreForBattleRetry
      }
    },
  };
  const rt = { DataManager, LZString, JsonEx };
  assert.equal(mod.installFastRetrySnapshot(rt), true);
  DataManager.saveGameForRetry();
  assert.equal(compressCalls, 0, 'retry snapshot skips compression');
  state = { gold: 0 };
  DataManager.loadGameForRetry();
  assert.deepEqual(state, { gold: 10 }, 'retry restores the snapshot');
  assert.equal(restoredMap, true, "plugin's own load logic still runs");
  assert.equal(LZString.compressToBase64('x'), 'LZ:x', 'other compression untouched');
  assert.equal(LZString.decompressFromBase64('LZ:x'), 'x', 'other decompression untouched');
  assert.equal(mod.installFastRetrySnapshot({ DataManager: {}, LZString }), false, 'no RetryBattle -> not installed');
  console.log('  ✓ RetryBattle snapshot stored without LZString');
}
{
  // Font setter memo: same font string is not re-parsed, but save()/restore() changes are honoured
  let parses = 0;
  class FakeCtx {
    constructor() { this._font = '10px sans-serif'; this._stack = []; }
    get font() { return this._font; }
    set font(v) { if (this.font === v) return; parses++; this._font = v; }
    save() { this._stack.push(this._font); }
    restore() { this._font = this._stack.pop(); }
  }
  const ctx = new FakeCtx();
  mod.installFontLeakGuard(ctx);
  ctx.font = '28px GameFont';
  ctx.font = '28px GameFont';
  ctx.font = 'bold 28px GameFont';
  assert.equal(parses, 1, 'repeat + bold-stripped same font set natively once');
  assert.equal(ctx.font, 'bold 28px GameFont', 'logical font kept');
  ctx.save(); ctx.font = '20px Other'; ctx.restore();
  assert.equal(parses, 2);
  ctx.save(); ctx.font = '20px Other';
  assert.equal(parses, 3, 'after restore() the font is set again');
  assert.equal(ctx._font, '20px Other', 'native font matches the last assignment');
  ctx.restore();
  assert.equal(ctx._font, '28px GameFont');
  assert.equal(ctx.font, 'bold 28px GameFont', 'restore() brings back the font name too');
  ctx.save(); ctx.save(); ctx.font = '12px Inner'; ctx.restore();
  assert.equal(ctx.font, 'bold 28px GameFont', 'nested save / restore');
  ctx.restore(); ctx.restore();
  assert.equal(ctx.font, 'bold 28px GameFont', 'an extra restore() changes nothing');
  console.log('  ✓ canvas font setter skips unchanged fonts');
}
{
  // MV tint: identical pass list to stock, minus the exact no-op passes
  const stock = function(x, y, w, h) {
    var context = this._context;
    context.globalCompositeOperation = 'copy';
    context.globalCompositeOperation = 'saturation';
    context.globalCompositeOperation = 'difference';
    context.globalCompositeOperation = 'source-atop';
    context.globalCompositeOperation = 'destination-in';
  };
  assert.equal(mod.isStockExecuteTint(stock), true);
  assert.equal(mod.isStockExecuteTint(function() { return 1; }), false);
  const run = (tone, color) => {
    const ops = [];
    const ctx = {
      set globalCompositeOperation(v) { this._op = v; },
      get globalCompositeOperation() { return this._op; },
      fillStyle: '', globalAlpha: 1,
      drawImage() { ops.push(`draw:${this._op}`); },
      fillRect() { ops.push(`fill:${this._op}:${this.fillStyle}@${this.globalAlpha}`); },
    };
    const g = { canUseSaturationBlend: () => true, canUseDifferenceBlend: () => true };
    const u = { rgbToCssColor: (r, gg, b) => `rgb(${r},${gg},${b})` };
    mod.executeTintSkippingNoOps({ _colorTone: tone, _blendColor: color }, ctx, {}, 0, 0, 10, 10, g, u);
    return ops;
  };
  assert.deepEqual(run([0, 0, 0, 0], [255, 255, 255, 128]), [
    'draw:copy', 'fill:lighter:rgb(0,0,0)@1', 'fill:source-atop:rgb(255,255,255)@0.5019607843137255', 'draw:destination-in',
  ], 'flash only: 4 passes instead of 8');
  assert.deepEqual(run([-68, -68, 0, 68], [0, 0, 0, 0]), [
    'draw:copy', 'fill:saturation:rgba(255,255,255,0.26666666666666666)@1', 'fill:lighter:rgb(0,0,0)@1',
    'fill:difference:white@1', 'fill:lighter:rgb(68,68,0)@1', 'fill:difference:white@1', 'draw:destination-in',
  ], 'negative tone + gray keeps the inversion trio and saturation');
  console.log('  ✓ MV tint skips only exact no-op passes');
}
{
  // Deferred colour-only re-tints are applied once the interval has passed
  let refreshed = 0;
  const sp = { _bitmap: {}, _drTintAt: 1000, _refresh() { refreshed++; } };
  const gone = { _destroyed: true, _refresh() { refreshed += 100; } };
  const rt = { __drTintPending: new Set([sp, gone]) };
  mod.flushPendingTints(rt, 1000 + mod.TINT_MIN_INTERVAL_MS - 1);
  assert.equal(refreshed, 0, 'too early');
  assert.equal(rt.__drTintPending.has(gone), false, 'destroyed sprites dropped');
  mod.flushPendingTints(rt, 1000 + mod.TINT_MIN_INTERVAL_MS);
  assert.equal(refreshed, 1, 'final colour applied');
  assert.equal(rt.__drTintPending.size, 0);
  console.log('  ✓ deferred tints flushed with the final colour');
}
{
  // drawTextEx batching: same positions, fewer drawText calls, message windows untouched
  function Window_Base() {}
  Window_Base.prototype.processCharacter = function(textState) {
    switch (textState.text[textState.index]) {
    case '\n': this.processNewLine(textState); break;
    case '\f': this.processNewPage(textState); break;
    case '\x1b': this.processEscapeCharacter(this.obtainEscapeCode(textState), textState); break;
    default: this.processNormalCharacter(textState); break;
    }
  };
  Window_Base.prototype.processNormalCharacter = function(textState) {
    var c = textState.text[textState.index++];
    var w = this.textWidth(c);
    this.contents.drawText(c, textState.x, textState.y, w * 2, textState.height);
    textState.x += w;
  };
  Window_Base.prototype.textWidth = function(c) { return this.contents.measureTextWidth(c); };
  Window_Base.prototype.processNewLine = function(ts) { ts.x = 0; ts.y += 36; ts.index++; };
  function Window_Message() {}
  Window_Message.prototype = Object.create(Window_Base.prototype);
  const mkContents = (kern) => ({
    calls: [], fontFace: 'GameFont', fontSize: 28, textColor: '#fff',
    measureTextWidth(t) { return t.length * 10 - (kern && t.length > 1 ? 1 : 0); },
    drawText(t, x, y, mw, lh) { this.calls.push([t, x, y]); },
  });
  const rt = { Window_Base, Window_Message };
  assert.equal(mod.installBatchedTextRuns(rt), true);
  const run = (win, text) => {
    const ts = { text, index: 0, x: 0, y: 0, height: 36 };
    while (ts.index < text.length) win.processCharacter(ts);
    return win.contents.calls;
  };
  const w = new Window_Base(); w.contents = mkContents(false);
  assert.deepEqual(run(w, 'Fire\nIce'), [['Fire', 0, 0], ['Ice', 0, 36]]);
  const k = new Window_Base(); k.contents = mkContents(true);
  assert.deepEqual(run(k, 'Ab'), [['A', 0, 0], ['b', 10, 0]], 'kerned run drawn per character');
  const m = new Window_Message(); m.contents = mkContents(false);
  assert.equal(run(m, 'Hi').length, 2, 'message windows keep one character per call');
  const mf = new Window_Message(); mf.contents = mkContents(false); mf._lineShowFast = true;
  assert.deepEqual(run(mf, 'Hi'), [['Hi', 0, 0]], 'shown-at-once message lines are batched');
  assert.equal(Object.prototype.hasOwnProperty.call(w.contents, 'drawText'), true, 'own drawText restored');
  console.log('  ✓ drawTextEx plain runs batched with unchanged positions');
}
// Graphics.loadFont(name, url) at runtime registers the shipped file under the requested family
// (In Stars And Time: 'default1' <- fonts/VCR_OSD_MONO_1.001.ttf)
assert.equal(mod.registerFontFamilySync('default1', 'fonts/Amarante-Regular.ttf'), true);
assert.ok(registeredFonts.includes('default1'), 'requested family registered');
assert.equal(mod.registerFontFamilySync('default1', 'fonts/Amarante-Regular.ttf'), false, 'registered once');
assert.equal(mod.registerFontFamilySync('GameFont', 'fonts/ship.otf'), false, 'never replaces a family from fonts/');
assert.equal(mod.registerFontFamilySync('missing', 'fonts/nope.ttf'), false, 'missing file is ignored');
assert.equal(mod.registerFontFamilySync('spaced', './fonts/Amarante%2DRegular.ttf'), true, 'relative, URL-encoded path');
console.log('[PASS] Graphics.loadFont registers runtime font families');

// 4. Verify audio format auto-detection (OGG vs M4A-only)
const oggSw = createMockSwitch({ 'sdmc:/g/www/audio/bgm/Theme1.rpgmvo': 'ogg' });
assert.deepEqual(mod.detectAudioSupport(mod.createAssetReader('sdmc:/g/www', oggSw)), { canOgg: true, canM4a: false });
const m4aSw = createMockSwitch({ 'sdmc:/g/www/audio/bgm/Theme1.m4a': 'm4a' });
assert.deepEqual(mod.detectAudioSupport(mod.createAssetReader('sdmc:/g/www', m4aSw)), { canOgg: false, canM4a: true });
console.log('[PASS] Audio format auto-detection (.ogg/.rpgmvo vs .m4a-only)');

// 5. Verify real Demons Roots game folder (if present) + all 136 plugins + per-game extra skip
if (existsSync(join(gameWww, 'index.html'))) {
  const indexHtml = readFileSync(join(gameWww, 'index.html'), 'utf8');
  const scripts = mod.extractIndexScripts(indexHtml);
  assert.equal(scripts.length, 14, `Expected 14 scripts in index.html, got ${scripts.length}`);
  assert.equal(scripts[0], 'js/libs/pixi.js');
  assert.equal(scripts[scripts.length - 1], 'js/main.js');
  console.log(`[PASS] Real Demons Roots index.html script plan (${scripts.length} scripts)`);

  const pluginsSrc = readFileSync(join(gameWww, 'js', 'plugins.js'), 'utf8');
  const enabled = [...pluginsSrc.matchAll(/"name":"([^"]+)","status":true/g)].map((m) => m[1]);
  assert.equal(enabled.length, 136);
  const preparer = mod.createScriptPreparer();
  let skipped = 0;
  let syntaxChecked = 0;
  for (const name of enabled) {
    const rel = `js/plugins/${name}.js`;
    const full = join(gameWww, rel);
    assert.ok(existsSync(full), `Missing enabled plugin file: ${full}`);
    const src = readFileSync(full, 'utf8');
    const prepared = preparer(rel, src);
    if (prepared === null) {
      skipped++;
    } else {
      new Function(prepared);
      syntaxChecked++;
    }
  }
  assert.equal(skipped, 5, `Expected 5 skipped PC-only plugins, got ${skipped}`);
  assert.equal(syntaxChecked, 131, `Expected 131 valid gameplay plugins, got ${syntaxChecked}`);
  console.log('[PASS] All 136 Demons Roots plugins verified (131 syntax-valid, 5 PC-only skipped)');

  // Also test real Demons Roots/www/fonts/ directory discovery
  const realFonts = readdirSync(join(gameWww, 'fonts')).filter((f) => /\.(?:ttf|otf)$/i.test(f));
  assert.ok(realFonts.length >= 9, `Expected >= 9 fonts in Demons Roots/www/fonts, got ${realFonts.length}`);
  console.log(`[PASS] Real Demons Roots fonts detected (${realFonts.length} font files)`);
}

// 6. Verify per-game skipPlugins override & default PC screen-recorder skips
const customPreparer = mod.createScriptPreparer(['CustomBrokenPlugin']);
assert.equal(customPreparer('js/plugins/CustomBrokenPlugin.js', 'console.log(1);'), null);
assert.equal(customPreparer('js/plugins/MakeScreenMovie.js', 'class ScreenRecorder {}'), null);
assert.equal(customPreparer('js/plugins/RecScene.js', 'class ScreenRecorder {}'), null);
assert.notEqual(customPreparer('js/plugins/NormalPlugin.js', "'use strict';\nvar x = 1;"), null);
console.log('[PASS] Per-game skipPlugins & default PC screen-recorder plugin skips');

// 6b. Verify browser-host MediaRecorder / captureStream / localStorage shims + spaced game paths
const spacedSw = createMockSwitch({
  'sdmc:/switch/switch2-MV-loader/Detective Girl of the Steam City/www/index.html': '<html></html>',
});
const spacedAssets = mod.createAssetReader(
  'sdmc:/switch/switch2-MV-loader/Detective Girl of the Steam City/www',
  spacedSw,
);
assert.equal(spacedAssets.exists('index.html'), true);
const fakeScreen = {
  width: 1280,
  height: 720,
  getContext: () => ({
    save() {}, restore() {}, setTransform() {}, scale() {}, translate() {}, rotate() {}, transform() {},
    beginPath() {}, rect() {}, clip() {}, fillRect() {}, clearRect() {}, drawImage() {},
    canvas: { width: 1280, height: 720 },
  }),
};
mod.createBrowserHost(spacedAssets, customPreparer, fakeScreen, { gameTitle: 'Detective Girl' });
assert.equal(globalThis.MediaRecorder.isTypeSupported('video/webm;codecs=vp9'), true);
const testCanvas = globalThis.document.createElement('canvas');
{
  // The game's own page -> canvas conversion on our canvas gives the pointer position back (OrangeMouseData, Drill)
  const savedG = globalThis.Graphics;
  globalThis.Graphics = {
    _canvas: testCanvas, _realScale: 1,
    pageToCanvasX(x) { return Math.round((x - this._canvas.offsetLeft) / this._realScale); },
    pageToCanvasY(y) { return Math.round((y - this._canvas.offsetTop) / this._realScale); },
  };
  const ev = mod.pageEventAt(691, 344);
  assert.deepEqual([Graphics.pageToCanvasX(ev.pageX), Graphics.pageToCanvasY(ev.pageY)], [691, 344]);
  globalThis.Graphics = savedG;
  console.log('[PASS] Mouse positions can be worked out from the canvas');
}
assert.deepEqual(testCanvas.captureStream().getTracks(), []);
globalThis.localStorage.setItem('k', 'v');
assert.equal(globalThis.localStorage.getItem('k'), 'v');
assert.equal(typeof globalThis.XMLDocument, 'function', 'PIXI BitmapFontLoader tests `instanceof XMLDocument`');
assert.equal({} instanceof globalThis.XMLDocument, false);
globalThis.document.exitPointerLock(); globalThis.document.createElement('canvas').requestPointerLock?.();
assert.equal(typeof globalThis.document.exitPointerLock, 'function', 'MV3D releases the mouse on scene changes');
{
  // a game typing into a hidden <input>: focus() opens the Switch keyboard
  const prevNative = globalThis.__drNative;
  const asked = [];
  globalThis.__drNative = { ...(prevNative || {}), swkbdPrompt: (init, max, guide) => { asked.push([init, max, guide]); return 'Takeshi Yamada!'; } };
  try {
    const input = globalThis.document.createElement('input');
    input.type = 'text'; input.maxLength = 8; input.value = 'Isao';
    let inputs = 0;
    input.addEventListener('input', () => inputs++);
    input.focus();
    assert.equal(asked.length, 0, 'not in the document: nothing opens');
    globalThis.document.body.appendChild(input);
    input.focus();
    assert.deepEqual(asked[0].slice(0, 2), ['Isao', 8], 'opened with the text and the length');
    assert.equal(input.value, 'Takeshi ', 'typed text, cut to maxLength');
    assert.equal(inputs, 1, 'an input event like a browser');
    const keys = [];
    input.addEventListener('keydown', (e) => keys.push([e.key, e.keyCode]));
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(keys, [['Enter', 13]], 'OK on the Switch keyboard = Enter in the field (HTML name panels)');
    input.focus();
    assert.equal(asked.length, 1, 'focused again right after closing: not opened again');
    const file = globalThis.document.createElement('input');
    file.type = 'file';
    globalThis.document.body.appendChild(file);
    file.focus();
    assert.equal(asked.length, 1, 'not a text field: nothing');
    // Cancel on the Switch keyboard = Escape
    globalThis.__drNative = { ...(prevNative || {}), swkbdPrompt: () => null };
    await new Promise((r) => setTimeout(r, 650));
    const other = globalThis.document.createElement('input');
    other.type = 'text';
    globalThis.document.body.appendChild(other);
    const keys2 = [];
    other.addEventListener('keydown', (e) => keys2.push(e.key));
    other.focus();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(keys2, ['Escape'], 'cancel = Escape');
  } finally {
    globalThis.__drNative = prevNative;
  }
}
console.log('[PASS] Spaced folder paths + MediaRecorder / captureStream / localStorage shims');

// 7. Verify asset path normalization & traversal blocking
assert.equal(mod.normalizeAssetRelPath('./img/pictures/test%20name.png?v=1'), 'img/pictures/test name.png');
assert.equal(mod.normalizeAssetRelPath('../secret.txt'), null);
assert.equal(mod.normalizeAssetRelPath('data/../dataEx/TrpParticles.json'), 'dataEx/TrpParticles.json');
assert.equal(mod.normalizeAssetRelPath('data/../../x.json'), null);
assert.equal(mod.normalizeAssetRelPath('sdmc:/escape'), null);
console.log('[PASS] Asset path normalization & traversal guard');

// 8. Verify per-game isolated node-compat & atomic saves
const saveSw = createMockSwitch();
const fakeGlobal = {};
const gDir = 'sdmc:/switch/switch2-MV-loader/demons-roots';
mod.installNodeCompat(fakeGlobal, saveSw, `${gDir}/www`, `${gDir}/save`, undefined, gDir, 'Demons Roots v1.03');
assert.equal(fakeGlobal.process.mainModule.filename, `${gDir}/www/index.html`);
assert.equal(fakeGlobal.nw.Window.get().title, 'Demons Roots v1.03');
const fsShim = fakeGlobal.require('fs');
fsShim.writeFileSync('save/test.txt', 'hello-universal');
assert.equal(fsShim.readFileSync('save/test.txt', 'utf8'), 'hello-universal');
assert.ok(saveSw._files.has(`${gDir}/save/test.txt`));

// readdir with { withFileTypes: true } gives Dirents; the 3-argument callback form works
fsShim.writeFileSync('save/sub/inner.txt', 'x');
const dirents = fsShim.readdirSync('save', { withFileTypes: true });
const byName = Object.fromEntries(dirents.map((d) => [d.name, d]));
assert.ok(byName['test.txt'].isFile() && !byName['test.txt'].isDirectory(), 'a file Dirent');
assert.ok(byName.sub.isDirectory() && !byName.sub.isFile(), 'a folder Dirent');
assert.deepEqual(fsShim.readdirSync('save').sort(), dirents.map((d) => d.name).sort(), 'plain names without options');
const asyncDirents = await new Promise((res) => fsShim.readdir('save', { withFileTypes: true }, (e, f) => res(f)));
assert.equal(typeof asyncDirents[0].isFile, 'function');
// stream: plugins that define or pipe streams load
const streamShim = fakeGlobal.require('stream');
const piped = [];
const sink = new streamShim.Writable();
sink._write = (c, _e, cb) => { piped.push(String(c).toUpperCase()); cb(); };
const src = new streamShim.Readable();
src.pipe(sink);
src.push('a'); src.push('b'); src.push(null);
assert.deepEqual(piped, ['A', 'B']);
class Upper extends streamShim.Transform { _transform(c, _e, cb) { cb(null, String(c).toUpperCase()); } }
const out = [];
const t = new Upper();
t.on('data', (c) => out.push(c));
t.write('x');
assert.deepEqual(out, ['X']);
assert.equal(typeof streamShim.PassThrough, 'function');
console.log('[PASS] fs.readdir withFileTypes and the stream shim');

// Verify Greenworks / Steamworks, Discord, os & events shims (e.g. Fear & Hunger)
const gw = fakeGlobal.require('./js/libs/greenworks');
assert.equal(gw.initAPI(), true);
assert.equal(gw.isCloudEnabled(), false);
let achFired = false;
gw.activateAchievement('TEST_ACH', () => { achFired = true; });
assert.equal(achFired, true);
assert.equal(typeof gw.someUnknownFutureSteamCall, 'function');
assert.equal(gw.someUnknownFutureSteamCall(), false);
assert.equal(fakeGlobal.require('os').arch(), 'arm64');
const { EventEmitter } = fakeGlobal.require('events');
const ee = new EventEmitter();
let evHit = false;
ee.once('ping', () => { evHit = true; });
ee.emit('ping');
assert.equal(evHit, true);

const fakeRuntime = {
  StorageManager: {},
  LZString: {
    compressToBase64: (s) => Buffer.from(s, 'utf8').toString('base64'),
    decompressFromBase64: (s) => Buffer.from(s, 'base64').toString('utf8'),
  },
};
mod.installSdSaves(fakeRuntime, saveSw, `${gDir}/save`);
fakeRuntime.StorageManager.save(1, '{"actor":"Deathpolca"}');
assert.equal(fakeRuntime.StorageManager.exists(1), true);
assert.equal(fakeRuntime.StorageManager.load(1), '{"actor":"Deathpolca"}');
fakeRuntime.StorageManager.saveCommonSave('{"switches":[1,2,3]}');
assert.equal(fakeRuntime.StorageManager.existsCommonSave(), true);
assert.equal(fakeRuntime.StorageManager.loadCommonSave(), '{"switches":[1,2,3]}');
assert.ok(saveSw._files.has(`${gDir}/save/common.rpgsave`));
console.log('[PASS] Per-game isolated node-compat & atomic SD saves');

// 9. Verify viewport calculation for both 816x624 and 1280x720 MV games
const vp816 = mod.computeViewport(816, 624, 1920, 1080, 'fit');
assert.equal(vp816.h, 1080);
assert.equal(vp816.w, 1412);
assert.equal(vp816.x, 254);
const vp1280 = mod.computeViewport(1280, 720, 1920, 1080, 'fit');
assert.equal(vp1280.w, 1920);
assert.equal(vp1280.h, 1080);
assert.equal(vp1280.x, 0);
console.log('[PASS] Viewport letterboxing (816x624 & 1280x720 -> 1080p)');

import { deflateSync } from 'node:zlib';

// 11. Verify no-op setValue guard & selective Game_Map.refresh() dependency indexing
let ev1Refreshes = 0;
let ev2Refreshes = 0;
function FakeGameEvent(id, varId) {
  this._eventId = id;
  this._pageIndex = 0;
  this._varId = varId;
}
FakeGameEvent.prototype.event = function () {
  return {
    pages: this._varId
      ? [{ conditions: { switch1Valid: false, switch2Valid: false, variableValid: true, variableId: this._varId, variableValue: 5 } }]
      : [{ conditions: { switch1Valid: false, switch2Valid: false, variableValid: false } }],
  };
};
FakeGameEvent.prototype.meetsConditions = function (page) {
  const c = page.conditions;
  if (c.switch1Valid && !c.switch1Id) return false;
  if (c.variableValid && c.variableId < 0) return false;
  return true;
};
FakeGameEvent.prototype.refresh = function () {
  if (this._eventId === 1) ev1Refreshes++;
  if (this._eventId === 2) ev2Refreshes++;
};
function FakeGameVariables() { this._data = []; }
FakeGameVariables.prototype.setValue = function (id, v) { this._data[id] = Math.floor(v); this.onChange(); };
FakeGameVariables.prototype.onChange = function () { selRuntime.$gameMap.requestRefresh(); };
function FakeGameMap() {
  this._mapId = 1;
  this._needsRefresh = false;
  this._events = [new FakeGameEvent(1, 10), new FakeGameEvent(2, 0)];
  this._commonEvents = [];
}
FakeGameMap.prototype.events = function () { return this._events; };
FakeGameMap.prototype.requestRefresh = function () { this._needsRefresh = true; };
FakeGameMap.prototype.refreshTileEvents = function () {};
FakeGameMap.prototype.refresh = function () {
  for (const e of this._events) e.refresh();
  this._needsRefresh = false;
};
const selRuntime = {
  $dataSystem: { switches: ['', 's1'], variables: ['', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11'] },
  Game_Event: FakeGameEvent,
  Game_Variables: FakeGameVariables,
  Game_Map: FakeGameMap,
};
selRuntime.$gameMap = new FakeGameMap();
selRuntime.$gameVariables = new FakeGameVariables();
mod.installMvCompat(selRuntime, { isDirectGpu: () => true, beginFrame() {}, endFrame() {} });
// Initial refresh builds dependency index (full refresh)
selRuntime.$gameMap.refresh();
assert.equal(ev1Refreshes, 1);
assert.equal(ev2Refreshes, 1);
// Writing variable 11 (used by neither event) -> refreshes 0 events!
selRuntime.$gameVariables.setValue(11, 42);
assert.equal(selRuntime.$gameMap._needsRefresh, true);
selRuntime.$gameMap.refresh();
assert.equal(ev1Refreshes, 1);
assert.equal(ev2Refreshes, 1);
// Writing unchanged variable 11 -> does not even request refresh!
selRuntime.$gameVariables.setValue(11, 42);
assert.equal(selRuntime.$gameMap._needsRefresh, false);
// Writing variable 10 (used by event 1 only) -> refreshes ONLY event 1!
selRuntime.$gameVariables.setValue(10, 7);
selRuntime.$gameMap.refresh();
assert.equal(ev1Refreshes, 2);
assert.equal(ev2Refreshes, 1);
console.log('[PASS] No-op setValue guard & selective Game_Map.refresh() dependency indexing');

// 12. Verify half-res Lightmask downscale + dynamic _addSprite -> Sprite._refresh never overflows baseTexture
function FakeLightmask() {
  this._maskBitmap = {
    _canvas: { width: 866, height: 630 },
    _context: { setTransform() {} },
    _baseTexture: { realWidth: 866, realHeight: 630, width: 866, height: 630, update() {} },
  };
  this._sprites = [];
  this.children = [];
}
FakeLightmask.prototype._updateMask = function () {
  // Simulate Lightmask._addSprite creating a new Sprite bound to _maskBitmap mid-_updateMask
  const sp = new FakeSprite();
  sp._bitmap = this._maskBitmap;
  sp._frame = { x: 0, y: 0, width: sp._bitmap.width, height: sp._bitmap.height };
  sp._refresh();
  this._sprites.push(sp);
};
function FakeSprite() {
  this._bitmap = null;
  this._frame = { x: 0, y: 0, width: 0, height: 0 };
  this.scale = { x: 1, y: 1 };
  this.texture = { frame: { width: 0, height: 0 } };
}
FakeSprite.prototype._refresh = function () {
  const bw = this._bitmap.width;
  const bh = this._bitmap.height;
  const bt = this._bitmap._baseTexture;
  if (this._frame.width > bt.width || this._frame.height > bt.height || bw > bt.width || bh > bt.height) {
    throw new Error(`Texture Error: ${this._frame.width}x${this._frame.height} > ${bt.width}x${bt.height}`);
  }
  this.texture.frame.width = this._frame.width;
  this.texture.frame.height = this._frame.height;
};
const lmRuntime = {
  Lightmask: FakeLightmask,
  Sprite: FakeSprite,
  Graphics: { frameCount: 0 },
  $gameMap: { _displayX: 0, _displayY: 0 },
  $gamePlayer: { _realX: 0, _realY: 0 },
};
mod.installMvCompat(lmRuntime, { isDirectGpu: () => true, beginFrame() {}, endFrame() {} });
const lmInst = new FakeLightmask();
lmInst._updateMask();
assert.equal(lmInst._maskBitmap.width, 866);
assert.equal(lmInst._maskBitmap._canvas.width, 433);
assert.equal(lmInst._sprites[0].texture.frame.width, 433);
assert.equal(lmInst._sprites[0].scale.x, 2);
assert.equal(lmInst._maskBitmap.smooth, true, 'the 2x upscaled mask must use linear scaling (no blocky light edges)');
console.log('[PASS] Half-res Lightmask GPU upscale + dynamic Sprite._refresh bounds safety');

// 13. Verify Game_Interpreter compiled script cache (command111 / command122 / command355) & Weather cap
function FakeInterpreter() {
  this._index = 0;
  this._indent = 0;
  this._branch = {};
  this._params = [];
  this._list = [];
  this._vars = {};
  this._skipped = false;
}
FakeInterpreter.prototype.currentCommand = function () { return this._list[this._index]; };
FakeInterpreter.prototype.nextEventCode = function () { return this._list[this._index + 1]?.code ?? 0; };
FakeInterpreter.prototype.skipBranch = function () { this._skipped = true; };
FakeInterpreter.prototype.operateVariable = function (id, _op, val) { this._vars[id] = val; };
FakeInterpreter.prototype.command111 = function () { throw new Error('should use compiled cache'); };
FakeInterpreter.prototype.command122 = function () { throw new Error('should use compiled cache'); };
FakeInterpreter.prototype.command355 = function() {
  var script = this.currentCommand().parameters[0] + '\n';
  while (this.nextEventCode() === 655) {
    this._index++;
    script += this.currentCommand().parameters[0] + '\n';
  }
  eval(script);
  return true;
};

function FakeWeather() {
  this.power = 9;
  this._sprites = [];
  this.origin = { x: 0, y: 0 };
}
FakeWeather.prototype._addSprite = function () { this._sprites.push({ ax: 10, ay: 20, x: 0, y: 0 }); };
FakeWeather.prototype._removeSprite = function () { this._sprites.pop(); };
FakeWeather.prototype._updateSprite = function () {};
FakeWeather.prototype._updateAllSprites = function () {};

const interpRuntime = { Game_Interpreter: FakeInterpreter, Weather: FakeWeather };
mod.installMvCompat(interpRuntime, { isDirectGpu: () => true, beginFrame() {}, endFrame() {} });
const ip = new FakeInterpreter();
ip._params = [12, '1 + 1 === 2;'];
assert.equal(ip.command111(), true);
assert.equal(ip._branch[0], true);
assert.equal(ip._skipped, false);
ip._params = [12, 'false'];
ip.command111();
assert.equal(ip._skipped, true);
ip._params = [5, 5, 0, 4, '6 * 7;'];
ip.command122();
assert.equal(ip._vars[5], 42);
ip._list = [{ code: 355, parameters: ['this._ran = 99;'] }];
ip._index = 0;
ip.command355();
assert.equal(ip._ran, 99);
const w = new FakeWeather();
w._updateAllSprites();
assert.equal(w._sprites.length, 40);
console.log('[PASS] Game_Interpreter compiled script cache & Weather sprite cap');

// 14. Verify gamepad bridges for Forbidden Orders (isKeycodeTriggered/isSpecialCode) & Claire's Quest (hideUI/escape)
{
  function Scene_Map() {}
  function Scene_Custom() {}
  const fakeInput = {
    gamepadMapper: { 0: 'ok', 1: 'cancel', 2: 'hideUI', 3: 'menu' },
    keyMapper: {},
    _gamepadStates: [],
    _currentState: {},
    _latestButton: null,
    _pressedTime: 0,
    _latestKeyCode: null,
    _inputSpecialKeyCode: undefined,
    clear() { this._currentState = {}; this._latestButton = null; this._latestKeyCode = null; },
    isTriggered(name) { return this._latestButton === name && this._pressedTime === 0; },
    isPressed(name) { return Boolean(this._currentState[name]); },
    isKeycodeTriggered(kc) { return this._latestKeyCode === kc && this._pressedTime === 0; },
    isSpecialCode(k) { return k === 'enter' && this._inputSpecialKeyCode === 13; },
    isArrowPressed() { return [37, 38, 39, 40].includes(this._inputSpecialKeyCode); },
    _updateGamepadState(pad) {
      const prev = this._gamepadStates[pad.index] || [];
      const next = pad.buttons.map((b) => Boolean(b.pressed));
      this._gamepadStates[pad.index] = next;
      for (let i = 0; i < next.length; i++) {
        if (next[i] !== Boolean(prev[i])) {
          const sym = this.gamepadMapper[i];
          if (sym) {
            this._currentState[sym] = next[i];
            if (next[i]) { this._latestButton = sym; this._pressedTime = 0; }
          }
        }
      }
    },
  };
  const fakeRuntime = { Input: fakeInput, Scene_Map, SceneManager: { _scene: new Scene_Custom() } };
  const bridge = mod.createInputBridge();
  bridge.installIntoRuntime(fakeRuntime, () => ({ x: 0, y: 0, w: 816, h: 624, gw: 816, gh: 624 }));

  const makePad = (pressedIndices) => ({
    index: 0,
    connected: true,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: pressedIndices.includes(i) })),
  });

  // Press A (button 1 -> ok): must trigger Input.isKeycodeTriggered(13) and Input.isSpecialCode('enter')
  fakeInput._updateGamepadState(makePad([1]));
  assert.equal(fakeInput.isKeycodeTriggered(13), true);
  assert.equal(fakeInput.isSpecialCode('enter'), true);
  assert.equal(fakeInput._latestKeyCode, 13);

  // Press Y (button 2 -> shift): must NOT trigger hideUI (remapped to ZL button 6)
  fakeInput._updateGamepadState(makePad([2]));
  assert.equal(Boolean(fakeInput._currentState.shift), true);
  assert.equal(Boolean(fakeInput._currentState.hideUI), false);

  // Press ZL (button 6 -> tab + hideUI): must trigger hideUI and keycode 72
  fakeInput._updateGamepadState(makePad([6]));
  assert.equal(Boolean(fakeInput._currentState.hideUI), true);
  assert.equal(fakeInput.isKeycodeTriggered(72), true);

  // Press B (button 0 -> cancel): satisfies 'escape' in custom scenes, but NOT on Scene_Map
  fakeInput._updateGamepadState(makePad([0]));
  assert.equal(fakeInput.isTriggered('escape'), true);
  fakeRuntime.SceneManager._scene = new Scene_Map();
  assert.equal(fakeInput.isTriggered('escape'), false);

  console.log('[PASS] Gamepad keycode/escape/hideUI bridges (Forbidden Orders & Claire\'s Quest)');
}

// 15. Verify RPG Maker MZ discovery, script plan, Effekseer shim & fs.renameSync
{
  const mzSw = createMockSwitch({
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/index.html': '<title>Dragon</title>',
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/js/rmmz_core.js': '// mz core',
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/data/System.json': JSON.stringify({
      gameTitle: 'Dragon Conquista',
      hasEncryptedImages: true,
      hasEncryptedAudio: true,
    }),
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/js/plugins.js': 'var $plugins = [{name:"A",status:true},{name:"B",status:false}];',
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/save/file1.rmmzsave': 'zipdata',
  });
  const found = mod.discoverGames(mzSw, 'sdmc:/switch/SW2RPGMGL');
  assert.equal(found.length, 1);
  assert.equal(found[0].engine, 'mz');
  assert.equal(found[0].title, 'Dragon Conquista');
  assert.equal(found[0].pluginCount, 1);
  assert.equal(found[0].saveCount, 1);
  assert.equal(found[0].encrypted, true);

  const single = mod.inspectSingleMzGame(mzSw, 'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista');
  assert.equal(single?.engine, 'mz');

  const scripts = mod.extractMzMainScripts('const scriptUrls = ["js/libs/pixi.js","js/libs/pako.min.js","js/rmmz_core.js","js/rmmz_managers.js","js/rmmz_objects.js","js/plugins.js"];');
  assert.equal(scripts.length, 6);

  const prep = mod.createMzScriptPreparer();
  assert.equal(prep('js/libs/effekseer.min.js', 'code'), '');
  assert.equal(prep('js/plugins/Shiro_SteamworksAPI.js', 'code'), null);
  assert.equal(prep('js/plugins/PluginCommonBase.js', 'code'), 'code');

  // Verify top-level const/let/class hoisting across separate eval() calls (NUUN_Base pattern)
  const hoisted = prep(
    'js/plugins/NUUN_Base.js',
    `const NUUN_Base_Ver = 140;
let __mzTestLet = 42;
class __MzTestClass { static ok() { const inner = 1; for (let i = 0; i < 2; i++) {} return inner; } }
(() => { const privateConst = 'const inside'; const re = /const x/g; return privateConst + re; })();`,
  );
  assert.ok(hoisted.includes('var NUUN_Base_Ver = 140;'));
  assert.ok(hoisted.includes('var __mzTestLet = 42;'));
  assert.ok(hoisted.includes(';globalThis["__MzTestClass"]=__MzTestClass;'));
  assert.ok(hoisted.includes('const inner = 1;'));
  assert.ok(hoisted.includes('for (let i = 0;'));
  assert.ok(hoisted.includes("const privateConst = 'const inside';"));
  (0, eval)(hoisted);
  assert.equal(globalThis.NUUN_Base_Ver, 140);
  assert.equal(globalThis.__mzTestLet, 42);
  assert.equal(globalThis.__MzTestClass.ok(), 1);
  delete globalThis.NUUN_Base_Ver;
  delete globalThis.__mzTestLet;
  delete globalThis.__MzTestClass;

  // Verify Unicode property escape rewrite (Fs.js RE_UNKNOWN in V8 without i18n)
  const rewrittenRe = prep(
    'js/plugins/Fs.js',
    String.raw`const RE_UNKNOWN = /^(?:[a-z0-9$_]+|[\p{L}\p{N}\p{Pc}\p{M}\p{Cf}]+|[\p{P}\p{S}]+|[^ \t\r\n]+)/iu;`,
  );
  assert.ok(!rewrittenRe.includes('\\p{'));
  new Function(rewrittenRe);

  // Verify all enabled real MZ game plugins (read-only) parse cleanly after createMzScriptPreparer
  for (const realMz of [
    realGamePath('Dragon Conquista'),
    realGamePath('Stranded with You'),
  ].filter(Boolean)) {
    const pjsPath = join(realMz, 'js', 'plugins.js');
    if (existsSync(pjsPath)) {
      const pjsSrc = readFileSync(pjsPath, 'utf8');
      const entries = new Function(`${pjsSrc}; return $plugins;`)();
      let checked = 0;
      for (const entry of entries) {
        if (!entry?.status || !entry?.name) continue;
        const fp = join(realMz, 'js', 'plugins', `${entry.name}.js`);
        if (!existsSync(fp)) continue;
        const src = readFileSync(fp, 'utf8');
        const out = prep(`js/plugins/${entry.name}.js`, src);
        if (out === null) continue;
        new Function(out);
        checked++;
      }
      assert.ok(checked > 0);
    }
  }

  // Verify WOFF 1.0 -> SFNT TTF/OTF conversion on real MZ mplus-1m-regular.woff
  const realWoffPath = realGamePath('Dragon Conquista', 'fonts', 'mplus-1m-regular.woff');
  if (realWoffPath && existsSync(realWoffPath)) {
    const woffBuf = readFileSync(realWoffPath);
    const woffAb = woffBuf.buffer.slice(woffBuf.byteOffset, woffBuf.byteOffset + woffBuf.byteLength);
    const sfnt = mod.decodeWoffToSfnt(woffAb, (u8) => new Uint8Array(inflateSync(u8)));
    assert.ok(sfnt && sfnt.byteLength >= 1731228);
    const dv = new DataView(sfnt);
    assert.equal(dv.getUint32(0, false), 0x00010000);
    assert.equal(dv.getUint16(4, false), 20);
  }

  const mzRt = {};
  mod.installEffekseerShim(mzRt);
  assert.equal(mzRt.effekseer.createContext(), null);

  // Verify fs.renameSync for MZ StorageManager atomic saves
  const nodeTarget = {};
  mod.installNodeCompat(
    nodeTarget,
    mzSw,
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista',
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista/save',
    undefined,
    'sdmc:/switch/SW2RPGMGL/games/Dragon Conquista',
  );
  const fsMod = nodeTarget.require('fs');
  fsMod.writeFileSync('save/file2.rmmzsave', 'hello-mz');
  fsMod.renameSync('save/file2.rmmzsave', 'save/file2.rmmzsave_');
  assert.equal(fsMod.existsSync('save/file2.rmmzsave'), false);
  assert.equal(fsMod.readFileSync('save/file2.rmmzsave_', 'utf8'), 'hello-mz');
  // Verify multi-encoding TextDecoder (utf-16le, utf-16be, latin1, uppercase UTF-8) & screen touch events
  {
    const tdHostScreen = {
      width: 1280,
      height: 720,
      listeners: {},
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      getContext() { return null; },
    };
    const prevScreen = globalThis.screen;
    globalThis.screen = tdHostScreen;
    try {
      const dummyAssets = mod.createAssetReader('sdmc:/switch/SW2RPGMGL/games/test', mzSw);
      mod.createBrowserHost(dummyAssets, (_p, s) => s, tdHostScreen, { enableWebGL: true });
      const u16le = new Uint8Array([0x41, 0x00, 0x42, 0x00, 0x43, 0x00]); // "ABC"
      assert.equal(new TextDecoder('utf-16le').decode(u16le), 'ABC');
      const u16be = new Uint8Array([0x00, 0x41, 0x00, 0x42]); // "AB"
      assert.equal(new TextDecoder('utf-16be').decode(u16be), 'AB');
      assert.equal(new TextDecoder('latin1').decode(new Uint8Array([0x48, 0x69, 0xe9])), 'Hi\u00e9');
      assert.equal(new TextDecoder('UTF-8').decode(new Uint8Array([0x4f, 0x4b])), 'OK');

      // Verify Switch 2 touchscreen events attach to `screen` and drive TouchInput (1-finger + 2-finger cancel)
      const events = [];
      const mockTouchInput = {
        _screenPressed: false,
        _pressedTime: 99,
        clear() {},
        _onTrigger(x, y) { events.push(['trigger', x, y]); },
        _onCancel(x, y) { events.push(['cancel', x, y]); },
        _onMove(x, y) { events.push(['move', x, y]); },
        _onRelease(x, y) { events.push(['release', x, y]); },
      };
      const inp = mod.createInputBridge();
      inp.installIntoRuntime({ TouchInput: mockTouchInput }, () => ({ x: 169, y: 0, w: 942, h: 720, gw: 816, gh: 624 }));
      assert.ok(tdHostScreen.listeners.touchstart?.length === 1);
      tdHostScreen.listeners.touchstart[0]({ touches: [{ clientX: 640, clientY: 360 }], changedTouches: [{ clientX: 640, clientY: 360 }] });
      assert.equal(mockTouchInput._screenPressed, true);
      assert.equal(mockTouchInput._pressedTime, 0);
      assert.equal(events[0][0], 'trigger');
      assert.ok(Math.abs(events[0][1] - 408) <= 2 && Math.abs(events[0][2] - 312) <= 2);
      tdHostScreen.listeners.touchstart[0]({ touches: [{ clientX: 640, clientY: 360 }, { clientX: 700, clientY: 360 }], changedTouches: [{ clientX: 700, clientY: 360 }] });
      assert.equal(events[1][0], 'cancel');
      tdHostScreen.listeners.touchend[0]({ touches: [], changedTouches: [{ clientX: 640, clientY: 360 }] });
      assert.equal(mockTouchInput._screenPressed, false);
      assert.equal(events[2][0], 'release');
    } finally {
      globalThis.screen = prevScreen;
    }
  }
  console.log('[PASS] RPG Maker MZ discovery, Effekseer shim, plugin filter, TextDecoder, touch & atomic saves');
}

// 13. Verify Ambrosia (PixiJS v5 MV WebGL2 auto-detect), Mirage Rebellion (balloon/anim playing guard,
//     Window width/height no-op guard, child-sprite guard), & Nightmare Knight (FontLoad URL pairing,
//     FloatVariables preservation)
{
  // PixiJS v5 MV WebGL2 auto-detection
  assert.equal(mod.detectMvWebGLReason('{"name":"enc_lv2d","status":true}', null, null), 'Live2D');
  assert.equal(mod.detectMvWebGLReason('{"name":"mv3d","status":true,"description":""}', null, null), 'MV3D');
  assert.equal(mod.detectMvWebGLReason('{"name":"mv3d","status":false}', null, null), null);
  assert.equal(mod.detectMvWebGLReason(null, 'this._renderer = new PIXI.Renderer(options);', null), 'PixiJS v5');
  assert.equal(mod.detectMvWebGLReason(null, null, '/*!\n * pixi.js - v5.3.8\n */'), 'PixiJS v5');
  assert.equal(mod.detectMvWebGLReason('{"name":"YEP_CoreEngine","status":true}', 'new PIXI.CanvasRenderer()', 'pixi.js - v4.5.4'), null);
  // In Stars And Time hard-wires the renderer type and calls checkWebGL() -> needs WebGL2 mode
  assert.equal(mod.detectMvWebGLReason(null, null, null,
    "SceneManager.preferableRendererType = function() {\n        return 'webgl';\n    if (Utils.isOptionValid('canvas')) {"), 'forced WebGL');
  assert.equal(mod.detectMvWebGLReason(null, null, null,
    "SceneManager.preferableRendererType = function() {\n    if (Utils.isOptionValid('canvas')) {\n        return 'canvas';"), null);

  // FontLoad paired URL extraction
  const flEntries = mod.extractFontLoadEntries(
    'var $plugins = [{"name":"FontLoad","status":true,"parameters":{"フォント名1":"Phenomena","フォントURL1":"fonts/Phenomena-Regular.otf","ロード完了まで待機":"true"}}];',
  );
  assert.deepEqual(flEntries, [{ family: 'Phenomena', file: 'fonts/Phenomena-Regular.otf' }]);

  // MV runtime compat: Window no-op size guard + FloatVariables preservation + Sprite_Character balloonPlaying/children guard
  class MockEvent {
    constructor() {
      this._drStateRev = 1;
      this._realX = 5; this._realY = 5; this._PosZ = 0;
      this._characterName = ''; this._characterIndex = 0; this._tileId = 0;
      this._opacity = 255; this._transparent = false; this._blendMode = 0;
      this._animationId = 0; this._balloonId = 0;
      this._animationPlaying = false; this._balloonPlaying = false;
    }
    screenX() { return 240; }
    screenY() { return 240; }
  }
  let charUpdates = 0;
  class MockSpriteChar {
    constructor(ch) {
      this._character = ch;
      this._tilesetId = 1;
      this._characterName = ''; this._characterIndex = 0; this._tileId = 0;
      this.opacity = 255; this.visible = true; this.blendMode = 0;
      this.x = 240; this.y = 240; this.scale = { x: 1, y: 1 };
      this._frame = { width: 48, height: 48 };
      this._balloonSprite = null;
      this._animationSprites = [];
      this.children = [];
    }
    update() {
      charUpdates++;
      if (!this._balloonSprite && this._character._balloonPlaying) {
        this._character._balloonPlaying = false;
      }
    }
  }
  let winRefreshes = 0;
  function MockWindow() { this._width = 0; this._height = 0; }
  MockWindow.prototype._refreshAllParts = function () { winRefreshes++; };
  Object.defineProperty(MockWindow.prototype, 'width', {
    configurable: true,
    get() { return this._width; },
    set(v) { this._width = v; this._refreshAllParts(); },
  });
  Object.defineProperty(MockWindow.prototype, 'height', {
    configurable: true,
    get() { return this._height; },
    set(v) { this._height = v; this._refreshAllParts(); },
  });
  function MockFloatVars() { this._data = []; }
  MockFloatVars.prototype.setValue = function (id, val) { this._data[id] = val; };
  function MockMap() {
    this._mapId = 1; this._tilesetId = 1; this._displayX = 0; this._displayY = 0;
    this._events = []; this._needsRefresh = false;
  }
  MockMap.prototype.tileWidth = () => 48;
  MockMap.prototype.tileHeight = () => 48;
  let drawn = 0;
  MockSpriteChar.prototype.renderWebGL = function () { drawn++; };
  MockMap.prototype.isLoopHorizontal = () => false;
  MockMap.prototype.isLoopVertical = () => false;
  MockMap.prototype.refresh = function () {};
  MockMap.prototype.requestRefresh = function () { this._needsRefresh = true; };
  MockMap.prototype.events = function () { return this._events; };
  MockEvent.prototype.meetsConditions = function () { return true; };

  const mockRt = {
    Graphics: { width: 1280, height: 720, frameCount: 0 },
    Window: MockWindow,
    Game_Variables: MockFloatVars,
    Game_Map: MockMap,
    Game_Event: MockEvent,
    Sprite_Character: MockSpriteChar,
    $dataSystem: { variables: ['', 'v1', 'v2'], switches: ['', 's1'] },
    $gameMap: new MockMap(),
    Bitmap: { _reuseImages: [] },
  };
  mod.installMvCompat(mockRt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  // MV 1.6.2 image reuse is off: a pushed image never comes back
  mockRt.Bitmap._reuseImages.push({});
  assert.equal(mockRt.Bitmap._reuseImages.length, 0, 'images must not be reused between bitmaps');

  // 1) Window width/height no-op guard
  const w = new MockWindow();
  w.width = 0; w.height = 0; // first init write
  const afterFirst = winRefreshes;
  w.width = 0; w.height = 0; w.width = 0; w.height = 0; // no-op writes skipped!
  assert.equal(winRefreshes, afterFirst);
  w.width = 200; // real change refreshes!
  assert.equal(winRefreshes, afterFirst + 1);

  // 2) FloatVariables preservation (0.5 must NOT be floored to 0 and dropped!)
  const fv = new MockFloatVars();
  fv.setValue(1, 0.5);
  assert.equal(fv._data[1], 0.5);

  // 3) Sprite_Character balloonPlaying must NOT enter fast path before endBalloon clears _balloonPlaying!
  const ev = new MockEvent();
  const sp = new MockSpriteChar(ev);
  sp.update(); sp.update(); // warm up rc >= 2 -> _drFastOk = true
  assert.equal(sp._drFastOk, true);
  // Simulate frame right after Sprite_Character.endBalloon() nulled _balloonSprite while _balloonPlaying is still true:
  ev._balloonPlaying = true;
  const beforeCalls = charUpdates;
  sp.update();
  assert.equal(charUpdates, beforeCalls + 1, 'Sprite_Character must run full update while _balloonPlaying is true');
  assert.equal(ev._balloonPlaying, false, 'endBalloon must clear _balloonPlaying on next tick');

  // 4) Sprite_Character with child sprites (TMNamePop / TMAnimeLight) must NOT enter fast path!
  sp.children.push({ name: 'namePop' });
  const beforeChildCalls = charUpdates;
  sp.update();
  assert.equal(charUpdates, beforeChildCalls + 1);
  assert.equal(sp._drFastOk, false);

  // 4a) TN_SpriteExtender / bush-depth half-body children (_upperBody/_lowerBody) still allow the fast path
  const tnEv = new MockEvent();
  const tnSp = new MockSpriteChar(tnEv);
  tnSp._upperBody = { name: 'upper' };
  tnSp._lowerBody = { name: 'lower' };
  tnSp.children.push(tnSp._upperBody, tnSp._lowerBody);
  tnSp.update(); tnSp.update();
  assert.equal(tnSp._drFastOk, true, 'half-body children only -> fast path allowed');
  const beforeTn = charUpdates;
  tnSp.update();
  assert.equal(charUpdates, beforeTn, 'unchanged half-body sprite skips the full update');
  tnEv._drStateRev++; // event turned / animated -> parent recomputes the halves
  tnSp.update();
  assert.equal(charUpdates, beforeTn + 1);
  tnSp.children.push({ name: 'namePop' }); // any other child still forces full updates
  tnSp.update();
  assert.equal(tnSp._drFastOk, false);

  // 4a2) The camera scrolls away and back to exactly where it was: the sprite must follow the last step too
  {
    const scEv = new MockEvent();
    const gm = mockRt.$gameMap;
    scEv.screenX = () => Math.round((scEv._realX - gm._displayX) * 48);
    scEv.screenY = () => Math.round((scEv._realY - gm._displayY) * 48);
    const scSp = new MockSpriteChar(scEv);
    scSp.y = 240;
    scSp.update(); scSp.update();
    assert.equal(scSp._drFastOk, true);
    for (const d of [0.125, 0.5, 1, 0.5, 0.125, 0, 0, -0.125, 0]) {
      gm._displayY = d;
      const before = charUpdates;
      scSp.update();
      assert.equal(charUpdates, before, 'scrolling alone stays on the fast path');
      assert.equal(scSp.y, scEv.screenY(), `sprite must sit at its map position (display ${d})`);
    }
    gm._displayY = 0;
  }

  // 4a3) Far outside the view: placed only now and then, and at once when the camera gets near; not drawn
  {
    const gm = mockRt.$gameMap;
    const ev2 = new MockEvent();
    ev2._realX = 100;
    ev2.screenX = () => Math.round((ev2._realX - gm._displayX) * 48);
    ev2.screenY = () => 240;
    const s2 = new MockSpriteChar(ev2);
    s2.x = ev2.screenX();
    s2.y = 240;
    s2.update(); s2.update(); s2.update();
    assert.equal(s2._drOffscreenRender, true);
    const full = charUpdates;
    drawn = 0;
    for (const d of [1, 2, 3, 2, 1, 0.5]) { gm._displayX = d; s2.update(); s2.renderWebGL({}); }
    assert.deepEqual([charUpdates, drawn], [full, 0]);
    gm._displayX = 90; // camera jumps to the event
    s2.update();
    s2.renderWebGL({});
    assert.deepEqual([s2.x, s2._drOffscreenRender, drawn], [480, false, 1]);
    gm._displayX = 0;
    s2.update();
    for (let i = 0; i < 17; i++) s2.update();
    ev2._characterName = 'Changed'; // noticed within 16 ticks while far away
    const seen = charUpdates;
    for (let i = 0; i < 16; i++) s2.update();
    assert.ok(charUpdates > seen);
  }

  // 4a5) OMORI event icons are moved by Sprite_Character.update: no shortcut for such characters
  {
    function IconChar(ch) { return Object.assign(this, new MockSpriteChar(ch)); }
    IconChar.prototype = Object.create(MockSpriteChar.prototype);
    Object.assign(IconChar.prototype, { __drSafeThrottle: false, updateEventcon() {}, update() { charUpdates++; } });
    const iconRt = { ...mockRt, Sprite_Character: IconChar };
    mod.installMvCompat(iconRt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
    const ev5 = new MockEvent();
    const s5 = new IconChar(ev5);
    s5.x = 100;
    s5.y = 100;
    s5.update(); s5.update(); s5.update();
    const before = charUpdates;
    s5.update();
    assert.equal(charUpdates, before, 'no icon: fast');
    ev5._eventIndex = 1;
    s5.update(); s5.update();
    assert.equal(charUpdates, before + 2, 'icon: full update every tick');
  }

  // 4a4) UltraMode7 map (3D camera): always the game's own update, never treated as off-screen
  {
    const s3 = new MockSpriteChar(new MockEvent());
    s3.x = 5000;
    s3.update(); s3.update(); s3.update();
    assert.equal(s3._drOffscreenRender, true);
    mockRt.$gameMap.useUltraMode7 = true;
    const before = charUpdates;
    s3.update(); s3.update();
    assert.deepEqual([charUpdates - before, s3._drOffscreenRender, s3._drFastOk], [2, false, false]);
    mockRt.$gameMap.useUltraMode7 = false;
  }

  // 4b) Off-screen sprites that cannot use the fast path (lights, emitters) run the full update only
  //     every 8th tick while they stay off-screen, and immediately once they come back into view
  const farEv = new MockEvent();
  let farX = 5000;
  farEv.screenX = () => farX;
  const farSp = new MockSpriteChar(farEv);
  farSp.children.push({ name: 'animeLight' });
  farSp.x = 5000;
  farSp.update(); farSp.update(); // warm up -> ready & marked off-screen
  assert.equal(farSp._drOffscreenRender, true);
  const beforeOff = charUpdates;
  for (let i = 0; i < 16; i++) farSp.update();
  assert.equal(charUpdates - beforeOff, 2, 'far off-screen sprite: 2 full updates in 16 ticks');
  farX = 240; // scrolled back into view
  const beforeBack = charUpdates;
  farSp.update();
  assert.equal(charUpdates, beforeBack + 1, 'sprite back on screen gets a full update immediately');
  farEv._balloonId = 3; // a balloon on an off-screen event always runs the full update
  farX = 5000; farSp.x = 5000; farSp._drOffscreenRender = true;
  const beforeBalloon = charUpdates;
  farSp.update();
  assert.equal(charUpdates, beforeBalloon + 1);

  // 5) Braille Pattern Blank (U+2800) normalization, patternHeight null-bitmap guard, & Window_EventMiniLabel empty culling
  let drawnText = '';
  function MockBitmap() { this.fontFace = 'GameFont'; }
  MockBitmap.prototype.drawText = function (t) { drawnText = t; };
  MockBitmap.prototype.measureTextWidth = function (t) { return String(t).length * 8; };
  function MockMiniLabel() { this.initialize(); }
  MockMiniLabel.prototype.initialize = function () { this.visible = true; this._text = ''; };
  MockMiniLabel.prototype.update = function () {};
  function MockSpriteCharPat() { this._tileId = 0; this.bitmap = undefined; }
  MockSpriteCharPat.prototype.patternHeight = function () { return this.bitmap.height / 8; };
  MockSpriteCharPat.prototype.patternWidth = function () { return this.bitmap.width / 12; };
  const mockRt2 = {
    Bitmap: MockBitmap,
    Window_EventMiniLabel: MockMiniLabel,
    Sprite_Character: MockSpriteCharPat,
  };
  mod.installMvCompat(mockRt2, { isDirectGpu: () => true, getWebGLContext: () => ({}) }, {});
  const mb = new MockBitmap();
  mb.drawText('Leo:\u2800"Be\u2800careful."');
  assert.equal(drawnText, 'Leo: "Be careful."');
  const ml = new MockMiniLabel();
  assert.equal(ml.visible, false);
  ml.visible = true; ml._text = ''; ml.update();
  assert.equal(ml.visible, false);
  const scPat = new MockSpriteCharPat();
  assert.equal(scPat.patternHeight(), 0);
  assert.equal(scPat.patternWidth(), 0);
  scPat.bitmap = { width: 576, height: 384 };
  assert.equal(scPat.patternHeight(), 48);
  assert.equal(scPat.patternWidth(), 48);

  console.log('[PASS] PixiJS v5 MV WebGL2 detect, FontLoad URLs, Window size guard, FloatVariables, balloon/child-sprite, U+2800, patternHeight & MiniLabel culling');
}

// 21. Verify GraphicalDesignMode runtime enablement, WebGL2 maxSkip=0 & VSync phase-lock,
//     closed/idle FTKR message & sub-window skip, HalfMove/KMS/MKR zero-alloc fast paths, and nw exit routing
{
  assert.equal(mod.DEFAULT_SKIPPED_PLUGINS.has('GraphicalDesignMode.js'), false, 'GraphicalDesignMode.js must run to load ContainerProperties.json');

  let msgCalls = 0;
  let choiceCalls = 0;
  let goldCalls = 0;
  let sensorCalls = 0;
  let sceneUpdates = 0;
  let fakeClock = 1000;

  function MockWinMsg(id) {
    this._windowId = id;
    this._openness = 0;
    this._opening = false;
    this._closing = false;
    this.pause = false;
    this._textState = null;
    this._gameMessage = { _texts: [], isBusy() { return this._texts.length > 0; } };
  }
  MockWinMsg.prototype.update = function () { msgCalls++; };
  function MockChoice() {
    this._openness = 0;
    this._opening = false;
    this._closing = false;
    this.active = false;
  }
  MockChoice.prototype.update = function () { choiceCalls++; };
  function MockGold() {
    this._openness = 0;
    this._opening = false;
    this._closing = false;
    this.active = true; // Window_Base default!
  }
  MockGold.prototype.update = function () { goldCalls++; };
  function MockCharBase() {}
  MockCharBase.prototype.pos = function (x, y) { return this._x === x && this._y === y; };
  function MockEv(x, y, through, activeMsg) {
    this._x = x; this._y = y; this._through = through;
    this._sensorStatus = 0;
    this._activeMsg = activeMsg;
    this._shown = false;
  }
  MockEv.prototype.isThrough = function () { return this._through; };
  MockEv.prototype.hasMapActiveMessage = function () { return this._activeMsg; };
  MockEv.prototype.isMapActiveMessageShown = function () { return this._shown; };
  MockEv.prototype.setMapActiveMessageShown = function (v) { this._shown = v; };
  MockEv.prototype.getMapActiveMessageRange = function () { return 3; };
  MockEv.prototype.sensorUpdate = function () { sensorCalls++; };
  function MockMap(evs) { this._events = evs; }
  MockMap.tileUnit = 0.5;
  MockMap.prototype.events = function () { return this._events.filter(Boolean); };
  MockMap.prototype.eventsXy = function (x, y) { return this.events().filter((event) => event.pos(x, y)); };
  MockMap.prototype.eventsXyNt = function (x, y) { return this.events().filter((event) => event.posNt(x, y)); };
  MockMap.prototype.eventsXyUnitNt = function (x, y) { return this.events().filter((event) => event.posExpansionNt(x, y)); };
  function MockPlayer() { this._x = 5; this._y = 5; }
  MockPlayer.prototype.canMove = function () { return true; };
  MockPlayer.prototype.calcDistanceForMapActiveMessage = function (ev) {
    return Math.hypot(ev._x - this._x, ev._y - this._y);
  };
  MockPlayer.prototype.findAvailableMapActiveMessageEvents = function () {
    return runtime21.$gameMap.events().filter((e) => e.hasMapActiveMessage() && !e.isMapActiveMessageShown());
  };

  const evNear = new MockEv(5.5, 5, false, true);
  const evFar = new MockEv(20, 20, false, true);
  const evThrough = new MockEv(5, 5, true, false);
  const mapObj = new MockMap([null, evNear, evFar, evThrough]);

  const runtime21 = {
    Utils: { isDesignMode: () => true },
    Graphics: {
      _maxSkip: 3,
      _skipCount: 0,
      width: 1280,
      height: 720,
      render() { this._skipCount = Math.min(2, this._maxSkip); },
    },
    SceneManager: {
      _deltaTime: 1 / 60,
      _currentTime: fakeClock,
      _accumulator: 0,
      _scene: { constructor: { name: 'Scene_Map' } },
      _getTimeInMsWithoutMobileSafari: () => fakeClock,
      isSceneChanging: () => false,
      updateInputData() {},
      changeScene() {},
      updateScene() { sceneUpdates++; },
      renderScene() {},
      requestUpdate() {},
      updateMain() {},
    },
    Window_Message: MockWinMsg,
    Window_ChoiceList: MockChoice,
    Window_Gold: MockGold,
    Game_CharacterBase: MockCharBase,
    Game_Event: MockEv,
    Game_Map: MockMap,
    Game_Player: MockPlayer,
    $gameMap: mapObj,
  };
  mod.installMvCompat(runtime21, { isDirectGpu: () => true, getWebGLContext: () => ({}), beginFrame() {}, endFrame() {} }, {});

  // 1) GraphicalDesignMode forced to read-only runtime mode + WebGL2 maxSkip=0 & skipCount=0 even after reset
  assert.equal(runtime21.Utils.isDesignMode(), false);
  assert.equal(runtime21.Graphics._maxSkip, 0);
  runtime21.Graphics._maxSkip = 3; // simulate Graphics.initialize() overwriting _maxSkip after installMvCompat
  runtime21.Graphics._skipCount = 2;
  runtime21.Graphics.render({});
  assert.equal(runtime21.Graphics._maxSkip, 0, 'WebGL2 Graphics.render must re-enforce _maxSkip=0');
  assert.equal(runtime21.Graphics._skipCount, 0, 'WebGL2 Graphics.render must never leave _skipCount > 0');

  // 2) VSync phase-lock: 10 consecutive 16.5ms frames must each run exactly 1 tick (zero 0-tick stutters!)
  for (let i = 0; i < 10; i++) {
    fakeClock += 16.5;
    runtime21.SceneManager.updateMain();
  }
  assert.equal(sceneUpdates, 10, 'VSync phase-lock must produce 1:1 ticks at 16.5ms frame cadence');

  // 3) Closed extra Window_MessageEx skips update, primary & busy extra run normally
  const primaryMsg = new MockWinMsg(0);
  const exMsg = new MockWinMsg(3);
  primaryMsg.update();
  assert.equal(msgCalls, 1);
  exMsg.update();
  assert.equal(msgCalls, 1, 'Closed/idle Window_MessageEx (_windowId > 0) must skip update');
  exMsg._gameMessage._texts.push('Hello');
  exMsg.update();
  assert.equal(msgCalls, 2, 'Busy Window_MessageEx must resume update immediately');

  // 4) Closed inactive Window_ChoiceList & Window_Gold (even with active=true!) skip update, opening runs normally
  const chWin = new MockChoice();
  chWin.update();
  assert.equal(choiceCalls, 0);
  chWin._opening = true;
  chWin.update();
  assert.equal(choiceCalls, 1);
  const goldWin = new MockGold();
  goldWin.update();
  assert.equal(goldCalls, 0, 'Closed Window_Gold must skip update even with Window_Base default active=true');
  goldWin._opening = true;
  goldWin.update();
  assert.equal(goldCalls, 1);

  // 5) HalfMove eventsXyUnitNt, KMS findAvailableMapActiveMessageEvents, MKR sensorUpdate
  assert.deepEqual(mapObj.eventsXyUnitNt(5, 5), [evNear]);
  const pl = new MockPlayer();
  assert.deepEqual(pl.findAvailableMapActiveMessageEvents(), [evNear]);
  evNear._shown = true;
  evFar._shown = true;
  assert.deepEqual(pl.findAvailableMapActiveMessageEvents(), []);
  assert.equal(evFar._shown, false, 'Out-of-range shown active message flag must be cleared');
  evNear.sensorUpdate();
  assert.equal(sensorCalls, 0);
  evNear._sensorStatus = 1;
  evNear.sensorUpdate();
  assert.equal(sensorCalls, 1);

  // 6) nw.Window.get().close() & nw.App.quit() delegate to target.close()
  let closeCalls = 0;
  const nwTarget = { close: () => { closeCalls++; } };
  mod.installNodeCompat(nwTarget, createMockSwitch({}), 'sdmc:/g/www', 'sdmc:/g/save');
  nwTarget.nw.Window.get().close();
  nwTarget.nw.App.quit();
  assert.equal(closeCalls, 2);
  assert.equal(nwTarget.process.execPath, 'sdmc:/g/Game.exe', 'the default program name');
  const langTarget = {};
  mod.installNodeCompat(langTarget, createMockSwitch({}), 'sdmc:/g/www', 'sdmc:/g/save', undefined, undefined, 'T', 'Game_E.exe');
  assert.equal(langTarget.process.execPath, 'sdmc:/g/Game_E.exe', 'Start As: the game sees the exe it picks its language by');

  // 7) YEP_CoreEngine-style command355 (>360 chars with try/catch) fast-path + EventReSpawn / MKR view-range caches
  let prefabFullCalls = 0;
  let viewRangeFullCalls = 0;
  function YepInterp() { this._index = 0; this._list = []; }
  YepInterp.prototype.currentCommand = function () { return this._list[this._index]; };
  YepInterp.prototype.nextEventCode = function () { return this._list[this._index + 1]?.code ?? 0; };
  YepInterp.prototype.command355 = function() {
    var script = this.currentCommand().parameters[0] + '\n';
    while (this.nextEventCode() === 655) {
      this._index++;
      script += this.currentCommand().parameters[0] + '\n';
    }
    try {
      eval(script);
    } catch (e) {
      Yanfly.Util.displayError(e, script, 'SCRIPT CALL ERROR');
    }
    return true;
  };
  function MockSSMap() {}
  MockSSMap.prototype.updatePrefabEvent = function () { prefabFullCalls++; };
  MockSSMap.prototype.updateViewRange = function () { viewRangeFullCalls++; };
  function MockMap2() {
    this._mapId = 63;
    this._events = [null, { isPrefab: () => false, _sensorType: null, update() {} }];
    this._commonEvents = [];
  }
  MockMap2.prototype.events = function () { return this._events.filter((event) => !!event); };
  MockMap2.prototype.updateEvents = function () {
    this.events().forEach(function (event) { event.update(); });
    this._commonEvents.forEach(function (event) { event.update(); });
  };
  MockMap2.prototype.spawnEvent = function () {
    this._events.push({ isPrefab: () => true, _sensorType: null, update() {} });
  };
  const rt21b = {
    Game_Interpreter: YepInterp,
    Spriteset_Map: MockSSMap,
    Game_Map: MockMap2,
    Graphics: { frameCount: 1 },
    $gameVariables: { _data: [] },
    $gameSwitches: { _data: [] },
    $gameMap: new MockMap2(),
  };
  mod.installMvCompat(rt21b, { isDirectGpu: () => true }, {});
  const yi = new YepInterp();
  yi._list = [
    { code: 355, parameters: ['$gameVariables._data[708] = 10'] },
    { code: 355, parameters: ['$gameVariables._data[708] += 5;'] },
    { code: 355, parameters: ['$gameVariables._data[708] -= 3'] },
    { code: 355, parameters: ['$gameSwitches._data[104] = true;'] },
  ];
  for (let i = 0; i < yi._list.length; i++) {
    yi._index = i;
    assert.equal(yi.command355(), true);
  }
  assert.equal(rt21b.$gameVariables._data[708], 12);
  assert.equal(rt21b.$gameSwitches._data[104], true);
  rt21b.$gameMap.events = () => { throw new Error('the fast updateEvents must not copy the list'); };
  rt21b.$gameMap.updateEvents();
  delete rt21b.$gameMap.events;
  const ss2 = new MockSSMap();
  ss2.updatePrefabEvent();
  ss2.updatePrefabEvent();
  assert.equal(prefabFullCalls, 0, 'updatePrefabEvent must skip when map has 0 prefabs');
  rt21b.$gameMap.spawnEvent();
  ss2.updatePrefabEvent();
  assert.equal(prefabFullCalls, 1, 'updatePrefabEvent must run once a prefab event is spawned');
  ss2.updateViewRange();
  ss2.updateViewRange();
  assert.equal(viewRangeFullCalls, 0, 'updateViewRange must skip when map has 0 sensor events');

  console.log('[PASS] GraphicalDesignMode runtime mode, WebGL2 VSync phase-lock, closed message/sub-window skip, HalfMove/KMS/MKR/EventReSpawn/YEP-cmd355 fast-paths & clean exit routing');
}

// 22. Verify Basic/Pro Performance HUD (MV & MZ), command355 var-to-var fast-path,
//     YEP_EventMiniLabel lazy setup skip, and FTKR deferred _refreshAllParts on closed extra windows
{
  // 1) HUD mode cycle + Basic & Pro canvas rendering
  assert.equal(mod.nextHudMode('off'), 'basic');
  assert.equal(mod.nextHudMode('basic'), 'pro');
  assert.equal(mod.nextHudMode('pro'), 'off');
  const drawnTexts = [];
  const fakeCtx = {
    canvas: { width: 1280, height: 720 },
    save() {}, restore() {}, setTransform() {}, fillRect() {}, strokeRect() {},
    fillText(t) { drawnTexts.push(String(t)); },
  };
  const snap = {
    engine: 'MV', backend: 'WebGL2', fps: 59.8, frameMs: 16.7, updateMs: 4.1, renderMs: 3.2,
    ticksPerFrame: 1.0, sceneName: 'Scene_Map', displayMode: 'fit', filterMode: 'auto',
    gameW: 1024, gameH: 768, vpW: 960, vpH: 720, memMiB: 256,
    map: { ev: 107, ch: 75, pic: 100, gmMs: 1.5, evMs: 1.2, ssMs: 1.7, winMs: 0.1 },
    gl: { drawsPerFrame: 14, texUploads: 135, err: 0 },
    frameHistory: [16.6, 16.7, 22.1, 34.0], frameHistoryHead: 0,
  };
  mod.drawPerfHud(fakeCtx, 'basic', snap);
  assert.ok(drawnTexts.some((t) => t === '60 FPS'), 'Basic HUD: just the FPS');
  drawnTexts.length = 0;
  mod.drawPerfHud(fakeCtx, 'pro', snap);
  assert.ok(drawnTexts.some((t) => t.includes('59.8 FPS')));
  assert.ok(drawnTexts.some((t) => t.includes('Upd 4.1ms') && t.includes('Ren 3.2ms')));
  assert.ok(drawnTexts.some((t) => t.includes('Map ev:107')));
  assert.ok(drawnTexts.some((t) => t.includes('GL: 14 draws/f')));

  // 2) command355 var-to-var copy/sub, YEP_EventMiniLabel lazy setup, FTKR deferred _refreshAllParts
  let mlCreated = 0;
  let partsRefreshed = 0;
  function MockInterp22() { this._index = 0; this._list = []; }
  MockInterp22.prototype.currentCommand = function () { return this._list[this._index]; };
  MockInterp22.prototype.nextEventCode = function () { return 0; };
  MockInterp22.prototype.command355 = function() {
    var script = this.currentCommand().parameters[0] + '\n';
    while (this.nextEventCode() === 655) {
      this._index++;
      script += this.currentCommand().parameters[0] + '\n';
    }
    eval(script);
    return true;
  };
  function MockMiniWin() {}
  MockMiniWin.prototype.initialize = function () { this.visible = true; this._text = ''; };
  MockMiniWin.prototype.update = function () {};
  function MockSpChar22(ch) { this._character = ch; }
  MockSpChar22.prototype.setupMiniLabel = function () { mlCreated++; this._miniLabel = new MockMiniWin(); };
  function MockWin22(id) { this._windowId = id; this._openness = 0; this._opening = false; }
  MockWin22.prototype._refreshAllParts = function () { partsRefreshed++; };
  Object.defineProperty(MockWin22.prototype, 'openness', {
    configurable: true,
    get() { return this._openness; },
    set(v) { this._openness = v; },
  });
  function MockWinMsgEx22(id) { MockWin22.call(this, id); }
  MockWinMsgEx22.prototype = Object.create(MockWin22.prototype);
  MockWinMsgEx22.prototype.createSubWindows = function () { this._goldWindow = new MockWin22(0); };

  const rt22 = {
    Game_Interpreter: MockInterp22,
    Window_EventMiniLabel: MockMiniWin,
    Sprite_Character: MockSpChar22,
    Window: MockWin22,
    Window_MessageEx: MockWinMsgEx22,
    $gameVariables: { _data: { 1301: 42, 1402: 7, 600: 20 } },
    $gameSwitches: { _data: {} },
  };
  mod.installMvCompat(rt22, { isDirectGpu: () => true }, {});

  const ip22 = new MockInterp22();
  ip22._list = [
    { code: 355, parameters: ['$gameVariables._data[1311] = $gameVariables._data[1301]'] },
    { code: 355, parameters: ['$gameVariables._data[600] -= $gameVariables._data[1402]'] },
  ];
  ip22._index = 0; ip22.command355();
  ip22._index = 1; ip22.command355();
  assert.equal(rt22.$gameVariables._data[1311], 42);
  assert.equal(rt22.$gameVariables._data[600], 13);

  const plainEv = { _eventId: 1, event: () => ({ pages: [{ list: [{ code: 108, parameters: ['just a comment'] }] }] }) };
  const taggedEv = { _eventId: 2, event: () => ({ pages: [{ list: [{ code: 108, parameters: ['<Mini Label: Shop>'] }] }] }) };
  new MockSpChar22(plainEv).setupMiniLabel();
  assert.equal(mlCreated, 0, 'Event without Mini Label tag must not allocate Window_EventMiniLabel');
  new MockSpChar22(taggedEv).setupMiniLabel();
  assert.equal(mlCreated, 1, 'Event with Mini Label tag must allocate Window_EventMiniLabel');

  const exWin = new MockWinMsgEx22(3);
  exWin.createSubWindows();
  assert.equal(exWin._goldWindow._windowId, 3);
  exWin._refreshAllParts();
  assert.equal(partsRefreshed, 0, 'Closed _windowId>0 window must defer _refreshAllParts');
  exWin.openness = 32;
  assert.equal(partsRefreshed, 1, 'Opening deferred _windowId>0 window must flush _refreshAllParts');

  console.log('[PASS] Basic/Pro Performance HUD (MV & MZ), cmd355 var-to-var fast-path, lazy MiniLabel & FTKR deferred parts refresh');
}

// 23. Verify path.posix/isAbsolute, nw.process, os.userInfo(), and index.html custom <canvas id="..."> pre-mounting
{
  const rt23 = {};
  mod.installNodeCompat(rt23, null, 'sdmc:/switch/SW2RPGMGL/games/Test/www', 'sdmc:/switch/SW2RPGMGL/games/Test/save');
  const pMod = rt23.require('path');
  assert.equal(pMod.posix, pMod);
  assert.equal(pMod.win32, pMod);
  assert.equal(pMod.posix.dirname('/index.html'), '/');
  assert.equal(pMod.posix.isAbsolute('/img/system/Window.png'), true);
  assert.equal(pMod.posix.isAbsolute('img/system/Window.png'), false);
  assert.equal(rt23.nw.process.platform, 'switch2');
  const uinfo = rt23.require('os').userInfo();
  assert.equal(typeof uinfo.username, 'string');
  assert.ok(uinfo.username.length > 0);

  const html = `<!DOCTYPE html><body><canvas id="refresher" style="width:100%;height:100%;"></canvas><canvas id="GameCanvas" width="816" height="624"></canvas><canvas id="hud" width="320" height="240"></canvas></body>`;
  const parsed = mod.extractIndexCanvases(html);
  assert.deepEqual(parsed, [
    { id: 'refresher', width: 1, height: 1 },
    { id: 'hud', width: 320, height: 240 },
  ]);
  const mountedNodes = [];
  const fakeDoc = {
    body: { appendChild(n) { mountedNodes.push(n); } },
    getElementById(id) { return mountedNodes.find((n) => n.id === id) || null; },
    createElement(tag) { return { tagName: tag.toUpperCase(), id: '', width: 0, height: 0 }; },
  };
  const ids = mod.mountIndexHtmlCanvases(fakeDoc, html);
  assert.deepEqual(ids, ['refresher', 'hud']);
  assert.ok(fakeDoc.getElementById('refresher'));
  assert.equal(fakeDoc.getElementById('hud').width, 320);

  console.log('[PASS] path.posix/isAbsolute, nw.process, os.userInfo(), and index.html custom <canvas> pre-mounting');
}

// 24. Fast pause-menu round-trip: $dataMap + Spriteset_Map reused, stale scene-level extras deduped
{
  function Container() { this.children = []; this.parent = null; }
  Container.prototype.addChild = function (c) { if (c.parent) c.parent.removeChild(c); this.children.push(c); c.parent = this; return c; };
  Container.prototype.removeChild = function (c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parent = null; } return c; };
  let builds = 0;
  let loads = 0;
  class Spriteset_Map extends Container {
    constructor() { super(); builds++; this._tilemap = this.addChild(new Container()); }
  }
  function Scene_Base() { Container.call(this); }
  Scene_Base.prototype = Object.create(Container.prototype);
  function Scene_MenuBase() { Scene_Base.call(this); }
  Scene_MenuBase.prototype = Object.create(Scene_Base.prototype);
  function Scene_Menu() { Scene_MenuBase.call(this); }
  Scene_Menu.prototype = Object.create(Scene_MenuBase.prototype);
  function Scene_Title() { Scene_Base.call(this); }
  Scene_Title.prototype = Object.create(Scene_Base.prototype);
  function Scene_Map() { Scene_Base.call(this); }
  Scene_Map.prototype = Object.create(Scene_Base.prototype);
  const rt = {
    Graphics: { width: 816, height: 624, frameCount: 0 },
    Scene_MenuBase, Scene_Map, Scene_Menu, Scene_Title,
    $gameMap: { mapId: () => 3, tilesetId: () => 1 },
    $gamePlayer: { isTransferring: () => false },
    $dataMap: null,
    SceneManager: { _nextScene: null, onSceneCreate() {} },
  };
  rt.DataManager = { loadMapData(id) { loads++; rt.$dataMap = { id, data: [] }; } };
  Scene_Map.prototype.create = function () { rt.DataManager.loadMapData(rt.$gameMap.mapId()); };
  Scene_Map.prototype.createSpriteset = function () {
    this._spriteset = new Spriteset_Map();
    this.addChild(this._spriteset);
  };
  // Scene-level plugin code that attaches a HUD to the spriteset on every build
  Scene_Map.prototype.start = function () {
    this.createSpriteset();
    this._hud = this._spriteset.addChild(new Container());
  };
  Scene_Map.prototype.terminate = function () { this.removeChild(this._spriteset); };
  mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});

  const s1 = new rt.Scene_Map();
  s1.create(); s1.start();
  assert.equal(builds, 1);
  assert.equal(loads, 1);
  const firstData = rt.$dataMap;
  const firstSs = s1._spriteset;
  rt.SceneManager._nextScene = new Scene_Menu();
  s1.terminate();
  rt.SceneManager._nextScene = null;

  const s2 = new rt.Scene_Map();
  s2.create(); s2.start();
  assert.equal(loads, 1, 'map JSON must not be reloaded after a menu round-trip');
  assert.equal(rt.$dataMap, firstData);
  assert.equal(builds, 1, 'Spriteset_Map must be reused after a menu round-trip');
  assert.equal(s2._spriteset, firstSs);
  assert.equal(firstSs.parent, s2);
  const huds = firstSs.children.filter((c) => c !== firstSs._tilemap);
  assert.equal(huds.length, 1, 'stale scene-level HUD duplicate must be removed');
  assert.equal(huds[0], s2._hud);

  // A transfer (or new game / title) must rebuild everything
  rt.SceneManager._nextScene = new Scene_Menu();
  s2.terminate();
  rt.SceneManager._nextScene = null;
  rt.$gamePlayer.isTransferring = () => true;
  const s3 = new rt.Scene_Map();
  s3.create(); s3.start();
  assert.equal(loads, 2);
  assert.equal(builds, 2);
  rt.$gamePlayer.isTransferring = () => false;

  // Leaving to a non-menu scene does not cache
  rt.SceneManager._nextScene = new Scene_Title();
  s3.terminate();
  const s4 = new rt.Scene_Map();
  s4.create(); s4.start();
  assert.equal(loads, 3);
  assert.equal(builds, 3);

  // "fastMenu": false opt-out keeps stock behaviour
  const rtOff = { ...rt, Scene_Map: function Scene_Map() {}, DataManager: { loadMapData() {} } };
  rtOff.Scene_Map.prototype = { create() {}, terminate() {}, start() {} };
  mod.installMvCompat(rtOff, { isDirectGpu: () => true, getWebGLContext: () => null }, { fastMenu: false });
  assert.equal(rtOff.Scene_Map.prototype.__drFastMenu, undefined);

  // Plugin-overridden createSpriteset (stores its own layer on the scene): reuse via Spriteset_Map hook
  let builds2 = 0;
  function SS2() { Container.call(this); builds2++; this._tilemap = this.addChild(new Container()); }
  SS2.prototype = Object.create(Container.prototype);
  SS2.prototype.constructor = SS2;
  SS2.prototype.update = function () {};
  function SM2() { Scene_Base.call(this); }
  SM2.prototype = Object.create(Scene_Base.prototype);
  const rt2 = {
    Graphics: { width: 816, height: 624, frameCount: 0 },
    Scene_MenuBase, Scene_Menu, Scene_Title, Scene_Map: SM2, Spriteset_Map: SS2,
    $gameMap: { mapId: () => 5, tilesetId: () => 2 },
    $gamePlayer: { isTransferring: () => false },
    $dataMap: null,
    SceneManager: { _nextScene: null, onSceneCreate() {} },
  };
  let loads2 = 0;
  rt2.DataManager = { loadMapData(id) { loads2++; rt2.$dataMap = { id }; } };
  SM2.prototype.create = function () { rt2.DataManager.loadMapData(rt2.$gameMap.mapId()); };
  // plugin override: builds via the global constructor, then stores an overlay on the scene
  SM2.prototype.createSpriteset = function () {
    this._spriteset = new rt2.Spriteset_Map();
    this.addChild(this._spriteset);
    this._pluginLayer = this._spriteset.addChild(new Container());
  };
  SM2.prototype.start = function () { this.createSpriteset(); };
  SM2.prototype.terminate = function () { this.removeChild(this._spriteset); };
  mod.installMvCompat(rt2, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  assert.notEqual(rt2.Spriteset_Map, SS2, 'Spriteset_Map constructor is hooked');
  const plain = new rt2.Spriteset_Map();
  assert.ok(plain instanceof SS2 && plain instanceof rt2.Spriteset_Map);
  const b0 = builds2;
  const m1 = new SM2();
  m1.create(); m1.start();
  const ss1 = m1._spriteset;
  rt2.SceneManager._nextScene = new Scene_Menu();
  m1.terminate();
  rt2.SceneManager._nextScene = null;
  const m2 = new SM2();
  m2.create(); m2.start();
  assert.equal(loads2, 1);
  assert.equal(builds2, b0 + 1, 'overridden createSpriteset still reuses the cached spriteset');
  assert.equal(m2._spriteset, ss1);
  assert.ok(m2._pluginLayer, 'plugin override still ran and set its scene field');
  const layers = ss1.children.filter((c) => c !== ss1._tilemap);
  assert.deepEqual(layers, [m2._pluginLayer], 'stale plugin layer from the first build was removed');

  console.log('[PASS] Fast pause-menu round-trip ($dataMap + Spriteset_Map reuse, stale extras dedupe, transfer/title rebuild, opt-out, overridden createSpriteset)');
}

// 25. Lazy window chrome + menu spriteset picture container reuse
{
  let realRefreshes = 0;
  function Window() { this._openness = 255; this._refreshAllParts(); this._refreshAllParts(); this._refreshBack(); }
  Window.prototype._refreshAllParts = function () { realRefreshes++; };
  Window.prototype._refreshBack = function () { realRefreshes++; };
  Window.prototype._refreshFrame = function () { realRefreshes++; };
  Window.prototype._refreshCursor = function () {};
  Window.prototype.updateTransform = function () {};
  let picBuilds = 0;
  function Container() { this.children = []; this.parent = null; }
  Container.prototype.addChild = function (c) { if (c.parent) c.parent.removeChild(c); this.children.push(c); c.parent = this; return c; };
  Container.prototype.removeChild = function (c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parent = null; } return c; };
  function Spriteset_Base() { Container.call(this); this.createPictures(); }
  Spriteset_Base.prototype = Object.create(Container.prototype);
  Spriteset_Base.prototype.createPictures = function () {
    this._pictureContainer = new Container();
    for (let i = 0; i < 100; i++) { picBuilds++; this._pictureContainer.addChild(new Container()); }
    this.addChild(this._pictureContainer);
  };
  function Spriteset_Menu() { Spriteset_Base.call(this); }
  Spriteset_Menu.prototype = Object.create(Spriteset_Base.prototype);
  Spriteset_Menu.prototype.constructor = Spriteset_Menu;
  function Spriteset_Map() { Spriteset_Base.call(this); }
  Spriteset_Map.prototype = Object.create(Spriteset_Base.prototype);
  Spriteset_Map.prototype.constructor = Spriteset_Map;
  const rt = {
    Graphics: { width: 816, height: 624, frameCount: 0 },
    Window, Spriteset_Base, Spriteset_Map,
    $gameScreen: { maxPictures: () => 100 },
    SceneManager: { _scene: null },
  };
  mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});

  const w = new rt.Window();
  assert.equal(realRefreshes, 0, 'chrome refreshes are deferred during construction');
  w._openness = 0;
  w.updateTransform();
  assert.equal(realRefreshes, 0, 'closed window stays deferred');
  w._openness = 32;
  w.updateTransform();
  assert.equal(realRefreshes, 1, 'one real refresh when first drawn open');
  w._refreshBack();
  assert.equal(realRefreshes, 2, 'live windows refresh normally');

  const scene1 = new Container();
  rt.SceneManager._scene = scene1;
  const m1 = scene1.addChild(new Spriteset_Menu());
  assert.equal(picBuilds, 100);
  const scene2 = new Container();
  rt.SceneManager._scene = scene2;
  const m2 = scene2.addChild(new Spriteset_Menu());
  assert.equal(picBuilds, 100, 'menu spriteset reuses the previous picture container');
  assert.equal(m2._pictureContainer, m1._pictureContainer);
  assert.equal(m2._pictureContainer.parent, m2);
  new Spriteset_Map();
  assert.equal(picBuilds, 200, 'map spritesets always build their own pictures');

  // Plugin override of createPictures that adds its own picture layer (Nightmare Knight crash:
  // updatePosition touched that layer, which a reuse used to leave undefined)
  function SB2() { Container.call(this); this.createPictures(); this.updatePosition(); }
  SB2.prototype = Object.create(Container.prototype);
  SB2.prototype.createPictures = function () {
    this._pictureContainer = this.addChild(new Container());
    for (let i = 0; i < 100; i++) { picBuilds++; this._pictureContainer.addChild(new Container()); }
  };
  const stockCreate = SB2.prototype.createPictures;
  SB2.prototype.createPictures = function () {            // the plugin override
    stockCreate.call(this);
    this._upperPictures = this.addChild(new Container());
    this._upperPictures.addChild(new Container());
  };
  SB2.prototype.updatePosition = function () { this._upperPictures.x = 1; };
  function SMenu2() { SB2.call(this); }
  SMenu2.prototype = Object.create(SB2.prototype);
  SMenu2.prototype.constructor = SMenu2;
  const rt3 = {
    Graphics: { width: 816, height: 624, frameCount: 0 },
    Spriteset_Base: SB2,
    $gameScreen: { maxPictures: () => 100 },
    SceneManager: { _scene: null },
  };
  mod.installMvCompat(rt3, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  const before = picBuilds;
  rt3.SceneManager._scene = new Container();
  const a = rt3.SceneManager._scene.addChild(new SMenu2());
  rt3.SceneManager._scene = new Container();
  const b = rt3.SceneManager._scene.addChild(new SMenu2());   // used to throw in updatePosition
  assert.equal(picBuilds, before + 100, 'second menu spriteset reused the pictures');
  assert.equal(b._pictureContainer, a._pictureContainer);
  assert.equal(b._upperPictures, a._upperPictures, 'plugin-created picture layer restored too');
  assert.equal(b._upperPictures.parent, b);
  assert.equal(b._upperPictures.x, 1);

  console.log('[PASS] Lazy window chrome + menu spriteset picture container reuse');
}

// 26. OMORI & The Coffin of Andy and Leyley compatibility (AES-256-CTR, SHA-256, Zlib, CommonJS, Riruka24.ini, inline scripts, TCOAAL saves & OMORI gamepad)
{
  const nodeCrypto = await import('node:crypto');
  const nodeZlib = await import('node:zlib');

  const gameRoot = 'sdmc:/switch/SW2RPGMGL/games/TestEncryptedGame';
  const swEnc = createMockSwitch({
    [`${gameRoot}/Riruka24.ini`]: '[Launch]\r\nArgs=--00112233445566778899aabbccddeeff\r\n',
    [`${gameRoot}/www/index.html`]: '<html></html>',
    [`${gameRoot}/www/js/plugins/Test.OMORI`]: 'enc',
    [`${gameRoot}/www/languages/en/System.HERO`]: 'hero-data',
    [`${gameRoot}/www/js/libs/custom-pkg/package.json`]: JSON.stringify({ main: './lib/entry.js' }),
    [`${gameRoot}/www/js/libs/custom-pkg/lib/entry.js`]: "const sub = require('./helper'); module.exports = { answer: sub.val + 2 };",
    [`${gameRoot}/www/js/libs/custom-pkg/lib/helper.js`]: 'exports.val = 40;',
    [`${gameRoot}/node_modules/top-pkg/index.js`]: "module.exports = { inner: require('inner-pkg').v };",
    [`${gameRoot}/node_modules/inner-pkg/package.json`]: JSON.stringify({ main: 'main.js' }),
    [`${gameRoot}/node_modules/inner-pkg/main.js`]: 'exports.v = 7;',
  });

  const encTarget = {};
  mod.installNodeCompat(
    encTarget,
    swEnc,
    `${gameRoot}/www`,
    `${gameRoot}/save`,
    undefined,
    gameRoot,
    'OMORI',
  );

  // Riruka24.ini Args + pre-created OMORI/CUTSCENE.json
  assert.deepEqual(encTarget.nw.App.argv, ['--00112233445566778899aabbccddeeff']);
  const fsEnc = encTarget.require('fs');
  const pathEnc = encTarget.require('path');
  assert.equal(fsEnc.existsSync(`${encTarget.process.env.LOCALAPPDATA}/OMORI/CUTSCENE.json`), true);
  assert.equal(pathEnc.join('/a/b', 'OMORI/'), '/a/b/OMORI/');
  assert.equal(pathEnc.relative(`${gameRoot}/www`, `${gameRoot}/www/fonts/Test.ttf`), 'fonts/Test.ttf');
  // Case-insensitive directory lookup (`/Languages/en/` -> `www/languages/en/`)
  assert.deepEqual(fsEnc.readdirSync(`${gameRoot}/www/Languages/en/`), ['System.HERO']);

  // Scoped CommonJS require('./...')
  assert.equal(encTarget.require('./js/libs/custom-pkg').answer, 42);
  // A package by name from node_modules (game folder above www), also from inside another package
  assert.equal(encTarget.require('top-pkg').inner, 7);
  assert.deepEqual(encTarget.require('no-such-pkg'), {});

  // MiniBuffer slice & subarray species safety (regression for Coffin LANGDATA header check)
  const B = encTarget.Buffer;
  const fullBuf = B.from('LANGDATA{"hello":"world"}', 'utf8');
  const sigBuf = B.from('LANGDATA', 'utf8');
  assert.equal(fullBuf.slice(0, 8).byteLength, 8);
  assert.equal(fullBuf.subarray(0, 8).byteLength, 8);
  assert.equal(fullBuf.slice(0, 8).equals(sigBuf), true);
  assert.equal(B.concat([B.from('AB'), B.from('CD')]).toString('utf8'), 'ABCD');

  // SHA-256 (Coffin `data/System.json` -> `be1a37535e921f91`)
  const cryptoShim = encTarget.require('crypto');
  const sysHash = cryptoShim.createHash('sha256').update('data/System.json').digest('hex').slice(0, 16);
  assert.equal(sysHash, 'be1a37535e921f91');
  assert.equal(
    cryptoShim.createHash('sha256').update('The Coffin of Andy and Leyley').digest('hex'),
    nodeCrypto.createHash('sha256').update('The Coffin of Andy and Leyley').digest('hex'),
  );

  // AES-256-CTR (streaming unaligned + multi-block, verified bit-for-bit against node:crypto)
  const key = '00112233445566778899aabbccddeeff';
  const iv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const plain = Buffer.alloc(109, 0).map((_, idx) => (idx * 37 + 11) & 0xff);
  const nodeCipher = nodeCrypto.createCipheriv('aes-256-ctr', key, iv);
  const encrypted = Buffer.concat([nodeCipher.update(plain), nodeCipher.final()]);
  const decStream = cryptoShim.createDecipheriv('aes-256-ctr', key, iv);
  const part1 = decStream.update(encrypted.subarray(0, 7));   // unaligned 7 bytes
  const part2 = decStream.update(encrypted.subarray(7, 60));  // crosses multiple 16B blocks
  const part3 = decStream.update(encrypted.subarray(60));     // tail
  const decCombined = B.concat([part1, part2, part3, decStream.final()]);
  assert.deepEqual([...decCombined], [...plain]);

  // Zlib inflateSync & gunzipSync
  const zlibShim = encTarget.require('zlib');
  const samplePayload = Buffer.from('Coffin & OMORI Switch 2 Zlib Test! '.repeat(60), 'utf8');
  assert.equal(zlibShim.inflateSync(nodeZlib.deflateSync(samplePayload)).toString('utf8'), samplePayload.toString('utf8'));
  assert.equal(zlibShim.gunzipSync(nodeZlib.gzipSync(samplePayload)).toString('utf8'), samplePayload.toString('utf8'));

  // AudioStreaming.js trailing `_()` bootstrap preservation + .OMORI skip + Yanfly.PreloadedMaps dedupe
  const prep = mod.createScriptPreparer();
  assert.equal(prep('js/plugins/AudioStreaming.js', '/* audio */\nfunction foo(){}_();'), 'if (typeof _ === "function") _();');
  assert.equal(prep('js/plugins/AudioStreaming.OMORI', '/* plain audio */'), null);
  assert.equal(prep('js/plugins/OggOnly.OMORI', '/* stbvorbis */'), null);
  const dedupedYanfly = prep('js/plugins/YEP_EventCopier.OMORI', 'if (Yanfly.PreloadedMaps[mapId]) return;');
  assert.ok(dedupedYanfly.includes('Yanfly.PreloadedMaps[mapId] !== undefined'));

  // Inline <script>, <style>.sheet.insertRule, document.getElementsByTagName('head').item(0), atob/btoa
  const hostScreen = { width: 1280, height: 720, addEventListener() {}, getContext: () => null };
  const dummyAssets = mod.createAssetReader(`${gameRoot}/www`, swEnc);
  mod.createBrowserHost(dummyAssets, (_p, s) => s, hostScreen, { enableWebGL: false });
  assert.equal(globalThis.atob(globalThis.btoa('TCOAAL_DRM')), 'TCOAAL_DRM');
  const headEl = globalThis.document.getElementsByTagName('head').item(0);
  assert.equal(headEl.tagName, 'HEAD');
  const styleEl = globalThis.document.createElement('style');
  headEl.appendChild(styleEl);
  assert.equal(styleEl.sheet.insertRule('@font-face { font-family: "Test"; }', 0), 0);
  globalThis.__inlineRan = 0;
  const inlineScr = globalThis.document.createElement('script');
  inlineScr.textContent = 'globalThis.__inlineRan = 77;';
  globalThis.document.body.appendChild(inlineScr);
  assert.equal(globalThis.__inlineRan, 77);
  delete globalThis.__inlineRan;
  // 'load' listeners fire too (PictureSpine waits with addEventListener('load', ...))
  let loadEvents = 0;
  const inlineScr2 = globalThis.document.createElement('script');
  inlineScr2.textContent = 'globalThis.__inlineRan2 = 1;';
  inlineScr2.addEventListener('load', () => { loadEvents++; });
  inlineScr2.onload = () => { loadEvents += 10; };
  globalThis.document.body.appendChild(inlineScr2);
  assert.equal(loadEvents, 11, 'onload and load listeners both run');
  delete globalThis.__inlineRan2;

  // Subdirectory saves & negative/zero autosave slot IDs (CoffinAndyLeyley/)
  const coffinSaveSw = createMockSwitch();
  const coffinRt = {
    StorageManager: {
      localFileDirectoryPath: () => `${gameRoot}/save/CoffinAndyLeyley/`,
      localFilePath: (id) => (id > 0
        ? `${gameRoot}/save/CoffinAndyLeyley/file${id}.rpgsave`
        : `${gameRoot}/save/CoffinAndyLeyley/auto12345.rpgsave`),
    },
    LZString: {
      compressToBase64: (s) => Buffer.from(s, 'utf8').toString('base64'),
      decompressFromBase64: (s) => Buffer.from(s, 'base64').toString('utf8'),
    },
  };
  mod.installSdSaves(coffinRt, coffinSaveSw, `${gameRoot}/save`);
  coffinRt.StorageManager.save(1, '{"slot":1}');
  coffinRt.StorageManager.save(0, '{"autosave":true}');
  assert.ok(coffinSaveSw._files.has(`${gameRoot}/save/CoffinAndyLeyley/file1.rpgsave`));
  assert.ok(coffinSaveSw._files.has(`${gameRoot}/save/CoffinAndyLeyley/auto12345.rpgsave`));
  assert.equal(coffinRt.StorageManager.load(0), '{"autosave":true}');

  // OMORI custom ConfigManager.setDefaultGamepadKeyMap preservation in input.ts
  const omoriInputRt = {
    Input: { keyMapper: {}, gamepadMapper: {}, _gamepadStates: [], _currentState: {} },
    ConfigManager: {
      gamepadTips: false,
      setDefaultKeyboardKeyMap() { omoriInputRt.Input.keyMapper = { 90: 'ok', 88: 'escape', 65: 'tag' }; },
      setDefaultGamepadKeyMap() { omoriInputRt.Input.gamepadMapper = { 0: 'ok', 1: 'escape', 3: 'tag' }; },
      applyData(cfg) {
        omoriInputRt.Input.gamepadMapper = cfg.gamepadInputMap;
        if (!omoriInputRt.Input.gamepadMapper) this.setDefaultGamepadKeyMap();
      },
    },
  };
  mod.createInputBridge().installIntoRuntime(omoriInputRt, () => ({ x: 0, y: 0, w: 640, h: 480, gw: 640, gh: 480 }));
  assert.equal(omoriInputRt.Input.gamepadMapper[1], 'ok');
  assert.equal(omoriInputRt.Input.gamepadMapper[0], 'escape');
  assert.equal(omoriInputRt.Input.gamepadMapper[3], 'tag');
  assert.equal(omoriInputRt.ConfigManager.gamepadTips, true);

  // Read-only verification against real OMORI & Coffin files if present in workspace
  const realOmoriPlugin = realGamePath('OMORI', 'www', 'js', 'plugins', 'DisableMouse.OMORI');
  const realOmoriIni = realGamePath('OMORI', 'Riruka24.ini');
  if (realOmoriPlugin && existsSync(realOmoriPlugin) && existsSync(realOmoriIni)) {
    const omoriKey = /Args\s*=\s*--(\S+)/.exec(readFileSync(realOmoriIni, 'utf8'))?.[1];
    assert.ok(omoriKey, 'Riruka24.ini has no Args=--<key>');
    const raw = readFileSync(realOmoriPlugin);
    const d = cryptoShim.createDecipheriv('aes-256-ctr', omoriKey, raw.subarray(0, 16));
    const txt = B.concat([d.update(raw.subarray(16)), d.final()]).toString('utf8');
    assert.ok(txt.includes('TouchInput._onMouseDown'));
  }
  const realCoffinDir = realGamePath('The Coffin of Andy and Leyley', 'www', 'js', 'plugins');
  if (realCoffinDir && existsSync(join(realCoffinDir, 'YEP_RegionRestrictions.js'))) {
    const chunks = {};
    for (const f of readdirSync(realCoffinDir)) {
      if (!f.endsWith('.js')) continue;
      const s = readFileSync(join(realCoffinDir, f), 'utf8');
      for (const m of s.matchAll(/function\s+(_0x[0-9a-f]+_)\(\)\s*\{\s*return\s+"([^"]*)";\s*\}/g)) {
        chunks[m[1]] = m[2];
      }
    }
    const order = ['_0x375027_', '_0x30b90a_', '_0x990d93_', '_0xb68cd3_', '_0x7144d1_', '_0x19a532_', '_0x490766_'];
    const joinedB64 = order.map((kName) => chunks[kName]).join('');
    const decompressed = zlibShim.inflateSync(B.from(joinedB64, 'base64')).toString('utf8');
    assert.ok(decompressed.includes('BUILD_FLAGS'));
  }

  console.log('[PASS] OMORI & The Coffin of Andy and Leyley compatibility (AES-256-CTR, SHA-256, Zlib, CommonJS, inline scripts & gamepad)');
}

// Incremental ShaderTilemap painting: only newly exposed rows/columns are painted while scrolling
{
  let paintAllCalls = 0;
  const painted = [];
  let containerUT = 0;
  function MockContainer() {}
  MockContainer.prototype.updateTransform = function () { containerUT++; };
  function MockZLayer() { this.position = { x: 0, y: 0 }; this.clears = 0; }
  MockZLayer.prototype.clear = function () { this.clears++; };
  function ShaderTilemap() {
    this.origin = { x: 0, y: 0 };
    this.roundPixels = true;
    this._margin = 20;
    this._tileWidth = 48;
    this._tileHeight = 48;
    this._width = 1280 + 40;
    this._height = 720 + 40;
    this._needsRepaint = true;
    this.lowerZLayer = new MockZLayer();
    this.upperZLayer = new MockZLayer();
  }
  // Same shape as stock RPG Maker MV 1.6 rpg_core.js (the patch only installs over the stock code)
  ShaderTilemap.prototype.updateTransform = function () {
    if (this.roundPixels) {
      var ox = Math.floor(this.origin.x);
      var oy = Math.floor(this.origin.y);
    } else {
      ox = this.origin.x;
      oy = this.origin.y;
    }
    var startX = Math.floor((ox - this._margin) / this._tileWidth);
    var startY = Math.floor((oy - this._margin) / this._tileHeight);
    this._updateLayerPositions(startX, startY);
    if (this._needsRepaint || this._lastStartX !== startX || this._lastStartY !== startY) {
      this._lastStartX = startX;
      this._lastStartY = startY;
      this._paintAllTiles(startX, startY);
      this._needsRepaint = false;
    }
    this._sortChildren();
  };
  ShaderTilemap.prototype._paintAllTiles = function (startX, startY) {
    paintAllCalls++;
    this.lowerZLayer.clear();
    this.upperZLayer.clear();
    var tileCols = Math.ceil(this._width / this._tileWidth) + 1;
    var tileRows = Math.ceil(this._height / this._tileHeight) + 1;
    for (var y = 0; y < tileRows; y++) {
      for (var x = 0; x < tileCols; x++) {
        this._paintTiles(startX, startY, x, y);
      }
    }
  };
  ShaderTilemap.prototype._paintTiles = function (startX, startY, x, y) {
    painted.push([startX + x, startY + y, x * this._tileWidth, y * this._tileHeight]);
  };
  ShaderTilemap.prototype._updateLayerPositions = function () {};
  ShaderTilemap.prototype._sortChildren = function () {};

  // pixi-tilemap RectTileLayer with the stock full-rebuild logic (layout: 9 numbers/rect, 4x11 floats)
  let fullRebuilds = 0;
  let vbUploads = 0;
  // Fake GPU: one ARRAY_BUFFER binding point, one byte store per vertex buffer (pixi glCore GLBuffer:
  // upload(data, offset, dontBind) writes to whatever buffer is currently bound when dontBind is set)
  const gpu = { bound: null };
  const makeGlBuffer = () => {
    const b = {
      store: new Uint8Array(0), data: null,
      bind() { gpu.bound = b; },
      upload(data, offset = 0, dontBind) {
        if (!dontBind) b.bind();
        const target = gpu.bound;
        const bytes = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
        if (target.store.length >= bytes.length + offset) target.store.set(bytes, offset);
        else { target.store = new Uint8Array(bytes); }
        b.data = data;
      },
    };
    return b;
  };
  const fakeGl = {
    ARRAY_BUFFER: 0x8892,
    bufferSubData(_t, offset, data) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      assert.ok(gpu.bound.store.length >= offset + bytes.length, 'bufferSubData within the buffer');
      gpu.bound.store.set(bytes, offset);
    },
  };
  const vbs = new Map();
  let nextVbId = 1;
  function RectTileLayer() { this.pointsBuf = []; this.modificationMarker = 0; this.vbId = nextVbId++; this.vbBuffer = null; }
  RectTileLayer.prototype.clear = function () { this.pointsBuf.length = 0; this.modificationMarker = 0; };
  RectTileLayer.prototype.renderWebGL = function (renderer, useSquare) {
    var points = this.pointsBuf;
    if (points.length === 0) return;
    var rectsCount = points.length / 9;
    var vertices = rectsCount * 4;
    if (this.modificationMarker != vertices) {
      this.modificationMarker = vertices;
      fullRebuilds++;
      var vs = 44 * vertices;
      if (!this.vbBuffer || this.vbBuffer.byteLength < vs) {
        var bk = 44;
        while (bk < vs) bk *= 2;
        this.vbBuffer = new ArrayBuffer(bk);
        this.vbArray = new Float32Array(this.vbBuffer);
        renderer.plugins.tilemap.getVb(this.vbId).vb.bind();
        renderer.plugins.tilemap.getVb(this.vbId).vb.upload(this.vbBuffer, 0, true);
      }
      var arr = this.vbArray, sz = 0;
      for (var i = 0; i < points.length; i += 9) {
        var eps = 0.5;
        var textureId = (points[i + 8] >> 2);
        var shiftU = 1024 * (points[i + 8] & 1);
        var shiftV = 1024 * ((points[i + 8] >> 1) & 1);
        var x = points[i + 2], y = points[i + 3], w = points[i + 4], h = points[i + 5];
        var u = points[i] + shiftU, v = points[i + 1] + shiftV;
        var animX = points[i + 6], animY = points[i + 7];
        var cs = [x, y, u, v, x + w, y, u + w, v, x + w, y + h, u + w, v + h, x, y + h, u, v + h];
        for (var c = 0; c < 16; c += 4) {
          arr[sz++] = cs[c]; arr[sz++] = cs[c + 1]; arr[sz++] = cs[c + 2]; arr[sz++] = cs[c + 3];
          arr[sz++] = u + eps; arr[sz++] = v + eps; arr[sz++] = u + w - eps; arr[sz++] = v + h - eps;
          arr[sz++] = animX; arr[sz++] = animY; arr[sz++] = textureId;
        }
      }
      renderer.plugins.tilemap.getVb(this.vbId).vb.bind();
      renderer.plugins.tilemap.getVb(this.vbId).vb.upload(arr, 0, true);
      vbUploads++;
    }
  };
  const tmRt = {
    Graphics: { width: 1280, height: 720, frameCount: 0 },
    PIXI: { Container: MockContainer, tilemap: { RectTileLayer } },
    ShaderTilemap,
  };
  mod.installMvCompat(tmRt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  assert.equal(ShaderTilemap.prototype.__drIncPaint, true);

  const tm = new ShaderTilemap();
  // cols = ceil(1320/48)+1 = 29, rows = ceil(760/48)+1 = 17; startX = floor((0-20)/48) = -1
  tm.updateTransform();
  assert.equal(paintAllCalls, 1, 'first frame paints the full view');
  assert.equal(painted.length, 29 * 17);
  assert.equal(tm.lowerZLayer.position.x, -48);
  // Walk one tile right: only the new right-hand column is painted, at its position relative to the origin
  painted.length = 0;
  tm.origin.x = 48;
  tm.updateTransform();
  assert.equal(paintAllCalls, 1, 'no full repaint when crossing a tile boundary');
  assert.equal(painted.length, 17, 'one new column of 17 cells');
  assert.ok(painted.every(([mx, , dx]) => mx === 28 && dx === (28 - -1) * 48));
  assert.equal(tm.lowerZLayer.position.x, -1 * 48 - 48, 'layers stay anchored to the paint origin');
  assert.equal(tm.upperZLayer.position.x, tm.lowerZLayer.position.x);
  // Walking back left reuses already painted cells
  painted.length = 0;
  tm.origin.x = 0;
  tm.updateTransform();
  assert.equal(painted.length, 0);
  // Diagonal step paints the new row and column once each (no duplicates)
  tm.origin.x = 96;
  tm.origin.y = 48;
  painted.length = 0;
  tm.updateTransform();
  const keys = new Set(painted.map(([mx, my]) => `${mx},${my}`));
  assert.equal(keys.size, painted.length, 'no cell painted twice');
  // refresh() -> _needsRepaint forces a full repaint
  tm._needsRepaint = true;
  tm.updateTransform();
  assert.equal(paintAllCalls, 2);
  // Travelling far enough to exceed ~6 screens of painted area triggers a full repaint
  tm.origin.x += 48 * 29 * 7;
  tm.updateTransform();
  assert.equal(paintAllCalls, 3);
  assert.ok(containerUT >= 5, 'children transforms still updated every frame');

  // Append-only vertex fill: growing a layer fills only the new rects, identical to a full rebuild
  assert.equal(RectTileLayer.prototype.__drAppendFill, true);
  const fakeRenderer = {
    gl: fakeGl,
    plugins: { tilemap: { getVb: (id) => { if (!vbs.has(id)) vbs.set(id, { vb: makeGlBuffer() }); return vbs.get(id); } } },
  };
  const gpuFloats = (layer, n) => Array.from(new Float32Array(vbs.get(layer.vbId).vb.store.buffer.slice(0, n * 176)));
  const addRects = (layer, n, seed) => {
    for (let k = 0; k < n; k++) {
      const t = seed + k;
      layer.pointsBuf.push(t * 3 % 512, t * 7 % 512, t * 48, (t % 17) * 48, 48, 24, t % 3, 0, (t % 5) << 2 | (t & 3));
    }
  };
  const grown = new RectTileLayer();
  addRects(grown, 100, 1);
  grown.renderWebGL(fakeRenderer, false);
  assert.equal(fullRebuilds, 1);
  addRects(grown, 10, 101);
  // Another layer's buffer is bound when the append happens (as after drawing a different layer)
  const other = new RectTileLayer();
  addRects(other, 3, 500);
  other.renderWebGL(fakeRenderer, false);
  const otherBefore = gpuFloats(other, 3);
  grown.renderWebGL(fakeRenderer, false);
  assert.equal(fullRebuilds, 2, 'appending rects must not rebuild the whole layer');
  assert.deepEqual(gpuFloats(other, 3), otherBefore, 'append must not write into the buffer of another layer');
  const reference = new RectTileLayer();
  addRects(reference, 110, 1);
  reference.renderWebGL(fakeRenderer, false);
  assert.deepEqual(
    Array.from(grown.vbArray.subarray(0, 110 * 44)),
    Array.from(reference.vbArray.subarray(0, 110 * 44)),
    'append-filled vertices match a full rebuild',
  );
  assert.deepEqual(gpuFloats(grown, 110), gpuFloats(reference, 110), 'GPU buffer holds the appended vertices');
  // clear() resets: the next fill is a normal full rebuild
  grown.clear();
  addRects(grown, 5, 7);
  const rebuildsBefore = fullRebuilds;
  grown.renderWebGL(fakeRenderer, false);
  assert.equal(fullRebuilds, rebuildsBefore + 1);
  console.log('[PASS] Incremental ShaderTilemap painting (new rows/columns only, full repaint on refresh/far travel)');
}

// Incremental painting also works inside MPP_MapLight's updateTransform wrapper; other wrappers stay untouched
for (const plugin of ['none', 'mpp', 'other']) {
  let fullPaints = 0;
  let cells = 0;
  let pluginCalls = 0;
  function Container() {}
  Container.prototype.updateTransform = function () {};
  function ShaderTilemap() {
    Object.assign(this, { origin: { x: 0, y: 0 }, _margin: 20, _tileWidth: 48, _tileHeight: 48, _width: 856, _height: 664, _needsRepaint: true });
    this.lowerZLayer = { position: {}, clear() {} };
    this.upperZLayer = { position: {}, clear() {} };
    this._darknessLayer = { opacity: 255 };
  }
  const P = ShaderTilemap.prototype;
  P.updateTransform = function () {
    var ox = this.origin.x, oy = this.origin.y;
    var startX = Math.floor((ox - this._margin) / this._tileWidth);
    var startY = Math.floor((oy - this._margin) / this._tileHeight);
    if (this._needsRepaint || this._lastStartX !== startX || this._lastStartY !== startY) {
      this._lastStartX = startX; this._lastStartY = startY;
      this._paintAllTiles(startX, startY);
      this._needsRepaint = false;
    }
  };
  P._paintAllTiles = function (startX, startY) {
    fullPaints++;
    this.lowerZLayer.clear(); this.upperZLayer.clear();
    for (var y = 0; y < 15; y++) for (var x = 0; x < 19; x++) this._paintTiles(startX, startY, x, y);
  };
  P._paintTiles = function () { cells++; };
  P._updateLayerPositions = function () {};
  P._sortChildren = function () {};
  P._moveDarkness = function () { pluginCalls++; };
  P._addDarknessLayer = function () { pluginCalls++; };
  function RectTileLayer() {}
  RectTileLayer.prototype.clear = function () {};
  RectTileLayer.prototype.renderWebGL = function () { /* this.modificationMarker != vertices points.length / 9 arr[sz++] = u + w - eps */ };
  const rt = { Graphics: { width: 816, height: 624, frameCount: 0 }, PIXI: { Container, tilemap: { RectTileLayer } }, ShaderTilemap };
  mod.installTilemapTrampoline(rt);
  mod.installTilemapTrampoline(rt);
  if (plugin === 'mpp') {
    const _ShaderTilemap_updateTransform = ShaderTilemap.prototype.updateTransform;
    ShaderTilemap.prototype.updateTransform = function() {
      const ox = this.origin.x;
      const oy = this.origin.y;
      const startX = Math.floor((ox - this._margin) / this._tileWidth);
      const startY = Math.floor((oy - this._margin) / this._tileHeight);
      this._moveDarkness(startX * this._tileWidth - ox, startY * this._tileHeight - oy);
      _ShaderTilemap_updateTransform.apply(this, arguments);
      if (this._darknessLayer.opacity > 0) {
        this._addDarknessLayer(startX, startY);
      }
    };
  } else if (plugin === 'other') {
    const orig = P.updateTransform;
    P.updateTransform = function () { pluginCalls++; orig.apply(this, arguments); };
  }
  mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  const tm = new ShaderTilemap();
  for (let i = 0; i < 5; i++) { tm.origin.x = i * 48; tm.updateTransform(); }
  assert.equal(fullPaints, plugin === 'other' ? 5 : 1, plugin);
  assert.equal(pluginCalls, plugin === 'mpp' ? 10 : plugin === 'other' ? 5 : 0);
  if (plugin !== 'other') assert.ok(cells < 19 * 15 + 4 * 20, 'only new columns');
}
console.log('[PASS] Incremental tilemap painting with MPP_MapLight');

// TF_LayeredMap-compatible incremental painting must show exactly what TF's full repaint shows
{
  const TW = 48;
  const tileIdAt = (mx, my) => ((mx * 73856093) ^ (my * 19349663)) >>> 0;
  function makeRectLayer() {
    return { rects: [], addRect(_t, u, _v, x, y) { this.rects.push({ id: u, x, y }); } };
  }
  function makeZLayer() {
    const rect = makeRectLayer();
    return { rect, position: { x: 0, y: 0 }, children: [{ children: [rect] }], clear() { rect.rects.length = 0; } };
  }
  function defineTf(Cls) {
    Cls.prototype._drawTile = function (layer, id, dx, dy) { layer.addRect(0, id, 0, dx, dy, TW, TW); };
    // Same index/offset scheme as TF_LayeredMap's _paintTiles (wall tiles go to billboards y, y+1, y+2)
    Cls.prototype._paintTiles = function( startX, startY, x, y ) {
      const mx = startX + x;
      const my = startY + y;
      const dx = x * this._tileWidth;
      const dy = y * this._tileHeight;
      const tileId = tileIdAt( mx, my );
      const lowerLayer = this.lowerLayer.children[ 0 ];
      if( tileId % 5 === 0 ) {
        const k = tileId % 3;
        if( k === 1 ) {
          this._drawTile( this.TF_billboards[ y + 1 ].children[ 0 ].children[ 0 ], tileId, dx, -this._tileHeight * 2 );
        } else if( k === 2 ) {
          this._drawTile( this.TF_billboards[ y + 2 ].children[ 0 ].children[ 0 ], tileId, dx, -this._tileHeight * 3 );
        } else {
          this._drawTile( this.TF_billboards[ y ].children[ 0 ].children[ 0 ], tileId, dx, -this._tileHeight );
        }
      } else {
        this._drawTile( lowerLayer, tileId, dx, dy );
      }
    };
    const stockPaintAll = function (startX, startY) {
      this.lowerZLayer.clear();
      this.upperZLayer.clear();
      var tileCols = Math.ceil(this._width / this._tileWidth) + 1;
      var tileRows = Math.ceil(this._height / this._tileHeight) + 1;
      for (var y = 0; y < tileRows; y++) {
        for (var x = 0; x < tileCols; x++) {
          this._paintTiles(startX, startY, x, y);
        }
      }
    };
    // TF wrapper: clear billboards, then the stock full paint
    Cls.prototype._paintAllTiles = function( startX, startY ) {
      for( let curItem of this.TF_billboards ) {
        curItem.clear();
      }
      stockPaintAll.apply( this, arguments );
    };
    // TF positions billboard i at world row startY + i + 1
    Cls.prototype._updateLayerPositions = function (startX, startY) {
      const ox = Math.floor(this.origin.x);
      const oy = Math.floor(this.origin.y);
      this.lowerZLayer.position.x = startX * this._tileWidth - ox;
      this.lowerZLayer.position.y = startY * this._tileHeight - oy;
      for (let i = 0; i < this.TF_billboards.length; i++) {
        this.TF_billboards[i].position.x = startX * this._tileWidth - ox;
        this.TF_billboards[i].position.y = startY * this._tileHeight - oy + (i + 1) * this._tileHeight;
      }
    };
    Cls.prototype.updateTransform = function () {
      if (this.roundPixels) {
        var ox = Math.floor(this.origin.x);
        var oy = Math.floor(this.origin.y);
      } else {
        ox = this.origin.x;
        oy = this.origin.y;
      }
      var startX = Math.floor((ox - this._margin) / this._tileWidth);
      var startY = Math.floor((oy - this._margin) / this._tileHeight);
      this._updateLayerPositions(startX, startY);
      if (this._needsRepaint || this._lastStartX !== startX || this._lastStartY !== startY) {
        this._lastStartX = startX;
        this._lastStartY = startY;
        this._paintAllTiles(startX, startY);
        this._needsRepaint = false;
      }
      this._sortChildren();
    };
    Cls.prototype._sortChildren = function () {};
  }
  function initTf(t) {
    t.origin = { x: 0, y: 0 };
    t.roundPixels = true;
    t._margin = 20;
    t._tileWidth = TW;
    t._tileHeight = TW;
    t._width = 1280 + 40;
    t._height = 720 + 40;
    t._needsRepaint = true;
    t.lowerRect = makeRectLayer();
    t.lowerLayer = { children: [t.lowerRect] };
    t.upperLayer = { children: [makeRectLayer()] };
    t.lowerZLayer = { position: { x: 0, y: 0 }, clear: () => { t.lowerRect.rects.length = 0; } };
    t.upperZLayer = { position: { x: 0, y: 0 }, clear() {} };
    t.TF_billboards = [];
    for (let i = 0; i < Math.ceil(t._height / TW) + 3; i++) t.TF_billboards.push(makeZLayer());
  }
  function ShaderTilemap() { initTf(this); }
  defineTf(ShaderTilemap);
  function RefTilemap() { initTf(this); }
  defineTf(RefTilemap);
  function MockContainer() {}
  MockContainer.prototype.updateTransform = function () {};
  mod.installMvCompat(
    { Graphics: { width: 1280, height: 720, frameCount: 0 }, PIXI: { Container: MockContainer }, ShaderTilemap },
    { isDirectGpu: () => true, getWebGLContext: () => null },
    {},
  );
  assert.equal(ShaderTilemap.prototype.__drIncPaint, true, 'TF_LayeredMap tilemaps get incremental painting');

  // Everything visible in the view window: map-layer tiles and, per billboard world row, wall tiles
  const visible = (t) => {
    const ox = Math.floor(t.origin.x);
    const oy = Math.floor(t.origin.y);
    const startX = Math.floor((ox - t._margin) / TW);
    const startY = Math.floor((oy - t._margin) / TW);
    const cols = Math.ceil(t._width / TW) + 1;
    const rows = Math.ceil(t._height / TW) + 1;
    const inView = (ax, ay) => ax >= startX * TW && ax < (startX + cols) * TW && ay >= startY * TW && ay < (startY + rows) * TW;
    const out = [];
    for (const r of t.lowerRect.rects) {
      const ax = t.lowerZLayer.position.x + r.x + ox;
      const ay = t.lowerZLayer.position.y + r.y + oy;
      if (inView(ax, ay)) out.push(`L${r.id}@${ax},${ay}`);
    }
    for (const b of t.TF_billboards) {
      const W = Math.round((b.position.y + oy) / TW);
      if (W < startY + 3 || W > startY + rows) continue; // rows TF itself paints completely
      for (const r of b.rect.rects) {
        const ax = b.position.x + r.x + ox;
        const ay = b.position.y + r.y + oy;
        if (inView(ax, ay)) out.push(`B${W}:${r.id}@${ax},${ay}`);
      }
    }
    return out.sort();
  };
  const ours = new ShaderTilemap();
  const ref = new RefTilemap();
  const path = [[0, 0], [48, 0], [96, 0], [96, 48], [96, 96], [48, 96], [0, 48], [-48, 0], [-48, -48],
    [0, 0], [24, 30], [72, 75], [120, 125], [48 * 29 * 6, 0], [48 * 29 * 6 + 48, 48]];
  for (const [x, y] of path) {
    ours.origin.x = ref.origin.x = x;
    ours.origin.y = ref.origin.y = y;
    ours.updateTransform();
    ref.updateTransform();
    const a = visible(ours);
    const b = visible(ref);
    assert.ok(a.length > 100);
    assert.ok(a.filter((e) => e[0] === 'B').length > 20, 'billboard wall tiles are part of the comparison');
    assert.deepEqual(a, b, `view at origin ${x},${y} must match TF's full repaint`);
  }
  console.log('[PASS] TF_LayeredMap-compatible incremental tilemap painting matches full repaints');
}

// WOLF RPG Editor game discovery & save counting (e.g. Purgatory)
{
  const wolfSw = createMockSwitch({
    'sdmc:/switch/SW2RPGMGL/engines/wolf-engine-switch2.nro': 'NRO',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Data.wolf': 'DX_WOLF_210',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Game.exe': 'MZ',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Game.ini': '[Game]\r\nSoftModeFlag=1\r\n',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Save/SaveData1.sav': 's1',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Save/SaveData2.sav': 's2',
    'sdmc:/switch/SW2RPGMGL/games/Purgatory/Save/SysSaveData.sav': 'sys',
    'sdmc:/switch/SW2RPGMGL/games/UnpackedWolf/Data/BasicData/Game.dat': 'DAT',
  });
  const wolfFound = mod.discoverGames(wolfSw, 'sdmc:/switch/SW2RPGMGL');
  assert.equal(wolfFound.length, 2);
  assert.equal(wolfFound[0].title, 'Purgatory');
  assert.equal(wolfFound[0].engine, 'wolf');
  assert.equal(wolfFound[0].encrypted, true);
  assert.equal(wolfFound[0].saveCount, 2);
  assert.equal(mod.engineBadgeLabel(wolfFound[0].engine), 'WOLF');
  assert.equal(wolfFound[1].title, 'UnpackedWolf');
  assert.equal(wolfFound[1].engine, 'wolf');
  assert.equal(wolfFound[1].encrypted, false);
  assert.equal(
    mod.findWolfNroPath(wolfSw, 'sdmc:/switch/SW2RPGMGL'),
    'sdmc:/switch/SW2RPGMGL/engines/wolf-engine-switch2.nro',
  );
  console.log('[PASS] WOLF RPG Editor discovery (Data.wolf & unpacked BasicData, non-RGSS Game.ini, Save/*.sav count)');
}

// MV Performance & GPU Fast-Path Verification (Spine WebGL2 detection, TDDP_FluidTimestep / MV 1.6.0
// universal timestep cap, O(1) spatial event grid, zero-alloc Typed-Array A* pathfinding, WebAudio
// decoded SE LRU cache, Bitmap.measureTextWidth memoization, Sprite flash quantization & save slot cache)
{
  // 1. Spine WebGL2 detection (Nightmare Knight) + Live2D (Lilialette's Hustle) + PixiJS v5 (Ambrosia)
  assert.equal(
    mod.detectMvWebGLReason('var $plugins = [{"name":"PictureSpine","status":true}];', null, null),
    'Spine',
  );
  assert.equal(
    mod.detectMvWebGLReason('var $plugins = [{"name":"enc_lv2d","status":true}];', null, null),
    'Live2D',
  );
  assert.equal(
    mod.detectMvWebGLReason('var $plugins = [{"name":"PictureSpine","status":false}];', null, null),
    null,
  );

  // 2. Universal timestep stabilizer on MV <= 1.6.0 + TDDP_FluidTimestep (no _deltaTime, uses _dt / getTimeInMs)
  let mockNow = 1000;
  let updateSceneCalls = 0;
  let renderSceneCalls = 0;
  let measureCalls = 0;
  let tintExecCalls = 0;

  function MockSprite() {
    this._blendColor = [0, 0, 0, 0];
    this._colorTone = [0, 0, 0, 0];
    this._bitmap = { _image: { width: 96, height: 96 }, baseTexture: { scaleMode: 0 } };
    this._canvas = { width: 96, height: 96 };
    this._context = {
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      fillStyle: '#000',
      drawImage() {},
      fillRect() {},
    };
    this.anchor = { x: 0, y: 0 };
    this.scale = { x: 1, y: 1 };
    this.children = [];
  }
  MockSprite.prototype.addChild = function (c) { c.parent = this; this.children.push(c); };
  MockSprite.prototype.removeChild = function (c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parent = null;
  };
  MockSprite.prototype._refresh = function () {
    this._createTinter(96, 96);
    this._executeTint(0, 0, 96, 96);
  };
  MockSprite.prototype._createTinter = function (w, h) {
    if (!this._canvas) { this._canvas = { width: w, height: h }; }
    this._canvas.width = w;
    this._canvas.height = h;
    this._tintTexture = { width: w, height: h, scaleMode: 0 };
  };
  MockSprite.prototype._executeTint = function (x, y, w, h) {
    const context = this._context;
    context.drawImage(this._bitmap._image, x, y, w, h, 0, 0, w, h);
  };
  MockSprite.prototype.setBlendColor = function (color) {
    if (!(color instanceof Array)) throw new Error('Argument must be an array');
    if (this._blendColor.some((v, idx) => v !== color[idx])) {
      this._blendColor = color.slice();
      this._refresh();
    }
  };

  function MockBitmap() {
    this.fontFace = 'GameFont';
    this.fontSize = 28;
    this.fontItalic = false;
  }
  MockBitmap.prototype.measureTextWidth = function (text) {
    measureCalls++;
    return String(text).length * 14;
  };

  function MockGameCharacterBase() {}
  MockGameCharacterBase.prototype.pos = function (x, y) { return this._x === x && this._y === y; };
  MockGameCharacterBase.prototype.posNt = function (x, y) { return this.pos(x, y) && !this.isThrough(); };
  MockGameCharacterBase.prototype.setPosition = function (x, y) { this._x = x; this._y = y; };
  MockGameCharacterBase.prototype.moveStraight = function (d) {
    if (d === 4) this._x--;
    else if (d === 6) this._x++;
    else if (d === 8) this._y--;
    else if (d === 2) this._y++;
  };

  function MockGameCharacter() {}
  MockGameCharacter.prototype = Object.create(MockGameCharacterBase.prototype);
  MockGameCharacter.prototype.searchLimit = function () { return 12; };
  // Stock MV reference A* implementation to test exact equivalence before and after installMvCompat
  const stockFindDirectionTo = function (goalX, goalY) {
    const searchLimit = this.searchLimit();
    const mapWidth = perfRt.$gameMap.width();
    const nodeList = [];
    const openList = [];
    const closedList = [];
    const start = {};
    let best = start;
    if (this.x === goalX && this.y === goalY) return 0;
    start.parent = null;
    start.x = this.x;
    start.y = this.y;
    start.g = 0;
    start.f = perfRt.$gameMap.distance(start.x, start.y, goalX, goalY);
    nodeList.push(start);
    openList.push(start.y * mapWidth + start.x);
    while (openList.length > 0) {
      let bestIndex = 0;
      for (let i = 0; i < openList.length; i++) {
        if (nodeList[i].f < nodeList[bestIndex].f) bestIndex = i;
      }
      const current = nodeList[bestIndex];
      const x1 = current.x;
      const y1 = current.y;
      const pos1 = y1 * mapWidth + x1;
      const g1 = current.g;
      nodeList.splice(bestIndex, 1);
      openList.splice(bestIndex, 1);
      closedList.push(pos1);
      if (current.x === goalX && current.y === goalY) { best = current; break; }
      if (g1 >= searchLimit) continue;
      for (let j = 0; j < 4; j++) {
        const direction = 2 + j * 2;
        const x2 = perfRt.$gameMap.roundXWithDirection(x1, direction);
        const y2 = perfRt.$gameMap.roundYWithDirection(y1, direction);
        const pos2 = y2 * mapWidth + x2;
        if (closedList.includes(pos2)) continue;
        if (!this.canPass(x1, y1, direction)) continue;
        const g2 = g1 + 1;
        const index2 = openList.indexOf(pos2);
        if (index2 < 0 || g2 < nodeList[index2].g) {
          let neighbor;
          if (index2 >= 0) neighbor = nodeList[index2];
          else { neighbor = {}; nodeList.push(neighbor); openList.push(pos2); }
          neighbor.parent = current;
          neighbor.x = x2;
          neighbor.y = y2;
          neighbor.g = g2;
          neighbor.f = g2 + perfRt.$gameMap.distance(x2, y2, goalX, goalY);
          if (!best || neighbor.f - neighbor.g < best.f - best.g) best = neighbor;
        }
      }
    }
    let node = best;
    while (node.parent && node.parent !== start) node = node.parent;
    const deltaX1 = perfRt.$gameMap.deltaX(node.x, start.x);
    const deltaY1 = perfRt.$gameMap.deltaY(node.y, start.y);
    if (deltaY1 > 0) return 2;
    if (deltaX1 < 0) return 4;
    if (deltaX1 > 0) return 6;
    if (deltaY1 < 0) return 8;
    const deltaX2 = this.deltaXFrom(goalX);
    const deltaY2 = this.deltaYFrom(goalY);
    if (Math.abs(deltaX2) > Math.abs(deltaY2)) return deltaX2 > 0 ? 4 : 6;
    if (deltaY2 !== 0) return deltaY2 > 0 ? 8 : 2;
    return 0;
  };
  MockGameCharacter.prototype.findDirectionTo = stockFindDirectionTo;

  function MockGameMap() {
    this._mapId = 1;
    this._events = [];
  }
  MockGameMap.prototype.width = function () { return 20; };
  MockGameMap.prototype.height = function () { return 15; };
  MockGameMap.prototype.events = function () { return this._events.filter((e) => !!e); };
  MockGameMap.prototype.eventsXy = function (x, y) { return this.events().filter((event) => event.pos(x, y)); };
  MockGameMap.prototype.eventsXyNt = function (x, y) { return this.events().filter((event) => event.posNt(x, y)); };
  MockGameMap.prototype.roundXWithDirection = function (x, d) { return x + (d === 6 ? 1 : d === 4 ? -1 : 0); };
  MockGameMap.prototype.roundYWithDirection = function (y, d) { return y + (d === 2 ? 1 : d === 8 ? -1 : 0); };
  MockGameMap.prototype.deltaX = function (x1, x2) { return x1 - x2; };
  MockGameMap.prototype.deltaY = function (y1, y2) { return y1 - y2; };
  MockGameMap.prototype.distance = function (x1, y1, x2, y2) { return Math.abs(x1 - x2) + Math.abs(y1 - y2); };

  let decodeCalls = 0;
  function MockWebAudio(url) {
    this._url = url;
    this._loadListeners = [];
    this._load(url);
  }
  MockWebAudio._context = {
    decodeAudioData(_arr, ok) {
      decodeCalls++;
      ok({ duration: 0.4, numberOfChannels: 2, length: 17640 });
    },
  };
  MockWebAudio.prototype._load = function (url) {
    const xhr = new globalThis.XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => { this._onXhrLoad(xhr); };
    xhr.send();
  };
  MockWebAudio.prototype._onXhrLoad = function (xhr) {
    MockWebAudio._context.decodeAudioData(xhr.response, (buf) => {
      this._buffer = buf;
      this._onLoad();
    });
  };
  MockWebAudio.prototype._onLoad = function () {
    while (this._loadListeners.length > 0) this._loadListeners.shift()();
  };

  const perfSw = createMockSwitch({
    'sdmc:/perf/www/audio/se/Step1.ogg': new Uint8Array([0x4f, 0x67, 0x67, 0x53]).buffer,
  });
  const perfAssets = mod.createAssetReader('sdmc:/perf/www', perfSw);
  const perfHost = mod.createBrowserHost(perfAssets, (p, s) => s, fakeScreen, { gameTitle: 'PerfTest' });

  const perfRt = {
    document: globalThis.document,
    Graphics: { width: 816, height: 624, frameCount: 1 },
    Utils: {},
    Decrypter: { hasEncryptedAudio: false },
    WebAudio: MockWebAudio,
    Bitmap: MockBitmap,
    Sprite: MockSprite,
    Game_CharacterBase: MockGameCharacterBase,
    Game_Character: MockGameCharacter,
    Game_Map: MockGameMap,
    SceneManager: {
      // Simulate Fear & Hunger (MV 1.6.0 + TDDP_FluidTimestep): NO _deltaTime, only _dt = 1/60 & getTimeInMs!
      _dt: 1 / 60,
      _t: 0,
      _accumulator: 0,
      _currentTime: 1000,
      getTimeInMs: () => mockNow,
      isSceneChanging: () => false,
      updateInputData() {},
      changeScene() {},
      updateScene() { updateSceneCalls++; },
      renderScene() { renderSceneCalls++; },
      requestUpdate() {},
      updateMain() { throw new Error('Legacy unguarded updateMain should have been replaced!'); },
    },
  };
  const gMap = new MockGameMap();
  perfRt.$gameMap = gMap;
  for (let i = 1; i <= 40; i++) {
    const ev = Object.create(MockGameCharacterBase.prototype);
    ev._x = i % 10;
    ev._y = Math.floor(i / 10);
    ev.isThrough = () => (i % 2 === 0);
    gMap._events[i] = ev;
  }

  mod.installMvCompat(perfRt, perfHost);

  // Verify 200ms frame spike on TDDP_FluidTimestep caps at max 2 update ticks (never 12 ticks!)
  mockNow = 1200;
  perfRt.SceneManager.updateMain();
  assert.equal(updateSceneCalls, 2, `Expected 2 capped ticks on 200ms spike, got ${updateSceneCalls}`);
  assert.equal(renderSceneCalls, 1);
  assert.ok(perfRt.SceneManager._t > 0.03, 'TDDP_FluidTimestep _t must advance');

  // Verify VSync phase-lock at 16.0ms (within 2.5ms of 16.667ms) executes 1 steady tick
  mockNow += 16;
  perfRt.SceneManager.updateMain();
  assert.equal(updateSceneCalls, 3);

  // Verify O(1) spatial grid + mid-tick move invalidation
  assert.equal(gMap.eventsXy(3, 1).length, 1);
  assert.equal(gMap.eventsXyNt(3, 1).length, 1); // i=13 -> odd -> not through
  assert.equal(gMap.eventsXyNt(2, 1).length, 0); // i=12 -> even -> through
  gMap._events[13].moveStraight(6); // moves (3,1) -> (4,1) mid-frame!
  assert.equal(gMap.eventsXy(3, 1).length, 0);
  assert.equal(gMap.eventsXy(4, 1).length, 2);

  // Verify zero-alloc Typed-Array A* matches stock MV A* around obstacles on every start/goal pair
  const walls = new Set(['5,4', '5,5', '5,6', '4,6', '6,4']);
  const chTest = Object.create(MockGameCharacter.prototype);
  chTest.canPass = (x, y, d) => {
    const nx = gMap.roundXWithDirection(x, d);
    const ny = gMap.roundYWithDirection(y, d);
    if (nx < 0 || nx >= 20 || ny < 0 || ny >= 15) return false;
    return !walls.has(`${nx},${ny}`);
  };
  chTest.deltaXFrom = function (gx) { return this.x - gx; };
  chTest.deltaYFrom = function (gy) { return this.y - gy; };
  for (const [sx, sy, gx, gy] of [[2, 5, 8, 5], [5, 3, 5, 7], [7, 7, 3, 3], [5, 5, 5, 5], [1, 1, 18, 13]]) {
    chTest.x = sx; chTest.y = sy;
    const fastDir = chTest.findDirectionTo(gx, gy);
    const refDir = stockFindDirectionTo.call(chTest, gx, gy);
    assert.equal(fastDir, refDir, `A* mismatch for (${sx},${sy})->(${gx},${gy}): fast=${fastDir} vs stock=${refDir}`);
  }

  // Verify Bitmap.measureTextWidth memoization
  const bmp = new MockBitmap();
  assert.equal(bmp.measureTextWidth('Attack'), 84);
  assert.equal(bmp.measureTextWidth('Attack'), 84);
  assert.equal(bmp.measureTextWidth('Attack'), 84);
  assert.equal(measureCalls, 1, 'Repeated measureTextWidth calls must hit JS cache');

  // Verify Sprite flash alpha quantization & _executeTint memoization
  const sp = new MockSprite();
  const origDraw = sp._context.drawImage;
  sp._context.drawImage = () => { tintExecCalls++; origDraw(); };
  for (let a = 255; a >= 0; a -= 4) {
    sp.setBlendColor([255, 255, 255, a]);
  }
  // 64 alpha updates (each _executeTint draws twice) would be 128 drawImage calls unoptimized; quantized <= 36!
  assert.ok(tintExecCalls <= 36, `Expected quantized flash tint draws <= 36, got ${tintExecCalls}`);
  assert.deepEqual(sp._blendColor, [255, 255, 255, 0]);

  // Verify WebAudio decoded SE cache (2nd load hits cache with 0 decodeAudioData calls!)
  const se1 = new MockWebAudio('audio/se/Step1.ogg');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(se1._buffer, 'First SE should decode');
  assert.equal(decodeCalls, 1);
  const se2 = new MockWebAudio('audio/se/Step1.ogg');
  assert.equal(se2._buffer, se1._buffer, 'Cached SE must be ready synchronously on 2nd play');
  assert.equal(decodeCalls, 1, 'Cached SE must not re-run decodeAudioData');

  // Verify PixiJS v4 WebGL2 Bitmap.snap passes positional (w, h) to PIXI.RenderTexture.create (Nightmare Knight fix!)
  {
    let rtArgs = null;
    let extractCalls = 0;
    let canvasUpdates = 0;
    const ctxDraws = [];
    function NkBitmap(w, h) {
      this.width = w;
      this.height = h;
      this._dirty = false;
      this._baseTexture = { width: w, height: h, update() { canvasUpdates++; } };
      this._context = {
        save() {}, restore() {},
        drawImage(src) { ctxDraws.push(src); },
        fillRect() { ctxDraws.push('fillRect'); },
      };
    }
    // PixiJS v4 MV: Bitmap#checkDirty uploads the canvas via baseTexture.update()
    NkBitmap.prototype._setDirty = function () { this._dirty = true; };
    NkBitmap.prototype.checkDirty = function () {
      if (this._dirty) {
        this._baseTexture.update();
        this._dirty = false;
      }
    };
    Object.defineProperty(NkBitmap.prototype, 'baseTexture', {
      configurable: true,
      get() { return this._baseTexture; },
    });
    NkBitmap.snap = () => { throw new Error('Should use WebGL zero-copy RenderTexture path!'); };

    let glBufDataCalls = 0;
    let glBufSubDataCalls = 0;
    let nextBufId = 1;
    const mockGlScreen = {
      width: 1280,
      height: 720,
      getContext(type) {
        if (type !== 'webgl2') return null;
        return {
          ARRAY_BUFFER: 0x8892,
          ELEMENT_ARRAY_BUFFER: 0x8893,
          FRAMEBUFFER: 0x8d40,
          DRAW_FRAMEBUFFER: 0x8ca9,
          SCISSOR_TEST: 0x0c11,
          COLOR_BUFFER_BIT: 0x4000,
          DEPTH_BUFFER_BIT: 0x0100,
          STENCIL_BUFFER_BIT: 0x0400,
          drawingBufferWidth: 1280,
          drawingBufferHeight: 720,
          createBuffer() { return { id: nextBufId++ }; },
          deleteBuffer() {},
          bindBuffer() {},
          bufferData() { glBufDataCalls++; },
          bufferSubData() { glBufSubDataCalls++; },
          bindFramebuffer() {},
          viewport() {},
          scissor() {},
          enable() {},
          disable() {},
          clearColor() {},
          clear() {},
          texImage2D() {},
          texSubImage2D() {},
          getError() { return 0; },
          TEXTURE_2D: 0x0de1,
          TEXTURE0: 0x84c0,
          activeTexture() {},
          bindTexture() {},
          useProgram() {},
        };
      },
    };
    const nkHost = mod.createBrowserHost(perfAssets, (p, s) => s, mockGlScreen, {
      gameTitle: 'NightmareKnight',
      enableWebGL: true,
    });
    const gl = nkHost.ensureWebGLContext();

    // Also include a mock Live2DCubismFramework.CubismRenderer_WebGL to test per-drawable VBO pooling!
    function MockCubismRenderer() {
      this.gl = gl;
      this._bufferData = { vertex: null, uv: null, index: null };
    }
    MockCubismRenderer.prototype.drawMesh = function (_t, _ic, _vc, idxArr, vertArr, uvArr) {
      if (!this._bufferData.vertex) this._bufferData.vertex = this.gl.createBuffer();
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this._bufferData.vertex);
      this.gl.bufferData(this.gl.ARRAY_BUFFER, vertArr, 0x88e8);
      if (!this._bufferData.uv) this._bufferData.uv = this.gl.createBuffer();
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this._bufferData.uv);
      this.gl.bufferData(this.gl.ARRAY_BUFFER, uvArr, 0x88e8);
      if (!this._bufferData.index) this._bufferData.index = this.gl.createBuffer();
      this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, this._bufferData.index);
      this.gl.bufferData(this.gl.ELEMENT_ARRAY_BUFFER, idxArr, 0x88e8);
    };

    // Minimal PIXI v4 WebGLRenderer for the sprite-batch slot resync (Live2D white boxes)
    const glTexWindow = { name: 'windowBack' };
    const texWindow = { _glTextures: { 0: { texture: glTexWindow } } };
    const emptyTex = [{ empty: 0 }, { empty: 1 }];
    const pixiProgram = { name: 'pixiSprite' };
    let spriteFlushes = 0;
    const nkRenderer = {
      gl,
      type: 1,
      CONTEXT_UID: 0,
      boundTextures: [texWindow, emptyTex[1]],
      emptyTextures: emptyTex,
      _activeShader: { program: pixiProgram },
      state: { activeState: [1, 0, 0, 0, 0] },
      bindShader() {},
      bindTexture() {},
      plugins: { sprite: { flush() { spriteFlushes++; } } },
    };
    let coreUpdates = 0;
    function MockCubismModel() {}
    MockCubismModel.prototype.update = function () { coreUpdates++; };

    const nkRt = {
      document: globalThis.document,
      Graphics: {
        width: 1280,
        height: 720,
        frameCount: 10,
        _createRenderer() { this._renderer = nkRenderer; },
        _renderer: {
          render() {},
          extract: { canvas() { extractCalls++; return { width: 1280, height: 720, tag: 'rt-pixels' }; } },
        },
      },
      PIXI: {
        VERSION: '4.5.4', // PixiJS v4: RenderTexture.create(width, height) requires numbers, NOT { width, height }!
        RenderTexture: {
          create(w, h) {
            rtArgs = [w, h];
            assert.equal(typeof w, 'number', 'PixiJS v4 RenderTexture.create first arg must be numeric width!');
            assert.equal(typeof h, 'number', 'PixiJS v4 RenderTexture.create second arg must be numeric height!');
            return {
              baseTexture: {
                width: w,
                height: h,
                destroyed: false,
                source: null,
                // Real PixiJS v4 BaseRenderTexture has no image source: update() reads source.naturalWidth
                update() { return this.source.naturalWidth; },
              },
              destroy() {},
            };
          },
        },
      },
      Bitmap: NkBitmap,
      SceneManager: {},
      Live2DCubismFramework: { CubismRenderer_WebGL: MockCubismRenderer, CubismModel: MockCubismModel },
    };

    mod.installMvCompat(nkRt, nkHost, { live2dUpdateRate: 'half' });

    const snapped = NkBitmap.snap({ children: [] });
    assert.deepEqual(rtArgs, [1280, 720]);
    assert.equal(snapped.baseTexture.width, 1280);
    assert.equal(snapped.baseTexture.height, 720);

    // Dirty flag on the GPU-backed snapshot must not reach RenderTexture.baseTexture.update()
    // (crashed Nightmare Knight on Continue / New Game and Lilialette's ring menu)
    snapped._setDirty();
    assert.doesNotThrow(() => snapped.checkDirty());
    assert.equal(extractCalls, 0, 'zero-copy snapshot must not read back until drawn on');
    // A plugin drawing on the snapshot converts it into a normal canvas bitmap holding the scene pixels
    snapped._context.fillRect(0, 0, 10, 10);
    assert.equal(extractCalls, 1);
    assert.equal(ctxDraws[0].tag, 'rt-pixels', 'scene pixels copied into the canvas before the game draws');
    assert.equal(ctxDraws[1], 'fillRect');
    assert.notEqual(snapped.baseTexture.source, null);
    assert.equal(typeof snapped.baseTexture.update, 'function');
    assert.doesNotThrow(() => snapped.checkDirty());
    assert.ok(canvasUpdates >= 1, 'converted snapshot uploads its canvas texture');
    // The converted bitmap now owns its pixels and is never handed out again as the snapshot target
    const snapped2 = NkBitmap.snap({ children: [] });
    assert.notEqual(snapped2, snapped);

    // Live2D 'half' rate: Cubism Core deforms each model on every other presented frame
    const l2dModel = new MockCubismModel();
    for (let f = 1; f <= 6; f++) {
      nkRt.__drRenderFrame = f;
      l2dModel.update();
    }
    assert.equal(coreUpdates, 3, 'half rate runs csmUpdateModel on frames 1, 3, 5');
    nkRt.__drRenderFrame = 6;
    l2dModel.update(); // a second call in a frame that skipped still skips (no catch-up burst)
    assert.equal(coreUpdates, 3);
    nkRt.__drRenderFrame = 7;
    l2dModel.update();
    l2dModel.update(); // repeated call within an updated frame still runs
    assert.equal(coreUpdates, 5);
    const otherModel = new MockCubismModel();
    nkRt.__drRenderFrame = 8;
    otherModel.update(); // a model's first update always runs
    assert.equal(coreUpdates, 6);

    // Sprite batch flush resyncs PIXI's cached texture slots after a foreign (Live2D) GL draw
    nkRt.Graphics._createRenderer();
    assert.equal(nkRenderer.plugins.sprite.__drSlotSync, true);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glTexWindow);
    gl.useProgram(pixiProgram);
    nkRenderer.plugins.sprite.flush();
    assert.equal(nkRenderer.boundTextures[0], texWindow, 'still bound -> cache kept');
    assert.equal(nkRenderer.state.activeState[4], 0, 'PIXI program still active -> blend cache kept');
    gl.bindTexture(gl.TEXTURE_2D, { name: 'live2dAtlas' }); // Live2D Cubism draws with its own texture...
    gl.useProgram({ name: 'cubismProgram' }); // ...and program
    nkRenderer.plugins.sprite.flush();
    assert.equal(nkRenderer.boundTextures[0], emptyTex[0], 'stale slot dropped so PIXI rebinds the window texture');
    assert.equal(nkRenderer.state.activeState[4], -1, 'blend func cache invalidated after foreign GL program');
    assert.equal(spriteFlushes, 2);

    // Test Live2D per-drawable VBO pool across 2 frames:
    // Frame 1: allocates vertex + uv + index once (3 bufferData calls).
    // Frame 2: 0 bufferData calls, 0 uv/index uploads, and only 1 bufferSubData call (even if drawn twice in mask + color pass!).
    const cubism = new MockCubismRenderer();
    const wasmHeap = new ArrayBuffer(1024);
    const idxView = new Uint16Array(wasmHeap, 64, 6);
    const vertView = new Float32Array(wasmHeap, 128, 8);
    const uvView = new Float32Array(wasmHeap, 256, 8);
    nkHost.beginFrame();
    cubism.drawMesh(0, 6, 4, idxView, vertView, uvView, 1, 0, false);
    assert.equal(glBufDataCalls, 3, 'Frame 1 must initialize vertex, uv, and index buffers once');
    assert.equal(glBufSubDataCalls, 0);

    nkHost.beginFrame();
    // Simulate mask pass + color pass of the same drawable in Frame 2:
    cubism.drawMesh(0, 6, 4, idxView, vertView, uvView, 1, 0, false);
    cubism.drawMesh(0, 6, 4, idxView, vertView, uvView, 1, 0, false);
    assert.equal(glBufDataCalls, 3, 'Frame 2 must make ZERO gl.bufferData re-allocations!');
    assert.equal(glBufSubDataCalls, 1, 'Frame 2 must update vertex VBO once via bufferSubData and skip static uv/index!');
  }

  // Verify YEP_X_MoreQuests malformed separator guard & Live2D string-table constant folder in createScriptPreparer
  {
    const prep = mod.createScriptPreparer();
    const questSafe = prep(
      'js/plugins/YEP_X_MoreQuests1.js',
      "DataManager.questDatabaseCreate = function() { var i = 101; var questData = JSON.parse(Yanfly.Parameters['Quest ' + i] || 'null'); return questData; };",
    );
    const qCtx = { DataManager: {}, Yanfly: { Parameters: { 'Quest 101': '---Separator---' } } };
    new Function('DataManager', 'Yanfly', questSafe)(qCtx.DataManager, qCtx.Yanfly);
    assert.equal(qCtx.DataManager.questDatabaseCreate(), null, 'Malformed separator in Quest parameter must safely return null');
  }

  // Verify OMORI YED_Tiled (`TiledTilemap extends ShaderTilemap` without `lowerZLayer`/`upperZLayer`)
  // delegates cleanly to stock `ShaderTilemap.prototype.updateTransform` while stock `ShaderTilemap` still uses incremental paint
  {
    let stockPaintCalls = 0;
    let tiledPaintCalls = 0;
    let tiledPosCalls = 0;
    function MockContainer() {}
    MockContainer.prototype.updateTransform = function () {};
    function MockShaderTilemap() {
      this.roundPixels = true;
      this.origin = { x: 0, y: 0 };
      this._margin = 20;
      this._tileWidth = 32;
      this._tileHeight = 32;
      this._width = 640;
      this._height = 480;
      this._needsRepaint = true;
      this.lowerZLayer = { position: { x: 0, y: 0 }, clear() {} };
      this.upperZLayer = { position: { x: 0, y: 0 }, clear() {} };
      this.lowerLayer = { children: [] };
      this.upperLayer = { children: [] };
    }
    MockShaderTilemap.prototype = Object.create(MockContainer.prototype);
    MockShaderTilemap.prototype.constructor = MockShaderTilemap;
    MockShaderTilemap.prototype._sortChildren = function () {};
    MockShaderTilemap.prototype._updateLayerPositions = function () {
      this.lowerZLayer.position.x = 0;
      this.upperZLayer.position.y = 0;
    };
    MockShaderTilemap.prototype._paintTiles = function (_sx, _sy, _x, _y) {};
    MockShaderTilemap.prototype._paintAllTiles = function (startX, startY) {
      this.lowerZLayer.clear();
      this.upperZLayer.clear();
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) this._paintTiles(startX, startY, x, y);
      }
      stockPaintCalls++;
    };
    MockShaderTilemap.prototype.updateTransform = function () {
      const ox = this.roundPixels ? Math.floor(this.origin.x) : this.origin.x;
      const oy = this.roundPixels ? Math.floor(this.origin.y) : this.origin.y;
      const startX = Math.floor((ox - this._margin) / this._tileWidth);
      const startY = Math.floor((oy - this._margin) / this._tileHeight);
      this._updateLayerPositions(startX, startY);
      if (this._needsRepaint || this._lastStartX !== startX || this._lastStartY !== startY) {
        this._lastStartX = startX;
        this._lastStartY = startY;
        this._paintAllTiles(startX, startY);
        this._needsRepaint = false;
      }
      this._sortChildren();
      MockContainer.prototype.updateTransform.call(this);
    };

    // Subclass matching OMORI's `YED_Tiled` `TiledTilemap`: inherits `updateTransform`, NO `lowerZLayer`/`upperZLayer`!
    function MockTiledTilemap() {
      this.roundPixels = true;
      this.origin = { x: 0, y: 0 };
      this._margin = 20;
      this._tileWidth = 32;
      this._tileHeight = 32;
      this._width = 640;
      this._height = 480;
      this._needsRepaint = true;
      this._layers = [{ position: { x: 0, y: 0 }, clear() {} }];
    }
    MockTiledTilemap.prototype = Object.create(MockShaderTilemap.prototype);
    MockTiledTilemap.prototype.constructor = MockTiledTilemap;
    MockTiledTilemap.prototype._updateLayerPositions = function () { tiledPosCalls++; };
    MockTiledTilemap.prototype._paintTiles = function (_layer, _sx, _sy) {};
    MockTiledTilemap.prototype._paintAllTiles = function (startX, startY) {
      tiledPaintCalls++;
      for (const l of this._layers) {
        l.clear();
        this._paintTiles(l, startX, startY);
      }
    };

    const tmRt = {
      document: globalThis.document,
      Graphics: { width: 640, height: 480, frameCount: 1 },
      PIXI: { Container: MockContainer },
      ShaderTilemap: MockShaderTilemap,
      SceneManager: {},
    };
    mod.installMvCompat(tmRt, perfHost);
    assert.equal(MockShaderTilemap.prototype.__drIncPaint, true, 'Incremental tilemap painter must install');

    // Stock ShaderTilemap uses incremental paint (scrolling 1 tile does NOT call _paintAllTiles again)
    const stockTm = new MockShaderTilemap();
    stockTm.updateTransform();
    assert.equal(stockPaintCalls, 1);
    stockTm.origin.x = 32;
    stockTm.updateTransform();
    assert.equal(stockPaintCalls, 1, 'Stock ShaderTilemap must scroll incrementally without full repaint');

    // OMORI TiledTilemap subclass runs without crashing on missing lowerZLayer/upperZLayer
    const omoriTiledTm = new MockTiledTilemap();
    assert.doesNotThrow(() => omoriTiledTm.updateTransform());
    assert.equal(tiledPosCalls, 1);
    assert.equal(tiledPaintCalls, 1);
    omoriTiledTm.origin.x = 32;
    assert.doesNotThrow(() => omoriTiledTm.updateTransform());
    assert.equal(tiledPosCalls, 2);
    assert.equal(tiledPaintCalls, 2);
  }

  // Verify OMORI YED_Tiled fast-paths:
  // 1) Sprite_CharacterReflect skips full Sprite_Character.update when reflections.length === 0
  // 2) YED_Tiled updateReflection avoids per-tick Array allocation & caches isHalfTile()
  // 3) O(N) nearly-sorted Tilemap._sortChildren matches stock order without .bind() allocations
  // 4) Direct-to-GPU RectTileLayer.renderCanvas draws directly to renderer.context (no CPU offscreen canvas upload)
  {
    let baseCharUpdates = 0;
    function MockGameEvent() {
      this.reflections = [];
      this._transparent = false;
      this._characterName = 'DW_NPC';
      this._characterIndex = 0;
      this._tileId = 0;
      this._opacity = 255;
      this._blendMode = 0;
      this._realX = 5;
      this._realY = 5;
    }
    function MockSpriteChar(ch) {
      this._character = ch;
      this.visible = true;
      this.children = [];
      this.scale = { x: 1, y: 1 };
    }
    MockSpriteChar.prototype.update = function () {
      baseCharUpdates++;
      this.visible = !this._character._transparent;
    };
    MockSpriteChar.prototype.updateTransform = function () {};

    function MockSpriteCharReflect(ch) {
      MockSpriteChar.call(this, ch);
      this.visible = false;
    }
    MockSpriteCharReflect.prototype = Object.create(MockSpriteChar.prototype);
    MockSpriteCharReflect.prototype.constructor = MockSpriteCharReflect;
    MockSpriteCharReflect.prototype.update = function () {
      MockSpriteChar.prototype.update.call(this);
      this.updateReflect();
    };
    MockSpriteCharReflect.prototype.updateReflect = function () {
      this.visible = this._character.reflections.length > 0;
      const r = this._character.reflections[0];
      if (!r) return;
      this.scale.y = r.reflectionCast > 0 ? -1 : 1;
      this.opacity = r.reflectionOpacity || 255;
    };

    let halfTileLookups = 0;
    function MockCharBase() {
      this._realX = 2;
      this._realY = 3;
      this.reflections = [];
    }
    MockCharBase.prototype.updateReflection = function () {
      if (!omoriRt.$gameMap.isOnReflection(this)) {
        this.reflections = [];
        return;
      }
      this.reflections = omoriRt.$gameMap.getReflections(this);
    };
    function MockYedMap() {
      this._reflection = [];
    }
    MockYedMap.prototype.isTiledMap = () => true;
    MockYedMap.prototype.tileWidth = function () { return this.isHalfTile() ? 16 : 32; };
    MockYedMap.prototype.tileHeight = function () { return this.isHalfTile() ? 16 : 32; };
    MockYedMap.prototype.isHalfTile = function () {
      halfTileLookups++;
      const pluginParams = { 'Half-tile movement': 'false' };
      return pluginParams['Half-tile movement'].toLowerCase() === 'true';
    };

    function MockTilemapSort() {
      this.children = [];
    }
    MockTilemapSort.prototype._sortChildren = function () {
      this.children.sort(this._compareChildOrder.bind(this));
    };
    MockTilemapSort.prototype._compareChildOrder = function (a, b) {
      if (a.z !== b.z) return a.z - b.z;
      else if (a.y !== b.y) return a.y - b.y;
      else return a.spriteId - b.spriteId;
    };

    let rendererBlits = 0;
    function MockRectTileLayer() {
      this.pointsBuf = [];
      this.textures = [{ baseTexture: { source: { width: 256, height: 256 }, width: 256, height: 256, hasLoaded: true } }];
      this.hasAnim = false;
    }
    MockRectTileLayer.prototype.renderCanvas = function (renderer) {
      const points = this.pointsBuf;
      renderer.context.fillStyle = '#000000';
      for (let i = 0; i < points.length; i += 9) {
        renderer.context.drawImage(this.textures[0].baseTexture.source, points[i], points[i + 1], 32, 32, points[i + 2], points[i + 3], 32, 32);
      }
    };

    const yedMap = new MockYedMap();
    const omoriRt = {
      Graphics: { width: 640, height: 480, frameCount: 1 },
      PIXI: { tilemap: { RectTileLayer: MockRectTileLayer } },
      Game_CharacterBase: MockCharBase,
      Game_Event: MockGameEvent,
      Game_Map: MockYedMap,
      Sprite_Character: MockSpriteChar,
      Tilemap: MockTilemapSort,
      $gameMap: yedMap,
      SceneManager: {},
    };
    mod.installMvCompat(omoriRt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});

    // 1) Sprite_CharacterReflect: 1st sprite patches prototype once, then 0 base updates when reflections is empty!
    const ev1 = new MockGameEvent();
    const ev2 = new MockGameEvent();
    const ref1 = new MockSpriteCharReflect(ev1);
    const ref2 = new MockSpriteCharReflect(ev2);
    ref1.update(); // patches MockSpriteCharReflect.prototype.update on 1st call
    assert.equal(baseCharUpdates, 1);
    assert.equal(ref1.visible, false);
    for (let t = 0; t < 10; t++) {
      ref1.update();
      ref2.update();
    }
    assert.equal(baseCharUpdates, 1, 'Inactive Sprite_CharacterReflect sprites must skip Sprite_Character.update');
    // Stepping onto a reflection immediately wakes Sprite_CharacterReflect up
    ev2.reflections = [{ reflectionCast: 1, reflectionOpacity: 180 }];
    ref2.update();
    assert.equal(baseCharUpdates, 2, 'Active reflection must run full Sprite_CharacterReflect update');
    assert.equal(ref2.visible, true);
    assert.equal(ref2.scale.y, -1);
    assert.equal(ref2.opacity, 180);

    // 2) updateReflection reuses shared empty array & caches isHalfTile
    const cb = new MockCharBase();
    cb.updateReflection();
    const emptyRef1 = cb.reflections;
    cb.updateReflection();
    assert.equal(cb.reflections, emptyRef1, 'updateReflection must reuse shared empty array when off reflections');
    yedMap._reflection.push({ rect: { x: 60, y: 90, width: 32, height: 32 }, reflectionCast: 1, reflectionOpacity: 200 });
    cb.updateReflection();
    assert.equal(cb.reflections.length, 1);
    assert.equal(halfTileLookups, 1, 'isHalfTile must cache boolean instead of calling toLowerCase() every query');

    // 3) O(N) Tilemap._sortChildren preserves exact z -> y -> spriteId order
    const tmSort = new MockTilemapSort();
    tmSort.children = [
      { z: 3, y: 200, spriteId: 5 },
      { z: 1, y: 400, spriteId: 2 },
      { z: 3, y: 120, spriteId: 9 },
      { z: 3, y: 120, spriteId: 4 },
    ];
    tmSort._sortChildren();
    assert.deepEqual(
      tmSort.children.map((c) => c.spriteId),
      [2, 4, 9, 5],
      'Tilemap._sortChildren must sort by z, then y, then spriteId',
    );
    // Small single-character y movement uses fast insertion sort
    tmSort.children[3].y = 100;
    tmSort._sortChildren();
    assert.deepEqual(tmSort.children.map((c) => c.spriteId), [2, 5, 4, 9]);

    // 4) Direct-to-GPU RectTileLayer.renderCanvas draws directly to renderer.context without setting fillStyle
    const layer = new MockRectTileLayer();
    for (let i = 0; i < 10; i++) {
      layer.pointsBuf.push(0, 0, i * 32, 0, 32, 32, 0, 0, 0);
    }
    let fillStyleSets = 0;
    const fakeRenderer = {
      plugins: { tilemap: { tileAnim: [0, 0] } },
      context: {
        set fillStyle(_v) { fillStyleSets++; },
        drawImage() { rendererBlits++; },
      },
    };
    layer.renderCanvas(fakeRenderer);
    assert.equal(rendererBlits, 10, 'Direct-to-GPU RectTileLayer must draw tiles directly from cached Image source');
    assert.equal(fillStyleSets, 0, 'Must not set CSS fillStyle on normal textured tile layers');
  }

  // Verify Noel liply_MobileLight (`spriteset._lightMask` half-res + radial gradient cache + throttle)
  // and Node crypto AES-256-GCM (KageDesu PKD Protector 2) & AES-256-CBC round-trips
  {
    const ncTarget = {};
    mod.installNodeCompat(ncTarget, null, 'sdmc:/switch/SW2RPGMGL/games/PKDTest/www', 'sdmc:/switch/SW2RPGMGL/games/PKDTest/save');
    const cMod = ncTarget.require('crypto');
    const nodeCrypto = await import('node:crypto');

    // AES-256-GCM encrypt in real Node crypto -> decrypt in Switch 2 node-compat (PKD Protector 2 / RmmzEncripterTool)
    const gcmKey = nodeCrypto.randomBytes(32);
    const gcmIv = nodeCrypto.randomBytes(12);
    const gcmPlain = Buffer.from('var PKD_ProtectedPlugin = { ok: 42 }; // KageDesu PKD Protector 2 test!', 'utf8');
    const realGcmEnc = nodeCrypto.createCipheriv('aes-256-gcm', gcmKey, gcmIv);
    const gcmCt = Buffer.concat([realGcmEnc.update(gcmPlain), realGcmEnc.final()]);
    const gcmTag = realGcmEnc.getAuthTag();

    const shimGcmDec = cMod.createDecipheriv('aes-256-gcm', gcmKey, gcmIv);
    shimGcmDec.setAuthTag(gcmTag);
    const gcmOut = ncTarget.Buffer.concat([shimGcmDec.update(gcmCt), shimGcmDec.final()]);
    assert.equal(gcmOut.toString('utf8'), gcmPlain.toString('utf8'), 'AES-256-GCM must decrypt & verify authTag');

    // AES-256-CBC encrypt in real Node crypto -> decrypt in Switch 2 node-compat
    const cbcIv = nodeCrypto.randomBytes(16);
    const realCbcEnc = nodeCrypto.createCipheriv('aes-256-cbc', gcmKey, cbcIv);
    const cbcCt = Buffer.concat([realCbcEnc.update(gcmPlain), realCbcEnc.final()]);
    const shimCbcDec = cMod.createDecipheriv('aes-256-cbc', gcmKey, cbcIv);
    const cbcOut = ncTarget.Buffer.concat([shimCbcDec.update(cbcCt), shimCbcDec.final()]);
    assert.equal(cbcOut.toString('utf8'), gcmPlain.toString('utf8'), 'AES-256-CBC must decrypt & unpad PKCS#7');

    // Zero-copy MiniBuffer.slice view semantics (matches Node Buffer.prototype.slice)
    const zBuf = ncTarget.Buffer.from([10, 20, 30, 40]);
    const zSlice = zBuf.slice(1, 3);
    assert.equal(zSlice.length, 2);
    assert.equal(zSlice[0], 20);
    zSlice[0] = 99;
    assert.equal(zBuf[1], 99, 'MiniBuffer.slice must share underlying ArrayBuffer memory like Node Buffer.slice');
  }

  console.log('[PASS] MV Performance fast-paths (Spine WebGL2, Pixi v4 snap, OMORI TiledTilemap & RectTileLayer bake, Noel liply_MobileLight, PKD AES-GCM/CBC, Live2D VBO pool & constant folder, O(1) spatial grid, Typed-Array A*, SE cache)');
}

// 18. Verify Haven / VisuStella MZ hoisted _0x string-table folding + MZ runtime fast-paths + DomNode.style.font
{
  // A) Hoisted VisuStella MZ `_0x` string-table folding (with outer alias before rotation IIFE,
  //    `instanceof` trailing-space guard, split-string bracket concat, and quoted hex args)
  const visuLikePlugin = [
    'var VisuMZ = VisuMZ || {};',
    'const _0x2057f9=_0x1960;(function(_0x3ac999,_0x534bc0){const _0x3e95a5=_0x1960,_0x4aab50=_0x3ac999();while(!![]){try{const _0x17ae4b=parseInt(_0x3e95a5(0x100))/0x1+parseInt(_0x3e95a5(0x101))/0x2;if(_0x17ae4b===_0x534bc0)break;else _0x4aab50.push(_0x4aab50.shift());}catch(_0xe1){_0x4aab50.push(_0x4aab50.shift());}}}(_0x3fef,0x3));',
    'VisuMZ.check = function(sm, Scene_Map) { const _0xa1 = _0x2057f9; return sm[_0xa1(0x102)]instanceof Scene_Map && sm[_0xa1(0x103) + _0xa1(\'0x104\')] === 42; };',
    'function _0x3fef(){const _0xa2b3=["zoom","Scale","1a","4b","_scene"];_0x3fef=function(){return _0xa2b3;};return _0x3fef();}',
    'function _0x1960(_0x10,_0x20){const _0xd1=_0x3fef();return _0x1960=function(_0xe2,_0xf3){_0xe2=_0xe2-0x100;let _0xc4=_0xd1[_0xe2];return _0xc4;},_0x1960(_0x10,_0x20);}',
  ].join('\n');

  const foldedVisu = mod.foldObfuscatedStringTable(visuLikePlugin, 'js/plugins/VisuMZ_Test.js');
  assert.ok(foldedVisu.includes('sm._scene instanceof Scene_Map'), 'Must fold hoisted _0x table & preserve space before instanceof');
  assert.ok(foldedVisu.includes('sm.zoomScale === 42'), 'Must fold split-string bracket access & quoted hex arg into dot property');
  assert.ok(!foldedVisu.includes('while(!![])'), 'Must pre-bake rotated array and elide startup rotation IIFE');
  const visuCtx = {};
  new Function('VisuMZ', foldedVisu + '\nreturn VisuMZ;')(visuCtx);
  function DummySceneMap() {}
  assert.equal(visuCtx.check({ _scene: new DummySceneMap(), zoomScale: 42 }, DummySceneMap), true);

  // A2) Comma-grouped rotation IIFE (`(function(a,b){...}(_0xTable, expr), mainBody)`) used by NEO_CTB / NEO_ConquestCardGame
  const commaGroupedPlugin = [
    'var NEO = {};',
    'function _0x2912(_0xa,_0xb){_0xa=_0xa-0x100;const _0xt=_0x53e6();return _0xt[_0xa];}',
    'function _0x53e6(){const _0xc=["hello","1a","4b"];_0x53e6=function(){return _0xc;};return _0x53e6();}',
    '(function(_0xd,_0xe){const _0xf=_0x2912,_0x11=_0xd();while(!![]){try{const _0x12=parseInt(_0xf(0x100))/0x1+parseInt(_0xf(0x101))/0x2;if(_0x12===_0xe)break;else _0x11.push(_0x11.shift());}catch(_0x13){_0x11.push(_0x11.shift());}}}(_0x53e6,0x1+0x2),NEO[_0x2912(0x102)]=99);',
  ].join('\n');
  const foldedComma = mod.foldObfuscatedStringTable(commaGroupedPlugin, 'js/plugins/NEO_CTB.js');
  assert.ok(foldedComma.includes('NEO.hello=99'), 'Must fold comma-grouped rotation IIFE without eating trailing plugin body');
  const neoCtx = {};
  new Function('NEO', foldedComma.replace('var NEO = {};', '') + '\nreturn NEO;')(neoCtx);
  assert.equal(neoCtx.hello, 99);

  // A3) Multi-table concatenated plugin bundle (multiple obfuscated VisuMZ plugins in one JS file)
  const multiTableBundle = [
    'var Out = {};',
    // Plugin 1
    'const _0x111111=_0x1001;(function(_0x3a,_0x53){const _0x3e=_0x1001,_0x4a=_0x3a();while(!![]){try{const _0x17=parseInt(_0x3e(0x100))/0x1+parseInt(_0x3e(0x101))/0x2;if(_0x17===_0x53)break;else _0x4a.push(_0x4a.shift());}catch(_0xe1){_0x4a.push(_0x4a.shift());}}}(_0x2001,0x3));',
    'Out.p1 = function(o) { const _0xaa1 = _0x111111, _0xdead = _0x111111, _0xcafe = _0x111111(0x102); return o[_0xaa1(0x102)] + ":" + o[_0xdead(0x102)] + ":" + _0xcafe; };',
    'Out.p3 = function() { const _0xcafe = function(n) { return n + 1; }; return _0xcafe(0x102); };',
    'function _0x2001(){const _0xa2=["1a","4b","firstProp"];_0x2001=function(){return _0xa2;};return _0x2001();}',
    'function _0x1001(_0x10,_0x20){const _0xd1=_0x2001();return _0x1001=function(_0xe2,_0xf3){_0xe2=_0xe2-0x100;let _0xc4=_0xd1[_0xe2];return _0xc4;},_0x1001(_0x10,_0x20);}',
    // Plugin 2 (concatenated in the same file, with a colliding local alias `_0xdead`)
    'const _0x222222=_0x1002;(function(_0x3b,_0x54){const _0x3f=_0x1002,_0x4b=_0x3b();while(!![]){try{const _0x18=parseInt(_0x3f(0x200))/0x1+parseInt(_0x3f(0x201))/0x2;if(_0x18===_0x54)break;else _0x4b.push(_0x4b.shift());}catch(_0xe2){_0x4b.push(_0x4b.shift());}}}(_0x2002,0x3));',
    'Out.p2 = function(o) { const _0xbb2 = _0x222222, _0xdead = _0x222222; return o[_0xbb2(0x202)] + ":" + o[_0xdead(0x202)]; };',
    'function _0x2002(){const _0xb2=["1a","4b","secondProp"];_0x2002=function(){return _0xb2;};return _0x2002();}',
    'function _0x1002(_0x11,_0x21){const _0xd2=_0x2002();return _0x1002=function(_0xe3,_0xf4){_0xe3=_0xe3-0x200;let _0xc5=_0xd2[_0xe3];return _0xc5;},_0x1002(_0x11,_0x21);}',
  ].join('\n');
  const foldedMulti = mod.foldObfuscatedStringTable(multiTableBundle, 'js/plugins/BundledVisuMZ.js');
  assert.ok(foldedMulti.includes('o.firstProp'), 'Must fold first table in concatenated bundle');
  assert.ok(foldedMulti.includes('o.secondProp'), 'Must fold second table in concatenated bundle');
  assert.ok(!foldedMulti.includes('while(!![])'), 'Must elide rotation IIFEs for all tables');
  assert.ok(!foldedMulti.includes('return _0x1001=function') && !foldedMulti.includes('return _0x1002=function'), 'Must flatten self-overwriting decoders for all tables');
  const multiCtx = {};
  new Function('Out', foldedMulti.replace('var Out = {};', '') + '\nreturn Out;')(multiCtx);
  assert.equal(multiCtx.p1({ firstProp: 'A' }), 'A:A:firstProp', 'Plugin 1 executes accurately including colliding alias');
  assert.equal(multiCtx.p2({ secondProp: 'B' }), 'B:B', 'Plugin 2 executes accurately including colliding alias');
  assert.equal(multiCtx.p3(), 0x103, 'Result of decoder call (_0xcafe = _0xDec(0x102)) must not poison _0xcafe into an alias');

  // B) DomNode.style.font shorthand parser (`OpenTypePixelFont.js` compatibility)
  const prevScreen = globalThis.screen;
  globalThis.screen = { width: 1280, height: 720, addEventListener() {}, removeEventListener() {}, getContext() { return { canvas: { width: 1280, height: 720 } }; } };
  try {
    const host = mod.createBrowserHost(
      { async read() { return null; }, async exists() { return false; } },
      (_p, s) => s,
      globalThis.screen,
      { gameTitle: 'FontStyleTest', enableWebGL: false },
    );
    void host;
    const pEl = globalThis.document.createElement('p');
    pEl.style.font = 'italic bold 26px "rmmz-mainfont", sans-serif';
    assert.equal(pEl.style.fontStyle, 'italic');
    assert.equal(pEl.style.fontWeight, 'bold');
    assert.equal(pEl.style.fontSize, '26px');
    assert.equal(pEl.style.fontFamily.replace(/['"]/g, '').split(',')[0].trim(), 'rmmz-mainfont');
  } finally {
    globalThis.screen = prevScreen;
  }

  // C) MZ Tilemap.Layer flat Float32Array VBO + Tilemap 30-frame skip + _sortChildren + WindowLayer zero-alloc render
  let uploadedVertexLen = 0;
  let glDraws = 0;
  let gfxCreated = 0;
  let stencilClears = 0;

  function MockMzLayer() {
    this._elements = [];
    this._indexArray = new Float32Array(0);
    this._vertexArray = new Float32Array(0);
    this._indexBuffer = { update() {} };
    this._vertexBuffer = { update(arr) { uploadedVertexLen = arr.length; } };
    this._vao = {};
    this._images = [];
    this._state = {};
    this._needsTexturesUpdate = false;
    this._needsVertexUpdate = false;
    this.worldTransform = {};
  }
  MockMzLayer.VERTEX_STRIDE = 36;
  MockMzLayer.prototype.clear = function () { this._elements.length = 0; this._needsVertexUpdate = true; };
  MockMzLayer.prototype.size = function () { return this._elements.length; };
  MockMzLayer.prototype.addRect = function (sn, sx, sy, dx, dy, w, h) { this._elements.push([sn, sx, sy, dx, dy, w, h]); };
  MockMzLayer.prototype._updateIndexBuffer = function () {};
  MockMzLayer.prototype._updateVertexBuffer = function () {
    const req = this._elements.length * 36;
    if (this._vertexArray.length < req) this._vertexArray = new Float32Array(req * 2);
    this._vertexBuffer.update(this._vertexArray);
  };
  MockMzLayer.prototype.render = function (renderer) {
    const tilemapRenderer = renderer.plugins.rpgtilemap;
    if (this._needsVertexUpdate) { this._updateVertexBuffer(); this._needsVertexUpdate = false; }
    void tilemapRenderer;
    glDraws++;
  };

  let addAllSpotsCalls = 0;
  let spotTileInnerCalls = 0;
  function MockMzTilemap() {
    this.origin = { x: 0, y: 0 };
    this._margin = 20;
    this._tileWidth = 48;
    this._tileHeight = 48;
    this._lastStartX = -1;
    this._lastStartY = -1;
    this._lastAnimationFrame = 0;
    this.animationFrame = 0;
    this._needsRepaint = true;
    this.children = [];
  }
  MockMzTilemap.Layer = MockMzLayer;
  MockMzTilemap.prototype.refresh = function () { this._needsRepaint = true; };
  MockMzTilemap.prototype._addAutotile = function (_layer, _tileId, _dx, _dy) {};
  MockMzTilemap.prototype._addSpotTile = function (_tileId, _dx, _dy) { spotTileInnerCalls++; };
  MockMzTilemap.prototype._addAllSpots = function (sx, sy) {
    addAllSpotsCalls++;
    for (const tid of this._testTiles || [0, 0, 1536, 2144]) {
      if (tid >= 2048) this._addAutotile(null, tid, 0, 0);
      this._addSpotTile(tid, 0, 0);
    }
    void sx; void sy;
  };
  MockMzTilemap.prototype.updateTransform = function () {
    const ox = Math.ceil(this.origin.x);
    const oy = Math.ceil(this.origin.y);
    const sx = Math.floor((ox - this._margin) / this._tileWidth);
    const sy = Math.floor((oy - this._margin) / this._tileHeight);
    if (this._needsRepaint || this._lastAnimationFrame !== this.animationFrame || this._lastStartX !== sx || this._lastStartY !== sy) {
      this._lastAnimationFrame = this.animationFrame;
      this._lastStartX = sx;
      this._lastStartY = sy;
      this._addAllSpots(sx, sy);
      this._needsRepaint = false;
    }
    this._sortChildren();
  };
  MockMzTilemap.prototype._sortChildren = function () {
    this.children.sort(this._compareChildOrder.bind(this));
  };
  MockMzTilemap.prototype._compareChildOrder = function (a, b) {
    if (a.z !== b.z) return a.z - b.z;
    if (a.y !== b.y) return a.y - b.y;
    return a.spriteId - b.spriteId;
  };

  function MockWindowLayer() {
    this.visible = true;
    this.children = [];
    this.transform = {};
  }
  MockWindowLayer.prototype.render = function () { gfxCreated += 999; };

  const mzRt = {
    Utils: {},
    Graphics: { width: 960, height: 540 },
    SceneManager: {},
    WebAudio: { prototype: {} },
    StorageManager: {},
    Bitmap: { prototype: {} },
    PIXI: {
      settings: {},
      utils: { createIndicesForQuads: (n) => new Uint16Array(n * 6) },
      Graphics: function () {
        gfxCreated++;
        this.clear = () => {};
        this.render = () => {};
      },
    },
    Tilemap: MockMzTilemap,
    WindowLayer: MockWindowLayer,
  };
  mod.installMzCompat(
    mzRt,
    { getDisplayMode: () => 'fit', setDisplayMode() {}, getViewport: () => ({ x: 0, y: 0, w: 960, h: 540, gw: 960, gh: 540 }), getWebGLContext: () => null },
    { isMinusJustPressed: () => false, getMinusHoldProgress: () => 0, setOverlayOpen() {}, pollGamepadRaw: () => null },
    { title: 'Haven', gameDir: '/g', wwwRoot: '/g', saveDir: '/g/save', engine: 'mz', config: {} },
  );

  // 1) Flat Layer: zero _elements array allocations, exact 2*36=72 float upload, empty layer skips draw
  const mzLayer = new MockMzLayer();
  const mockMzRenderer = {
    gl: { TRIANGLES: 4, STENCIL_TEST: 1, STENCIL_BUFFER_BIT: 2, EQUAL: 3, KEEP: 4, ALWAYS: 5, REPLACE: 6, ZERO: 0, ONE: 1, ONE_MINUS_SRC_ALPHA: 7, enable() {}, disable() {}, stencilFunc() {}, stencilOp() {}, blendFunc() {}, clear() { stencilClears++; }, clearStencil() {} },
    plugins: { rpgtilemap: { getShader: () => ({ uniforms: { uProjectionMatrix: { append() {} } } }), bindTextures() {}, updateTextures() {} } },
    batch: { setObjectRenderer() {}, flush() {} },
    projection: { projectionMatrix: { copyTo() {} } },
    shader: { bind() {} },
    geometry: { bind() {}, updateBuffers() {}, draw() { glDraws++; } },
    state: { set() {} },
    framebuffer: { forceStencil() {} },
  };
  mzLayer.clear();
  mzLayer.render(mockMzRenderer);
  assert.equal(glDraws, 0, 'Empty Tilemap.Layer must skip shader/VAO/draw calls');
  mzLayer.addRect(0, 48, 96, 0, 0, 24, 24);
  mzLayer.addRect(4, 0, 0, 24, 0, 24, 24);
  assert.equal(mzLayer._elements.length, 0, 'Must store rects in flat Float32Array without allocating JS arrays');
  assert.equal(mzLayer.size(), 2);
  mzLayer.render(mockMzRenderer);
  assert.equal(glDraws, 1);
  assert.equal(uploadedVertexLen, 72, 'Must upload exact active subarray (2 * 36 = 72 floats) instead of 2x over-allocated tail');

  // 2) Tilemap 30-frame skip on static maps vs rebuild on animated water maps + zero-tile guard
  const tm = new MockMzTilemap();
  tm.children = [{ z: 3, y: 100, spriteId: 2 }, { z: 1, y: 200, spriteId: 1 }];
  tm.updateTransform(); // initial build (animationFrame=0, only static A5=1536 + static A1=2144 + two 0s)
  assert.equal(addAllSpotsCalls, 1);
  assert.equal(spotTileInnerCalls, 2, 'tileId <= 0 slots must short-circuit before plugin _addSpotTile wrappers');
  assert.deepEqual(tm.children.map((c) => c.spriteId), [1, 2], 'MZ Tilemap._sortChildren must sort z/y/spriteId');

  tm.animationFrame = 1; // 30 frames later, camera stationary, no animated water -> SKIP rebuild!
  tm.updateTransform();
  assert.equal(addAllSpotsCalls, 1, 'Stationary map with no animated A1 water tiles must skip 30-frame _addAllSpots');

  // Now put an animated water tile (2048) on map and refresh: 30-frame tick MUST rebuild!
  tm._testTiles = [2048];
  tm.refresh();
  tm.updateTransform();
  assert.equal(addAllSpotsCalls, 2);
  tm.animationFrame = 2;
  tm.updateTransform();
  assert.equal(addAllSpotsCalls, 3, 'Map with visible animated A1 water tile must still animate every 30 frames');

  // 3) WindowLayer: 0 open windows & 1 open window allocate ZERO PIXI.Graphics and ZERO stencil clears;
  //    2+ open windows reuse a single pooled PIXI.Graphics across frames!
  const wl = new MockWindowLayer();
  let winRenders = 0;
  const closedWin = { _isWindow: true, visible: true, openness: 0, render() { winRenders++; }, drawShape() {} };
  const openWin1 = { _isWindow: true, visible: true, openness: 255, render() { winRenders++; }, drawShape() {} };
  const openWin2 = { _isWindow: true, visible: true, openness: 255, render() { winRenders++; }, drawShape() {} };
  wl.children = [closedWin];
  wl.render(mockMzRenderer);
  assert.equal(gfxCreated, 0);
  assert.equal(stencilClears, 0);
  assert.equal(winRenders, 0);

  wl.children = [closedWin, openWin1];
  wl.render(mockMzRenderer);
  assert.equal(gfxCreated, 0, 'Single open window must render directly without stencil Graphics allocation');
  assert.equal(stencilClears, 0);
  assert.equal(winRenders, 1);

  wl.children = [openWin1, openWin2];
  wl.render(mockMzRenderer);
  wl.render(mockMzRenderer);
  assert.equal(gfxCreated, 1, 'Overlapping windows must reuse a single pooled PIXI.Graphics across frames');
  assert.equal(stencilClears, 2);
  assert.equal(winRenders, 5);

  console.log('[PASS] VisuStella MZ hoisted _0x folder, DomNode.style.font, & MZ Tilemap/WindowLayer/Sprite fast-paths');
}

// ============================================================================
// 19. MZ Battle, Filter, Texture-Coalescing & OpenTypePixelFont Fast-Paths
// ============================================================================
{
  let btUpdates = 0;
  let drawTextInner = 0;
  let newFnCompiles = 0;
  let multiTargetRefreshes = 0;
  let gridBitmapClears = 0;
  let dynCreateContents = 0;
  let posClears = 0;
  let rawPathTextCalls = 0;
  let hueRtCreates = 0;

  function MockRenderer() {}
  MockRenderer.prototype.render = function () {};

  function MockBaseTexture(w = 64, h = 64) {
    this.width = w;
    this.height = h;
    this.resource = { source: { width: w, height: h } };
  }
  MockBaseTexture.prototype.update = function () {
    btUpdates++;
  };

  function MockBitmap(w = 64, h = 64, url = '') {
    this.width = w;
    this.height = h;
    this._url = url;
    this.baseTexture = new MockBaseTexture(w, h);
  }
  MockBitmap.prototype.isReady = function () { return true; };
  MockBitmap.prototype.clear = function () { gridBitmapClears++; };
  MockBitmap.prototype.drawText = function () { drawTextInner++; };
  MockBitmap.prototype.destroy = function () {};

  function MockColorFilter() {
    this.initialize();
  }
  MockColorFilter.prototype.initialize = function () {
    this.enabled = true;
    this.uniforms = {
      hue: 0,
      colorTone: [0, 0, 0, 0],
      blendColor: [0, 0, 0, 0],
      brightness: 255,
    };
  };
  MockColorFilter.prototype.setHue = function (h) { this.uniforms.hue = Number(h); };
  MockColorFilter.prototype.setBrightness = function (b) { this.uniforms.brightness = Number(b); };
  MockColorFilter.prototype.setColorTone = function (t) { this.uniforms.colorTone = t.slice(); };
  MockColorFilter.prototype.setBlendColor = function (c) { this.uniforms.blendColor = c.slice(); };

  function MockSprite(bmp = null) {
    this.children = [];
    this.visible = true;
    this._bitmap = bmp;
    this._hue = 0;
    this._colorTone = [0, 0, 0, 0];
    this._blendColor = [0, 0, 0, 0];
    this._colorFilter = null;
    this.texture = { baseTexture: bmp ? bmp.baseTexture : null };
  }
  MockSprite.prototype.update = function () {
    for (const child of this.children) {
      if (child.update) {
        child.update();
      }
    }
  };
  MockSprite.prototype._updateColorFilter = function () {
    if (!this._colorFilter) this._colorFilter = new MockColorFilter();
    this._colorFilter.setHue(this._hue);
    this._colorFilter.setBlendColor(this._blendColor);
    this._colorFilter.setColorTone(this._colorTone);
  };
  MockSprite.prototype.setHue = function (h) {
    this._hue = Number(h);
    this._updateColorFilter();
  };
  MockSprite.prototype.setColorTone = function (tone) {
    this._colorTone = tone.slice();
    this._updateColorFilter();
  };
  MockSprite.prototype.setBlendColor = function (color) {
    this._blendColor = color.slice();
    this._updateColorFilter();
  };
  MockSprite.prototype._refresh = function () {
    if (this._bitmap && this.texture) this.texture.baseTexture = this._bitmap.baseTexture;
  };
  MockSprite.prototype._onBitmapLoad = function () {
    this._refresh();
  };

  function MockWindow() {
    this._isWindow = true;
    this.visible = true;
    this.active = false;
    this._openness = 255;
    this.openness = 255;
    this.x = 0;
    this.y = 0;
    this._width = 200;
    this._height = 100;
    this._padding = 12;
    this.origin = { x: 0, y: 0 };
    this._clientArea = {
      filters: [{ alpha: 1, enabled: true }],
      filterArea: { x: 0, y: 0, width: 0, height: 0 },
      worldTransform: { tx: 12, ty: 12, apply: () => ({ x: 12, y: 12 }) },
    };
    this._contentsSprite = { _bitmap: { width: 176, height: 76 } };
    this.children = [];
  }
  Object.defineProperty(MockWindow.prototype, 'innerWidth', { get() { return this._width - this._padding * 2; } });
  Object.defineProperty(MockWindow.prototype, 'innerHeight', { get() { return this._height - this._padding * 2; } });
  MockWindow.prototype.update = function () {
    if (this.active) {
      this._animationCount++;
    }
    for (const child of this.children) {
      if (child.update) {
        child.update();
      }
    }
  };
  MockWindow.prototype._updateFilterArea = function () {
    const pos = this._clientArea.worldTransform.apply(new Point(0, 0));
    const filterArea = this._clientArea.filterArea;
    filterArea.x = pos.x + this.origin.x;
    filterArea.y = pos.y + this.origin.y;
    filterArea.width = this.innerWidth;
    filterArea.height = this.innerHeight;
  };
  MockWindow.prototype.updateTransform = function () {
    this._updateFilterArea();
  };
  MockWindow.prototype.render = function () {};

  function MockWindowLayer2() {
    this.visible = true;
    this.children = [];
    this.transform = {};
  }
  MockWindowLayer2.prototype.isMaskingEnabled = () => true;
  MockWindowLayer2.prototype.render = function () {};

  function MockSpriteGauge() {
    this._statusType = 'tp';
    this._gaugeImgData = { VisibilityCondition: '$gameSystem._showTp' };
    this.visible = false;
  }
  MockSpriteGauge.isGaugeVisible = () => true;
  MockSpriteGauge.prototype.updateVisibility = function () {
    const condition = this._gaugeImgData.VisibilityCondition;
    const evalFunc = new Function('$gameSystem', `return ${condition};`);
    this.visible = evalFunc(battleRt.$gameSystem);
  };

  function MockBattleMultiTarget() {
    this.visible = false;
    this._buttonKey = undefined;
    this._buttonText = undefined;
  }
  MockBattleMultiTarget.SHOW_BUTTON = false;
  MockBattleMultiTarget.prototype.refresh = function () { multiTargetRefreshes++; };
  MockBattleMultiTarget.prototype.updateKeyboardKeys = function () {
    if (this._buttonText !== '') this.refresh();
  };

  function MockGridPassives() {
    this.bitmap = new MockBitmap(32, 32);
    this._pictureSprite = { bitmap: null, visible: false };
    this._currentPictureName = '';
    this._iconIndex = 0;
  }
  MockGridPassives.prototype.stateIDs = function () { return [5]; };
  MockGridPassives.prototype.setupAnimatedPicture = function () {};
  MockGridPassives.prototype.onPictureLoad = function () {};
  MockGridPassives.prototype.drawIconBitmap = function () {};
  MockGridPassives.prototype.updatePictureSprite = function () {
    const stateIds = this.stateIDs();
    if (battleRt.$neo.StateNotetags[stateIds[0]]) {
      this._pictureSprite.visible = true;
      this.bitmap.clear();
    }
  };

  function MockDynamicBattleText() {
    this.x = 0;
    this.y = 42;
    this.height = 60;
    this.contents = { clear() {} };
    this._evalResult = ['Alert A'];
  }
  MockDynamicBattleText.prototype.fittingHeight = (n) => n * 36 + 24;
  MockDynamicBattleText.prototype.evaluateConditions = function () { return this._evalResult; };
  MockDynamicBattleText.prototype.createContents = function () { dynCreateContents++; this.contents = { clear() {} }; };
  MockDynamicBattleText.prototype.drawAllText = function () {};
  MockDynamicBattleText.prototype.refresh = function () {
    this.contents.clear();
    this._displayTexts = this.evaluateConditions();
    this.createContents();
    this.drawAllText();
  };

  function MockPositionedBattleText() {
    this.contents = { clear() { posClears++; } };
    this._entries = [];
  }
  MockPositionedBattleText.prototype.evaluateConditions = function () { return this._entries; };
  MockPositionedBattleText.prototype.drawAllPositionedText = function () {};
  MockPositionedBattleText.prototype.refresh = function () {
    this.contents.clear();
    this._activeEntries = this.evaluateConditions();
    this.drawAllPositionedText();
  };

  function MockSceneBattle() {}
  MockSceneBattle.prototype.createAllWindows = function () {
    this._dynamicBattleTextWindow = new MockDynamicBattleText();
    this._positionedBattleTextWindow = new MockPositionedBattleText();
  };

  function MockCtx2D() {
    this.lineWidth = 4;
    this.moves = [];
    this.lines = [];
  }
  MockCtx2D.prototype.beginPath = function () {};
  MockCtx2D.prototype.closePath = function () {};
  MockCtx2D.prototype.moveTo = function (x, y) { this.moves.push([x, y]); };
  MockCtx2D.prototype.lineTo = function (x, y) { this.lines.push([x, y]); };
  MockCtx2D.prototype.fill = function () {};
  MockCtx2D.prototype.stroke = function () {};
  MockCtx2D.prototype._groupTextForDrawing = function (t, f) {
    return [{ text: t, font: { shouldSquishText: false }, width: t.length * 8, scale: 1 }];
  };
  MockCtx2D.prototype._pathText = function (g, f, x, y) {
    rawPathTextCalls++;
    return {
      commands: [
        { type: 'M', x: 2 + x, y: 4 + y },
        { type: 'L', x: 10 + x, y: 4 + y },
        { type: 'Z' },
        { type: 'M', x: -12345, y: -12345 },
        { type: 'L', x: -12345, y: -12345 },
      ],
    };
  };
  MockCtx2D.prototype._fillText = function (g, f, x, y, w) {
    const p = this._pathText(g, f, x, y, w);
    for (const c of p.commands) {
      if (c.type === 'M') this.moveTo(c.x, c.y);
      else if (c.type === 'L') this.lineTo(c.x, c.y);
    }
  };
  MockCtx2D.prototype._strokeText = function (g, f, x, y, w) {
    this._fillText(g, f, x, y, w);
  };

  const rendererInst = new MockRenderer();
  let wlStencilClears = 0;
  const mockWlRenderer = {
    gl: { STENCIL_TEST: 1, STENCIL_BUFFER_BIT: 2, EQUAL: 3, KEEP: 4, ALWAYS: 5, REPLACE: 6, ZERO: 0, ONE: 1, ONE_MINUS_SRC_ALPHA: 7, enable() {}, disable() {}, stencilFunc() {}, stencilOp() {}, blendFunc() {}, clear() { wlStencilClears++; }, clearStencil() {} },
    batch: { flush() {} },
    framebuffer: { forceStencil() {} },
  };

  const battleRt = {
    Utils: {},
    Graphics: { width: 960, height: 540, frameCount: 10, _app: { renderer: rendererInst } },
    SceneManager: { _scene: { _windowLayer: null } },
    WebAudio: { prototype: {} },
    StorageManager: {},
    $gameSystem: { _showTp: true },
    $gameScreen: { picture: () => null },
    $neo: { StateNotetags: { 5: 'GridPic' } },
    ImageManager: { loadPicture: () => ({ addLoadListener(cb) { cb(); } }) },
    Function: function (...args) {
      newFnCompiles++;
      return new globalThis.Function(...args);
    },
    Bitmap: MockBitmap,
    ColorFilter: MockColorFilter,
    Sprite: MockSprite,
    Window: MockWindow,
    WindowLayer: MockWindowLayer2,
    Sprite_Gauge: MockSpriteGauge,
    Window_BattleMultiTarget: MockBattleMultiTarget,
    Sprite_BattleGridPassives: MockGridPassives,
    Scene_Battle: MockSceneBattle,
    CanvasRenderingContext2D: MockCtx2D,
    PIXI: {
      settings: {},
      Renderer: MockRenderer,
      BaseTexture: MockBaseTexture,
      Sprite: function (tex) { this.texture = tex; this.filters = null; },
      Texture: Object.assign(function (bt) { this.baseTexture = bt; this.destroy = () => {}; }, { EMPTY: {} }),
      RenderTexture: {
        create: ({ width, height }) => {
          hueRtCreates++;
          return { baseTexture: new MockBaseTexture(width, height), destroy() {} };
        },
      },
      Graphics: function () { this.clear = () => {}; this.render = () => {}; },
    },
  };

  mod.installMzCompat(
    battleRt,
    { getDisplayMode: () => 'fit', setDisplayMode() {}, getViewport: () => ({ x: 0, y: 0, w: 960, h: 540, gw: 960, gh: 540 }), getWebGLContext: () => null },
    { isMinusJustPressed: () => false, getMinusHoldProgress: () => 0, setOverlayOpen() {}, pollGamepadRaw: () => null },
    { title: 'Haven', gameDir: '/g', wwwRoot: '/g', saveDir: '/g/save', engine: 'mz', config: {} },
  );

  // 1) BaseTexture.update coalesces within same render epoch, resets on Renderer.render, & drawText("") skips
  const bt = new MockBaseTexture(128, 32);
  bt.update();
  bt.update();
  bt.update();
  assert.equal(btUpdates, 1, 'Multiple BaseTexture.update() calls in the same frame must coalesce to 1');
  rendererInst.render();
  bt.update();
  assert.equal(btUpdates, 2, 'BaseTexture.update() must fire again after Renderer.render() advances epoch');

  const bmp = new MockBitmap(64, 32);
  bmp.drawText('');
  bmp.drawText(null);
  assert.equal(drawTextInner, 0, 'Empty/null Bitmap.drawText must short-circuit');
  bmp.drawText(0);
  bmp.drawText('HP');
  assert.equal(drawTextInner, 2, 'Numeric 0 and non-empty strings must still draw');

  // 2) ColorFilter auto-disables at identity & static URL-backed battlerHue pre-bakes into shared RenderTexture!
  const cf = new MockColorFilter();
  assert.equal(cf.enabled, false, 'Identity ColorFilter must start with enabled=false');
  cf.setColorTone([30, 0, 0, 0]);
  assert.equal(cf.enabled, true, 'Non-zero colorTone must enable ColorFilter');
  cf.setColorTone([0, 0, 0, 0]);
  assert.equal(cf.enabled, false, 'Returning colorTone to [0,0,0,0] must disable ColorFilter again');

  const enemyBmp = new MockBitmap(128, 128, 'img/enemies/Slime.png');
  const enemySpr1 = new MockSprite(enemyBmp);
  const enemySpr2 = new MockSprite(enemyBmp);
  enemySpr1.setHue(169);
  enemySpr2.setHue(169);
  assert.equal(hueRtCreates, 1, 'Multiple enemies sharing (Bitmap, hue) must bake only 1 shared RenderTexture');
  assert.equal(enemySpr1.texture.baseTexture, enemySpr2.texture.baseTexture);
  assert.notEqual(enemySpr1.texture.baseTexture, enemyBmp.baseTexture);
  assert.equal(enemySpr1._colorFilter.enabled, false, 'Pre-baked hue sprite must disable per-frame ColorFilter FBO pass');
  enemySpr1.setBlendColor([255, 255, 255, 160]);
  assert.equal(enemySpr1._colorFilter.enabled, true, 'Hit-flash blendColor on pre-baked hue sprite must still enable ColorFilter');

  // 3) Window AlphaFilter disables when unscrolled & contents fit, enables when scrolled; non-overlapping & offscreen WindowLayer
  const winA = new MockWindow();
  winA.updateTransform();
  assert.equal(winA._clientArea.filters[0].enabled, false, 'Unscrolled open window with fitting contents must bypass AlphaFilter FBO');
  winA.origin.y = 36;
  winA.updateTransform();
  assert.equal(winA._clientArea.filters[0].enabled, true, 'Scrolled window must enable AlphaFilter clipping');

  const wl2 = new MockWindowLayer2();
  battleRt.SceneManager._scene._windowLayer = wl2;
  let renderedWins = [];
  const wLeft = { _isWindow: true, visible: true, openness: 255, x: 0, y: 376, _width: 532, _height: 156, render() { renderedWins.push('left'); }, drawShape() {} };
  const wRight = { _isWindow: true, visible: true, openness: 255, x: 532, y: 376, _width: 420, _height: 156, render() { renderedWins.push('right'); }, drawShape() {} };
  const wOffscreen = { _isWindow: true, visible: true, openness: 255, x: 1904, y: 0, _width: 952, _height: 384, render() { renderedWins.push('off'); }, drawShape() {} };
  wl2.children = [wLeft, wRight, wOffscreen];
  wl2.render(mockWlRenderer);
  assert.deepEqual(renderedWins, ['left', 'right'], 'Off-screen Window_BattleLog at x=1904 must be culled');
  assert.equal(wlStencilClears, 0, 'Non-overlapping open battle windows must skip stencil passes');

  // 4) NUUN_GaugeImage VisibilityCondition compiles Function once, Window_BattleMultiTarget skips refresh, GridPassives skips clear
  const g1 = new MockSpriteGauge();
  const g2 = new MockSpriteGauge();
  for (let i = 0; i < 10; i++) { g1.updateVisibility(); g2.updateVisibility(); }
  assert.equal(newFnCompiles, 1, 'NUUN_GaugeImage VisibilityCondition must compile once across all gauges & frames');
  assert.equal(g1.visible, true);

  const bmt = new MockBattleMultiTarget();
  bmt.updateKeyboardKeys();
  bmt.updateKeyboardKeys();
  assert.equal(multiTargetRefreshes, 0, 'Hidden/SHOW_BUTTON=false Window_BattleMultiTarget must not refresh every frame');

  const gp = new MockGridPassives();
  gp.updatePictureSprite();
  gp.updatePictureSprite();
  gp.updatePictureSprite();
  assert.equal(gridBitmapClears, 1, 'Sprite_BattleGridPassives must clear its bitmap only once when state picture is unchanged');

  // 5) NEO_BattleTextAlerts closure-private windows skip redundant createContents/clear
  const sb = new MockSceneBattle();
  sb.createAllWindows();
  sb._dynamicBattleTextWindow.refresh();
  sb._dynamicBattleTextWindow.refresh();
  sb._dynamicBattleTextWindow.refresh();
  assert.equal(dynCreateContents, 0, 'Unchanged Window_DynamicBattleText height/text must not recreate Bitmap contents');
  sb._positionedBattleTextWindow.refresh();
  sb._positionedBattleTextWindow.refresh();
  assert.equal(posClears, 1, 'Window_PositionedBattleText must clear 960x540 bitmap only when active entries change');

  // 6) OpenTypePixelFont glyph path cache strips -12345 dummy cmds & translates integer shifts without re-tessellating
  const ctx = new MockCtx2D();
  const glyphGroup = { text: 'Attack', font: { shouldSquishText: false }, scale: 1 };
  const fontMeta = { size: 16, fontStyle: 'normal' };
  ctx._fillText(glyphGroup, fontMeta, 10, 20, 100);
  ctx._fillText(glyphGroup, fontMeta, 50, 80, 100);
  ctx._strokeText(glyphGroup, fontMeta, 50, 80, 100);
  assert.equal(rawPathTextCalls, 1, 'OpenTypePixelFont must cache snapped glyph paths across integer (x, y) shifts & passes');
  assert.deepEqual(ctx.moves, [[12, 24], [52, 84], [52, 84]], 'Cached glyph path must translate coordinates & strip -12345 dummy cmds');

  console.log('[PASS] MZ Battle, ColorFilter/Hue/AlphaFilter, Texture-Coalescing & OpenTypePixelFont fast-paths');
}

// ============================================================================
// 20. MZ `globalThis.main` AoE Shim & VisuMZ / NEO_InputConfig Quick-Menu Resume
// ============================================================================
{
  let fatalCalls = 0;
  let tickCalls = 0;
  const mzAoeRt = {
    Utils: {},
    Graphics: {
      width: 960,
      height: 540,
      _canRender: () => true,
      _app: { render() {}, renderer: { render() {} } },
      _onTick() { tickCalls++; },
      stopGameLoop() {},
    },
    SceneManager: {
      stop() {},
      catchException() {},
    },
    WebAudio: { prototype: {} },
    StorageManager: {},
    Bitmap: { prototype: {} },
    PIXI: { settings: {} },
  };
  mod.installMzCompat(
    mzAoeRt,
    { getDisplayMode: () => 'fit', setDisplayMode() {}, getViewport: () => ({ x: 0, y: 0, w: 960, h: 540, gw: 960, gh: 540 }), getWebGLContext: () => null },
    { isMinusJustPressed: () => false, getMinusHoldProgress: () => 0, setOverlayOpen() {}, pollGamepadRaw: () => null },
    { title: 'Haven', gameDir: '/g', wwwRoot: '/g', saveDir: '/g/save', engine: 'mz', config: {} },
    { onFatalError: () => { fatalCalls++; } },
  );

  // 1) VisuMZ_2_BattleGridSystem `if (member === main) continue;` must not throw ReferenceError
  assert.ok('main' in mzAoeRt && mzAoeRt.main && typeof mzAoeRt.main === 'object', 'installMzCompat must define runtime.main');
  const getAoeFn = new Function(
    'runtime',
    'with (runtime) { return function(targets, unit) { const out = []; for (const m of unit) { if (m === main) continue; if (targets.includes(m)) continue; out.push(m); } return out; }; }',
  )(mzAoeRt);
  const e1 = { id: 1 }, e2 = { id: 2 }, e3 = { id: 3 };
  assert.deepEqual(getAoeFn([e1], [e1, e2, e3]), [e2, e3], 'AoE target scan referencing `main` must succeed cleanly');

  // 2) Fatal exception latching: stops ticking & invokes onFatalError only once
  mzAoeRt.Graphics._onTick(1);
  assert.equal(tickCalls, 1);
  mzAoeRt.SceneManager.catchException(new Error('Boom'));
  mzAoeRt.SceneManager.catchException(new Error('Boom 2'));
  mzAoeRt.Graphics._onTick(1);
  assert.equal(fatalCalls, 1, 'SceneManager.catchException must latch and invoke onFatalError once');
  assert.equal(tickCalls, 1, 'Graphics._onTick must halt after fatal exception so error splash stays visible');

  // 3) VisuMZ_0_CoreEngine `_gamepadWait = 24` + NEO_InputConfig `gamepadMapper[8] = 'tab'` Quick-Menu resume test!
  const makeBtns = (pressedSet = []) =>
    Array.from({ length: 16 }, (_, i) => ({ pressed: pressedSet.includes(i), value: pressedSet.includes(i) ? 1 : 0 }));
  let activePads = [
    { index: 0, connected: true, buttons: makeBtns([]), axes: [0, 0] },
    { index: 1, connected: true, buttons: makeBtns([]), axes: [0, 0] },
  ];
  const prevNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    value: { getGamepads: () => activePads },
    configurable: true,
    writable: true,
  });

  try {
    const visuInput = {
      keyRepeatWait: 24,
      gamepadMapper: { ...mod.DEFAULT_MV_GAMEPAD_MAP },
      keyMapper: {},
      _currentState: {},
      _previousState: {},
      _gamepadStates: [],
      _latestButton: null,
      _pressedTime: 0,
      _dir4: 0,
      _dir8: 0,
      _gamepadWait: 0,
      clear() {
        this._currentState = {};
        this._previousState = {};
        this._gamepadStates = [];
        this._latestButton = null;
        this._pressedTime = 0;
        // Exact VisuMZ_0_CoreEngine behavior that previously deadlocked gamepad input!
        this._gamepadWait = this.keyRepeatWait;
      },
      update() {
        this._pollGamepads();
        if (this._gamepadWait) this._gamepadWait--;
        for (const name in this._currentState) {
          if (this._currentState[name] && !this._previousState[name]) {
            this._latestButton = name;
            this._pressedTime = 0;
          }
          this._previousState[name] = this._currentState[name];
        }
      },
      _pollGamepads() {
        if (this._gamepadWait) return;
        for (const gp of globalThis.navigator.getGamepads()) {
          if (gp && gp.connected) this._updateGamepadState(gp);
        }
      },
      _updateGamepadState(gamepad) {
        const lastState = this._gamepadStates[gamepad.index] || [];
        const newState = [];
        for (let i = 0; i < gamepad.buttons.length; i++) {
          newState[i] = gamepad.buttons[i].pressed;
        }
        for (let j = 0; j < newState.length; j++) {
          if (newState[j] !== lastState[j]) {
            const buttonName = this.gamepadMapper[j];
            if (buttonName) this._currentState[buttonName] = newState[j];
          }
        }
        this._gamepadStates[gamepad.index] = newState;
      },
      isTriggered(name) {
        return this._latestButton === name && this._pressedTime === 0;
      },
    };

    const bridge = mod.createInputBridge();
    bridge.installIntoRuntime(
      { Input: visuInput, TouchInput: { clear() {} } },
      () => ({ x: 0, y: 0, w: 960, h: 540, gw: 960, gh: 540 }),
    );

    // Simulate NEO_InputConfig overwriting Input.gamepadMapper on Scene_Boot.start (`6: '', 7: '', 8: 'tab'`)
    visuInput.gamepadMapper = {
      0: 'escape', 1: 'ok', 2: 'shift', 3: 'menu', 4: 'pagedown', 5: 'pageup',
      6: '', 7: '', 8: 'tab', 9: 'menu', 12: 'up', 13: 'down', 14: 'left', 15: 'right',
    };

    // Multi-controller check: pad[0] idle, pad[1] pressing Minus (8) -> pollGamepadRaw must detect pad[1]!
    activePads[1].buttons = makeBtns([8]);
    assert.equal(bridge.pollGamepadRaw().index, 1, 'pollGamepadRaw must pick active controller when multiple pads are connected');
    // Hold-to-open: a fresh press does not open the menu; holding for MINUS_HOLD_MS does.
    const realNow = performance.now.bind(performance);
    let fakeNow = Math.round(realNow()); // whole ms: fractional starts can sum to 499.999 < MINUS_HOLD_MS
    performance.now = () => fakeNow;
    assert.equal(bridge.isMinusJustPressed(), false, 'a fresh Minus press must not open the Quick Menu');
    fakeNow += 150;
    assert.equal(bridge.isMinusJustPressed(), false);
    assert.equal(bridge.getMinusHoldProgress(), 0, 'no hint during the first MINUS_HINT_DELAY_MS');
    fakeNow += 200;
    assert.equal(bridge.isMinusJustPressed(), false);
    assert.ok(Math.abs(bridge.getMinusHoldProgress() - 0.5) < 0.01, 'hint fills from empty after the delay');

    // While Minus is held toward the menu, 'tab' must NOT fire on button 8; ZL (6) also gets the action
    visuInput.update();
    assert.equal(visuInput._currentState.tab || false, false, 'held Minus must not trigger in-game tab');
    assert.equal(visuInput.gamepadMapper[6], 'tab', 'NEO_InputConfig 8:tab is also bound to Switch ZL (button 6)');
    assert.equal(visuInput.gamepadMapper[8], 'tab', 'Button 8 keeps its game binding for short taps');
    fakeNow += mod.MINUS_HOLD_MS - 350;
    assert.equal(bridge.isMinusJustPressed(), true, 'holding Minus opens the Quick Menu');
    assert.equal(bridge.isMinusJustPressed(), false, 'only once per hold');

    // A short tap (released before the hold time) reaches the game as button 8
    activePads[1].buttons = makeBtns([]);
    bridge.isMinusJustPressed();
    activePads[1].buttons = makeBtns([8]);
    bridge.isMinusJustPressed();
    fakeNow += 120;
    activePads[1].buttons = makeBtns([]);
    assert.equal(bridge.isMinusJustPressed(), false, 'a tap never opens the menu');
    visuInput.update();
    assert.equal(visuInput._currentState.tab, true, 'a short Minus tap triggers the game action for button 8');
    visuInput.update(); visuInput.update(); visuInput.update();
    assert.equal(visuInput._currentState.tab || false, false, 'the tap is released after a few frames');
    performance.now = realNow;
    activePads[1].buttons = makeBtns([8]);

    // Open Quick Menu, then close it with B (button 0) held for 2 frames, then release and press A (button 1 = ok)!
    bridge.setOverlayOpen(true);
    activePads[1].buttons = makeBtns([0]); // holding B to close menu
    visuInput.update();
    assert.equal(visuInput._gamepadWait, 0, 'VisuMZ _gamepadWait must stay 0 while overlay is open');

    bridge.setOverlayOpen(false);
    // B still held for 2 frames -> must not leak 'escape' into game
    visuInput.update();
    visuInput.update();
    assert.equal(visuInput._currentState.escape || false, false, 'Held B from closing menu must not leak into game');

    // Release B, let 2 settle frames run
    activePads[1].buttons = makeBtns([]);
    visuInput.update();
    visuInput.update();
    visuInput.update();
    assert.equal(visuInput._gamepadWait, 0, 'VisuMZ _gamepadWait must remain 0 after overlay close');

    // Immediately press A (button 1 = 'ok') -> MUST register on the very first frame without 300-frame lockup!
    activePads[1].buttons = makeBtns([1]);
    visuInput.update();
    assert.equal(visuInput._currentState.ok, true, 'Buttons must respond immediately after closing Quick Menu');
    assert.equal(visuInput.isTriggered('ok'), true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true });
  }

  console.log('[PASS] MZ globalThis.main AoE shim, fatal exception latch & VisuMZ/NEO Quick-Menu input resume');
}

// 21. Verify per-engine log separation (mv.log vs mz.log), rich diagnostic reports & version sync
{
  const pkgJson = JSON.parse(readFileSync(join(loaderDir, 'package.json'), 'utf8'));
  const launcherMk = readFileSync(join(loaderDir, '..', 'launcher', 'Makefile'), 'utf8');
  const wolfMk = readFileSync(join(loaderDir, '..', 'wolf-engine', 'Makefile'), 'utf8');
  const mkxpzPreload = readFileSync(join(loaderDir, '..', 'scripts', 'mkxpz', 'preload-compat-v2.rb'), 'utf8');

  assert.equal(mod.SW2RPGMGL_VERSION, '0.5.2', 'SW2RPGMGL_VERSION must be bumped to 0.5.2');
  assert.equal(pkgJson.version, mod.SW2RPGMGL_VERSION, 'package.json version must match SW2RPGMGL_VERSION');
  assert.equal(pkgJson.nacp.version, mod.SW2RPGMGL_VERSION, 'package.json nacp.version must match SW2RPGMGL_VERSION');
  assert.match(launcherMk, new RegExp(`^APP_VERSION\\s*:=\\s*${mod.SW2RPGMGL_VERSION}\\b`, 'm'));
  assert.match(wolfMk, new RegExp(`^APP_VERSION\\s*:=\\s*${mod.SW2RPGMGL_VERSION}\\b`, 'm'));
  assert.match(mkxpzPreload, new RegExp(`VERSION\\s*=\\s*"${mod.SW2RPGMGL_VERSION}"`));
  assert.match(mkxpzPreload, /SW2RPGMGL v#\{VERSION\} — MKXP-Z Engine \(mkxpz\.log\)/);

  const prevSwitch = globalThis.Switch;
  try {
    const logSw = createMockSwitch({
      // 1) Standard encrypted MV game
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/index.html': '<title>Sample MV</title>',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/package.json': JSON.stringify({
        name: 'sample-mv',
        version: '1.2.0',
        window: { width: 1280, height: 720 },
      }),
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/data/System.json': JSON.stringify({
        gameTitle: 'Sample MV Chronicle',
        locale: 'ja_JP',
        versionId: 987654,
        hasEncryptedImages: true,
        hasEncryptedAudio: true,
        encryptionKey: '0123456789abcdef0123456789abcdef',
      }),
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/img/system/Window.rpgmvp': 'enc',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/audio/bgm/Theme1.rpgmvo': 'enc',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/_jp_map.txt': 'img/pictures/立ち絵.rpgmvp\timg/pictures/_jp_001.rpgmvp\n',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/www/js/plugins.js':
        'var $plugins = [\n' +
        '{"name":"YEP_CoreEngine","status":true,"description":"","parameters":{}},\n' +
        '{"name":"MOG_TitleParticles","status":true,"description":"","parameters":{}},\n' +
        '{"name":"UnusedPlugin","status":false,"description":"","parameters":{}}\n' +
        '];',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/save/file1.rpgsave': 's1',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV/save/global.rpgsave': 'g1',

      // 2) Custom OMORI-encrypted game
      'sdmc:/switch/SW2RPGMGL/games/SampleOmori/Riruka24.ini': 'Args=--secretlaunchkey\n',
      'sdmc:/switch/SW2RPGMGL/games/SampleOmori/www/index.html': '<title>OMORI</title>',
      'sdmc:/switch/SW2RPGMGL/games/SampleOmori/www/data/System.KEL': 'enc',
      'sdmc:/switch/SW2RPGMGL/games/SampleOmori/www/js/plugins/OmoriBase.OMORI': 'enc',
      'sdmc:/switch/SW2RPGMGL/games/SampleOmori/www/js/plugins.js':
        'var $plugins = [{"name":"OmoriBase","status":true,"parameters":{}}];',

      // 3) Encrypted MZ game with KageDesu PKD Protector & custom overrides
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/index.html': '<title>Sample MZ</title>',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/js/rmmz_core.js': '// mz',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/mv-loader.json': JSON.stringify({ displayMode: 'stretch' }),
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/data/System.json': JSON.stringify({
        gameTitle: 'Sample MZ Quest',
        locale: 'en_US',
        hasEncryptedImages: true,
        hasEncryptedAudio: false,
        encryptionKey: 'fedcba9876543210fedcba9876543210',
        advanced: { screenWidth: 1280, screenHeight: 720, uiAreaWidth: 1152, uiAreaHeight: 648 },
      }),
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/img/system/Window.png_': 'enc',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/audio/bgm/Field1.ogg': 'raw',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/js/plugins/Assets.pkd': 'pkd',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ/js/plugins.js':
        'var $plugins = [{"name":"VisuMZ_0_CoreEngine","status":true,"parameters":{}},{"name":"PKD_Protector","status":true,"parameters":{}}];',
    });

    // Verify MV writes exclusively to log/mv.log
    logSw.argv = [
      'sdmc:/switch/SW2RPGMGL/engines/mv-engine-switch2.nro',
      'sdmc:/switch/SW2RPGMGL/engines/mv-engine-switch2.nro',
      'sdmc:/switch/SW2RPGMGL/games/SampleMV',
      'sdmc:/switch/SW2RPGMGL/SW2RPGMGL.nro',
    ];
    globalThis.Switch = logSw;
    mod.initLog('mv.log', 'RPG Maker MV Engine');
    assert.equal(mod.getLogPath(), 'sdmc:/switch/SW2RPGMGL/log/mv.log');

    const mvGame = mod.inspectSingleMvGame(logSw, 'sdmc:/switch/SW2RPGMGL/games/SampleMV');
    const mvAssets = mod.createAssetReader(mvGame.wwwRoot, logSw);
    const mvDiag = mod.logGameDiagnostics(logSw, mvGame, mvAssets, {
      rendererMode: 'Canvas2D (Skia GPU)',
    });
    assert.equal(mvDiag.title, 'Sample MV Chronicle');
    assert.equal(mvDiag.jpMapCount, 1);
    assert.deepEqual(mvDiag.enabledPlugins, ['YEP_CoreEngine', 'MOG_TitleParticles']);
    assert.equal(mvDiag.totalPlugins, 3);
    assert.match(mvDiag.encryptionSummary, /Standard MV \(\.rpgmvp\/\.rpgmvo\)/);
    assert.match(mvDiag.encryptionSummary, /key=present \(32 chars\)/);
    // Secret encryption key itself must NEVER appear in the shareable log!
    const mvLogText = new TextDecoder().decode(logSw.readFileSync('sdmc:/switch/SW2RPGMGL/log/mv.log'));
    assert.ok(!mvLogText.includes('0123456789abcdef0123456789abcdef'), 'Raw encryptionKey must never leak into mv.log');
    assert.ok(mvLogText.includes('SW2RPGMGL v0.5.2 — RPG Maker MV Engine (mv.log)'));
    assert.ok(!mvLogText.includes('YEP_CoreEngine, MOG_TitleParticles'), 'the plugin list is in the advanced log only');
    assert.match(mvLogText, /Plugins:\s+2 enabled \/ 3 total/, 'the basic log keeps the plugin count');
    mod.setAdvancedLog(true);
    mod.logGameDiagnostics(logSw, mvGame, mvAssets, { rendererMode: 'Canvas2D (Skia GPU)' });
    mod.setAdvancedLog(false);
    const mvLogAdv = new TextDecoder().decode(logSw.readFileSync('sdmc:/switch/SW2RPGMGL/log/mv.log'));
    assert.ok(mvLogAdv.includes('YEP_CoreEngine, MOG_TitleParticles'), 'advanced log lists the plugins');
    assert.ok(mvLogAdv.includes('[paths] argv='), 'advanced log adds the launch paths');

    // Verify OMORI custom encryption detection
    const omoriGame = mod.inspectSingleMvGame(logSw, 'sdmc:/switch/SW2RPGMGL/games/SampleOmori');
    const omoriAssets = mod.createAssetReader(omoriGame.wwwRoot, logSw);
    const omoriDiag = mod.collectGameDiagnostics(logSw, omoriGame, omoriAssets, {
      rendererMode: 'Canvas2D (Skia GPU)',
    });
    assert.match(omoriDiag.encryptionSummary, /OMORI AES-256-CTR.*Riruka24\.ini=present/);

    // Verify MZ writes exclusively to log/mz.log without touching log/mv.log!
    logSw.argv = [
      'sdmc:/switch/SW2RPGMGL/engines/mz-engine-switch2.nro',
      'sdmc:/switch/SW2RPGMGL/engines/mz-engine-switch2.nro',
      'sdmc:/switch/SW2RPGMGL/games/SampleMZ',
      'sdmc:/switch/SW2RPGMGL/SW2RPGMGL.nro',
    ];
    mod.initLog('mz.log', 'RPG Maker MZ Engine (WebGL2)');
    assert.equal(mod.getLogPath(), 'sdmc:/switch/SW2RPGMGL/log/mz.log');

    const mzGame = mod.inspectSingleMzGame(logSw, 'sdmc:/switch/SW2RPGMGL/games/SampleMZ');
    const mzAssets = mod.createAssetReader(mzGame.wwwRoot, logSw);
    const mzDiag = mod.logGameDiagnostics(logSw, mzGame, mzAssets, {
      rendererMode: 'Hardware WebGL2 (OunceVK ES3)',
    });
    assert.equal(mzDiag.configuredResolution, '1280x720 (UI 1152x648)');
    assert.match(mzDiag.encryptionSummary, /KageDesu \/ PKD Protector/);
    assert.match(mzDiag.encryptionSummary, /Standard MZ \(\.png_\/\.ogg_\)/);

    const mzLogText = new TextDecoder().decode(logSw.readFileSync('sdmc:/switch/SW2RPGMGL/log/mz.log'));
    const mvLogAfterMz = new TextDecoder().decode(logSw.readFileSync('sdmc:/switch/SW2RPGMGL/log/mv.log'));
    assert.ok(mzLogText.includes('SW2RPGMGL v0.5.2 — RPG Maker MZ Engine (WebGL2) (mz.log)'));
    assert.ok(mzLogText.includes('Sample MZ Quest'));
    assert.ok(!mzLogText.includes('fedcba9876543210fedcba9876543210'), 'Raw encryptionKey must never leak into mz.log');
    assert.ok(mvLogAfterMz.includes('Sample MV Chronicle'), 'Launching MZ must preserve mv.log intact');
    assert.ok(!mvLogAfterMz.includes('Sample MZ Quest'), 'MZ logs must not bleed into mv.log');
  } finally {
    globalThis.Switch = prevSwitch;
  }

  console.log('[PASS] Per-engine logs (mv.log / mz.log / mkxpz.log), shareable encryption/plugin diagnostics & v0.5.2 sync');
}

// 22. Verify MZ .rmmzsave non-truncating UTF-8 save/load & OpenTypePixelFont OffscreenCanvas prototype sync
{
  const prevTextEncoder = globalThis.TextEncoder;
  const prevC2D = globalThis.CanvasRenderingContext2D;
  const prevOffC2D = globalThis.OffscreenCanvasRenderingContext2D;
  const prevOffCanvas = globalThis.OffscreenCanvas;
  const prevNativeDollar = globalThis.$;

  try {
    // 1) Simulate upstream nx.js's buggy 1.5x TextEncoder that truncates >50% high-byte deflate strings!
    class BuggyNxTextEncoder {
      encode(input = '') {
        const len = input.length;
        const tlen = Math.max(32, len + (len >>> 1) + 7);
        const target = new Uint8Array((tlen >>> 3) << 3);
        let at = 0;
        for (let pos = 0; pos < len; pos++) {
          const v = input.charCodeAt(pos);
          if (v < 0x80) target[at++] = v;
          else if (v < 0x800) {
            target[at++] = ((v >>> 6) & 0x1f) | 0xc0;
            target[at++] = (v & 0x3f) | 0x80;
          } else {
            target[at++] = ((v >>> 12) & 0x0f) | 0xe0;
            target[at++] = ((v >>> 6) & 0x3f) | 0x80;
            target[at++] = (v & 0x3f) | 0x80;
          }
        }
        return target.slice(0, at);
      }
    }
    const nxPrivateEncoder = new BuggyNxTextEncoder();
    globalThis.TextEncoder = BuggyNxTextEncoder;

    // Build a binary string with ~85% bytes >= 0x80 (guaranteed to overflow 1.5x buffer before fix!)
    let highByteZip = '';
    for (let i = 0; i < 4096; i++) {
      highByteZip += String.fromCharCode((i % 7 === 0) ? (i & 0x7f) : (0x80 | (i & 0x7f)));
    }
    // Sanity-check that unpatched BuggyNxTextEncoder really did corrupt it:
    assert.ok(nxPrivateEncoder.encode(highByteZip).byteLength < 7000, 'Unpatched 1.5x encoder truncates high-byte string');

    // Installing browser-host / node-compat must patch BuggyNxTextEncoder.prototype.encode IN PLACE
    // (fixing nxPrivateEncoder too!) and write/read full binary strings via fs.writeFileSync / readFileSync!
    const saveSw = createMockSwitch({});
    saveSw.writeFileSync = (p, val) => {
      const bytes = typeof val === 'string' ? nxPrivateEncoder.encode(val) : new Uint8Array(val);
      saveSw._files.set(p.replace(/\/+$/, ''), bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    };
    const saveRt = { TextEncoder: BuggyNxTextEncoder };
    mod.installNodeCompat(saveRt, saveSw, 'sdmc:/switch/SW2RPGMGL/games/Haven', 'sdmc:/switch/SW2RPGMGL/games/Haven/save');

    // Even nxPrivateEncoder (already instantiated before installNodeCompat) is now fixed via prototype!
    const fixedBytes = nxPrivateEncoder.encode(highByteZip);
    assert.equal(mod.decodeUtf8Safe(fixedBytes), highByteZip, 'Patched TextEncoder.prototype.encode must preserve 100% of bytes');

    const fsShim = saveRt.require('fs');
    fsShim.writeFileSync('sdmc:/switch/SW2RPGMGL/games/Haven/save/file1.rmmzsave', highByteZip);
    const loadedZip = fsShim.readFileSync('sdmc:/switch/SW2RPGMGL/games/Haven/save/file1.rmmzsave', { encoding: 'utf8' });
    assert.equal(loadedZip.length, highByteZip.length, '.rmmzsave length must match 100% after round-trip');
    assert.equal(loadedZip, highByteZip, '.rmmzsave content must round-trip bit-for-bit');

    // 2) Simulate separate CanvasRenderingContext2D vs OffscreenCanvasRenderingContext2D + $.canvasContext2dMeasureTextWidth
    //    (matching real Switch 2 nx.js) + OpenTypePixelFont.js!
    const pathDraws = [];
    class MockScreenCtx2D {
      constructor() { this._nativeFont = ''; this.font = '10px sans-serif'; }
      get font() { return this._nativeFont; }
      set font(v) {
        // Mirror nx.js: `if (!v || this.font === v) return;` + early return on unregistered families
        if (!v || this.font === v) return;
        if (/rmmz-tinyfont|Tiny Pixel/i.test(v)) return;
        this._nativeFont = v;
      }
      save() {}
      restore() {}
      beginPath() {}
      closePath() {}
      moveTo() {}
      lineTo() {}
      fill() { pathDraws.push('screen-fill'); }
      stroke() {}
      measureText(t) { return { width: String(t).length * 20 }; }
      fillText() { pathDraws.push('screen-native-fillText'); }
      strokeText() {}
    }
    class MockOffscreenCtx2D {
      constructor() { this._nativeFont = ''; this.font = '10px sans-serif'; }
      get font() { return this._nativeFont; }
      set font(v) {
        // Mirror nx.js: `if (!v || this.font === v) return;` + early return on unregistered families
        if (!v || this.font === v) return;
        if (/rmmz-tinyfont|Tiny Pixel/i.test(v)) return;
        this._nativeFont = v;
      }
      save() {}
      restore() {}
      beginPath() {}
      closePath() {}
      moveTo() {}
      lineTo() {}
      fill() { pathDraws.push(`offscreen-glyph-fill:${this.font}`); }
      stroke() { pathDraws.push(`offscreen-glyph-stroke:${this.font}`); }
      measureText(t) { return { width: String(t).length * 20 }; }
      fillText() { pathDraws.push('BROKEN-native-fillText'); }
      strokeText() { pathDraws.push('BROKEN-native-strokeText'); }
    }
    globalThis.CanvasRenderingContext2D = MockScreenCtx2D;
    globalThis.OffscreenCanvasRenderingContext2D = MockOffscreenCtx2D;
    globalThis.OffscreenCanvas = class {
      constructor(w = 1, h = 1) { this.width = w; this.height = h; this._c = null; }
      getContext(k) { return k === '2d' ? (this._c ||= new MockOffscreenCtx2D()) : null; }
    };
    // Simulate Switch 2 native HarfBuzz width hook (returns huge 20px/char width if OpenTypePixelFont is bypassed!)
    globalThis.$ = { canvasContext2dMeasureTextWidth: (_ctx, str) => str.length * 20 };

    // Simulate OpenTypePixelFont.js installing its hooks ONLY onto CanvasRenderingContext2D.prototype
    const fakeOpenFont = {
      familyName: 'rmmz-tinyfont',
      shouldSquishText: false,
      snap: true,
    };
    MockScreenCtx2D.prototype._groupTextForDrawing = function (t, f) {
      const g = [{ text: String(t), font: fakeOpenFont, width: String(t).length * 5, scale: 1 }];
      g.width = String(t).length * 5;
      g.advanceWidth = g.width;
      g.parsedSize = f.size;
      return g;
    };
    MockScreenCtx2D.prototype._pathText = function (g, f, x, y) {
      return {
        commands: [
          { type: 'M', x, y },
          { type: 'L', x: x + f.size, y },
          { type: 'Z' },
        ],
      };
    };
    MockScreenCtx2D.prototype._fillText = function (g, f, x, y, w) {
      const p = this._pathText(g, f, x, y, w);
      if (p.commands.length) { this.beginPath(); this.fill(); }
    };
    MockScreenCtx2D.prototype._strokeText = function (g, f, x, y, w) {
      const p = this._pathText(g, f, x, y, w);
      if (p.commands.length) { this.beginPath(); this.stroke(); }
    };
    MockScreenCtx2D.prototype.measureText = function (t, w) {
      const m = /(\d+)px\s+(.+)/.exec(this.font);
      const f = { fontSize: (m?.[1] || '16') + 'px', size: Number(m?.[1] || 16), fontFamily: (m?.[2] || '').toLowerCase(), fontStyle: 'normal', isOpenFont: true };
      return this._groupTextForDrawing(t, f, w);
    };
    MockScreenCtx2D.prototype.fillText = function (t, x, y, w) {
      const groups = this.measureText(t, w);
      const m = /(\d+)px\s+(.+)/.exec(this.font);
      const f = { fontSize: (m?.[1] || '16') + 'px', size: Number(m?.[1] || 16), fontFamily: (m?.[2] || '').toLowerCase(), fontStyle: 'normal', isOpenFont: true };
      for (const g of groups) this._fillText(g, f, x, y, g.width);
    };
    MockScreenCtx2D.prototype.strokeText = function (t, x, y, w) {
      const groups = this.measureText(t, w);
      const m = /(\d+)px\s+(.+)/.exec(this.font);
      const f = { fontSize: (m?.[1] || '16') + 'px', size: Number(m?.[1] || 16), fontFamily: (m?.[2] || '').toLowerCase(), fontStyle: 'normal', isOpenFont: true };
      for (const g of groups) this._strokeText(g, f, x, y, g.width);
    };

    const dummyAssets = mod.createAssetReader('sdmc:/g', createMockSwitch({}));
    const host = mod.createBrowserHost(dummyAssets, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: true });
    // Even if a canvas was created BEFORE installMzCompat, wrapper must pick up OpenTypePixelFont once synced!
    const preCanvas = globalThis.document.createElement('canvas');
    const preCtx = preCanvas.getContext('2d');

    mod.installMzCompat(
      globalThis,
      host,
      mod.createInputBridge(),
      { id: 'h', folderName: 'Haven', engine: 'mz', title: 'Haven', gameDir: '/g', wwwRoot: '/g', saveDir: '/g/save', iconPath: null, pluginCount: 1, saveCount: 0, locale: '', encrypted: false, config: {} },
      {},
    );

    // Verify splash/native Skia fonts (e.g. MZ WebGL splash OffscreenCanvas & MV screen ctx) are NOT
    // short-circuited by nx.js's `if (this.font === v) return;` check after installFontLeakGuard!
    const splashCanvas = new globalThis.OffscreenCanvas(1280, 720);
    const splashCtx = splashCanvas.getContext('2d');
    assert.equal(splashCtx._nativeFont, '10px sans-serif', 'Newly constructed OffscreenCanvas must initialize native 10px sans-serif font');
    splashCtx.font = '40px sans-serif';
    assert.equal(splashCtx._nativeFont, '40px sans-serif', 'Native Skia font must update to 40px sans-serif for MZ/MV splash screen');
    splashCtx.font = 'bold 24px sans-serif';
    assert.equal(splashCtx._nativeFont, '24px sans-serif', 'Bold weight stripped for Skia leak guard while updating pixel size to 24px');
    assert.equal(splashCtx.font, 'bold 24px sans-serif', 'Logical CSS font retains bold weight');

    preCtx.font = '8px rmmz-tinyfont';
    assert.equal(preCtx.font, '8px rmmz-tinyfont', 'Logical CSS font must be preserved even when Skia FontFaceSet lacks virtual family');
    const measured = preCtx.measureText('Latest Save');
    assert.equal(measured.width, 55, 'wrapper.measureText must use OpenTypePixelFont width (5px/ch) instead of native HarfBuzz (20px/ch)');
    preCtx.lineWidth = 4;
    preCtx.strokeText('Latest Save', 10, 20, 200);
    preCtx.fillText('Latest Save', 10, 20, 200);
    assert.ok(!pathDraws.includes('BROKEN-native-fillText'), 'OffscreenCanvas Bitmap must never fall back to oversized native fillText');
    assert.ok(pathDraws.includes('offscreen-glyph-fill:8px rmmz-tinyfont'), 'OffscreenCanvas Bitmap must render crisp OpenTypePixelFont glyph paths');
  } finally {
    globalThis.TextEncoder = prevTextEncoder;
    globalThis.CanvasRenderingContext2D = prevC2D;
    globalThis.OffscreenCanvasRenderingContext2D = prevOffC2D;
    globalThis.OffscreenCanvas = prevOffCanvas;
    globalThis.$ = prevNativeDollar;
  }

  console.log('[PASS] Non-truncating MZ .rmmzsave TextEncoder & OpenTypePixelFont OffscreenCanvas prototype sync');
}

// gameoverRevive's game-over counter must not change BB_WindowSelector3's window-skin variable (Demons Roots #99)
{
  const params = { gameoverRevive: { gameoverCounter: '99' }, BB_WindowSelector3: { 'Variable ID': '99' } };
  const vars = { _data: [], value(id) { return this._data[id] || 0; }, setValue(id, v) { this._data[id] = v; } };
  function Scene_Gameover() {}
  Scene_Gameover.prototype.update = function () { vars.setValue(99, vars.value(99) + 1); vars.setValue(5, 7); };
  const rt = { PluginManager: { parameters: (n) => params[n] || {} }, Scene_Gameover, $gameVariables: vars };
  assert.equal(mod.installGameoverSkinVariableGuard(rt), 99);
  vars._data[99] = 1;
  new Scene_Gameover().update();
  assert.equal(vars.value(99), 1, 'window skin variable stays at 1 after a game over');
  assert.equal(vars.value(5), 7, 'other variables still change');
  params.BB_WindowSelector3['Variable ID'] = '98';
  function Scene_Gameover2() {}
  Scene_Gameover2.prototype.update = Scene_Gameover.prototype.update;
  assert.equal(mod.installGameoverSkinVariableGuard({ ...rt, Scene_Gameover: Scene_Gameover2 }), 0, 'different variables: untouched');
  console.log('[PASS] gameoverRevive counter cannot switch the window skin variable');
}

// MZ screen snapshots: background snapshots stay on the GPU; others use the native alpha conversion
{
  const prev = globalThis.__drNative;
  try {
    const calls = [];
    const make = () => {
      calls.length = 0;
      function Bitmap(w, h) { this.initialize(w, h); }
      Bitmap.prototype.initialize = function (w, h) {
        this._canvas = null; this._context = null; this._baseTexture = null; this._image = null;
        if (w > 0) this._createCanvas(w, h);
      };
      Bitmap.prototype._createCanvas = function (w, h) {
        this._canvas = { width: w, height: h };
        this._context = { drawImage: (src) => calls.push(`draw ${src.from}`) };
        this._baseTexture = { update: () => calls.push('upload'), destroy: () => calls.push('canvas texture destroyed') };
      };
      Bitmap.prototype._ensureCanvas = function () { if (!this._canvas) this._createCanvas(0, 0); };
      Bitmap.prototype.destroy = function () {
        if (this._baseTexture) { this._baseTexture.destroy(); this._baseTexture = null; }
        if (this._canvas) this._canvas = null;
      };
      for (const [k, f] of [['width', 'width'], ['height', 'height']]) {
        Object.defineProperty(Bitmap.prototype, k, { configurable: true, get() { const i = this._canvas || this._image; return i ? i[f] : 0; } });
      }
      Object.defineProperty(Bitmap.prototype, 'context', { configurable: true, get() { this._ensureCanvas(); return this._context; } });
      Bitmap.snap = () => { calls.push('stock snap'); return new Bitmap(816, 624); };
      const rt = {
        PIXI: {
          Extract: { arrayPostDivide() { calls.push('js loop'); } },
          RenderTexture: { create: (w, h) => ({ baseTexture: { width: w, height: h, gpu: true }, destroy: (b) => calls.push(`rt destroyed ${b}`) }) },
        },
        Graphics: { width: 816, height: 624, app: { renderer: {
          render: () => calls.push('render'),
          extract: { canvas: () => { calls.push('readback'); return { from: 'extract', width: 816, height: 624 }; } },
        } } },
        Bitmap,
        SceneManager: {
          _scene: { worldTransform: { identity() { calls.push('identity'); } } },
          snap() { return Bitmap.snap(this._scene); },
          snapForBackground() { if (this._backgroundBitmap) this._backgroundBitmap.destroy(); this._backgroundBitmap = this.snap(); },
        },
      };
      rt.Bitmap = Bitmap;
      mod.installFastScreenSnap(rt);
      return rt;
    };

    // background: no readback, right size, freed when replaced
    let rt = make();
    rt.SceneManager.snapForBackground();
    let bmp = rt.SceneManager._backgroundBitmap;
    assert.ok(bmp instanceof rt.Bitmap);
    assert.deepEqual([bmp.width, bmp.height, bmp._baseTexture.gpu], [816, 624, true]);
    assert.deepEqual(calls, ['render', 'identity']);
    rt.SceneManager.snapForBackground();
    assert.deepEqual(calls, ['render', 'identity', 'rt destroyed true', 'render', 'identity']);
    assert.equal(bmp.width, 0, 'a destroyed snapshot is empty and never reads back');
    assert.equal(bmp._canvas, null);
    bmp.destroy();

    // a plugin that uses the pixels gets a normal canvas bitmap
    bmp = rt.SceneManager._backgroundBitmap;
    calls.length = 0;
    assert.ok(bmp.context);
    assert.deepEqual(calls, ['readback', 'draw extract', 'upload']);
    assert.equal(bmp.width, 816);
    assert.equal(bmp._baseTexture.gpu, undefined);
    assert.ok(bmp.context && bmp._canvas);
    assert.equal(calls.length, 3, 'only once');
    bmp.destroy();
    assert.deepEqual(calls.slice(3), ['rt destroyed true', 'canvas texture destroyed']);

    // other snapshots (save thumbnails) and failures use the stock code
    rt = make();
    rt.SceneManager.snap();
    assert.deepEqual(calls, ['stock snap']);
    rt.Graphics.app.renderer.render = () => { throw new Error('lost'); };
    rt.SceneManager.snapForBackground();
    assert.deepEqual(calls, ['stock snap', 'stock snap']);

    // alpha conversion: native when available, PIXI's loop otherwise
    const seen = [];
    globalThis.__drNative = { unpremultiplyRgba: (a, b) => { seen.push(a.length, b.length); return true; } };
    rt = make();
    rt.PIXI.Extract.arrayPostDivide(new Uint8Array(8), new Uint8ClampedArray(8));
    assert.deepEqual([seen, calls], [[8, 8], []]);
    rt.PIXI.Extract.arrayPostDivide([0, 0, 0, 0], [0, 0, 0, 0]); // plain arrays
    assert.deepEqual(calls, ['js loop']);
    globalThis.__drNative = undefined;
    rt = make();
    rt.PIXI.Extract.arrayPostDivide(new Uint8Array(8), new Uint8ClampedArray(8));
    assert.deepEqual(calls, ['js loop']);
    mod.installFastScreenSnap({}); // nothing to patch
    console.log('[PASS] MZ background snapshots stay on the GPU; other snapshots convert alpha natively');
  } finally {
    globalThis.__drNative = prev;
  }
}

// FTKR_ExMessageWindow2: extra message windows are built at first use, in the stock drawing order
{
  const makeGame = (lazy) => {
    const log2 = [];
    class Box {
      constructor(name) { this.name = name; this.children = []; }
      addChild(c) { this.children.push(c); return c; }
      addChildAt(c, i) { this.children.splice(i, 0, c); return c; }
      removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; }
    }
    function Scene_Base() {}
    Scene_Base.prototype.updateChildren = function () { for (const c of [...this._windowLayer.children]) c.update?.(); };
    function Scene_Map() { const b = new Box(); this.children = b.children; this._windowLayer = new Box(); }
    Scene_Map.prototype = Object.create(Scene_Base.prototype);
    for (const k of ['addChild', 'addChildAt']) Scene_Map.prototype[k] = Box.prototype[k];
    Scene_Map.prototype.removeChild = Box.prototype.removeChild;
    function Game_Message() { this.text = ''; this._last = false; }
    Object.assign(Game_Message.prototype, {
      isBusyBase() { return !!this.text; }, isFinishDisp() { return !!this._fin; }, isTerminate() { return !!this._term; },
      firstText() { this._last = false; }, clear() { this.text = ''; }, windowMessageEx() { return this._window_MessageEx; },
      terminate() { if (!this.isBusyBase()) return; this._fin = this._term = true; const w = this.windowMessageEx(); if (w) { this.text = ''; w.closed = true; log2.push(`closed ${w.id}`); } },
    });
    const data = [];
    const rt = {
      FTKR: { EMW: { scene: { startTerminate: 1 } } }, Scene_Base, Scene_Map, Game_Message, SceneManager: {},
      $gameMessageEx: { window: (i) => (data[i] ??= new Game_Message()) },
      Window_MessageEx: function Window_MessageEx(id) {
        this.id = id; this.name = `w${id}`; log2.push(`new ${id}`);
        this.msg = rt.$gameMessageEx.window(id);
        if (lazy && !log2.immediate) assert.equal(this.msg.text, '', 'built with an empty message');
        rt.SceneManager._scene.addChild(new Box(`name${id}`));
        this.update = () => { if (this.msg.text && !this.shown) { this.shown = true; log2.push(`show ${id}`); } };
      },
    };
    const { Window_MessageEx, $gameMessageEx, FTKR } = rt;
    Scene_Map.prototype.createMessageExWindow = function (windowId) {
      this._messageExWindows[windowId] = new Window_MessageEx(windowId);
      $gameMessageEx.window(windowId)._window_MessageEx = this._messageExWindows[windowId];
      FTKR.EMW.scene.startTerminate ? $gameMessageEx.window(windowId).terminate() : $gameMessageEx.window(windowId).firstText();
      this._windowLayer.addChild(this._messageExWindows[windowId]);
      this._windowLayer.addChild(new Box(`choice${windowId}`));
    };
    Scene_Map.prototype.createMessageExWindowAll = function () { this._messageExWindows = []; for (let i = 1; i <= 25; i++) this.createMessageExWindow(i); };
    if (lazy) assert.equal(mod.installLazyExMessageWindows(rt), true);
    const enter = () => {
      const s = new Scene_Map();
      rt.SceneManager._scene = s;
      s.addChild(new Box('spriteset')); s.addChild(s._windowLayer); s._windowLayer.name = 'layer'; s._windowLayer.addChild(new Box('mapName'));
      s.createMessageExWindowAll();
      s._windowLayer.addChild(new Box('message')); s.addChild(new Box('nameBox')); s.addChild(new Box('fade'));
      return s;
    };
    return { rt, enter, log2, msg: (i) => rt.$gameMessageEx.window(i) };
  };
  const names = (arr, ids) => arr.map((c) => c.name).filter((n) => !/^(w|choice|name)\d+$/.test(n) || ids.includes(Number(n.replace(/\D+/, ''))));
  const a = makeGame(false);
  const b = makeGame(true);
  const [sa, sb] = [a.enter(), b.enter()];
  assert.equal(b.log2.length, 0, 'nothing is built before it is used');
  for (const [i, order] of [[7, [7]], [2, [2, 7]], [25, [2, 7, 25]], [3, [2, 3, 7, 25]]]) {
    for (const [g, s] of [[a, sa], [b, sb]]) { g.msg(i).text = 'hello'; s.updateChildren(); }
    assert.equal(b.log2.at(-1), `show ${i}`, 'shown in the same frame');
    assert.deepEqual(names(sb._windowLayer.children, order), names(sa._windowLayer.children, order));
    assert.deepEqual(names(sb.children, order), names(sa.children, order));
  }
  assert.equal(b.log2.filter((l) => l.startsWith('new')).length, 4);
  // text set and closed again before any update
  b.msg(9).text = 'x';
  b.msg(9).terminate();
  assert.equal(b.log2.at(-1), 'closed 9');
  assert.equal(b.msg(9).text, '');
  // next scene: an unfinished message gets its window at once, like the plugin does; old windows are not kept
  b.log2.length = 0;
  for (const i of [2, 3, 7, 9, 25]) Object.assign(b.msg(i), { text: '', _fin: false, _term: false });
  b.msg(5).text = 'stays';
  b.log2.immediate = true;
  b.enter();
  assert.deepEqual([...b.log2], ['new 5', 'closed 5']);
  assert.equal(b.msg(7).windowMessageEx().id, 7, 'asking for a window builds it');
  assert.equal(mod.installLazyExMessageWindows({}), false);
  assert.equal(mod.installLazyExMessageWindows(b.rt), false, 'installed once');
  console.log('[PASS] FTKR_ExMessageWindow2 windows are built when first used');
}

// DOM nodes serialize like real elements: Live2D plugins keep the game canvas in saved objects
{
  mod.createBrowserHost({ readText: () => null, exists: () => false }, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: false });
  const doc = globalThis.document;
  const canvas = doc.createElement('canvas');
  doc.body.appendChild(doc.createElement('div'));
  doc.body.appendChild(canvas);
  assert.equal(JSON.stringify({ canvas, body: doc.body, n: 1 }), '{"canvas":{},"body":{},"n":1}');
  console.log('[PASS] DOM nodes in save data');
}

// Live2D Cubism Core: native update, checked against the JavaScript one
{
  const code = `var M=function(){return{"exports":function(env,memory,table){var s="}'\\"",F=Math.fround,h=new Float32Array(memory.buffer);return{csmUpdateModel:function(a){h[a>>2]=F(h[a>>2]+1);}}}};}();globalThis.__core=M;`;
  const wrapped = mod.wrapAsmFactory(code);
  assert.notEqual(wrapped, code);
  assert.equal(mod.wrapAsmFactory('var a = 1;'), 'var a = 1;');
  (0, eval)(wrapped); // without the native helper
  const memory = { buffer: new ArrayBuffer(64) };
  const h = new Float32Array(memory.buffer);
  const run = (native) => {
    globalThis.__drNative = native;
    assert.equal(mod.installAsmNative(globalThis), true);
    (0, eval)(wrapped);
    h.fill(0);
    return globalThis.__core.exports({ memory }, memory, []);
  };
  let source = '';
  let calls = 0;
  const good = {
    asmCompile: (src) => { source = src; return 1; },
    asmCall: (_id, buf, p) => { calls++; new Float32Array(buf)[p >> 2] += 1; return true; },
    bytesEqual: (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0,
  };
  let ex = run(good);
  assert.ok(source.startsWith('function(env') && source.endsWith('}}}'));
  for (let i = 0; i < 5; i++) ex.csmUpdateModel(8);
  assert.deepEqual([h[2], calls], [5, 5]);
  ex = run({ ...good, asmCall: (_id, buf, p) => { new Float32Array(buf)[p >> 2] += 2; return true; } });
  for (let i = 0; i < 5; i++) ex.csmUpdateModel(8);
  assert.equal(h[2], 5, 'a different result keeps the JavaScript core');
  calls = 0;
  ex = run({ ...good, asmCall: (id, buf, p) => (calls > 2 ? false : good.asmCall(id, buf, p)) });
  for (let i = 0; i < 6; i++) ex.csmUpdateModel(8);
  assert.equal(h[2], 6, 'continues in JavaScript');
  ex = run({ ...good, asmCompile: () => 'not parsed' });
  ex.csmUpdateModel(8);
  assert.equal(h[2], 1);
  delete globalThis.__drNative;
  delete globalThis.__drAsmWrap;
  assert.equal(mod.installAsmNative({}), false);
  console.log('[PASS] Live2D core update runs native and falls back');

  // the older core: `var asm=function(global,env,buffer){"almost asm"; ...}(...)`, env numbers go into the text
  const oldCode = `var Module={};var buffer=new ArrayBuffer(64);var asm=function(global,env,buffer){"almost asm";var a=global.Float32Array;var h=new a(buffer);var u=env.STACKTOP|0;function Ia(p){p=p|0;h[p>>2]=+h[p>>2]+1.0}function sa(){return u|0}function ra(n){n=n|0;u=u+n|0}return{_csmUpdateModel:Ia,stackSave:sa,stackAlloc:ra}}({Float32Array},{STACKTOP:16},buffer);globalThis.__old={asm,buffer};`;
  const oldWrapped = mod.wrapAsmFactory(oldCode);
  assert.notEqual(oldWrapped, oldCode, 'older core is wrapped');
  let oldSource = '';
  let oldCalls = 0;
  globalThis.__drNative = {
    ...good,
    asmCompile: (src, entry) => { oldSource = src; assert.equal(entry, '_csmUpdateModel'); return 1; },
    asmCall: (_id, buf, p) => { oldCalls++; new Float32Array(buf)[p >> 2] += 1; return true; },
  };
  assert.equal(mod.installAsmNative(globalThis), true);
  (0, eval)(oldWrapped);
  const { asm: oldAsm, buffer: oldBuf } = globalThis.__old;
  assert.ok(oldSource.includes('var u=16;') && !oldSource.includes('env.STACKTOP'), 'STACKTOP is a number in the text');
  for (let i = 0; i < 4; i++) oldAsm._csmUpdateModel(8);
  assert.deepEqual([new Float32Array(oldBuf)[2], oldCalls], [4, 4]);
  oldAsm.stackAlloc(16);
  oldAsm._csmUpdateModel(8);
  assert.deepEqual([new Float32Array(oldBuf)[2], oldCalls], [5, 4], 'stack moved: JavaScript');
  delete globalThis.__drNative;
  delete globalThis.__drAsmWrap;
  delete globalThis.__old;
  console.log('[PASS] Older Live2D core (asm.js) runs native');
}

// MPP_MapLight: cached light gradients
{
  function Layer() {}
  Layer.prototype._addNormalMapLidht = function(x, y, rgb, r, alpha) {
        const size = 3;
        const dx = x * size;
        const dy = y * size;
        const dr = r * size;
        const bitmap = this.bitmap;
        const context = bitmap.context;
        const grad = context.createRadialGradient(dx, dy, 0, dx, dy, dr);
        grad.addColorStop(0, 'rgba(%1,1)'.format(rgb));
        grad.addColorStop(1, 'rgba(%1,0)'.format(rgb));
        context.globalAlpha = alpha;
        bitmap.drawCircle(dx, dy, dr, grad);
        context.globalAlpha = 1;
  };
  let gradients = 0;
  const draws = [];
  const doc = { createElement: () => ({ getContext: () => ({ createRadialGradient: () => (gradients++, { addColorStop() {} }), beginPath() {}, arc() {}, fill() {} }) }) };
  const layer = new Layer();
  let dirty = 0;
  layer.scale = { x: 16 };
  layer.bitmap = { width: 60, height: 50, context: { globalAlpha: 1, drawImage(...a) { draws.push([this.globalAlpha, ...a.slice(5)]); } }, _setDirty() { dirty++; } };
  assert.equal(mod.installFastMapLights(layer, doc), true);
  assert.equal(mod.installFastMapLights(layer, doc), false);
  const oldMap = globalThis.$gameMap;
  globalThis.$gameMap = { tileWidth: () => 48 };
  layer._addNormalMapLidht(4.5, 3, '1,2,3', 2, 0.5);
  layer._addNormalMapLidht(5, 3, '1,2,3', 2, 0.25);
  layer._addNormalMapLidht(-3, 3, '1,2,3', 2, 1); // outside
  globalThis.$gameMap = oldMap;
  assert.deepEqual(draws, [[0.5, 7.5, 3, 12, 12], [0.25, 9, 3, 12, 12]]);
  assert.deepEqual([gradients, dirty, layer.bitmap.context.globalAlpha], [1, 2, 1]);
  assert.equal(mod.installFastMapLights({ _addNormalMapLidht() {} }, doc), false);
  console.log('[PASS] MPP_MapLight lights use cached gradients');
}

// Script commands are only replaced where the game's own function is known
{
  const first = "var script = this.currentCommand().parameters[0] + '\\n';";
  const more = " while (this.nextEventCode() === 655) { this._index++; script += this.currentCommand().parameters[0] + '\\n'; } ";
  const read = first + more;
  const bug = ' if (BugTaisaku1) { if (script.match(/PIXI.BLEND_MODES.OVERLAY/)) { script = ""; } } //x\n';
  const nupu = `function () { try { ${first}${bug}${more} eval(script); return true; } catch (e) { return true; } }`;
  assert.equal(mod.scriptCommandKind(`function() { ${read} eval(script); return true; }`), 'stock');
  assert.equal(mod.scriptCommandKind(`function() { ${read} try { eval(script); } catch (e) { Yanfly.Util.displayError(e, script, 'SCRIPT CALL ERROR'); } return true; }`), 'stock');
  assert.equal(mod.scriptCommandKind(nupu), 'nupu');
  assert.equal(mod.scriptCommandKind('function() { try { return _x.apply(this, arguments); } catch (e) { console.warn(`Error ${this._eventId}`); throw e; } }'), 'stock');
  assert.equal(mod.scriptCommandKind('function() { try { return _x.apply(this, arguments); } catch (e) { return true; } }'), null);
  assert.equal(mod.scriptCommandKind('function() { this.count++; return _x.call(this); }'), null);

  // Ruins Seeker: errors in event scripts are ignored, the event goes on
  function Interp() {}
  Interp.prototype.currentCommand = function () { return { parameters: [this.script] }; };
  Interp.prototype.nextEventCode = () => 0;
  Interp.prototype.command355 = (0, eval)(`(${nupu})`);
  globalThis.BugTaisaku1 = false;
  const rt = { Game_Interpreter: Interp, Graphics: { frameCount: 0 }, $dataSystem: {}, SceneManager: {} };
  mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  const it = new Interp();
  it.script = 'this.missingFunction();';
  assert.equal(it.command355(), true);
  it.script = 'this.value = 5;';
  assert.equal(it.command355(), true);
  assert.equal(it.value, 5);
  delete globalThis.BugTaisaku1;
  console.log('[PASS] Event script commands keep the error handling of the game');
}

// SceneManager.update that draws the scene itself: one drawing per update
{
  let renders = 0;
  const SM = {
    _scene: {}, _deltaTime: 1 / 60, requestUpdate() {}, updateInputData() {}, changeScene() {}, updateScene() {}, isSceneChanging: () => false,
    update() { for (let i = 0; i < 2; i++) { this.updateMain(); } this.renderScene(); },
    updateMain() {}, renderScene() { renders++; },
  };
  mod.installMvCompat({ SceneManager: SM, Graphics: { frameCount: 0, width: 640, height: 480 }, $dataSystem: {} }, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  for (let i = 0; i < 5; i++) SM.update(1);
  assert.equal(renders, 5);
  assert.equal(mod.updateRendersItself('update() { this.updateMain(); }'), false);
  console.log('[PASS] One drawing per frame when SceneManager.update draws too');
}

// The lighting blend mode leaves the screen's alpha alone
{
  const calls = [];
  const gl = { ZERO: 0, ONE: 1, SRC_COLOR: 768, blendFuncSeparate: (...a) => calls.push(a.join()) };
  const state = { blendModes: { 32: [0, 768] }, setBlendMode(v) { calls.push(`mode${v}`); } };
  mod.keepScreenAlpha({ gl, state }, { KHAS_LIGHTING: 32 });
  mod.keepScreenAlpha({ gl, state }, { KHAS_LIGHTING: 32 });
  state.setBlendMode(1);
  state.setBlendMode(32);
  assert.deepEqual(calls, ['mode1', 'mode32', '0,768,0,1']);
  mod.keepScreenAlpha({ gl, state: {} }, {});
  console.log('[PASS] Lighting blend keeps the screen alpha');
}

// Ruins Seeker: HUD texts that are on screen unchanged are not set up again
{
  let plugin = 0;
  function Game_Interpreter() {}
  Game_Interpreter.prototype.pluginCommand = function () { plugin++; };
  Game_Interpreter.prototype.SetPicStr = function (PicNo, moji, Size, setx, sety, opi) {
    var opi = typeof opi !== 'undefined' ? opi : 255;
    this.pluginCommand("D_TEXT_SETTING", ["FONT","MainFont"]);
    var args = new Array(moji, String(Size));
    this.pluginCommand("D_TEXT", args);
    $gameScreen.showPicture(PicNo, "", 0, setx, sety, 100, 100, opi, 0);
  };
  function Game_Screen() { this.pics = {}; }
  Object.assign(Game_Screen.prototype, {
    clearDTextPicture() { this.dTextBackColor = null; },
    picture(n) { return this.pics[n]; },
    showPicture(n, name, o, x, y, sx, sy, op, b) { this.pics[n] = { _x: x, _y: y, _opacity: op, _scaleX: sx, _scaleY: sy, _duration: 0, _blendMode: b, _origin: o, _tone: null, _rotationSpeed: 0, _angle: 0 }; this.clearDTextPicture(); },
  });
  function Game_Map() { this._events = [null, { _starting: false, isStarting() { return this._starting; } }]; }
  Game_Map.prototype.events = function () { throw new Error('list not needed'); };
  Game_Map.prototype.isAnyEventStarting = function() {
    return this.events().some(function(event) {
        return event.isStarting();
    });
  };
  function Game_Event() {}
  Game_Event.prototype.isStarting = function() {
    return this._starting;
  };
  const screen = new Game_Screen();
  globalThis.$gameScreen = screen;
  const rt = { Game_Interpreter, Game_Screen, Game_Map, Game_Event, $gameScreen: screen, Graphics: { frameCount: 0 } };
  assert.deepEqual(mod.installFastPicText(rt), ['SetPicStr', 'isAnyEventStarting']);
  const it = new Game_Interpreter();
  const set = (...a) => { plugin = 0; it.SetPicStr(...a); return plugin; };
  assert.equal(set(5, 'HP 10', 16, 3, 4), 2);
  assert.equal(set(5, 'HP 10', 16, 3, 4), 0, 'unchanged');
  assert.equal(set(5, 'HP 9', 16, 3, 4), 2, 'other text');
  assert.equal(set(5, 'HP 9', 16, 8, 4), 2, 'other place');
  screen.pics[5]._opacity = 100;
  assert.equal(set(5, 'HP 9', 16, 8, 4), 2, 'picture was changed');
  assert.equal(set(6, '\\weaponico[3]', 16, 8, 4), 2);
  assert.equal(set(6, '\\weaponico[3]', 16, 8, 4), 0, 'fixed control code');
  assert.equal(set(7, '\\v[3]', 16, 8, 4) + set(7, '\\v[3]', 16, 8, 4), 4, 'a variable may change');
  screen.dTextBackColor = 'red';
  assert.equal(set(6, '\\weaponico[3]', 16, 8, 4), 2, 'background color set before');
  const map = new Game_Map();
  assert.equal(map.isAnyEventStarting(), false);
  map._events[1]._starting = true;
  assert.equal(map.isAnyEventStarting(), true);
  delete globalThis.$gameScreen;
  console.log('[PASS] Unchanged HUD texts');
}

// crypto: native AES / GHASH / SHA-256 (stand-ins made with node:crypto) and JavaScript give the same results
{
  const nodeCrypto = await import('node:crypto');
  const target = {};
  mod.installNodeCompat(target, null, 'sdmc:/g/www', 'sdmc:/g/save');
  const shim = target.require('crypto');
  const calls = { aes: 0, ghash: 0, sha: 0 };
  const keyOf = (rk) => {
    const key = Buffer.alloc(rk.length === 44 ? 16 : rk.length === 52 ? 24 : 32);
    for (let i = 0; i < key.length / 4; i++) key.writeUInt32BE(rk[i], i * 4);
    return key;
  };
  const native = {
    aesBlocks(mode, rk, chain, src, so, dst, d0, blocks) {
      calls.aes++;
      const key = keyOf(rk);
      const n = blocks * 16;
      const data = Buffer.from(src.subarray(so, so + n));
      assert.equal(data.length, n);
      const iv = Buffer.from(chain);
      let out;
      if (mode < 2) {
        const ecb = nodeCrypto.createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
        ecb.setAutoPadding(false);
        out = Buffer.alloc(n);
        let c = BigInt('0x' + iv.toString('hex'));
        const low = mode === 1 ? 0xffffffffn : (1n << 128n) - 1n;
        for (let b = 0; b < blocks; b++) {
          const ks = ecb.update(Buffer.from(c.toString(16).padStart(32, '0'), 'hex'));
          for (let k = 0; k < 16; k++) out[b * 16 + k] = data[b * 16 + k] ^ ks[k];
          c = (c & ~low) | ((c + 1n) & low);
        }
        chain.set(Buffer.from(c.toString(16).padStart(32, '0'), 'hex'));
      } else {
        const alg = `aes-${key.length * 8}-cbc`;
        const c = mode === 2 ? nodeCrypto.createDecipheriv(alg, key, iv) : nodeCrypto.createCipheriv(alg, key, iv);
        c.setAutoPadding(false);
        out = Buffer.concat([c.update(data), c.final()]);
        if (n) chain.set((mode === 2 ? data : out).subarray(n - 16));
      }
      dst.set(out, d0);
      return true;
    },
    ghash(state, h, data) {
      calls.ghash++;
      const R = 0xe1n << 120n;
      const big = (b) => BigInt('0x' + Buffer.from(b).toString('hex'));
      let x = big(state);
      for (let off = 0; off < data.length; off += 16) {
        const blk = Buffer.alloc(16);
        blk.set(data.subarray(off, off + 16));
        x ^= big(blk);
        let z = 0n;
        let v = big(h);
        for (let i = 127n; i >= 0n; i--) {
          if ((x >> i) & 1n) z ^= v;
          v = v & 1n ? (v >> 1n) ^ R : v >> 1n;
        }
        x = z;
      }
      state.set(Buffer.from(x.toString(16).padStart(32, '0'), 'hex'));
      return true;
    },
    sha256(data, out) {
      calls.sha++;
      out.set(nodeCrypto.createHash('sha256').update(data).digest());
      return true;
    },
  };
  const run = (decode) => {
    for (let k = 0; k < 60; k++) {
      const bits = [128, 192, 256][k % 3];
      const key = nodeCrypto.randomBytes(bits / 8);
      const iv = nodeCrypto.randomBytes(16);
      if (k % 4 === 0) iv.fill(255, 3);
      const plain = nodeCrypto.randomBytes(1 + k * 13);
      for (const name of ['ctr', 'gcm', 'cbc']) {
        const alg = `aes-${bits}-${name}`;
        const v = name === 'gcm' && k % 2 ? iv.subarray(0, 12) : iv;
        const enc = nodeCrypto.createCipheriv(alg, key, v);
        const aad = nodeCrypto.randomBytes(k);
        if (name === 'gcm') enc.setAAD(aad);
        const ct = Buffer.concat([enc.update(plain), enc.final()]);
        const d = shim.createDecipheriv(alg, key, v);
        if (name === 'gcm') d.setAAD(aad).setAuthTag(enc.getAuthTag());
        const cut = k % 2 ? Math.min(ct.length, 7 + k) : 0; // several parts, in the middle of a block
        const out = target.Buffer.concat([d.update(ct.subarray(0, cut)), d.update(ct.subarray(cut)), d.final()]);
        assert.equal(out.toString('hex'), plain.toString('hex'), `${decode} ${alg} ${k}`);
        const e = shim.createCipheriv(alg, key, v);
        if (name === 'gcm') e.setAAD(aad);
        assert.equal(target.Buffer.concat([e.update(plain), e.final()]).toString('hex'), ct.toString('hex'), `${decode} encrypt ${alg} ${k}`);
        if (name === 'gcm') {
          const wrong = shim.createDecipheriv(alg, key, v);
          const tag = enc.getAuthTag();
          tag[3] ^= 1;
          wrong.setAAD(aad).setAuthTag(tag);
          wrong.update(ct);
          assert.throws(() => wrong.final());
        }
      }
      assert.equal(shim.createHash('sha256').update(plain).digest('hex'), nodeCrypto.createHash('sha256').update(plain).digest('hex'));
    }
  };
  const before = globalThis.__drNative;
  delete globalThis.__drNative;
  run('js');
  assert.equal(calls.aes, 0);
  globalThis.__drNative = native;
  run('native');
  assert.ok(calls.aes > 100 && calls.ghash > 50 && calls.sha > 20, JSON.stringify(calls));
  // A native version with wrong results is not used
  let used = 0;
  globalThis.__drNative = { ...native, sha256: (d, out) => { used++; out.fill(1); return true; } };
  run('broken native');
  assert.equal(used, 1);
  if (before === undefined) delete globalThis.__drNative;
  else globalThis.__drNative = before;
  console.log('[PASS] Native AES / SHA-256');
}

// OMORI: language files are read when they are used
{
  const src = `this._data[language] = {text: {}};
			for(let directory of dirList) {
				let filename = directory; let format = '.HERO';
				if(format === ".HERO") {
					let buff = fs.readFileSync(filePath + '/' + filename + format);
					buff = Encryption.decrypt(buff);
					this._data[language].text[filename] = yaml.safeLoad(buff.toString());
				}
			}`;
  const out = mod.createScriptPreparer()('js/plugins/GTP_OmoriFixes.OMORI', src);
  const read = [];
  const self = { _data: {} };
  new Function('language', 'dirList', 'fs', 'filePath', 'Encryption', 'yaml', out).call(self, 'en', ['a', 'b', 'c'],
    { readFileSync: (p) => { read.push(p); return p; } }, '/l', { decrypt: (b) => `${b}!` }, { safeLoad: (t) => ({ t }) });
  const text = self._data.en.text;
  assert.deepEqual(read, []);
  assert.deepEqual([text.b.t, text.b === text.b, read], ['/l/b.HERO!', true, ['/l/b.HERO']]);
  text.c = { t: 'new' };
  text.b = 5;
  assert.deepEqual([text.c.t, text.b, Object.keys(text), text.none, read.length], ['new', 5, ['a', 'b', 'c'], undefined, 1]);
  console.log('[PASS] OMORI language files on demand');
}

// Canvas MV: the menu background is a copy of the screen that stays on the GPU
{
  const before = globalThis.__drNative;
  for (const [kind, native] of [['on the GPU', { canvasUseGpu: (c) => { c.gpu = true; return true; } }], ['in memory', undefined], ['in memory', { canvasUseGpu: () => false }]]) {
    globalThis.__drNative = native;
    const draws = [];
    function Bitmap(w, h) {
      this.width = w;
      this.height = h;
      const surf = { width: w, height: h };
      this._canvas = { surface: () => surf };
      this._context = { save() {}, restore() {}, drawImage: (...a) => draws.push([surf.gpu === true, ...a]) };
    }
    Bitmap.prototype._setDirty = function () {};
    let stock = 0;
    Bitmap.snap = () => { stock++; return new Bitmap(1, 1); };
    const scene = {};
    const surf = { name: 'screen' };
    const host = new Proxy({
      isDirectGpu: () => true, getScreenContext: () => ({ canvas: surf }), getViewport: () => ({ x: 160, y: 0, w: 960, h: 720 }),
    }, { get: (t, k) => t[k] ?? (() => undefined) });
    const rt = {
      document: globalThis.document,
      Graphics: { width: 640, height: 480, frameCount: 1, isWebGL: () => false, _createRenderer() {} },
      PIXI: { VERSION: '4.8.9' }, Bitmap, SceneManager: { _scene: scene },
    };
    const lines = [];
    const log0 = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      mod.installMvCompat(rt, host, {});
      const a = Bitmap.snap(scene);
      rt.Graphics.frameCount = 2;
      assert.equal(Bitmap.snap(scene), a, 'one target for all snapshots');
    } finally {
      console.log = log0;
    }
    assert.equal(stock, 0);
    assert.equal(draws.length, 2);
    assert.deepEqual(draws[0], [kind === 'on the GPU', surf, 160, 0, 960, 720, 0, 0, 640, 480]);
    assert.equal(lines.filter((l) => l.includes(`menu background copies stay ${kind}`)).length, 1);
  }
  if (before === undefined) delete globalThis.__drNative;
  else globalThis.__drNative = before;
  console.log('[PASS] MV menu background on the GPU');
}

// Look Outside (FilterControllerMZ): the stock tile drawing was moved to _render
{
  const src = readFileSync(join(loaderDir, 'src', 'mz-compat.ts'), 'utf8');
  assert.ok(src.includes("draws('render') ? 'render' : draws('_render') ? '_render' : null"));
  assert.ok(src.includes('LayerProto[drawName] = function'));
  function Layer() {}
  const rt = { Tilemap: function () {}, PIXI: { Container: function () {} } };
  rt.Tilemap.Layer = Layer;
  rt.PIXI.Container.prototype.updateTransform = () => {};
  assert.equal(mod.installMzIncrementalTilemap(rt), false, 'needs the fast layers');
  console.log('[PASS] Tile layers drawn through _render');
}

// MZ: only new map rows and columns are painted; water tiles change in place
{
  function Container() { this.children = []; }
  Container.prototype.updateTransform = function () {};
  function Layer() { this._drRects = new Float32Array(7 * 9000); this._drCount = 0; this.touched = 0; }
  Object.assign(Layer.prototype, {
    clear() { this._drCount = 0; }, size() { return this._drCount; }, _drTouch() { this.touched++; },
    addRect(...r) { this._drRects.set(r, this._drCount++ * 7); },
  });
  function Tilemap() {
    Object.assign(this, { origin: { x: 0, y: 0 }, _margin: 20, tileWidth: 48, tileHeight: 48, width: 816, height: 624, _needsRepaint: true, animationFrame: 0, _lowerLayer: new Layer(), _upperLayer: new Layer() });
  }
  const P = Tilemap.prototype;
  P.updateTransform = function () {
    const ox = Math.ceil(this.origin.x);
    const oy = Math.ceil(this.origin.y);
    const startX = Math.floor((ox - this._margin) / this.tileWidth);
    const startY = Math.floor((oy - this._margin) / this.tileHeight);
    this._lowerLayer.x = startX * this.tileWidth - ox;
    if (this._needsRepaint || this._lastStartX !== startX || this._lastStartY !== startY) {
      this._addAllSpots(startX, startY);
    }
  };
  let full = 0;
  P._addAllSpots = function (startX, startY) {
    full++;
    this._drHasAnimTiles = false;
    this._drAnim = [];
    this._lowerLayer.clear();
    this._upperLayer.clear();
    for (let y = 0; y < 15; y++) for (let x = 0; x < 19; x++) this._addSpot(startX, startY, x, y);
  };
  const seen = [];
  P._addSpot = function (startX, startY, x, y) {
    const mx = startX + x;
    const my = startY + y;
    seen.push(`${mx},${my}`);
    assert.equal(rt.$gameMap.canvasToMapX(x * 48), mx);
    if (mx === 3 && my === 3) this._addAutotile(this._lowerLayer, 2048, x * 48, y * 48);
    else this._lowerLayer.addRect(0, mx, my, x * 48, y * 48, 48, 48);
  };
  const paintAuto = function (layer, id, dx, dy) { layer.addRect(0, 1000 + this.animationFrame, 0, dx, dy, 48, 48); };
  P._addAutotile = function (layer, id, dx, dy) { this._drHasAnimTiles = true; return mod.addAnimated(this, layer, id, dx, dy, paintAuto); };
  P._sortChildren = function () {};
  Tilemap.Layer = Layer;
  Layer.prototype.__drFastLayer = true;
  const rt = { Tilemap, PIXI: { Container }, $gameMap: { canvasToMapX: () => -99, canvasToMapY: () => -99, roundX: (x) => x, roundY: (y) => y } };
  const gm = Object.create(rt.$gameMap);
  rt.$gameMap = gm;
  mod.installMzTilemapTrampoline(rt);
  assert.equal(mod.installMzIncrementalTilemap(rt), true);
  assert.equal(mod.installMzIncrementalTilemap(rt), false);
  const tm = new Tilemap();
  tm.updateTransform();
  assert.deepEqual([full, seen.length], [1, 19 * 15]);
  seen.length = 0;
  tm.origin.x = 48;
  tm.updateTransform();
  assert.deepEqual([full, seen.length, new Set(seen).size], [1, 15, 15]);
  assert.equal(tm._lowerLayer.x, -48 - 48, 'layer stays where it was painted');
  tm.origin.x = 0;
  seen.length = 0;
  tm.updateTransform();
  assert.equal(seen.length, 0, 'painted before');
  tm.animationFrame = 1;
  tm.updateTransform();
  assert.deepEqual([full, tm._lowerLayer.touched], [1, 1]);
  assert.ok(Array.from(tm._lowerLayer._drRects).includes(1001));
  tm._needsRepaint = true;
  tm.updateTransform();
  assert.equal(full, 2);
  tm.origin.x = 48 * 200;
  tm.updateTransform();
  assert.equal(full, 3, 'far away: new start');
  assert.equal(Object.keys(gm).length, 0, 'nothing is left on $gameMap');
  console.log('[PASS] MZ incremental tilemap painting');
}

// GradientWipe on canvas
{
  let maskAlpha = null;
  const makeCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({
      globalCompositeOperation: 'source-over', clearRect() {}, drawImage() {},
      getImageData: (x, y, w, h) => {
        const d = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i++) d.set(i % w < w / 2 ? [0, 0, 0, 255] : [255, 255, 255, 255], i * 4);
        return { data: d };
      },
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (im) => { maskAlpha = [im.data[3], im.data[191 * 4 + 3]]; },
    }),
  });
  function Sprite() {}
  const rendered = [];
  Sprite.prototype._renderCanvas = function () { rendered.push(this._texture); };
  function GradientWipeFilter() {
    this._gradientSprite = { bitmap: { width: 10, height: 10, _image: {}, isReady: () => true } };
    this.softness = 100;
    this.time = 355;
  }
  function Texture(b) { this.baseTexture = b; }
  function BaseTexture(src) { this.source = src; }
  const rt = { Sprite, PIXI: { filters: { GradientWipeFilter }, Texture, BaseTexture }, document: { createElement: makeCanvas } };
  assert.equal(mod.installCanvasGradientWipe(rt), true);
  assert.equal(mod.installCanvasGradientWipe(rt), false);
  const sp = new Sprite();
  const own = { _frame: { x: 0, y: 0, width: 560, height: 315 }, baseTexture: { source: {} } };
  sp._texture = own;
  sp._renderCanvas({});
  assert.equal(rendered[0], own, 'no filter: unchanged');
  sp._GWFilter = new GradientWipeFilter();
  sp._renderCanvas({});
  assert.notEqual(rendered[1], own);
  assert.equal(sp._texture, own);
  assert.deepEqual(maskAlpha, [255, 255], 'start of a fade-out: everything visible');
  sp._GWFilter.time = 150;
  sp._renderCanvas({});
  assert.deepEqual(maskAlpha, [255, 0], 'bright parts of the gradient disappear first');
  sp._GWFilter.time = 50;
  sp._renderCanvas({});
  assert.deepEqual(maskAlpha, [128, 0]);
  sp._GWFilter.time = 0;
  sp._renderCanvas({});
  assert.equal(rendered.length, 4, 'nothing left to draw');
  console.log('[PASS] GradientWipe works with the canvas renderer');
}

// MZ battles: work for invisible things
{
  let heavy = 0;
  let visible = false;
  const G = { frameCount: 1 };
  function Sprite_BattleGridNode() { this.opacity = 0; }
  Object.assign(Sprite_BattleGridNode.prototype, {
    visibilityState: () => visible, maxOpacity() { heavy++; return 100; },
    updateOpacity() { const v = this.visibilityState(); this.opacity += v ? 16 : -16; this.opacity = Math.max(0, Math.min(this.opacity, this.maxOpacity())); /* clamp */ },
  });
  function Game_Unit() { this._inBattle = true; }
  Game_Unit.prototype.inBattle = function () { if (rt.SceneManager.isSceneParty()) return false; return VisuMZ.PartySystem.Game_Unit_inBattle.call(this); };
  function Game_Troop() {}
  const data = { party: {}, troop: { '1,2': [7] } };
  Object.assign(Game_Troop.prototype, {
    getBattleGridUnitNodePassiveStateData: (a) => data[a ? 'party' : 'troop'],
    getBattleGridNodePassiveStateIDs(a, r, f) { heavy++; /* BattleManager.isGridNodeOccupied gridNodeForceShow */ return this.getBattleGridUnitNodePassiveStateData(a)[`${r},${f}`] || []; },
  });
  function Game_Enemy(d) { this.d = d; }
  Object.assign(Game_Enemy.prototype, { enemy() { return this.d; }, isBattlerGrounded() { heavy++; return !!this.enemy().note.match(/<BATTLER SPRITE GROUNDED>/i); }, hasSvBattler() { return this.d.sv; } });
  function Scene_Party() {}
  const VisuMZ = { PartySystem: { Game_Unit_inBattle: function () { return this._inBattle; } } };
  const S = function () {};
  S.prototype.format = function () { return 'orig:' + arguments.length; };
  const rt = { Graphics: G, Sprite_BattleGridNode, Game_Unit, Game_Troop, Game_Enemy, Scene_Party, VisuMZ, String: S,
    SceneManager: { _scene: {}, isSceneParty() { return this._scene.constructor === Scene_Party; } } };
  const done = mod.installFastBattle(rt);
  assert.deepEqual(done, ['grid nodes', 'node states', 'format', 'inBattle', 'grounded']);
  assert.deepEqual(mod.installFastBattle(rt), []);
  const node = new Sprite_BattleGridNode();
  node.updateOpacity();
  assert.deepEqual([node.opacity, heavy], [0, 0]);
  visible = true;
  node.updateOpacity();
  assert.deepEqual([node.opacity, heavy], [16, 1]);
  visible = false;
  node.updateOpacity();
  assert.equal(node.opacity, 0);
  const troop = new Game_Troop();
  for (let i = 0; i < 100; i++) assert.deepEqual(troop.getBattleGridNodePassiveStateIDs(true, 1, 1), []);
  heavy = 0;
  assert.deepEqual(troop.getBattleGridNodePassiveStateIDs(true, 1, 1), []);
  assert.equal(heavy, 0);
  assert.deepEqual(troop.getBattleGridNodePassiveStateIDs(false, 1, 2), [7]);
  const unit = new Game_Unit();
  assert.equal(unit.inBattle(), true);
  rt.SceneManager._scene = new Scene_Party();
  assert.equal(unit.inBattle(), false);
  const key = new String('%1,%2');
  assert.equal(S.prototype.format.call(key, 3, 4), '3,4');
  assert.equal(S.prototype.format.call(new String('%1'), 3), 'orig:1');
  const foe = new Game_Enemy({ note: '<Battler Sprite Grounded>' });
  heavy = 0;
  assert.deepEqual([foe.isBattlerGrounded(), foe.isBattlerGrounded(), heavy], [true, true, 1]);
  console.log('[PASS] MZ battle: invisible grid nodes and repeated checks');
}

// Event loops that only poll (no Wait) end after a few rounds per frame; loops with effects run unchanged
{
  function Interp(list) { this._list = list; this._index = 0; this._indent = 0; this._branch = {}; this._freezeChecker = 0; }
  const P = Interp.prototype;
  P.currentCommand = function () { return this._list[this._index]; };
  P.nextEventCode = function () { const c = this._list[this._index + 1]; return c ? c.code : 0; };
  P.isRunning = function () { return !!this._list; };
  P.terminate = function () { this._list = null; };
  P.executeCommand = function () { // the stock text: anything else is kept
    var command = this.currentCommand();
    if (command) {
        this._params = command.parameters;
        this._indent = command.indent;
        var methodName = 'command' + command.code;
        if (typeof this[methodName] === 'function') {
            if (!this[methodName]()) {
                return false;
            }
        }
        this._index++;
    } else {
        this.terminate();
    }
    return true;
  };
  P.skipBranch = function () { while (this._list[this._index + 1].indent > this._indent) this._index++; };
  P.command111 = function () { const r = this._params[0](); this._branch[this._indent] = r; if (!r) this.skipBranch(); return true; };
  P.command112 = function () { return true; };
  P.command413 = function () { do { this._index--; } while (this.currentCommand().indent !== this._indent); return true; };
  P.command113 = function () { while (this._index < this._list.length - 1) { this._index++; if (this.currentCommand().code === 413 && this.currentCommand().indent < this._indent) break; } return true; };
  P.command122 = function () { this._params[0](); return true; };
  P.command355 = function () { return true; };
  P.checkFreeze = function () { if (this._frameCount !== rt.Graphics.frameCount) { this._frameCount = rt.Graphics.frameCount; this._freezeChecker = 0; } return this._freezeChecker++ >= 100000; };
  P.update = function () { while (this.isRunning()) { if (!this.executeCommand()) break; if (this.checkFreeze()) break; } };
  P.updateWait = () => false; P.updateChild = () => false;
  const rt = { Game_Interpreter: Interp, Graphics: { width: 816, height: 624, frameCount: 1 }, $dataSystem: {}, SceneManager: { _scene: {} } };
  mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
  let pressed = false;
  let done = 0;
  let tests = 0;
  const poll = [
    { code: 112, indent: 0, parameters: [] },
    { code: 111, indent: 1, parameters: [() => { tests++; return pressed; }] },
    { code: 113, indent: 2, parameters: [] },
    { code: 0, indent: 2, parameters: [] },
    { code: 412, indent: 1, parameters: [] },
    { code: 0, indent: 1, parameters: [] },
    { code: 413, indent: 0, parameters: [] },
    { code: 122, indent: 0, parameters: [() => { done++; }] },
    { code: 0, indent: 0, parameters: [] },
  ];
  const it = new Interp(poll);
  for (let f = 0; f < 5; f++) { rt.Graphics.frameCount++; it.update(); }
  assert.ok(tests >= 5 && tests <= 5 * 103, `polls a little every frame (${tests})`);
  assert.ok(it.isRunning() && done === 0);
  pressed = true;
  rt.Graphics.frameCount++;
  it.update();
  assert.equal(done, 1, 'reacts in the same frame as the input');
  assert.equal(it.isRunning(), false);

  // a loop that changes something finishes within one frame, as before
  let n = 0;
  const work = new Interp([
    { code: 112, indent: 0, parameters: [] },
    { code: 122, indent: 1, parameters: [() => { n++; }] },
    { code: 111, indent: 1, parameters: [() => n >= 5000] },
    { code: 113, indent: 2, parameters: [] },
    { code: 0, indent: 2, parameters: [] },
    { code: 412, indent: 1, parameters: [] },
    { code: 0, indent: 1, parameters: [] },
    { code: 413, indent: 0, parameters: [] },
    { code: 0, indent: 0, parameters: [] },
  ]);
  rt.Graphics.frameCount++;
  work.update();
  assert.deepEqual([n, work.isRunning()], [5000, false]);
  console.log('[PASS] Polling event loops yield to the next frame');
}

// Logged errors keep their message (the runtime's stacks do not contain it)
{
  const e = new TypeError('x is not a function');
  e.stack = '    at eval (unknown)';
  assert.equal(mod.errorText(e), 'TypeError: x is not a function\n    at eval (unknown)');
  e.stack = 'TypeError: x is not a function\n    at a';
  assert.equal(mod.errorText(e), e.stack);
  e.stack = undefined;
  assert.equal(mod.errorText(e), 'TypeError: x is not a function');
  assert.equal(mod.errorText('text'), 'text');
  console.log('[PASS] Logged errors include their message');
}

// Native UTF-8 decoding: used for larger texts, with the JavaScript decoder as the fallback
{
  const prev = globalThis.__drNative;
  try {
    const text = 'ab'.repeat(50) + 'あé😀';
    const bytes = new TextEncoder().encode(text);
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]);
    const seen = [];
    globalThis.__drNative = { decodeUtf8: (b, start) => { seen.push([b.length, start]); return 'native'; } };
    assert.equal(mod.decodeUtf8Safe(bytes), 'native');
    assert.equal(mod.decodeUtf8Safe(withBom, true), 'native');
    assert.deepEqual(seen, [[bytes.length, 0], [withBom.length, 3]], 'the BOM is skipped');
    assert.equal(mod.decodeUtf8Safe(new Uint8Array([0x41])), 'A', 'short texts stay in JavaScript');
    for (const fn of [() => undefined, () => { throw new Error('native'); }]) {
      globalThis.__drNative = { decodeUtf8: fn };
      assert.equal(mod.decodeUtf8Safe(bytes), text);
      assert.equal(mod.decodeUtf8Safe(withBom, true), text);
    }
    globalThis.__drNative = undefined;
    assert.equal(mod.decodeUtf8Safe(bytes), text);
    console.log('[PASS] Native UTF-8 decoding with JavaScript fallback');
  } finally {
    globalThis.__drNative = prev;
  }
}

// Native save codec: used for the stock LZString, the game's own code handles everything it declines
{
  const prev = globalThis.__drNative;
  try {
    const files = new Map();
    const sw = {
      statSync: (p) => (files.has(p) ? {} : null),
      readFileSync: (p) => (files.has(p) ? new TextEncoder().encode(files.get(p)).buffer : null),
      writeFileSync: (p, d) => files.set(p, d),
      removeSync: (p) => files.delete(p),
      readDirSync: () => [], mkdirSync() {},
    };
    let jsCalls = 0;
    const enc = (e) => `lz${[...String(e)].map((ch) => ch.codePointAt(0)).join('.')}`;
    const dec = (e) => String.fromCodePoint(...e.slice(2).split('.').map(Number));
    const codec = () => ({
      key: 1,
      compressToBase64: function (e) { jsCalls++; return this.key && enc(e); },
      decompressFromBase64: function (e) { jsCalls++; return this.key && dec(e); },
    });
    let nativeMode = 'ok';
    const run = (fn) => (v) => {
      if (nativeMode === 'throw') throw new Error('native');
      return nativeMode === 'decline' ? undefined : fn(v);
    };
    globalThis.__drNative = { lzStringCompressBase64: run(enc), lzStringDecompressBase64: run(dec) };

    // the real order: codec, then wrappers (profiler, RetryBattle), then the save manager
    const rt = { StorageManager: {}, LZString: codec() };
    assert.equal(mod.installNativeSaveCodec(rt.LZString), true);
    let profiled = 0;
    const inner = rt.LZString.compressToBase64;
    rt.LZString.compressToBase64 = function () { profiled++; return inner.apply(this, arguments); };
    mod.installSdSaves(rt, sw, 'sdmc:/game/save');
    jsCalls = 0;
    rt.StorageManager.save(1, 'abc');
    assert.equal(files.get('sdmc:/game/save/file1.rpgsave'), enc('abc'));
    assert.deepEqual([jsCalls, profiled], [0, 1], 'native codec, and later wrappers still see the call');
    // codec wrapped before installSdSaves sees it (this hid the source text and disabled the native codec)
    const late = { StorageManager: {}, LZString: codec() };
    const lateComp = late.LZString.compressToBase64;
    late.LZString.compressToBase64 = function () { return lateComp.apply(this, arguments); };
    mod.installSdSaves(late, sw, 'sdmc:/game3/save');
    jsCalls = 0;
    late.StorageManager.save(1, 'abc');
    assert.equal(jsCalls, 0);

    for (const m of ['decline', 'throw']) {
      nativeMode = m;
      jsCalls = 0;
      assert.equal(rt.LZString.compressToBase64('abc'), enc('abc'), m);
      assert.equal(rt.LZString.decompressFromBase64(enc('abc')), 'abc', m);
      assert.equal(jsCalls, 2, m);
    }
    nativeMode = 'ok';
    jsCalls = 0;
    rt.LZString.compressToBase64(null);
    assert.equal(jsCalls, 1, 'non-strings keep the game behaviour');
    // another format (other LZString version, plugin that encrypts saves) is left alone
    const other = { StorageManager: {}, LZString: { compressToBase64: (e) => `o${enc(e)}`, decompressFromBase64: (e) => dec(e.slice(1)) } };
    mod.installSdSaves(other, sw, 'sdmc:/game2/save');
    assert.equal(other.LZString.compressToBase64('abc'), `o${enc('abc')}`);
    assert.equal(mod.installNativeSaveCodec(undefined), false);
    console.log('[PASS] Native save codec with fallback to the game code');
  } finally {
    globalThis.__drNative = prev;
  }
}

// Encrypted images requested before System.json is loaded (BB_WindowSelector3) are loaded again afterwards
{
  const makeGame = () => {
    const Decrypter = { hasEncryptedImages: false, checkImgIgnore: (u) => u === 'img/system/Window.png' };
    function Bitmap(url) { this._url = url; this._loadingState = 'pending'; this.loads = []; }
    Bitmap.prototype._requestImage = function (url) {
      const enc = Decrypter.hasEncryptedImages && !Decrypter.checkImgIgnore(url);
      this.loads.push(enc ? 'encrypted' : 'plain');
      this._loadingState = enc ? 'decrypting' : 'requesting';
    };
    Bitmap.prototype._onError = function () { this._loadingState = 'error'; };
    function SceneBoot() {}
    SceneBoot.loadSystemImages = function () {};
    const rt = { Bitmap, Decrypter, Scene_Boot: SceneBoot, Graphics: { width: 816, height: 624, frameCount: 0 }, $dataSystem: {} };
    mod.installMvCompat(rt, { isDirectGpu: () => true, getWebGLContext: () => null }, {});
    return rt;
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // ThroughFailedToLoad attaches a second error listener and then pretends that the image is loaded
  const fail = (b) => { b._onError(); b._onError(); };

  // a) the request fails before System.json arrives
  let g = makeGame();
  let early = new g.Bitmap('img/system/Window2.png');
  early._requestImage(early._url);
  fail(early);
  early._loadingState = 'loaded';
  await tick();
  assert.deepEqual(early.loads, ['plain'], 'no retry before the game knows about encryption');
  g.Decrypter.hasEncryptedImages = true;
  g.Scene_Boot.loadSystemImages();
  assert.deepEqual(early.loads, ['plain', 'encrypted']);
  assert.equal(early._loadingState, 'decrypting', 'the game waits for the image again');
  fail(early); // a really missing file is not retried forever
  await tick();
  g.Scene_Boot.loadSystemImages();
  assert.deepEqual(early.loads, ['plain', 'encrypted']);

  // b) the request fails after System.json arrived
  g = makeGame();
  early = new g.Bitmap('img/system/Window3.png');
  early._requestImage(early._url);
  g.Decrypter.hasEncryptedImages = true;
  g.Scene_Boot.loadSystemImages();
  fail(early);
  await tick();
  assert.deepEqual(early.loads, ['plain', 'encrypted']);
  assert.equal(early._loadingState, 'decrypting');

  // c) unencrypted games and ignored files behave as before
  g = makeGame();
  early = new g.Bitmap('img/system/Missing.png');
  early._requestImage(early._url);
  fail(early);
  g.Scene_Boot.loadSystemImages();
  await tick();
  assert.deepEqual(early.loads, ['plain']);
  console.log('[PASS] Encrypted images requested before System.json are loaded again');
}

// Font files the game never declares are drawn with the default font (as on PC), declared ones keep theirs
{
  const prev = globalThis.__drUndeclaredFontFamilies;
  try {
    globalThis.__drUndeclaredFontFamilies = new Set(['hoso', 'koku']);
    assert.equal(mod.stripUndeclaredFontFamilies('28px hoso'), '28px sans-serif');
    assert.equal(mod.stripUndeclaredFontFamilies("italic 28px 'koku', GameFont"), 'italic 28px GameFont');
    assert.equal(mod.stripUndeclaredFontFamilies('28px GameFont'), '28px GameFont');
    mod.declareCssFontFaces('@font-face { font-family: "koku"; src: url("fonts/koku.ttf"); }');
    assert.equal(mod.stripUndeclaredFontFamilies('28px koku'), '28px koku', 'injected @font-face declares the family');
    mod.declareFontFamily('Hoso');
    assert.equal(mod.stripUndeclaredFontFamilies('28px hoso'), '28px hoso');
    globalThis.__drUndeclaredFontFamilies = undefined;
    assert.equal(mod.stripUndeclaredFontFamilies('28px hoso'), '28px hoso', 'no-op without undeclared families');
  } finally {
    globalThis.__drUndeclaredFontFamilies = prev;
  }
  console.log('[PASS] Undeclared font files fall back to the default font like on PC');
}

// Output size: 1080p unless the game is set to 720p; set before the screen is used; the interface scales with it
{
  const prevScreen = globalThis.screen;
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../src/output-size.ts', import.meta.url))],
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
  });
  const out = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  try {
    globalThis.screen = { width: 1280, height: 720 };
    assert.equal(out.applyOutputSize(), '1080p', 'the default');
    assert.deepEqual([globalThis.screen.width, globalThis.screen.height], [1920, 1080]);
    assert.equal(out.uiScale(globalThis.screen), 1.5);
    assert.equal(out.uiScale({ width: 1920, height: 1080 }), 1, 'other canvases are not scaled');
    globalThis.screen = { width: 1280, height: 720 };
    assert.equal(out.applyOutputSize('720p'), '720p', 'the game setting');
    assert.equal(globalThis.screen.width, 1280);
    assert.equal(out.uiScale(globalThis.screen), 1);
    globalThis.screen = Object.freeze({ width: 1280, height: 720 });
    assert.equal(out.applyOutputSize('1080p'), '720p', 'a screen that cannot change stays 720p');
    assert.equal(out.outputLabel, undefined, 'no Quick Menu item any more');
  } finally {
    globalThis.screen = prevScreen;
  }
  console.log('[PASS] Output size 1080p / 720p setting');
}

// A log line before the output size is set must not open the screen: nx.js draws console.log on it, in 1280x720,
// and a 1080p Canvas game then showed only its top left part (0.5.1, games played from a .sw2zip)
{
  const built = await build({
    stdin: {
      contents: "export * from './src/log.ts'; export * from './src/output-size.ts';",
      resolveDir: loaderDir, loader: 'ts',
    },
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const prevScreen = globalThis.screen;
  const prevLog = console.log;
  const opened = [];
  try {
    globalThis.screen = { width: 1280, height: 720 };
    console.log = () => opened.push(globalThis.screen.width);
    mod.log('[zip] playing from Game.sw2zip');
    assert.deepEqual(opened, [], 'nothing on the screen yet');
    assert.match(mod.recentLogs().join('\n'), /playing from Game/, 'the line is kept');
    mod.applyOutputSize();
    mod.log('later');
    assert.deepEqual(opened, [1920, 1920], 'opened in the output size');
  } finally {
    console.log = prevLog;
    globalThis.screen = prevScreen;
  }
  for (const f of ['main.ts', 'mz-main.ts']) {
    assert.match(readFileSync(join(loaderDir, 'src', f), 'utf8'), /applyOutputSize\(/, `${f} sets the output size`);
  }
  console.log('[PASS] Log lines before the output size do not open the screen');
}

// Per-game button map (launcher game settings): navigator.getGamepads() reports the remapped buttons
{
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../src/button-map.ts', import.meta.url))],
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
  });
  const bm = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  assert.equal(bm.parseButtonMap({ A: 'A' }), undefined, 'no change, no map');
  assert.equal(bm.parseButtonMap('x'), undefined);
  const map = bm.parseButtonMap({ A: 'B', B: 'A', ZL: 'None', X: 'A', Minus: 'A', Y: 'Bogus' });
  assert.deepEqual(map, { A: 'B', B: 'A', ZL: 'None', X: 'A', Minus: 'A' }, 'unknown names are ignored; Minus (the tap) can be mapped');
  const btn = (pressed) => ({ pressed, touched: pressed, value: pressed ? 1 : 0 });
  const raw = Array.from({ length: 16 }, () => btn(false));
  raw[1] = btn(true); // Switch A
  raw[6] = btn(true); // ZL
  raw[8] = btn(true); // Minus
  const fakeNav = { getGamepads: () => [{ id: 'pad', index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: raw }, null] };
  const target = { navigator: fakeNav };
  assert.equal(bm.installButtonMap(target, map), true);
  const [pad, empty] = target.navigator.getGamepads();
  assert.equal(empty, null);
  assert.equal(pad.buttons[0].pressed, true, 'A acts as B');
  assert.equal(pad.buttons[1].pressed, false, 'B (not pressed) acts as A; X (not pressed) too');
  assert.equal(pad.buttons[6].pressed, false, 'ZL does nothing');
  assert.equal(pad.buttons[8].pressed, true, 'Minus stays');
  assert.equal(pad.index, 0);
  raw[3] = btn(true); // X -> A
  assert.equal(target.navigator.getGamepads()[0].buttons[1].pressed, true, 'X acts as A');
  assert.equal(bm.installButtonMap(target, map), false, 'installed once');
  // keys: ZL presses Q (as keydown / keyup on the document), the Minus tap presses B
  const events = [];
  const doc = new EventTarget();
  doc.addEventListener('keydown', (e) => events.push(`down ${e.keyCode} ${e.key} ${e.code}`));
  doc.addEventListener('keyup', (e) => events.push(`up ${e.keyCode}`));
  const raw2 = Array.from({ length: 16 }, () => btn(false));
  const target2 = { navigator: { getGamepads: () => [{ id: 'p', index: 0, connected: true, axes: [], buttons: raw2 }] }, document: doc };
  assert.equal(bm.installButtonMap(target2, { Minus: 'B' }, undefined, { ZL: 'Q' }), true);
  raw2[6] = btn(true);
  let pad2 = target2.navigator.getGamepads()[0];
  assert.deepEqual(events, ['down 81 q KeyQ'], 'ZL presses Q');
  assert.equal(pad2.buttons[6].pressed, false, 'a button with a key is no button');
  raw2[6] = btn(false);
  target2.navigator.getGamepads();
  assert.deepEqual(events, ['down 81 q KeyQ', 'up 81']);
  assert.equal(bm.hasMinusMapping(), true);
  bm.pulseMinus();
  assert.equal(target2.navigator.getGamepads()[0].buttons[0].pressed, true, 'the Minus tap presses B');
  assert.deepEqual(bm.parseKeyMap({ A: 'Q', B: 'Nope', Minus: 'F5' }), { A: 'Q', Minus: 'F5' });
  assert.deepEqual(bm.keyInfo('F5'), { keyCode: 116, key: 'F5', code: 'F5' });
  console.log('[PASS] Per-game button map');
}

// Quick Menu Controls page: changes apply at once and are saved into sw2rpgmgl.json (other settings kept)
{
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../src/quick-menu-ui.ts', import.meta.url))],
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
  });
  const qm = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const files = new Map([['/g/mv-loader.json', JSON.stringify({ title: 'T', skipPlugins: ['X.js'] })]]);
  const prevSwitch = globalThis.Switch;
  globalThis.Switch = {
    readFileSync: (p) => (files.has(p) ? new TextEncoder().encode(files.get(p)).buffer : null),
    writeFileSync: (p, t) => files.set(p, t),
    removeSync: (p) => files.delete(p),
  };
  try {
    const page = qm.createControlsPage('/g');
    const none = { up: false, down: false, left: false, right: false, a: false, b: false, x: false, l: false, r: false };
    page.handle({ ...none, down: true }); // row 0 is the view switch
    page.handle({ ...none, right: true }); // A -> B
    let saved = JSON.parse(files.get('/g/sw2rpgmgl.json'));
    assert.deepEqual(saved, { title: 'T', skipPlugins: ['X.js'], buttons: { A: 'B' } });
    assert.equal(files.has('/g/mv-loader.json'), false, 'the old file is replaced');
    assert.match(page.panel('#fff', '#000').rows[1], /A:\s+<\s+B\s+>/);
    page.handle({ ...none, x: true }); // back to default
    saved = JSON.parse(files.get('/g/sw2rpgmgl.json'));
    assert.equal(saved.buttons, undefined);
    // keyboard view (R): A presses Enter, Escape, ... (the first key after "Default")
    page.handle({ ...none, r: true });
    assert.equal(page.panel('#fff', '#000').title, 'Controls - Keyboard');
    page.handle({ ...none, right: true });
    saved = JSON.parse(files.get('/g/sw2rpgmgl.json'));
    assert.deepEqual(saved.keys, { A: 'Enter' });
    assert.match(page.panel('#fff', '#000').rows[1], /A:\s+<\s+Enter\s+>/);
    page.handle({ ...none, l: true }); // back to the buttons view: A shows its key
    assert.match(page.panel('#fff', '#000').rows[1], /Key Enter/);
    page.handle({ ...none, x: true }); // X in the Controller view: back to plain default, the key too
    assert.equal(JSON.parse(files.get('/g/sw2rpgmgl.json')).keys, undefined);
    assert.match(page.panel('#fff', '#000').rows[1], /A:\s+<\s+Default\s+>/);
    assert.equal(page.panel('#fff', '#000').title, 'Controls - Controller');
    // the short tap of Minus (row 12) can be mapped too
    for (let i = 0; i < 11; i++) page.handle({ ...none, down: true });
    assert.match(page.panel('#fff', '#000').rows[12], /- \(tap\):\s+<\s+Default \(game\)/);
    page.handle({ ...none, right: true });
    saved = JSON.parse(files.get('/g/sw2rpgmgl.json'));
    assert.deepEqual(saved.buttons, { Minus: 'A' });
    for (let i = 0; i < 2; i++) page.handle({ ...none, down: true });
    assert.equal(page.handle({ ...none, a: true }), 'back', 'the last row goes back');
    assert.equal(page.handle({ ...none, b: true }), 'back');
    // drawing scales with the canvas: a 544x416 game canvas shown 1080 px high on a 1920x1080 screen
    const prevScreen = globalThis.screen;
    globalThis.screen = { width: 1920, height: 1080 };
    const ui = qm.gameCanvasUiScale({ x: 0, y: 0, w: 1412, h: 1080, gw: 544, gh: 416 }, 544);
    globalThis.screen = prevScreen;
    assert.ok(Math.abs(ui * (1412 / 544) - 1.5) < 1e-9, 'on screen the panel has the size of 1.5 x its 720p layout');
  } finally {
    globalThis.Switch = prevSwitch;
  }
  console.log('[PASS] Quick Menu Controls page');
}

// --- Basic / Advanced log
{
  const basic = (m) => mod.isBasicLogLine(m);
  assert.ok(basic('[diag] Game Title:   X'), 'summary');
  assert.ok(!basic('[diag]   Enabled:    A, B'), 'plugin list is advanced');
  assert.ok(!basic('[diag]               C, D'), 'plugin list continuation is advanced');
  assert.ok(!basic('[diag]               Mano_InputConfig, ThroughFailedToLoad, FontLoad'), 'plugin names are not problems');
  assert.ok(basic('[output] 1080p (1920x1080)'));
  assert.ok(basic('[saves] SD-card saves mounted at x'));
  assert.ok(basic('[overlay] clean exit requested'));
  assert.ok(!basic('[compat] drawTextEx: plain runs'), 'compat notes are advanced');
  assert.ok(!basic('[mv-hitch] 62ms: update=58.0ms'), 'hitches are advanced');
  assert.ok(!basic('[script] folded 6690 string-table calls'));
  assert.ok(!basic('Parsed 14 core scripts from index.html'), 'untagged lines are advanced');
  assert.ok(basic('[video] decode error for a.webm: x'), 'problems are always written');
  assert.ok(basic('[fonts] could not load x: not found'));
  assert.ok(basic('[node-compat] .OMORI plugins found but no Riruka24.ini'));
  assert.equal(mod.isAdvancedLog(), false, 'basic by default');
  console.log('[PASS] Basic / Advanced log');
}

// --- Sharp window text (hires-text.ts)
{
  assert.equal(mod.hiResTextScale(624, 1080), 2, '816x624 on 1080p');
  assert.equal(mod.hiResTextScale(720, 720), 1, '1280x720 on 720p stays 1x');
  assert.equal(mod.hiResTextScale(1080, 1080), 1);
  const makeCtx = () => {
    const calls = [];
    return {
      calls,
      t: [1, 0, 0, 1, 0, 0],
      setTransform(...a) { this.t = a; },
      getImageData(x, y) { calls.push(['get', x, y]); return { data: [1, 2, 3, 4] }; },
      drawImage(...a) { calls.push(['draw', ...a]); },
    };
  };
  const makeBitmap = (pixiV5) => {
    const canvas = { width: 300, height: 100 };
    const ctx = makeCtx();
    const bt = pixiV5
      ? { setRealSize(w, h, r) { this.realWidth = w; this.realHeight = h; this.resolution = r; this.width = w / r; this.height = h / r; }, update() {} }
      : { source: canvas, resolution: 1, update() { this.realWidth = canvas.width; this.realHeight = canvas.height; this.width = canvas.width / this.resolution; this.height = canvas.height / this.resolution; } };
    return { _canvas: canvas, _context: ctx, _baseTexture: bt, isReady: () => true };
  };
  for (const v5 of [false, true]) {
    const b = makeBitmap(v5);
    assert.ok(mod.makeBitmapHiRes(b, 2));
    assert.equal(b.width, 300, 'logical width stays');
    assert.equal(b.height, 100);
    assert.equal(b._canvas.width, 600, 'canvas is 2x');
    assert.deepEqual(b._context.t, [2, 0, 0, 2, 0, 0], 'drawing is scaled 2x');
    assert.equal(b._baseTexture.resolution, 2);
    assert.equal(b._baseTexture.width, 300, 'PIXI sees the logical size');
    b.getPixel(10, 5);
    assert.deepEqual(b._context.calls.at(-1), ['get', 20, 10], 'pixel reads use canvas pixels');
    b.resize(50, 40);
    assert.equal(b.width, 50);
    assert.equal(b._canvas.width, 100);
    assert.deepEqual(b._context.t, [2, 0, 0, 2, 0, 0], 'resize keeps the 2x drawing');
    assert.ok(!mod.makeBitmapHiRes(b, 2), 'only once');
  }
  const img = makeBitmap(false);
  img._image = {};
  assert.ok(!mod.makeBitmapHiRes(img, 2), 'loaded images keep their pixels');

  // createContents hook + blt from a sharp bitmap
  class Bitmap { constructor(w, h) { Object.assign(this, makeBitmap(false)); this._canvas.width = w; this._canvas.height = h; } }
  Bitmap.prototype.blt = function (src, sx, sy, sw, sh, dx, dy) { this._context.drawImage('orig', sx, sy, sw, sh, dx, dy); };
  Bitmap.prototype._setDirty = function () { this.dirty = true; };
  class Window_Base { createContents() { this.contents = new Bitmap(200, 80); } resetFontSettings() { this.fontReset = true; } }
  const rt = { Window_Base, Bitmap, Graphics: { height: 624 }, screen: { height: 1080 } };
  const logs = [];
  assert.ok(mod.installHiResText(rt, (m) => logs.push(m)));
  const w = new Window_Base();
  w.createContents();
  assert.equal(w.contents.__drHiRes, 2, 'window contents are sharp');
  assert.equal(w.contents.width, 200);
  assert.ok(w.fontReset);
  assert.match(logs[0], /sharp window text: 2x/);
  const dst = new Bitmap(100, 100);
  dst.blt(w.contents, 4, 6, 10, 12, 1, 2);
  assert.deepEqual(dst._context.calls.at(-1), ['draw', w.contents._canvas, 8, 12, 20, 24, 1, 2, 10, 12], 'blt reads the 2x canvas');
  dst.blt(new Bitmap(10, 10), 1, 1, 2, 2, 0, 0);
  assert.equal(dst._context.calls.at(-1)[1], 'orig', 'normal bitmaps use the game blt');
  const rt1 = { Window_Base: class { createContents() { this.contents = new Bitmap(200, 80); } }, Bitmap, Graphics: { height: 720 }, screen: { height: 720 } };
  mod.installHiResText(rt1);
  const w1 = new rt1.Window_Base();
  w1.createContents();
  assert.equal(w1.contents.__drHiRes, undefined, 'no change when the game is not scaled up');

  // DTextPicture: the picture bitmap is made sharp before its text is drawn
  class Sprite_Picture {
    makeDynamicBitmap() { this.bitmap = new Bitmap(120, 28); this.applyTextDecoration(); this.drawnAt = this.bitmap._canvas.width; }
    applyTextDecoration() { this.deco = true; }
  }
  const rt2 = { Window_Base: class { createContents() {} }, Bitmap, Sprite_Picture, Graphics: { height: 400 }, screen: { height: 1080 } };
  const logs2 = [];
  assert.ok(mod.installHiResText(rt2, (m) => logs2.push(m)));
  const pic = new Sprite_Picture();
  pic.makeDynamicBitmap();
  assert.equal(pic.bitmap.__drHiRes, 2, 'D_TEXT pictures are sharp');
  assert.equal(pic.drawnAt, 240, 'the text is drawn into the 2x canvas');
  assert.equal(pic.bitmap.width, 120, 'the picture keeps its size');
  assert.ok(pic.deco, 'the plugin decoration still runs');
  assert.ok(logs2.some((m) => /sharp picture text \(DTextPicture\): 2x/.test(m)));
  console.log('[PASS] Sharp window text');
}

// --- Scaling filter for WebGL games (MZ)
{
  const params = [];
  let bound = null;
  const screenNode = {
    width: 1280,
    height: 720,
    getContext(type) {
      if (type !== 'webgl2') return null;
      return {
        FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, SCISSOR_TEST: 0x0c11, TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0,
        TEXTURE_MAG_FILTER: 0x2800, TEXTURE_MIN_FILTER: 0x2801, NEAREST: 0x2600, LINEAR: 0x2601, TEXTURE_WRAP_S: 0x2802,
        drawingBufferWidth: 1280, drawingBufferHeight: 720,
        createBuffer() { return {}; }, deleteBuffer() {}, bindBuffer() {}, bufferData() {}, bufferSubData() {},
        bindFramebuffer() {}, viewport() {}, scissor() {}, enable() {}, disable() {}, clearColor() {}, clear() {},
        texImage2D() {}, texSubImage2D() {}, getError() { return 0; }, activeTexture() {}, useProgram() {},
        bindTexture(_t, tex) { bound = tex; },
        texParameteri(_t, pname, value) { params.push([bound, pname, value]); },
        deleteTexture() {},
      };
    },
  };
  const host = mod.createBrowserHost({ readFile: () => null, exists: () => false }, (p, src) => src, screenNode, {
    gameTitle: 'FilterTest', enableWebGL: true,
  });
  const gl = host.ensureWebGLContext();
  const t1 = { id: 1 };
  gl.bindTexture(gl.TEXTURE_2D, t1);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, 0x812f);
  assert.deepEqual(params.slice(-3), [[t1, 0x2800, 0x2601], [t1, 0x2801, 0x2601], [t1, 0x2802, 0x812f]], 'auto keeps the game filter');
  host.setFilterMode('nearest');
  assert.deepEqual(params.slice(-2), [[t1, 0x2801, 0x2600], [t1, 0x2800, 0x2600]], 'existing textures switch to nearest');
  assert.equal(bound, t1, 'the bound texture is restored');
  const t2 = { id: 2 };
  gl.bindTexture(gl.TEXTURE_2D, t2);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  assert.deepEqual(params.at(-1), [t2, 0x2800, 0x2600], 'new textures get nearest too');
  host.setFilterMode('auto');
  assert.ok(params.slice(-4).every((x) => x[2] === 0x2601), 'auto restores the game filters');
  gl.deleteTexture(t2);
  const n = params.length;
  host.setFilterMode('bilinear');
  assert.equal(params.length - n, 2, 'deleted textures are forgotten');
  assert.equal(mod.FILTER_LABELS.nearest, 'Crisp (Nearest)');
  assert.deepEqual(mod.MZ_FILTER_MODES, ['auto', 'nearest', 'bilinear']);
  console.log('[PASS] Scaling filter for WebGL games');
}

// --- Unicode property escapes rewritten for V8 without ICU
{
  const rw = mod.rewriteUnsupportedUnicodeProps;
  const ev = (src) => (0, eval)(rw(src));
  // standalone escapes get brackets; \P negates
  const re1 = ev(String.raw`/^\P{M}\p{M}*/u`);
  assert.equal(re1.exec('éx')[0], 'é', 'base letter + combining mark');
  const re2 = ev(String.raw`/\P{M}\p{M}*|\p{M}+/gu`);
  assert.deepEqual('àb'.match(re2), ['à', 'b']);
  // inside a class the ranges are inserted as they are
  const re3 = ev(String.raw`/[\p{L}\p{N}_]+/u`);
  assert.equal(re3.exec('--abc12_--')[0], 'abc12_');
  // in a string the backslashes stay escaped
  const re4 = ev(String.raw`new RegExp("^\p{L}+", "u")`);
  assert.equal(re4.exec('Hello1')[0], 'Hello');
  assert.ok(!rw(String.raw`/\p{M}/u`).includes('\p{'), 'no property escapes left');
  console.log('[PASS] Unicode property escapes for V8 without ICU');
}

// --- MZ: strict-mode plugins share their top-level vars; Effekseer-less graphics survive plugins
{
  const prep = mod.createMzScriptPreparer();
  const a = prep('js/plugins/DotMoveA.js', '"use strict";\nvar DrTestDotMove;\n(function (D) { D.Mover = class {}; })(DrTestDotMove || (DrTestDotMove = {}));\n');
  assert.ok(!/^\s*"use strict"/m.test(a.split('\n')[0]), 'top-level "use strict" removed');
  assert.equal(a.split('\n').length, 4, 'line numbers kept');
  (0, eval)(a);
  (0, eval)(prep('js/plugins/DotMoveB.js', '"use strict";\nvar DrTestDotMove;\n(function (D) { D.Ext = D.Mover.prototype; })(DrTestDotMove || (DrTestDotMove = {}));\n'));
  assert.ok(globalThis.DrTestDotMove.Ext, 'the second plugin sees the first one\'s global');
  delete globalThis.DrTestDotMove;
  const fnBody = prep('js/plugins/C.js', 'function f() {\n  "use strict";\n  return this;\n}\n');
  assert.ok(fnBody.includes('"use strict"'), 'directives inside functions stay');

  const app = { renderer: {} };
  const Graphics = {
    _app: app,
    _effekseer: null,
    _createEffekseerContext() {
      try {
        this._effekseer = null; // effekseer.createContext() with Effekseer off
        this._effekseer.setRestorationOfStatesFlag(false);
      } catch (e) { this._app = null; }
    },
  };
  assert.ok(mod.installSafeEffekseerContext({ Graphics }));
  Graphics._createEffekseerContext();
  assert.equal(Graphics._app, app, 'graphics kept');
  const G2 = { _app: app, _effekseer: { ok: 1 }, _createEffekseerContext() { this._app = null; } };
  mod.installSafeEffekseerContext({ Graphics: G2 });
  G2._createEffekseerContext();
  assert.equal(G2._app, null, 'a real context failure is left alone');
  console.log('[PASS] MZ strict plugins share globals; graphics without Effekseer');
}

// --- Switch keyboard for keyboard-only name screens
{
  assert.equal(mod.clampTypedName('Vespa the Great', 8), 'Vespa th');
  assert.equal(mod.clampTypedName('名前テスト', 3), '名前テ');
  const make = (gridVisible) => {
    const edit = {
      _name: 'Default', _maxLength: 6, _index: 7, refreshed: 0, y: 300,
      name() { return this._name; }, refresh() { this.refreshed++; }, restoreDefault() { this._name = 'Default'; },
    };
    class Scene_Name {
      constructor() { this._editWindow = edit; this._inputWindow = { visible: gridVisible, active: gridVisible }; this.ok = 0; }
      update() {}
      isBusy() { return false; }
      onInputOk() { this.ok++; }
    }
    return { Scene_Name, edit };
  };
  const asked = [];
  const a = make(false);
  assert.ok(mod.installNameKeyboard({ Scene_Name: a.Scene_Name }, undefined, (m, init) => { asked.push(init); return '  Vespa Tricks '; }));
  const sa = new a.Scene_Name();
  sa.update(); sa.update();
  assert.deepEqual(asked, ['Default'], 'keyboard opens once with the current name');
  assert.equal(a.edit._name, 'Vespa ', 'name cut to the box limit');
  assert.equal(sa.ok, 1, 'name confirmed');
  const b = make(true);
  let opened = 0;
  mod.installNameKeyboard({ Scene_Name: b.Scene_Name }, undefined, () => { opened++; return 'x'; });
  const sb = new b.Scene_Name();
  sb.update();
  assert.equal(opened, 0, 'normal letter grid: no keyboard');
  assert.equal(sb.ok, 0);
  const c = make(false);
  mod.installNameKeyboard({ Scene_Name: c.Scene_Name }, undefined, () => null);
  const sc = new c.Scene_Name();
  sc.update();
  assert.equal(c.edit._name, 'Default', 'cancel keeps the default');
  assert.equal(sc.ok, 1);
  // nx.js: no prompt(), the inline keyboard (navigator.virtualKeyboard) answers through events
  const kb = {
    value: '', shown: 0, listeners: {}, boundingRect: { width: 0, height: 0 },
    show() { this.shown++; this.boundingRect = { width: 1280, height: 300 }; },
    hide() {},
    addEventListener(t, f) { (this.listeners[t] ??= []).push(f); },
    removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((g) => g !== f); },
    fire(t) { for (const f of [...(this.listeners[t] || [])]) f(); },
  };
  const d = make(false);
  assert.ok(mod.installNameKeyboard({ Scene_Name: d.Scene_Name }, undefined, undefined, kb));
  const sd = new d.Scene_Name();
  sd.update(); sd.update();
  assert.deepEqual([kb.shown, kb.value, kb.maxLength], [1, 'Default', 6], 'inline keyboard opens with the name');
  assert.equal(d.edit.y, Math.round(624 * 0.08), 'name box moved above the keyboard');
  kb.value = 'Ves'; kb.fire('change');
  assert.equal(d.edit._name, 'Ves', 'typing shows in the name box');
  assert.equal(sd.ok, 0);
  kb.value = 'Vespa'; kb.boundingRect = { width: 0, height: 0 }; kb.fire('geometrychange'); kb.fire('submit');
  assert.deepEqual([d.edit._name, sd.ok], ['Vespa', 1], 'submit confirms the name');
  assert.equal(d.edit.y, 300, 'name box back in place');
  assert.equal((kb.listeners.submit || []).length, 0, 'listeners removed');
  // the full-screen Switch keyboard (native helper) comes first: synchronous, the name box stays in place
  const prevNative = globalThis.__drNative;
  const calls = [];
  globalThis.__drNative = { ...(prevNative || {}), swkbdPrompt: (init, max, guide) => { calls.push([init, max, guide]); return 'Nova'; } };
  try {
    const e = make(false);
    assert.ok(mod.installNameKeyboard({ Scene_Name: e.Scene_Name }, undefined));
    const se = new e.Scene_Name();
    se.update();
    assert.deepEqual(calls, [['Default', 6, 'Enter a name']]);
    assert.deepEqual([e.edit._name, se.ok, e.edit.y], ['Nova', 1, 300], 'typed, confirmed, box not moved');
  } finally {
    globalThis.__drNative = prevNative;
  }
  console.log('[PASS] Switch keyboard for keyboard-only name screens');
}

// --- Per-character font fallback (glyph-fallback.ts)
{
  // a minimal font: one cmap (format 4) mapping 'A'..'Z' and ' ' to glyphs
  const segs = [[0x20, 0x20], [0x41, 0x5a], [0xffff, 0xffff]];
  const segX2 = segs.length * 2;
  const sub = new DataView(new ArrayBuffer(16 + segX2 * 4));
  sub.setUint16(0, 4); sub.setUint16(2, sub.byteLength); sub.setUint16(6, segX2);
  segs.forEach(([st, en], k) => {
    sub.setUint16(14 + k * 2, en);
    sub.setUint16(16 + segX2 + k * 2, st);
    sub.setUint16(16 + segX2 * 2 + k * 2, en === 0xffff ? 1 : 1); // idDelta 1 -> glyph = code + 1
  });
  const cmapHead = 4 + 8;
  const font = new DataView(new ArrayBuffer(12 + 16 + cmapHead + sub.byteLength));
  font.setUint32(0, 0x00010000); font.setUint16(4, 1);
  font.setUint32(12, 0x636d6170); font.setUint32(20, 28); font.setUint32(24, cmapHead + sub.byteLength);
  font.setUint16(28 + 2, 1); font.setUint16(28 + 4, 3); font.setUint16(28 + 6, 1); font.setUint32(28 + 8, cmapHead);
  new Uint8Array(font.buffer, 28 + cmapHead).set(new Uint8Array(sub.buffer));
  const cov = mod.readFontCoverage(font.buffer);
  const has = (cp) => (cov.bmp[cp >> 3] & (1 << (cp & 7))) !== 0;
  assert.ok(has(0x41) && has(0x5a) && has(0x20), 'mapped characters');
  assert.ok(!has(0x61) && !has(0xffe5), 'unmapped characters');

  assert.deepEqual(mod.parseCanvasFont('italic bold 28px "TestLatin"'), { prefix: 'italic bold 28px ', primary: 'testlatin' });
  assert.equal(mod.parseCanvasFont('italic bold 28px "TestLatin", sans-serif').primary, 'sans-serif', 'not loaded yet: nx.js draws with sans-serif');

  // fake canvas: every character is 10px wide; fillText records (text, x, font)
  const drawn = [];
  class FakeCtx {
    constructor() { this.font = '20px TestLatin'; this.textAlign = 'left'; this.stack = []; this.tx = 0; this.sx = 1; }
    save() { this.stack.push([this.font, this.textAlign, this.tx, this.sx]); }
    restore() { [this.font, this.textAlign, this.tx, this.sx] = this.stack.pop(); }
    translate(x) { this.tx += x * this.sx; }
    scale(x) { this.sx *= x; }
    fillText(text, x) { drawn.push([text, this.tx + x * this.sx, this.font]); }
    strokeText(text, x) { drawn.push(['stroke:' + text, this.tx + x * this.sx, this.font]); }
    measureText(text) { return { width: Array.from(text).length * 10, actualBoundingBoxAscent: 7 }; }
  }
  class FakeFontFace { constructor(family, data) { this.family = family; this.data = data; } }
  const prevFF = globalThis.FontFace;
  const prevCtx = globalThis.CanvasRenderingContext2D;
  globalThis.FontFace = FakeFontFace;
  globalThis.CanvasRenderingContext2D = FakeCtx;
  try {
    const logs = [];
    assert.ok(mod.installGlyphFallback((m) => logs.push(m)));
    const face = new globalThis.FontFace('TestLatin', font.buffer);
    assert.ok(face instanceof FakeFontFace, 'FontFace still constructs the native face');
    const ctx = new FakeCtx();
    ctx.fillText('ABC', 5, 0);
    assert.deepEqual(drawn.pop(), ['ABC', 5, '20px TestLatin'], 'covered text is drawn as before');
    // nx.js draws a font list with its first loaded family: PC fonts before it do not count
    assert.equal(mod.parseCanvasFont('20px "Segoe UI", Verdana, TestLatin, sans-serif').primary, 'testlatin');
    assert.equal(mod.parseCanvasFont('20px "Segoe UI", Verdana').primary, 'segoe ui', 'nothing loaded: the first name');
    ctx.fillText('AB 100￥', 0, 0);
    assert.deepEqual(drawn.splice(0), [['AB ', 0, '20px TestLatin'], ['100￥', 30, '20px system-ui']],
      'missing characters are drawn with the system font, right after the rest');
    assert.equal(ctx.font, '20px TestLatin', 'font restored');
    ctx.textAlign = 'right';
    ctx.fillText('A￥', 100, 0);
    assert.deepEqual(drawn.splice(0).map((d) => d[1]), [80, 90], 'right alignment uses the whole width');
    ctx.textAlign = 'left';
    ctx.fillText('AAAA￥', 0, 0, 25);
    assert.ok(Math.abs(drawn.splice(0)[1][1] - 20) < 1e-9, 'maxWidth squeezes all runs together');
    ctx.fillText('ＡＢ', 0, 0);
    assert.deepEqual(drawn.pop(), ['AB', 0, '20px TestLatin'], 'full-width letters drawn as the ASCII ones the font has');
    assert.equal(ctx.measureText('A￥').width, 20);
    assert.equal(ctx.measureText('A￥').actualBoundingBoxAscent, 7);
    assert.match(logs[0], /drawn with the Switch system font/);
  } finally {
    globalThis.FontFace = prevFF;
    globalThis.CanvasRenderingContext2D = prevCtx;
  }
  console.log('[PASS] Per-character font fallback');
}

// --- MadeWithMv splash: gotoTitleOrTest runs once per splash while the scene changes
{
  let calls = 0;
  let changing = false;
  class Scene_Splash { gotoTitleOrTest() { calls++; changing = true; } }
  const rt = { Scene_Splash, SceneManager: { isSceneChanging: () => changing } };
  assert.ok(mod.installSplashOnce(rt));
  const sc = new Scene_Splash();
  for (let i = 0; i < 30; i++) sc.gotoTitleOrTest();
  assert.equal(calls, 1, 'once while the scene is changing');
  changing = false;
  sc.gotoTitleOrTest();
  assert.equal(calls, 2, 'runs again if the change did not happen');
  console.log('[PASS] MadeWithMv splash runs gotoTitleOrTest once');
}

// --- KMS_Minimap: walkable area in one pass
{
  const ops = [];
  const ctx = {
    save() { ops.push('save'); }, restore() { ops.push('restore'); }, beginPath() { ops.push('begin'); },
    rect(x, y, w, h) { ops.push(`rect ${x},${y},${w},${h}`); }, fill() { ops.push(`fill ${this.fillStyle}`); },
  };
  class Bitmap {
    constructor() { this._context = ctx; this.dirty = 0; this.direct = 0; }
    fillRect() { this.direct++; }
    _setDirty() { this.dirty++; }
  }
  function Sprite_Minimap() {}
  Sprite_Minimap.prototype.drawMapForeground = function (bitmap) {
    bitmap.fillRect(0, 0, 4, 4, 'red'); bitmap.fillRect(4, 0, 3, 4, 'blue'); bitmap.fillRect(8, 0, 4, 3, 'red');
  };
  const rt = { Sprite_Minimap };
  assert.ok(mod.installBatchedMinimap(rt));
  assert.equal(mod.installBatchedMinimap(rt), false);
  const bmp = new Bitmap();
  new Sprite_Minimap().drawMapForeground(bmp);
  assert.deepEqual(ops, ['save', 'begin', 'rect 0,0,4,4', 'rect 8,0,4,3', 'fill red', 'begin', 'rect 4,0,3,4', 'fill blue', 'restore']);
  assert.deepEqual([bmp.direct, bmp.dirty, Object.prototype.hasOwnProperty.call(bmp, 'fillRect')], [0, 1, false]);
  console.log('[PASS] KMS_Minimap walkable area in one pass');
}

// --- PluginCommonBase: plugin parameters without repeated conversion
{
  const make = () => {
    let vars = { 3: 42 };
    class PluginParam {
      constructor(parameter) { this._parameter = parameter; for (const k in parameter) this._createAccessor(k); }
      _createAccessor(name) {
        Object.defineProperty(this, name, { get() { return this._convert(this._param(name), name); }, configurable: true });
      }
      _convert(param, paramName) {
        if (this._isStruct(param) || this._isStructArray(param)) return param;
        else if (Array.isArray(param)) return param.map((p) => this._convert(p, paramName));
        if (!PluginManagerEx.findTextParamSuffixList().some((regExp) => paramName.match(regExp))) {
          return PluginManagerEx.convertVariables(param);
        }
        return String(param);
      }
      _isStructArray(param) { return Array.isArray(param) && (param.length === 0 || this._isStruct(param[0])); }
      _isStruct(param) { return Object.prototype.toString.call(param) === '[object Object]'; }
      _param(name) { return this._parameter[name]; }
    }
    class PluginManagerEx {
      static convertVariables(text) {
        if (text !== String(text)) return text;
        text = this.convertEscapeCharacters(text);
        if (text === 'true') return true;
        if (text === 'false') return false;
        if (Number(text) === parseFloat(text)) return parseFloat(text);
        return text;
      }
      static convertEscapeCharacters(text) {
        text = text.replace(/\\/g, '\x1b');
        return text.replace(/\x1bV\[(\d+)]/gi, (_, n) => vars[n]);
      }
      static findTextParamSuffixList() { return [/text$/gi, /name$/gi]; }
      static createParameter() { return new PluginParam({}); }
    }
    const params = new PluginParam({
      Num: 5, Flag: true, Str: '12.5', Word: 'abc', Bool: 'false', Var: '\\V[3]', HelpText: '007', Nil: null,
      List: ['1', 'x'], Struct: { a: 1 },
    });
    return { PluginManagerEx, params, setVar: (v) => { vars = { 3: v }; } };
  };
  const read = (p) => ['Num', 'Flag', 'Str', 'Word', 'Bool', 'Var', 'HelpText', 'Nil', 'List', 'Struct'].map((k) => p[k]);
  const a = make();
  const expected = read(a.params);
  const b = make();
  assert.ok(mod.installPluginParamFastPaths({ PluginManagerEx: b.PluginManagerEx }));
  assert.equal(mod.installPluginParamFastPaths({ PluginManagerEx: b.PluginManagerEx }), false);
  assert.deepEqual(read(b.params), expected, 'same values');
  assert.deepEqual(read(b.params), expected, 'same values from the cache');
  b.setVar(7);
  assert.equal(b.params.Var, 7, 'escape codes are converted on every read');
  assert.equal(b.PluginManagerEx.convertEscapeCharacters('plain'), 'plain');
  console.log('[PASS] PluginCommonBase parameters without repeated conversion');
}

// --- HTML pop-up dialogs (alert/confirm) do not freeze the game
{
  const logs = [];
  const g = {
    alert(msg) { return DialogManager.enqueue({ msg }); },
    confirm: function nativeLike(msg) { return true; },
  };
  const DialogManager = { enqueue() { throw new Error('would stop the scene'); } };
  assert.deepEqual(mod.replaceHtmlDialogs(g, (m) => logs.push(m)), ['alert']);
  const r = g.alert('Failed to load file: img/x.png');
  assert.ok(r instanceof Promise);
  assert.deepEqual(logs, ['[alert] Failed to load file: img/x.png']);
  assert.equal(g.confirm('ok?'), true, 'plain confirm stays');
  assert.deepEqual(mod.replaceHtmlDialogs(g, () => {}), [], 'only once');
  console.log('[PASS] HTML pop-up dialogs go to the log');
}

// --- DOM elements: querySelector, classList
{
  mod.createBrowserHost({ readText: () => null, exists: () => false }, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: false });
  const doc = globalThis.document;
  const root = doc.createElement('div');
  root.id = 'loading-root';
  const wrap = doc.createElement('div');
  wrap.className = 'wrap big';
  const text = doc.createElement('div');
  text.className = 'loading-text';
  wrap.appendChild(text);
  root.appendChild(wrap);
  doc.body.appendChild(root);
  assert.equal(root.querySelector('.loading-text'), text);
  assert.equal(root.querySelector('div.wrap.big'), wrap);
  assert.equal(root.querySelector('.wrap .loading-text'), text);
  assert.equal(root.querySelector('.missing'), null);
  assert.equal(doc.querySelector('.loading-text'), text);
  root.classList.add('show');
  assert.ok(root.classList.contains('show') && root.matches('#loading-root.show'));
  root.classList.remove('show');
  assert.equal(root.className, '');
  console.log('[PASS] DOM elements: querySelector and classList');
}

// --- video: src = "" + load() stops it (no reload from a <source> child)
{
  mod.createBrowserHost({ readText: () => null, exists: () => false, resolvePath: () => null }, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: false });
  const doc = globalThis.document;
  const events = [];
  const v = doc.createElement('video');
  const src = doc.createElement('source');
  src.src = 'movies/a.webm';
  v.appendChild(src);
  v.load();
  await new Promise((r) => setTimeout(r, 20));
  v.addEventListener('loadedmetadata', () => events.push('meta'));
  v.src = '';
  v.load();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, [], 'a cleared video does not load its <source> again');
  assert.equal(v.played.length, 0);
  console.log('[PASS] Cleared videos stay stopped');
}

// --- Stick mouse (MV/MZ): a stick moves the TouchInput pointer
{
  const sm = mod.stickMouse;
  const ev = [];
  const TouchInput = {
    _onTrigger: (x, y) => ev.push(['trigger', x, y]), _onRelease: (x, y) => ev.push(['release', x, y]),
    _onMove: (x, y) => ev.push(['move', x, y]), _onHover: (x, y) => ev.push(['hover', x, y]),
    _onCancel: (x, y) => ev.push(['cancel', x, y]),
  };
  const pad = (axes, pressed = []) => ({ index: 0, connected: true, axes,
    buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 })) });
  mod.configureStickMouse('mouse', undefined);
  assert.equal(sm.mode, 'right');
  sm.x = -1;
  mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
  assert.deepEqual([sm.x, sm.y], [400, 300], 'starts in the middle');
  mod.updateStickMouse(sm, pad([0, 0, 1, 0]), 800, 600, TouchInput);
  assert.ok(sm.x > 400 && ev.at(-1)[0] === 'hover', 'right stick moves the pointer (hover)');
  mod.updateStickMouse(sm, pad([0, 0, 0, 0], [5]), 800, 600, TouchInput);
  assert.equal(ev.at(-1)[0], 'trigger', 'R clicks');
  mod.updateStickMouse(sm, pad([0, 0, 0, 1], [5]), 800, 600, TouchInput);
  assert.equal(ev.at(-1)[0], 'move', 'drag while held');
  mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
  assert.equal(ev.at(-1)[0], 'release');
  mod.updateStickMouse(sm, pad([0, 0, 0, 0], [6]), 800, 600, TouchInput);
  assert.equal(ev.at(-1)[0], 'cancel', 'ZL right-clicks');
  const before = sm.precise;
  mod.updateStickMouse(sm, pad([0, 0, 0, 0], [7]), 800, 600, TouchInput);
  assert.equal(sm.precise, !before, 'ZR toggles the speed');
  const r = mod.updateStickMouse(sm, pad([0, 0, 0, 0], [11]), 800, 600, TouchInput);
  assert.ok(r.toggledHidden && sm.hidden, 'R3 hides the pointer');
  const masked = mod.maskGamepadForMouse(sm, pad([0.5, 0.5, 1, 1], [1, 5, 6, 7, 11]));
  assert.deepEqual(masked.buttons.map((b) => b.pressed).slice(0, 12), [false, true, false, false, false, false, false, false, false, false, false, false]);
  assert.deepEqual(masked.axes, [0.5, 0.5, 0, 0], 'right stick mode: the game keeps the left stick');
  mod.configureStickMouse('mouse-left', 'hidden');
  assert.deepEqual([sm.mode, sm.hidden], ['left', true]);
  assert.deepEqual(mod.maskGamepadForMouse(sm, pad([0.5, 0.5, 1, 1])).axes, [0, 0, 1, 1]);
  mod.configureStickMouse(undefined, undefined);
  assert.equal(mod.maskGamepadForMouse(sm, pad([0.5, 0, 0, 0])).axes[0], 0.5, 'off: untouched');
  // the position also reaches _onMouseMove (Drill plugins read their pointer from it); clicks stay direct
  const prevG = globalThis.Graphics;
  globalThis.Graphics = { pageToCanvasX: (p) => Math.round((p - 240) / 1.5), pageToCanvasY: (p) => Math.round(p / 1.5) };
  const got = [];
  const TI2 = {
    _onMouseMove: (e) => got.push(['move', globalThis.Graphics.pageToCanvasX(e.pageX), globalThis.Graphics.pageToCanvasY(e.pageY)]),
    _onMouseDown: () => got.push(['dom-down']),
    _onTrigger: () => got.push(['trigger']),
    _onRelease: () => got.push(['release']),
    _onHover: () => {},
  };
  try {
    mod.configureStickMouse('mouse', undefined);
    sm.x = 100; sm.y = 50;
    mod.updateStickMouse(sm, pad([0, 0, 1, 0]), 800, 600, TI2);
    assert.deepEqual(got.at(-1), ['move', Math.round(sm.x), Math.round(sm.y)], 'the game maps the event back to the pointer');
    mod.updateStickMouse(sm, pad([0, 0, 0, 0], [5]), 800, 600, TI2);
    assert.deepEqual(got.at(-1), ['trigger'], 'clicks go to TouchInput directly');
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TI2);
    assert.deepEqual(got.at(-1), ['release']);
    assert.ok(!got.some((g) => g[0] === 'dom-down'));
    TI2.drill_COI_onLeftDown = () => got.push(['drill-left-down']);
    TI2.drill_COI_onLeftUp = () => got.push(['drill-left-up']);
    mod.updateStickMouse(sm, pad([0, 0, 0, 0], [5]), 800, 600, TI2);
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TI2);
    assert.deepEqual(got.filter((g) => g[0] !== 'move').slice(-4).map((g) => g[0]), ['trigger', 'drill-left-down', 'release', 'drill-left-up'], 'Drill_CoreOfInput sees the button');
  } finally {
    globalThis.Graphics = prevG;
    mod.configureStickMouse(undefined, undefined);
  }
  console.log('[PASS] Stick mouse for MV/MZ');

  // Joy-Con mouse: the position comes from __drNative.nmouseRead, L / R click, ZL / ZR right-click
  const prevNative = globalThis.__drNative;
  const opened = [];
  let sample = [-1, -1, 0, 0, 0, 0, 0, 0];
  globalThis.__drNative = {
    nmouseOpen: (w, h) => { opened.push([w, h]); return 0; },
    nmouseRead: () => Int32Array.from(sample),
  };
  try {
    ev.length = 0;
    mod.configureStickMouse('mouse-joycon', undefined);
    assert.equal(sm.mode, 'joycon');
    assert.equal(mod.STICK_MOUSE_LABELS[sm.mode], 'Mouse (Joy-Con)');
    assert.equal(mod.nextStickMouseMode('left'), 'joycon');
    assert.equal(mod.nextStickMouseMode('joycon'), 'off');
    sm.x = -1;
    mod.updateStickMouse(sm, pad([0, 0, 1, 1]), 800, 600, TouchInput);
    assert.deepEqual(opened, [[800, 600]], 'the sensor is opened once, with the game size');
    assert.deepEqual([sm.x, sm.y], [400, 300], 'no sample yet: the pointer stays; the stick does not move it');
    sample = [123, 45, 0, 0, 2, 1, 0, 0];
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
    assert.deepEqual([sm.x, sm.y, ev.at(-1)[0]], [123, 45, 'hover'], 'the sensor moves the pointer');
    mod.updateStickMouse(sm, pad([0, 0, 0, 0], [4]), 800, 600, TouchInput);
    assert.deepEqual(ev.at(-1), ['trigger', 123, 45], 'L clicks');
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
    mod.updateStickMouse(sm, pad([0, 0, 0, 0], [7]), 800, 600, TouchInput);
    assert.equal(ev.at(-1)[0], 'cancel', 'ZR right-clicks');
    sample = [-1, -1, 0, 0, 0, 0, 0x5216, 0];
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
    assert.deepEqual([sm.x, sm.y], [123, 45], 'x -1: no device (Joy-Con gone), the pointer stays');
    sample = [900, 700, 0, 0, 2, 1, 0, 0];
    mod.updateStickMouse(sm, pad([0, 0, 0, 0]), 800, 600, TouchInput);
    assert.deepEqual([sm.x, sm.y], [799, 599], 'clamped to the game');
    const masked = mod.maskGamepadForMouse(sm, pad([0.5, 0.5, 1, 1], [0, 4, 5, 6, 7, 10, 11]));
    assert.deepEqual(masked.buttons.map((b) => b.pressed).slice(0, 12),
      [true, false, false, false, false, false, false, false, false, false, false, false], 'only A reaches the game');
    assert.deepEqual(masked.axes, [0.5, 0.5, 1, 1], 'both sticks stay with the game');
  } finally {
    globalThis.__drNative = prevNative;
    mod.configureStickMouse(undefined, undefined);
  }
  console.log('[PASS] Joy-Con mouse for MV/MZ');
}

// --- Fonts: an unusable family falls through to the next one of the CSS list, and is skipped afterwards
{
  mod.resetBadFontFamilies();
  const calls = [];
  class FakeCtx {}
  let current = '10px sans-serif';
  Object.defineProperty(FakeCtx.prototype, 'font', {
    configurable: true,
    get() { return current; },
    set(v) {
      calls.push(v);
      if (/BadFont/i.test(v.split(',')[0])) throw new Error('invalid font face');
      current = v;
    },
  });
  const ctx = new FakeCtx();
  mod.installFontLeakGuard(ctx);
  ctx.font = '20px "BadFont", GoodFont, sans-serif';
  assert.equal(current, '20px GoodFont', 'the next family of the list is used, not the system font');
  calls.length = 0;
  ctx.font = '30px BadFont, GoodFont';
  assert.deepEqual(calls, ['30px GoodFont'], 'a known bad family is dropped before the native setter');
  ctx.font = '12px BadFont';
  assert.equal(current, '12px sans-serif', 'nothing usable left: the system font');
  assert.equal(ctx.font, '12px BadFont', 'the game still reads its own font string');
  mod.resetBadFontFamilies();
  console.log('[PASS] Font lists fall through unusable families');
}

// --- Native classic scripts (runGlobalScript): <script> scoping without the hoisting rewrite
{
  const vm = await import('node:vm');
  const prevNative = globalThis.__drNative;
  const ran = [];
  globalThis.__drNative = { runGlobalScript: (src, url) => { ran.push(url); return vm.runInThisContext(src, { filename: url }); } };
  try {
    const prep = mod.createMzScriptPreparer();
    const a = prep('js/plugins/A.js', '"use strict";\nconst SW2T_Ver = 140;\nvar SW2T_Strict = 1;\nclass SW2T_Window { hi() { return SW2T_Ver; } }\n', { nativeGlobal: true });
    assert.ok(a.includes('const SW2T_Ver') && a.includes('"use strict"'), 'native: no hoisting, no use strict removal');
    mod.runGameScript(a, 'js/plugins/A.js');
    mod.runGameScript('var SW2T_Sum = SW2T_Ver + 1 + new SW2T_Window().hi();', 'js/plugins/B.js');
    assert.equal(globalThis.SW2T_Sum, 281, 'top-level const and class are shared with later scripts');
    assert.equal(globalThis.SW2T_Strict, 1, "a strict script's top-level var is a global, like a <script> tag");
    assert.equal(typeof globalThis.SW2T_Window, 'function', 'top-level classes also go on globalThis');
    assert.deepEqual(ran.filter((u) => !u.startsWith('sw2rpgmgl:')), ['js/plugins/A.js', 'js/plugins/B.js']);
    assert.throws(() => mod.runGameScript('let (', 'js/plugins/Bad.js'), SyntaxError, 'syntax errors reach the caller');
    const evalPrep = prep('js/plugins/A.js', 'const SW2T_X = 1;\n');
    assert.ok(!/\bconst SW2T_X\b/.test(evalPrep), 'without the native runner the eval rewrite stays');
  } finally {
    globalThis.__drNative = prevNative;
    // script-level vars are non-configurable globals (as in a browser): only the class copy can go
    for (const k of ['SW2T_Window']) { try { delete globalThis[k]; } catch { /* ignore */ } }
  }
  console.log('[PASS] Native classic scripts share globals like <script> tags');
}

// --- APNG frames from the native decoder, as PixiApngAndGif builds them
{
  function PixiApngAndGif() {}
  let jsCalls = 0;
  PixiApngAndGif.prototype.apngResourceToTextures = () => { jsCalls++; return { delayTimes: [1], textures: ['js'] }; };
  const drawn = [];
  const doc = { createElement: () => ({ getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => drawn.push(Array.from(img.data.slice(0, 4))),
  }) }) };
  class Texture { constructor(base, rect) { this.base = base; this.rect = rect; } }
  const PIXI = { Texture, Rectangle: class { constructor(x, y, w, h) { Object.assign(this, { x, y, w, h }); } },
    BaseTexture: { fromCanvas: (c) => ({ canvas: c }) } };
  const rgba = new Uint8Array(2 * 1 * 4 * 2);
  rgba.set([1, 2, 3, 4], 0); rgba.set([9, 8, 7, 6], 8);
  let fail = false;
  const rt = { PixiApngAndGif, PIXI, document: doc, __drNative: { apngDecode: () => (fail ? null : { width: 2, height: 1, delays: [40, 80], rgba: rgba.buffer }) } };
  assert.ok(mod.installNativeApng(rt));
  const r = new PixiApngAndGif().apngResourceToTextures({ data: new ArrayBuffer(8) });
  assert.deepEqual(r.delayTimes, [40, 80]);
  assert.equal(r.textures.length, 2);
  assert.deepEqual(drawn, [[1, 2, 3, 4], [9, 8, 7, 6]], 'each frame gets its own pixels');
  assert.equal(r.textures[1].rect.w, 2);
  fail = true;
  assert.deepEqual(new PixiApngAndGif().apngResourceToTextures({ data: new ArrayBuffer(8) }).textures, ['js'], 'falls back');
  assert.equal(jsCalls, 1);
  console.log('[PASS] Native APNG frames');
}

// --- Plugin scripts: all files read ahead, run in order
{
  const events = [];
  const enc = new TextEncoder();
  const files = { 'js/plugins/A.js': 'globalThis.__drOrder.push("A")', 'js/plugins/B.js': 'globalThis.__drOrder.push("B")', 'js/plugins/C.js': 'globalThis.__drOrder.push("C")' };
  const delays = { 'js/plugins/A.js': 30, 'js/plugins/B.js': 5, 'js/plugins/C.js': 1 };
  const assets = {
    readText: () => null, exists: () => true, resolvePath: () => null,
    read: (p) => { events.push(`read:${p.split('/').pop()}`); return new Promise((r) => setTimeout(() => r(enc.encode(files[p])), delays[p])); },
  };
  globalThis.__drOrder = [];
  const host = mod.createBrowserHost(assets, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: false });
  const jobs = ['js/plugins/A.js', 'js/plugins/B.js', 'js/plugins/C.js'].map((p) => host.loadScript(p));
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, ['read:A.js', 'read:B.js', 'read:C.js'], 'every read starts before the first script ran');
  await Promise.all(jobs);
  assert.deepEqual(globalThis.__drOrder, ['A', 'B', 'C'], 'scripts still run in order');
  delete globalThis.__drOrder;
  // UTF-16 scripts with a BOM
  const text = 'globalThis.__drU16 = "äöü✓";';
  const le = new Uint8Array(2 + text.length * 2); le[0] = 0xff; le[1] = 0xfe;
  for (let k = 0; k < text.length; k++) { le[2 + k * 2] = text.charCodeAt(k) & 255; le[3 + k * 2] = text.charCodeAt(k) >> 8; }
  files['js/plugins/U.js'] = null;
  const host2 = mod.createBrowserHost({ ...assets, read: async () => le }, (_p, s) => s, { width: 1280, height: 720, getContext: () => null }, { enableWebGL: false });
  await host2.loadScript('js/plugins/U.js');
  assert.equal(globalThis.__drU16, 'äöü✓', 'UTF-16LE script decoded');
  delete globalThis.__drU16;
  console.log('[PASS] Plugin scripts read ahead, run in order');
}

// --- Asset paths: found paths remembered, "missing" only in folders games never write to
{
  const files = new Set(['sdmc:/g/www/img/a.png', 'sdmc:/g/www/save/x.rpgsave']);
  let stats = 0;
  const sw = {
    statSync: (p) => { stats++; return files.has(p) ? {} : null; },
    readDirSync: () => [],
    readFileSync: () => null,
    readFile: async (p) => (files.has(p) ? new ArrayBuffer(1) : null),
  };
  const r = mod.createAssetReader('sdmc:/g/www', sw);
  stats = 0;
  assert.ok(r.exists('img/a.png'));
  const afterFirst = stats;
  assert.ok(r.exists('img/a.png') && r.exists('IMG/A.png'));
  assert.equal(stats, afterFirst, 'a found path is remembered');
  assert.ok(!r.exists('img/b.rpgmvp'));
  const afterMiss = stats;
  assert.ok(!r.exists('img/b.rpgmvp'));
  assert.equal(stats, afterMiss, 'missing image remembered');
  assert.equal(await r.read('img/b.rpgmvp'), null);
  assert.ok(!r.exists('save/new.rpgsave'));
  files.add('sdmc:/g/www/save/new.rpgsave');
  assert.ok(r.exists('save/new.rpgsave'), 'a save that appears later is found');
  console.log('[PASS] Asset path cache');
}

// --- MZ saves: native zlib packing (same format as pako) and backup recovery
{
  const zlib = await import('node:zlib');
  const SM = {
    jsonToZip(json) { return Promise.resolve('pako.deflate' && 'js:' + json); },
    zipToJson(zip) { return Promise.resolve('pako.inflate' && zip.slice(3)); },
  };
  // the stock functions mention pako.deflate / pako.inflate
  SM.jsonToZip = new Function('json', 'return Promise.resolve(typeof pako === "undefined" ? "js:" + json : pako.deflate(json))');
  SM.zipToJson = new Function('zip', 'return Promise.resolve(typeof pako === "undefined" ? zip.slice(3) : pako.inflate(zip))');
  assert.ok(mod.installMzNativeSaveZip({ StorageManager: SM }));
  const json = JSON.stringify({ name: 'Härø ✓', n: [1, 2, 3], big: 'x'.repeat(5000) });
  const zip = await SM.jsonToZip(json);
  const bytes = mod.binaryStringToBytes(zip);
  assert.equal(bytes[0], 0x78, 'zlib header, like pako');
  assert.equal(zlib.inflateSync(Buffer.from(bytes)).toString('utf8'), json, 'readable by any zlib (pako on PC)');
  assert.equal(await SM.zipToJson(zip), json, 'round trip');
  const fromPc = mod.bytesToBinaryString(new Uint8Array(zlib.deflateSync(Buffer.from(json, 'utf8'), { level: 1 })));
  assert.equal(await SM.zipToJson(fromPc), json, 'a PC save loads');
  assert.equal(await SM.zipToJson(''), 'null');
  // recovery: a cut-off save next to its backup
  const files = new Map([
    ['sdmc:/g/save/file1.rmmzsave', new ArrayBuffer(0)],
    ['sdmc:/g/save/file1.rmmzsave_', new TextEncoder().encode('good').buffer],
    ['sdmc:/g/save/file2.rmmzsave', new TextEncoder().encode('fine').buffer],
    ['sdmc:/g/save/file2.rmmzsave_', new TextEncoder().encode('older').buffer],
  ]);
  const fsw = {
    readDirSync: () => [...files.keys()].map((k) => k.split('/').pop()),
    readFileSync: (p) => files.get(p) ?? null,
    writeFileSync: (p, d) => files.set(p, d),
    removeSync: (p) => files.delete(p),
  };
  const restored = mod.recoverMzSaveBackups('sdmc:/g/save/', { inflate: (t) => { if (t !== 'fine' && t !== 'good') throw new Error('bad'); return t; } }, undefined, fsw);
  assert.deepEqual(restored, ['file1.rmmzsave']);
  assert.equal(new TextDecoder().decode(files.get('sdmc:/g/save/file1.rmmzsave')), 'good');
  assert.ok(!files.has('sdmc:/g/save/file1.rmmzsave_'));
  assert.equal(new TextDecoder().decode(files.get('sdmc:/g/save/file2.rmmzsave')), 'fine', 'a good save is kept');
  // MZ text caches: the older half goes, not everything
  const m = new Map([[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']]);
  mod.dropOldestHalf(m);
  assert.deepEqual([...m.keys()], [3, 4]);
  console.log('[PASS] MZ saves: native packing and backup recovery');
}

// --- native zlib helper: used when there, JavaScript when not
{
  const zlib = await import('node:zlib');
  const prev = globalThis.__drNative;
  const text = new TextEncoder().encode('Native zlib ✓ '.repeat(500));
  assert.equal(mod.nativeInflate(zlib.deflateSync(text)), null, 'no helper: null');
  const calls = [];
  globalThis.__drNative = {
    ...(prev || {}),
    zlibInflate: (b, mode) => {
      calls.push(['inflate', mode]);
      try {
        const buf = Buffer.from(b);
        const out = mode === 1 ? zlib.inflateRawSync(buf) : mode === 2 ? zlib.gunzipSync(buf) : mode === 0 ? zlib.inflateSync(buf) : zlib.unzipSync(buf);
        return new Uint8Array(out);
      } catch { return null; }
    },
    zlibDeflate: (b, level, mode) => {
      calls.push(['deflate', level, mode]);
      const buf = Buffer.from(b);
      return new Uint8Array(mode === 1 ? zlib.deflateRawSync(buf, { level }) : mode === 2 ? zlib.gzipSync(buf, { level }) : zlib.deflateSync(buf, { level }));
    },
  };
  try {
    assert.ok(mod.hasNativeZlib());
    assert.deepEqual(mod.nativeInflate(zlib.gzipSync(text)), text, 'auto mode reads gzip');
    assert.equal(mod.nativeInflate(new Uint8Array([1, 2, 3]), 'zlib'), null, 'bad data: null');
    // MZ saves pack with zlib level 1, synchronously
    const SM = {
      jsonToZip: new Function('json', 'return Promise.resolve(pako.deflate(json))'),
      zipToJson: new Function('zip', 'return Promise.resolve(pako.inflate(zip))'),
    };
    assert.ok(mod.installMzNativeSaveZip({ StorageManager: SM }));
    calls.length = 0;
    const json = JSON.stringify({ a: 'Härø', b: [1, 2, 3] });
    const zip = await SM.jsonToZip(json);
    assert.deepEqual(calls[0], ['deflate', 1, 0], 'native deflate, level 1 like MZ');
    assert.equal(await SM.zipToJson(zip), json);
    assert.equal(calls[1][0], 'inflate');
    // Plugin-wrapped StorageManager still gets native zlib via pako.deflate / pako.inflate
    const fakePako = {
      deflate: () => { throw new Error('JS pako should not run'); },
      inflate: () => { throw new Error('JS pako should not run'); },
    };
    const wrappedSM = {
      jsonToZip: (s) => Promise.resolve(fakePako.deflate(s, { to: 'string', level: 1 })),
      zipToJson: (z) => Promise.resolve(fakePako.inflate(z, { to: 'string' })),
    };
    assert.ok(mod.installMzNativeSaveZip({ StorageManager: wrappedSM, pako: fakePako }));
    calls.length = 0;
    const zip2 = await wrappedSM.jsonToZip(json);
    assert.deepEqual(calls[0], ['deflate', 1, 0], 'wrapped SM uses native pako.deflate');
    assert.equal(await wrappedSM.zipToJson(zip2), json, 'wrapped SM round-trips via native pako.inflate');
  } finally {
    globalThis.__drNative = prev;
  }
  console.log('[PASS] Native zlib helper');
}

// --- New compatibility & perf fixes (XHR headers, insertBefore scripts, NW.js version, existsSync cache, USKLOG dirty check)
{
  // 1) LocalXHR.getAllResponseHeaders() & getResponseHeader('content-type') + insertBefore(<script>)
  const prevScreen = globalThis.screen;
  globalThis.screen = { width: 1280, height: 720, addEventListener() {}, removeEventListener() {}, getContext() { return { canvas: { width: 1280, height: 720 } }; } };
  try {
    let insertedRan = false;
    globalThis.__drTestInsertBeforeFlag = () => { insertedRan = true; };
    const assets = {
      async read(p) {
        if (p.endsWith('.png')) return new Uint8Array([137, 80, 78, 71]).buffer;
        if (p.endsWith('dyn.js')) return new TextEncoder().encode('__drTestInsertBeforeFlag();').buffer;
        return null;
      },
      readSync(p) {
        if (p.endsWith('.png')) return new Uint8Array([137, 80, 78, 71]).buffer;
        return null;
      },
      async exists() { return false; },
    };
    const host = mod.createBrowserHost(assets, (_p, s) => s, globalThis.screen, { gameTitle: 'XhrInsertTest', enableWebGL: false });
    const xhr = new globalThis.XMLHttpRequest();
    xhr.open('GET', 'img/system/Window.png', false);
    xhr.send();
    assert.equal(xhr.status, 200);
    assert.equal(xhr.getResponseHeader('Content-Type'), 'image/png');
    assert.ok(xhr.getAllResponseHeaders().includes('content-type: image/png'));

    const existing = globalThis.document.createElement('div');
    globalThis.document.body.appendChild(existing);
    const sc = globalThis.document.createElement('script');
    sc.src = 'js/libs/dyn.js';
    await new Promise((resolve, reject) => {
      sc.onload = resolve;
      sc.onerror = reject;
      globalThis.document.body.insertBefore(sc, existing);
    });
    assert.equal(insertedRan, true, 'document.body.insertBefore(script, ref) must execute the script');

    // Hoisted whatwg-fetch polyfill (`function fetch(){}; function Response(){}; fetch.polyfill = true;`) must NOT clobber resourceFetch/Response
    const nativeFetchRef = globalThis.fetch;
    const nativeRespRef = globalThis.Response;
    const polySc = globalThis.document.createElement('script');
    polySc.textContent = 'function Response() {} function fetch() { return Promise.resolve(new Response()); } fetch.polyfill = true;';
    globalThis.document.body.appendChild(polySc);
    assert.equal(globalThis.fetch, nativeFetchRef, 'native resourceFetch must be restored after whatwg-fetch polyfill');
    assert.equal(globalThis.Response, nativeRespRef, 'native Response must be restored after whatwg-fetch polyfill');
    delete globalThis.__drTestInsertBeforeFlag;
  } finally {
    globalThis.screen = prevScreen;
  }

  // 2) process.versions['node-webkit'] & nw.Window.open + fs.existsSync caching & invalidation
  let statCalls = 0;
  const files = new Map();
  const fakeSw = {
    statSync(p) {
      statCalls++;
      return files.has(p) ? { mode: 0o100644, size: files.get(p).byteLength } : null;
    },
    readDirSync() { return []; },
    readFileSync(p) { return files.get(p) ?? null; },
    writeFileSync(p, buf) { files.set(p, buf); },
    mkdirSync() {},
    removeSync(p) { files.delete(p); },
  };
  const ncTarget = {};
  mod.installNodeCompat(ncTarget, fakeSw, 'sdmc:/switch/SW2RPGMGL/games/TestGame/www', 'sdmc:/switch/SW2RPGMGL/games/TestGame/save');
  assert.ok(ncTarget.process.versions['node-webkit'] >= '0.13.0', 'process.versions["node-webkit"] must satisfy SRD_GameUpgrade');
  let openedWin = null;
  const winRet = ncTarget.require('nw.gui').Window.open('index.html', {}, (w) => { openedWin = w; });
  assert.ok(winRet && winRet === openedWin, 'nw.Window.open must return fakeWindow and invoke callback');

  const fsMod = ncTarget.require('fs');
  statCalls = 0;
  assert.equal(fsMod.existsSync('img/system/EN/Window.png'), false);
  const firstMissStats = statCalls;
  assert.ok(firstMissStats >= 1);
  assert.equal(fsMod.existsSync('img/system/EN/Window.png'), false);
  assert.equal(statCalls, firstMissStats, 'repeated fs.existsSync on missing file must hit cache (0 extra statSync)');
  fsMod.writeFileSync('save/test.txt', 'hello');
  assert.equal(fsMod.existsSync('save/test.txt'), true, 'writeFileSync must invalidate existsSync cache');
  fsMod.unlinkSync('save/test.txt');
  assert.equal(fsMod.existsSync('save/test.txt'), false, 'unlinkSync must invalidate existsSync cache');

  // 3) installUskLogDirtyCheck: skips redundant refresh() when unchanged, re-runs on text / switch / key change
  let refreshCount = 0;
  let currentLogs = [{ type: 'log', text: 'Hello' }];
  let swVal = true;
  function MockUskWin() {
    this._lineNum = 5;
    this._visibleSId = 10;
    this.contents = { id: 1 };
  }
  MockUskWin.prototype.refresh = function () { refreshCount++; };
  function MockSceneBase() {
    this._USKLOGWindows = [new MockUskWin()];
  }
  MockSceneBase.prototype.start = function () {};
  const uskRt = {
    USKLOG: { getDisplayLog: () => currentLogs.map((e) => ({ ...e })) },
    Scene_Base: MockSceneBase,
    $gameSwitches: { value: () => swVal },
    Input: { _currentState: {} },
  };
  assert.equal(mod.installUskLogDirtyCheck(uskRt), true);
  const sc = new MockSceneBase();
  sc.start();
  const win = sc._USKLOGWindows[0];
  win.refresh();
  win.refresh();
  win.refresh();
  assert.equal(refreshCount, 1, 'static log must only refresh once');
  // Typewriter reveals 1 char/frame within 100ms: intermediate chars throttled, final char flushed as soon as typing stops
  currentLogs = [{ type: 'log', text: 'Hello!' }];
  win.refresh(); // throttled (<100ms since last draw, still typing)
  assert.equal(refreshCount, 1, 'intermediate typewriter char within 100ms should be throttled');
  win.refresh(); // same text as previous frame -> typing stopped -> flush immediately!
  assert.equal(refreshCount, 2, 'completed typewriter text must flush on the very next frame');
  uskRt.Input._currentState.shift = true;
  win.refresh();
  assert.equal(refreshCount, 3, 'pressed hide key must trigger refresh');
  uskRt.Input._currentState.shift = false;
  win.refresh();
  assert.equal(refreshCount, 4, 'released hide key must trigger refresh');
  swVal = false;
  win.refresh();
  win.refresh();
  assert.equal(refreshCount, 5, 'hiding via switch refreshes once then skips');

  // 4) FPSLimit.js skipped, Graphics.printLoadingError wired, EISLive2D boot-await, Aetherflow safe preload
  assert.ok(mod.DEFAULT_SKIPPED_PLUGINS.has('FPSLimit.js'), 'FPSLimit.js must be skipped on 60Hz VSync Switch 2');
  let loadErrDetail = '';
  let resolveL2d = null;
  const l2dCache = new Map();
  let globalLoadedImgs = null;
  function MockAudioCache() {
    this._items = {
      ok: { buffer: { isReady: () => true, isError: () => false } },
      bad: { buffer: { isReady: () => false, isError: () => true } },
    };
  }
  MockAudioCache.prototype.isReady = function () { return false; };
  const mvFixRt = {
    Graphics: { width: 816, height: 624 },
    SceneManager: {},
    Scene_Boot: Object.assign(function () {}, {
      prototype: { isReady: () => true },
      loadGlobalContainer() { globalLoadedImgs = mvFixRt.Aetherflow.Preload.GlobalContainer.Images.slice(); },
    }),
    Live2DCache: l2dCache,
    Live2DUtils: {
      loadModelSettings() { return new Promise((r) => { resolveL2d = r; }); },
      cacheModel(k, p) { this.loadModelSettings(p).then((d) => l2dCache.set(k, d)); },
    },
    AudioCache: MockAudioCache,
    Aetherflow: { Preload: { GlobalContainer: { Images: ['layers/ok', 'menu/missing/$x'] } } },
    require: () => ({ existsSync: (p) => p === 'img/layers/ok.png' }),
  };
  mod.installMvCompat(mvFixRt, { isDirectGpu: () => false, getWebGLContext: () => null }, {
    onFatalError: (_t, d) => { loadErrDetail = d; },
  });
  mvFixRt.Graphics.printLoadingError('img/missing.png');
  assert.ok(loadErrDetail.includes('img/missing.png'), 'Graphics.printLoadingError must forward to onFatalError');

  // EISLive2D: Scene_Boot.isReady stays false while cacheModel is in flight, then true after resolve
  const sbInst = new mvFixRt.Scene_Boot();
  mvFixRt.Live2DUtils.cacheModel('m1', 'a/b');
  assert.equal(sbInst.isReady(), false, 'Scene_Boot.isReady must wait for pending Live2DUtils.loadModelSettings');
  resolveL2d({ ok: 1 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(l2dCache.has('m1'), true);
  assert.equal(sbInst.isReady(), true, 'Scene_Boot.isReady must become true once Live2DCache is populated');

  // Aetherflow_PreloadEverything: errored audio doesn't hang isReady; missing global preload image is filtered out
  assert.equal(new MockAudioCache().isReady(), true, 'AudioCache.isReady must not hang on errored preload');
  mvFixRt.Scene_Boot.loadGlobalContainer();
  assert.deepEqual(globalLoadedImgs, ['layers/ok'], 'missing global preload images must be skipped');

  // 5) extractMzMainExtraPlugins parses $plugins.push(...) from custom MZ js/main.js
  const extraFromMain = mod.extractMzMainExtraPlugins(`
    onScriptLoad() {
      $plugins.push({ name: "DazedTL_Fixes", status: true, description: "Fixes", parameters: {"a":"1"} });
      $plugins.push({ name: "DisabledOne", status: false, description: "", parameters: {} });
      PluginManager.setup($plugins);
    }
  `);
  assert.equal(extraFromMain.length, 1);
  assert.equal(extraFromMain[0].name, 'DazedTL_Fixes');
  assert.deepEqual(extraFromMain[0].parameters, { a: '1' });

  // 6) LAppTextureManager memory-safe texture upload: serializes loads, releases img, reuses cache
  let createdTexCount = 0;
  const mockL2dGl = {
    TEXTURE_2D: 0x0de1, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    LINEAR: 0x2601, LINEAR_MIPMAP_LINEAR: 0x2703, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    createTexture: () => ({ id: ++createdTexCount }),
    bindTexture() {}, texParameteri() {}, pixelStorei() {}, texImage2D() {}, generateMipmap() {},
  };
  const prevImg = globalThis.Image;
  const spawnedImgs = [];
  globalThis.Image = class MockL2dImg {
    constructor() { this.naturalWidth = 512; this.naturalHeight = 512; this.width = 512; this.height = 512; spawnedImgs.push(this); }
    set src(v) { this._src = v; if (v) setTimeout(() => this.onload?.(), 0); }
    get src() { return this._src || ''; }
  };
  try {
    function MockLAppTexMgr() {
      const arr = [];
      this._textures = {
        pushBack: (x) => arr.push(x),
        begin: () => ({ i: 0, notEqual: function () { return this.i < arr.length; }, preIncrement: function () { this.i++; }, ptr: function () { return arr[this.i]; } }),
        end: () => ({}),
      };
    }
    const origTexCalls = [];
    MockLAppTexMgr.prototype.createTextureFromPngFile = function (f) { origTexCalls.push(f); };
    const l2dTexRt = {
      Graphics: { width: 1280, height: 720, _renderer: { gl: mockL2dGl } },
      SceneManager: {},
      LAppTextureManager: MockLAppTexMgr,
      $gameLive2d: { gl: mockL2dGl },
    };
    mod.installMvCompat(l2dTexRt, { isDirectGpu: () => false, getWebGLContext: () => mockL2dGl }, {});
    const mgr = new MockLAppTexMgr();
    const got = [];
    await new Promise((resolve) => {
      mgr.createTextureFromPngFile('a.png', true, (info) => { got.push(info); });
      mgr.createTextureFromPngFile('b.png', true, (info) => { got.push(info); resolve(); });
    });
    assert.equal(got.length, 2);
    assert.equal(createdTexCount, 2);
    assert.equal(got[0].img, null, 'CPU image reference must be released after GL upload');
    assert.equal(got[1].img, null);
    // Cache hit reuses existing texture without spawning a new Image or GL texture
    const beforeImgs = spawnedImgs.length;
    const hitInfo = await new Promise((resolve) => mgr.createTextureFromPngFile('a.png', true, resolve));
    assert.equal(hitInfo, got[0]);
    assert.equal(spawnedImgs.length, beforeImgs, 'cache hit must not decode PNG again');
    // Encrypted textures (.rpgmvp, decrypted by the game's own plugin, e.g. enc_lv2d.js) stay with the game's loader:
    // decoding them as an Image gave "Unsupported image format" and no Live2D models
    assert.equal(origTexCalls.length, 0, 'plain .png textures are handled by the hook');
    mgr.createTextureFromPngFile('live2dModel/M/M.1024/texture_00.rpgmvp', true, () => {});
    assert.deepEqual(origTexCalls, ['live2dModel/M/M.1024/texture_00.rpgmvp'], '.rpgmvp must go to the game\'s own loader');
    assert.equal(spawnedImgs.length, beforeImgs, '.rpgmvp must not be decoded as an image by the hook');

    // 7) Live2D render hook: after its WebGL state reset (which unbinds the VAO), PIXI's cached VAO / shader
    //    must be forgotten, or the next draw (message text) skips binding its VAO and draws nothing
    let l2dResets = 0;
    function MockL2dSprite() {}
    MockL2dSprite.prototype._renderWebGL = function () {};
    mod.installMvCompat(
      { Graphics: { width: 1280, height: 720 }, SceneManager: {}, PIXI: { Live2DSprite_new: MockL2dSprite }, $gameLive2d: { visible: [true] } },
      { isDirectGpu: () => false, getWebGLContext: () => mockL2dGl }, {},
    );
    const l2dRenderer = { state: { resetToDefault() { l2dResets++; } }, _activeVao: { id: 'textVao' }, _activeShader: { id: 'textShader' } };
    new MockL2dSprite()._renderWebGL(l2dRenderer);
    assert.equal(l2dResets, 1, 'Live2D draw still resets the WebGL state');
    assert.equal(l2dRenderer._activeVao, null, 'cached VAO must be cleared after the reset');
    assert.equal(l2dRenderer._activeShader, null, 'cached shader must be cleared after the Live2D draw');
  } finally {
    globalThis.Image = prevImg;
  }

  console.log('[PASS] XHR headers, insertBefore scripts, NW.js version, existsSync cache, USKLOG throttle, FPSLimit skip, EISLive2D boot-await, Aetherflow safe preload & MZ main.js extra plugins');
}

// --- Prepared-script cache (script-cache.ts): prepared plugin text reused on later starts
{
  const { createHash } = await import('node:crypto');
  const prevNative = globalThis.__drNative;
  globalThis.__drNative = {
    ...(prevNative || {}),
    sha256: (bytes, out) => { out.set(createHash('sha256').update(bytes).digest()); return true; },
  };
  try {
    const files = new Map();
    const enc = (s) => new TextEncoder().encode(s);
    const memFs = {
      readFileSync: (p) => (files.has(p) ? files.get(p).slice().buffer : null),
      writeFileSync: (p, d) => { files.set(p, typeof d === 'string' ? enc(d) : new Uint8Array(d)); },
      statSync: (p) => (files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)) ? { mode: 0 } : null),
      mkdirSync: () => {},
    };
    files.set('romfs:/main.js', enc('bundle v1'));
    const make = (skip) => mod.createScriptCache(memFs, 'sdmc:/g/Game', 'mv', 'romfs:/main.js', '0.3.13', skip);
    const src = enc('var a = _0x12("0x1");');
    const path = 'js/plugins/Big.js';

    const first = make([]);
    assert.ok(first, 'cache available with a native SHA-256');
    assert.equal(first.dir, 'sdmc:/g/Game/sw2rpgmgl-cache', 'cache lives in the game folder, next to sw2rpgmgl.json');
    assert.equal(first.lookup(path, src, true), null, 'nothing cached on the first start');
    first.store(path, src, 'var a = "folded";', 120, true);
    first.store('js/plugins/Small.js', enc('x'), 'x2', 3, true);
    first.store('js/plugins/Bad.js', enc('y'), 'bad \uD800 text', 90, true);
    first.flush();
    assert.equal(first.stored, 1, 'only the slow script is stored (fast ones and lone surrogates are not)');

    const second = make([]);
    assert.equal(second.lookup(path, src, true), 'var a = "folded";', 'the next start reuses the prepared text');
    assert.equal(second.hits, 1);
    assert.equal(second.savedMs, 120);
    assert.equal(second.lookup(path, enc('var a = _0x12("0x2");'), true), null, 'a changed script file is prepared again');
    assert.equal(second.lookup(path, src, false), null, 'another native-script mode is prepared again');
    assert.equal(second.lookup('js/plugins/Small.js', enc('x'), true), null);

    assert.equal(make(['SomePlugin']).lookup(path, src, true), null, 'other skipPlugins settings are prepared again');
    files.set('romfs:/main.js', enc('bundle v2'));
    assert.equal(make([]).lookup(path, src, true), null, 'a rebuilt loader prepares again');
  } finally {
    globalThis.__drNative = prevNative;
  }
  console.log('[PASS] Prepared-script cache');
}

// --- Phase 1 hardening & bug-fix regression tests
{
  const { deflateSync } = await import('node:zlib');

  // 1) mz-main.ts must pass 'romfs:/main.js' to createScriptCache (matches build.mjs RomFS layout)
  const mzMainSrc = readFileSync(join(loaderDir, 'src', 'mz-main.ts'), 'utf8');
  const buildMjsSrc = readFileSync(join(loaderDir, 'tools', 'build.mjs'), 'utf8');
  assert.ok(buildMjsSrc.includes("romfs['main.js']"), 'build.mjs packs entry bundle as romfs:/main.js');
  assert.ok(
    mzMainSrc.includes("'romfs:/main.js'") && !mzMainSrc.includes("'romfs:/mz-main.js'"),
    'mz-main.ts must hash romfs:/main.js so MZ script caching is active inside mz-engine-switch2.nro',
  );

  // 2) MV createScriptPreparer skips exposeTopLevelLexicals when nativeGlobal: true
  const mvFilter = mod.createScriptPreparer();
  const samplePlugin = "'use strict';\nconst TopConst = 42;\nlet TopLet = 7;\nclass TopClass {}\n";
  const nativePrepared = mvFilter('js/plugins/Test.js', samplePlugin, { nativeGlobal: true });
  assert.ok(
    nativePrepared.includes('const TopConst = 42;') &&
    nativePrepared.includes('let TopLet = 7;') &&
    nativePrepared.includes('class TopClass {}'),
    'nativeGlobal: true must skip lexical var/class rewriting in MV createScriptFilter',
  );
  const evalPrepared = mvFilter('js/plugins/Test.js', samplePlugin, { nativeGlobal: false });
  assert.ok(
    evalPrepared.includes('var TopConst = 42;') &&
    evalPrepared.includes('var TopClass = class TopClass {}'),
    'nativeGlobal: false must still rewrite top-level const/let/class for indirect eval fallback',
  );

  // 3) MV spatial index & Game_Event throttle must NOT attach _dr* properties onto $gameMap or Game_Event
  {
    function Game_CharacterBase() {}
    Game_CharacterBase.prototype.pos = function (x, y) { return this._x === x && this._y === y; };
    Game_CharacterBase.prototype.posNt = function (x, y) { return this.pos(x, y) && !this.isThrough(); };
    Game_CharacterBase.prototype.isThrough = function () { return false; };
    Game_CharacterBase.prototype.locate = function (x, y) { this._x = x; this._y = y; this._realX = x; this._realY = y; };
    Game_CharacterBase.prototype.isMoving = function () { return false; };
    Game_CharacterBase.prototype.isJumping = function () { return false; };

    function Game_Event(id, x, y) {
      this._eventId = id;
      this._x = x;
      this._y = y;
      this._realX = x;
      this._realY = y;
      this._pageIndex = 0;
      this._direction = 2;
      this._pattern = 1;
      this._moveType = 0;
      this._trigger = 0;
    }
    Game_Event.prototype = Object.create(Game_CharacterBase.prototype);
    Game_Event.prototype.constructor = Game_Event;
    Game_Event.prototype.setupPage = function () { this._pageIndex = 1; };
    Game_Event.prototype.update = function () {};
    Game_Event.prototype.isStarting = function () { return false; };

    function Game_Map() {
      this._mapId = 5;
      this._displayX = 0;
      this._displayY = 0;
      this._events = [null];
      for (let i = 1; i <= 20; i++) this._events.push(new Game_Event(i, i, i * 2));
    }
    Game_Map.prototype.events = function () { return this._events.filter(function (event) { return !!event; }); };
    Game_Map.prototype.eventsXy = function (x, y) {
      return this.events().filter(function (event) { return event.pos(x, y); });
    };
    Game_Map.prototype.eventsXyNt = function (x, y) {
      return this.events().filter(function (event) { return event.posNt(x, y); });
    };
    Game_Map.prototype.spawnEvent = function () {};
    Game_Map.prototype.isLoopHorizontal = function () { return false; };
    Game_Map.prototype.isLoopVertical = function () { return false; };

    function Spriteset_Map() {}
    Spriteset_Map.prototype.updatePrefabEvent = function () {};

    const rt = {
      Graphics: { width: 816, height: 624, frameCount: 10 },
      SceneManager: {},
      Game_CharacterBase,
      Game_Event,
      Game_Map,
      Spriteset_Map,
    };
    mod.installMvCompat(rt, { isDirectGpu: () => false, getWebGLContext: () => null }, {});
    const gm = new Game_Map();
    rt.$gameMap = gm;
    assert.equal(gm.eventsXy(4, 8).length, 1);
    assert.equal(gm.eventsXyNt(4, 8).length, 1);
    gm._events[4].locate(9, 9);
    gm._events[4].setupPage();
    for (let t = 0; t < 6; t++) gm._events[4].update();
    gm.spawnEvent();
    new Spriteset_Map().updatePrefabEvent();

    const gmDrKeys = Object.keys(gm).filter((k) => k.startsWith('_dr'));
    const evDrKeys = Object.keys(gm._events[4]).filter((k) => k.startsWith('_dr'));
    assert.deepEqual(gmDrKeys, [], '$gameMap must have zero own _dr* properties serialized into saves');
    assert.deepEqual(evDrKeys, [], 'Game_Event must have zero own _dr* properties serialized into saves');
  }

  // 4) MZ SceneManager.changeScene auto-GC reads Switch.memoryUsage().usedHeapSize
  {
    const prevSw = globalThis.Switch;
    let heapMiB = 80;
    let gcCalls = 0;
    globalThis.Switch = {
      ...(prevSw || {}),
      memoryUsage: () => ({ usedHeapSize: heapMiB * 1024 * 1024, externalMemory: 16 * 1024 * 1024 }),
    };
    const origNow = performance.now;
    let fakeNow = 100000;
    performance.now = () => fakeNow;
    try {
      function Scene_MenuBase() {}
      function Scene_Map() { this._fadeSign = -1; this._fadeDuration = 0; this._fadeOpacity = 255; }
      const s1 = new Scene_Map();
      const s2 = new Scene_Map();
      const s3 = new Scene_Map();
      let nextScene = s2;
      const mzRt = {
        Graphics: { width: 816, height: 624 },
        Scene_MenuBase,
        SceneManager: {
          _scene: s1,
          changeScene() { this._scene = nextScene; },
        },
        gc() { gcCalls++; },
      };
      mod.installMzCompat(
        mzRt,
        { isDirectGpu: () => false, getWebGLContext: () => null, getDisplayMode: () => 'fit', setDisplayMode() {}, getFilterMode: () => 'auto', setFilterMode() {} },
        { poll() {}, isQuickMenuOpen: () => false, closeQuickMenu() {} },
        { id: 'mz', title: 'MZ', gameDir: 'sdmc:/g', wwwRoot: 'sdmc:/g', saveDir: 'sdmc:/g/save', config: {} },
      );
      mzRt.SceneManager.changeScene(); // establishes baseline heapAfterGcMiB = 80
      assert.equal(gcCalls, 0);
      heapMiB = 160; // +80 MiB >= 64 MiB threshold
      fakeNow += 35000;
      nextScene = s3;
      mzRt.SceneManager.changeScene();
      assert.equal(gcCalls, 1, 'MZ auto-GC must trigger when Switch.memoryUsage().usedHeapSize grows >= 64 MiB');
    } finally {
      performance.now = origNow;
      globalThis.Switch = prevSw;
    }
  }

  // 5) node-compat.ts: _jp_map.txt, www/ relative-path fallback, non-hijacked screenshot assets, writeFileSync encodings & renameSync
  {
    const sw = createMockSwitch({
      'sdmc:/games/TestMV/www/_jp_map.txt': 'img/pictures/日本語.png\timg/pictures/_jp_0001.png\nimg/人物/顔.png\timg/_jp_dir/_jp_0002.png\n',
      'sdmc:/games/TestMV/www/img/_jp_dir/_jp_0002.png': 'FACE',
      'sdmc:/games/TestMV/www/img/pictures/_jp_0001.png': 'PNG_JP',
      'sdmc:/games/TestMV/www/img/pictures/screenshot_frame.png': 'ASSET_FRAME',
      'sdmc:/games/TestMV/www/data/System.json': '{"gameTitle":"T"}',
    });
    let renameCalls = 0;
    sw.renameSync = (a, b) => {
      renameCalls++;
      const cleanA = a.replace(/\/+$/, '');
      const cleanB = b.replace(/\/+$/, '');
      sw._files.set(cleanB, sw._files.get(cleanA));
      sw._files.delete(cleanA);
    };
    const env = {};
    mod.installNodeCompat(env, sw, 'sdmc:/games/TestMV/www', 'sdmc:/games/TestMV/www/save', undefined, 'sdmc:/games/TestMV');
    const fsShim = env.require('fs');

    assert.equal(fsShim.existsSync('img/pictures/日本語.png'), true, 'fs.existsSync resolves _jp_map.txt under www/');
    assert.equal(fsShim.readFileSync('img/pictures/日本語.png', 'utf8'), 'PNG_JP', 'fs.readFileSync resolves _jp_map.txt');
    assert.deepEqual(
      fsShim.readdirSync('img/pictures').sort(),
      ['screenshot_frame.png', '日本語.png'].sort(),
      'fs.readdirSync exposes original Japanese names from _jp_map.txt',
    );
    assert.equal(fsShim.readFileSync('img/人物/顔.png', 'utf8'), 'FACE');
    assert.deepEqual(fsShim.readdirSync('img/人物'), ['顔.png'], 'a renamed folder is listed under its original name');
    assert.equal(fsShim.readFileSync('data/System.json', 'utf8'), '{"gameTitle":"T"}', 'relative data/ resolves inside www/');
    assert.equal(
      fsShim.readFileSync('img/pictures/screenshot_frame.png', 'utf8'),
      'ASSET_FRAME',
      'asset path containing "screenshot" must not be hijacked to screenshots/ on read',
    );

    fsShim.writeFileSync('save/bin.dat', Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('base64'), 'base64');
    assert.deepEqual([...fsShim.readFileSync('save/bin.dat')], [0xde, 0xad, 0xbe, 0xef], 'writeFileSync respects base64 encoding');

    fsShim.renameSync('save/bin.dat', 'save/bin2.dat');
    assert.ok(renameCalls >= 1, 'fs.renameSync uses native sw.renameSync when available');
    assert.equal(fsShim.existsSync('save/bin.dat'), false);
    assert.deepEqual([...fsShim.readFileSync('save/bin2.dat')], [0xde, 0xad, 0xbe, 0xef]);
    assert.throws(() => fsShim.renameSync('save/no_such_file.dat', 'save/out.dat'), /ENOENT/, 'renameSync throws ENOENT on missing source');
  }

  // 6) saves.ts journal recovery restores backup when main .rpgsave was half-written / truncated
  {
    const makeSimpleLz = () => ({
      compressToBase64: (s) => `LZ:${Buffer.from(s, 'utf8').toString('base64')}`,
      decompressFromBase64: (b) => {
        if (typeof b !== 'string' || !b.startsWith('LZ:')) return null;
        const body = b.slice(3);
        if (body.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(body)) return null;
        return Buffer.from(body, 'base64').toString('utf8');
      },
    });
    const LZString = makeSimpleLz();
    const goodPacked = LZString.compressToBase64('{"gold":999,"party":[1,2]}');
    const truncatedMain = goodPacked.slice(0, 9); // non-empty, cut off mid-write!
    const sw = createMockSwitch({
      'sdmc:/g/save/file1.rpgsave': truncatedMain,
      'sdmc:/g/save/file1.rpgsave.journal': goodPacked,
    });
    const rt = { StorageManager: {}, LZString };
    mod.installSdSaves(rt, sw, 'sdmc:/g/save');
    assert.equal(
      rt.StorageManager.load(1),
      '{"gold":999,"party":[1,2]}',
      'truncated non-empty .rpgsave must be restored from valid .journal backup',
    );
    assert.equal(sw.statSync('sdmc:/g/save/file1.rpgsave.journal'), null, 'journal cleaned up after recovery');
  }

  // 7) recoverMzSaveBackups keeps valid raw-binary zlib saves untouched
  {
    const rawZlib = deflateSync(Buffer.from('{"actors":1}', 'utf8'));
    const oldZlib = deflateSync(Buffer.from('{"actors":0}', 'utf8'));
    const sw = createMockSwitch({
      'sdmc:/mz/save/file1.rmmzsave': rawZlib.buffer.slice(rawZlib.byteOffset, rawZlib.byteOffset + rawZlib.byteLength),
      'sdmc:/mz/save/file1.rmmzsave_': oldZlib.buffer.slice(oldZlib.byteOffset, oldZlib.byteOffset + oldZlib.byteLength),
    });
    const mockPako = {
      inflate(input, opts) {
        const buf = typeof input === 'string'
          ? Buffer.from(Array.from(input, (ch) => ch.charCodeAt(0) & 0xff))
          : Buffer.from(input);
        const out = inflateSync(buf);
        return opts?.to === 'string' ? out.toString('utf8') : new Uint8Array(out);
      },
    };
    const restored = mod.recoverMzSaveBackups('sdmc:/mz/save', mockPako, undefined, sw);
    assert.deepEqual(restored, [], 'valid raw-binary zlib .rmmzsave must not be overwritten by backup');
  }

  console.log('[PASS] Phase 1 hardening & bug-fix regressions');
}

// ============================================================================
// Phase 2 native fast-path wiring regressions
// ============================================================================
{
  const prevNative = globalThis.__drNative;
  let singleDeflateCalls = 0;
  let singleInflateCalls = 0;
  let wipeMaskCalls = 0;
  globalThis.__drNative = {
    ...(prevNative || {}),
    zlibDeflateUtf8ToLatin1(str, level) {
      singleDeflateCalls++;
      const buf = deflateSync(Buffer.from(str, 'utf8'), { level: level ?? 1 });
      return Array.from(buf, (b) => String.fromCharCode(b)).join('');
    },
    zlibInflateLatin1ToUtf8(str) {
      singleInflateCalls++;
      const buf = Buffer.from(Array.from(str, (ch) => ch.charCodeAt(0) & 0xff));
      return inflateSync(buf).toString('utf8');
    },
    zlibDeflate(bytes, level) {
      return new Uint8Array(deflateSync(Buffer.from(bytes), { level: level ?? 1 }));
    },
    zlibInflate(bytes) {
      return new Uint8Array(inflateSync(Buffer.from(bytes)));
    },
    applyGradientWipeMask(level, outRgba, time, soft, reverse) {
      wipeMaskCalls++;
      for (let i = 0; i < level.length; i++) {
        let a = time - (reverse ? 255 - level[i] : level[i]);
        if (soft > 1) a /= soft;
        outRgba[i * 4 + 3] = a >= 1 ? 255 : a > 0 ? Math.round(a * 255) : 0;
      }
      return true;
    },
  };
  try {
    const mzRt = {
      StorageManager: {
        jsonToZip(j) { return pako.deflate(j); },
        zipToJson(z) { return pako.inflate(z); },
      },
      pako: {
        deflate() { throw new Error('JS pako.deflate should not run'); },
        inflate() { throw new Error('JS pako.inflate should not run'); },
      },
    };
    mod.installMzCompat(
      mzRt,
      { getDisplayMode: () => 'fit', setDisplayMode() {}, getViewport: () => ({ x: 0, y: 0, w: 816, h: 624, gw: 816, gh: 624 }), getWebGLContext: () => null },
      { isMinusJustPressed: () => false, getMinusHoldProgress: () => 0, setOverlayOpen() {}, pollGamepadRaw: () => null },
      { title: 'Phase2MZ', gameDir: '/mz', wwwRoot: '/mz', saveDir: '/mz/save', engine: 'mz', config: {} },
    );
    // 3) MZ single-step native zlibDeflateUtf8ToLatin1 / zlibInflateLatin1ToUtf8
    const packed = await mzRt.StorageManager.jsonToZip('{"party":"英雄","gold":12345}');
    const unpacked = await mzRt.StorageManager.zipToJson(packed);
    assert.equal(unpacked, '{"party":"英雄","gold":12345}', 'MZ single-step native zip/unzip must round-trip UTF-8 JSON');
    assert.ok(singleDeflateCalls >= 1 && singleInflateCalls >= 1, 'MZ single-step native zlib helpers must be invoked');

    // 4) GradientWipe native mask fill
    function MockGwFilter() {
      this.softness = 16;
      this.time = 128;
      this.reverse = false;
      this._gradientSprite = { bitmap: { width: 4, height: 4, _canvas: {}, isReady: () => true } };
    }
    function MockSprite() {
      this._GWFilter = new MockGwFilter();
      this._texture = { _frame: { x: 0, y: 0, width: 16, height: 16 }, baseTexture: { source: {} } };
    }
    MockSprite.prototype._renderCanvas = function () { return this._texture; };
    const mockDoc = {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              drawImage() {},
              clearRect() {},
              createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
              getImageData(x, y, w, h) {
                const data = new Uint8ClampedArray(w * h * 4);
                for (let i = 0; i < data.length; i += 4) { data[i] = 100; data[i + 1] = 100; data[i + 2] = 100; data[i + 3] = 255; }
                return { data };
              },
              putImageData() {},
            };
          },
        };
      },
    };
    const gwRt = {
      PIXI: { filters: { GradientWipeFilter: MockGwFilter }, Texture: function (bt) { this.baseTexture = bt; }, BaseTexture: function (s) { this.source = s; } },
      Sprite: MockSprite,
      document: mockDoc,
    };
    assert.equal(mod.installCanvasGradientWipe(gwRt), true);
    new MockSprite()._renderCanvas({});
    assert.equal(wipeMaskCalls, 1, 'GradientWipe must delegate mask fill to __drNative.applyGradientWipeMask');
  } finally {
    globalThis.__drNative = prevNative;
  }

  console.log('[PASS] Phase 2 native fast-path wiring regressions');
}

// Phase 3: MV <-> MZ fast paths
{
  // 1) MZ JsonEx: same text and objects as the stock code
  const makeJsonRt = () => {
    const rt = {};
    class Game_Event { constructor(i) { this._id = i; this._list = { code: i, parameters: [i, 'a', null] }; } }
    class Game_Map { constructor() { this._events = [null, new Game_Event(1), new Game_Event(2)]; this.date = new Date(0); this.none = undefined; } }
    Object.assign(rt, { Game_Event, Game_Map });
    rt.JsonEx = {
      maxDepth: 100,
      stringify(object) { return JSON.stringify(this._encode(object, 0)); },
      parse: function (json) { return this._decode(JSON.parse(json)); },
      _encode: function (value, depth) {
        if (depth >= this.maxDepth) {
          throw new Error("Object too deep");
        }
        const type = Object.prototype.toString.call(value);
        if (type === "[object Object]" || type === "[object Array]") {
          const constructorName = value.constructor.name;
          if (constructorName !== "Object" && constructorName !== "Array") {
            value["@"] = constructorName;
          }
          for (const key of Object.keys(value)) {
            value[key] = this._encode(value[key], depth + 1);
          }
        }
        return value;
      },
      _decode: function (value) {
        const type = Object.prototype.toString.call(value);
        if (type === "[object Object]" || type === "[object Array]") {
          if (value["@"]) {
            const constructor = rt[value["@"]];
            if (constructor) {
              Object.setPrototypeOf(value, constructor.prototype);
            }
          }
          for (const key of Object.keys(value)) {
            value[key] = this._decode(value[key]);
          }
        }
        return value;
      },
    };
    return rt;
  };
  const stock = makeJsonRt();
  const fast = makeJsonRt();
  const stockEncode = fast.JsonEx._encode;
  assert.equal(mod.installMzFastJsonEx(fast, () => {}), true);
  assert.notEqual(fast.JsonEx._encode, stockEncode);
  const save = (rt) => rt.JsonEx.stringify({ map: new rt.Game_Map(), gone: { '@': 'Removed_Class', a: 1 } });
  assert.equal(save(fast), save(stock), 'MZ fast JsonEx must write the same save text');
  const loaded = fast.JsonEx.parse(save(stock));
  assert.ok(loaded.map instanceof fast.Game_Map && loaded.map._events[2] instanceof fast.Game_Event);
  assert.equal(loaded.gone['@'], 'Removed_Class', 'unknown classes keep their marker');
  assert.equal(fast.JsonEx.stringify(loaded), stock.JsonEx.stringify(stock.JsonEx.parse(save(stock))));
  assert.equal(fast.JsonEx.parse('null'), null);
  assert.equal(fast.JsonEx.parse('5'), 5);
  const cyc = {}; cyc.self = cyc;
  assert.throws(() => fast.JsonEx.stringify(cyc), /too deep/);
  const wrapped = makeJsonRt();
  for (const k of ['_encode', '_decode']) { const orig = wrapped.JsonEx[k]; wrapped.JsonEx[k] = function (...a) { return orig.apply(this, a); }; }
  assert.equal(mod.installMzFastJsonEx(wrapped, () => {}), false, 'plugin-wrapped JsonEx stays as it is');

  // 2) Pathfinding: the stock MZ source (longer than MV's) is recognised, other algorithms are not
  const mzSource = (dirs) => new Function(`return function (goalX, goalY) {
    const searchLimit = this.searchLimit(); const closedList = [];
    ${'/* stock MZ is about 3150 characters */ '.repeat(65)}
    for (let j = 0; j < ${dirs}; j++) { const direction = 2 + j * 2; $gameMap.roundXWithDirection(0, direction); }
  }`)();
  assert.ok(String(mzSource(4)).length > 2600);
  assert.equal(mod.isStockFindDirectionTo(mzSource(4)), true);
  assert.equal(mod.isStockFindDirectionTo(mzSource(8)), false, 'an 8-direction version must be kept');

  // 3) MZ decoded SE cache
  let reads = 0, decodes = 0;
  class WebAudio {
    constructor(url) { this._url = url; this._buffers = []; this._sampleRate = 0; this._loopStart = 0; this._loopLength = 0; this._isError = false; this.loads = 0; this._startLoading(); }
    _startLoading() { this._startXhrLoading(this._url); this._isError = false; this._isLoaded = false; }
    _startXhrLoading(url) { reads++; const xhr = { status: url.includes('missing') ? 404 : 200 }; setTimeout(() => this._onXhrLoad(xhr), 1); }
    _onXhrLoad(xhr) { if (xhr.status < 400) { this._isLoaded = true; this._updateBuffer(); } else this._onError(); }
    _updateBuffer() { this._sampleRate = 44100; this._loopStart = 4410; this._loopLength = 22050; this._decodeAudioData(new ArrayBuffer(8)); }
    _decodeAudioData() { decodes++; const d = this._url.includes('bgm') ? 90 : 1; setTimeout(() => this._onDecode({ duration: d, length: d * 44100, numberOfChannels: 2 }), 1); }
    _onDecode(buffer) { this._buffers = [buffer]; this.loopAt = this._loopStart / this._sampleRate; this.loads++; }
    _onError() { this._isError = true; }
    destroy() { this._buffers = []; this._sampleRate = 0; this._loopStart = 0; this._loopLength = 0; }
  }
  const sleep = () => new Promise((r) => setTimeout(r, 40));
  assert.equal(mod.installMzAudioCache({ WebAudio }, () => {}), true);
  const first = new WebAudio('se/hit.ogg');
  const second = new WebAudio('se/hit.ogg');
  await new Promise((r) => setTimeout(r, 0));
  await sleep();
  assert.deepEqual([reads, decodes], [1, 1], 'two plays at once must load the file once');
  const third = new WebAudio('se/hit.ogg');
  assert.equal(third._buffers.length, 0, 'a cached sound must not be ready inside the constructor');
  await sleep();
  assert.deepEqual([reads, decodes], [1, 1], 'a repeated SE must come from the cache');
  for (const a of [first, second, third]) {
    assert.equal(a.loads, 1);
    assert.equal(a._isLoaded, true);
    assert.equal(a.loopAt, 0.1, 'loop points must be kept');
  }
  const miss = [new WebAudio('se/missing.ogg'), new WebAudio('se/missing.ogg')];
  await sleep();
  assert.ok(miss.every((a) => a._isError), 'a missing file must report an error on every instance');
  reads = 0;
  new WebAudio('bgm/long.ogg'); await sleep();
  new WebAudio('bgm/long.ogg'); await sleep();
  assert.equal(reads, 2, 'music must not be kept in the SE cache');

  // 4) MV: \p{...} regexes and WOFF fonts
  const prep = mod.createScriptPreparer();
  const regexSrc = prep('js/plugins/Names.js', 'var nameRe = /^[\\p{L}\\d]+$/;', { nativeGlobal: true });
  assert.ok(!regexSrc.includes('\\p{'), 'MV plugins must get the \\p{} rewrite');
  assert.equal(new Function(`${regexSrc}; return nameRe.test('英雄9');`)(), true);

  const { deflateSync: defl, inflateSync: infl } = await import('node:zlib');
  const table = new Uint8Array(400).fill(7);
  const comp = defl(table);
  const woff = new Uint8Array(64 + comp.length);
  const wv = new DataView(woff.buffer);
  wv.setUint32(0, 0x774f4646); wv.setUint32(4, 0x00010000); wv.setUint32(8, woff.length);
  wv.setUint16(12, 1); wv.setUint32(16, 28 + 400);
  wv.setUint32(44, 0x676c7966); wv.setUint32(48, 64); wv.setUint32(52, comp.length); wv.setUint32(56, 400);
  woff.set(comp, 64);
  const prevNative = globalThis.__drNative;
  try {
    globalThis.__drNative = { zlibInflate: (d) => new Uint8Array(infl(d)), zlibDeflate: (d) => new Uint8Array(defl(d)) };
    const sfnt = new Uint8Array(mod.unpackWoffFont(woff.buffer, 'fonts/a.woff'));
    assert.equal(new DataView(sfnt.buffer).getUint32(0), 0x00010000);
    assert.deepEqual([...sfnt.subarray(28, 428)], [...table]);
    globalThis.__drNative = undefined;
    assert.equal(mod.unpackWoffFont(woff.buffer, 'fonts/a.woff'), woff.buffer, 'without the native helper the file is passed on as it is');
    const ttf = new Uint8Array(64); ttf[1] = 1;
    assert.equal(mod.unpackWoffFont(ttf.buffer, 'fonts/a.ttf'), ttf.buffer);
  } finally {
    globalThis.__drNative = prevNative;
  }

  console.log('[PASS] Phase 3 MV <-> MZ fast paths');
}

// Phase 4: plugin versions of small engine functions must keep running
{
  const makeRt = () => {
    function Game_CharacterBase() {}
    Game_CharacterBase.prototype.pos = function (x, y) { return this._x === x && this._y === y; };
    Game_CharacterBase.prototype.posNt = function (x, y) {
      // No through
      return this.pos(x, y) && !this.isThrough();
    };
    Game_CharacterBase.prototype.isThrough = function () { return false; };
    Game_CharacterBase.prototype.setPosition = function (x, y) { this._x = x; this._y = y; };
    Game_CharacterBase.prototype.moveStraight = function (d) { if (rt.$gameMap.eventsXyNt(this._x + 1, this._y).length === 0 && d === 6) this._x++; };
    function Game_Event(id, x, y) { this._eventId = id; this._x = x; this._y = y; this.n = 0; }
    Game_Event.prototype = Object.create(Game_CharacterBase.prototype);
    Game_Event.prototype.update = function () { this.n++; };
    function Game_Map() { this._events = [null]; this._commonEvents = []; for (let i = 1; i <= 20; i++) this._events.push(new Game_Event(i, i * 2, 0)); }
    Game_Map.prototype.events = function () { return this._events.filter(function (event) { return !!event; }); };
    Game_Map.prototype.eventsXy = function (x, y) { return this.events().filter(function (event) { return event.pos(x, y); }); };
    Game_Map.prototype.eventsXyNt = function (x, y) { return this.events().filter(function (event) { return event.posNt(x, y); }); };
    Game_Map.prototype.updateEvents = function () {
      this.events().forEach(function (event) {
        event.update();
      });
      this._commonEvents.forEach(function (event) {
        event.update();
      });
    };
    const rt = { Graphics: { frameCount: 1 }, Game_CharacterBase, Game_Event, Game_Map };
    return rt;
  };
  const start = (rt) => { const done = mod.installFastEventLookup(rt); rt.$gameMap = new rt.Game_Map(); return done; };

  const plain = makeRt();
  assert.deepEqual(start(plain), ['events', 'eventsXy (table)', 'eventsXyNt (table)', 'updateEvents']);
  const ids = (list) => list.map((e) => e._eventId);
  assert.deepEqual(ids(plain.$gameMap.eventsXy(4, 0)), [2]);
  // two events next to one free tile: only one may step onto it in the same frame
  plain.$gameMap._events[5].setPosition(3, 0);
  plain.$gameMap._events[1].moveStraight(6);
  assert.deepEqual(ids(plain.$gameMap.eventsXy(3, 0)), [5], 'a tile taken in this frame must be seen as taken');
  plain.$gameMap._events[1].setPosition(3, 0);
  assert.deepEqual(ids(plain.$gameMap.eventsXy(3, 0)), [1, 5], 'results must keep the event order');
  plain.$gameMap.updateEvents();
  assert.equal(plain.$gameMap._events[7].n, 1);

  // a short wrapper (PictureCallCommon, StopSelfMovement) is not stock code
  const wrapped = makeRt();
  const inner = wrapped.Game_Map.prototype.updateEvents;
  let extra = 0;
  wrapped.Game_Map.prototype.updateEvents = function () { inner.call(this); extra++; };
  assert.ok(!start(wrapped).includes('updateEvents'));
  wrapped.$gameMap.updateEvents();
  assert.deepEqual([extra, wrapped.$gameMap._events[1].n], [1, 1], "the plugin's part must run");

  // bigger event hitboxes set on Game_Event (OrangeEventHitboxes, KMS_AreaEvent)
  const wide = makeRt();
  wide.Game_Event.prototype.pos = function (x, y) { return x >= this._x && x < this._x + 2 && this._y === y; };
  start(wide);
  assert.deepEqual(ids(wide.$gameMap.eventsXy(5, 0)), [2], 'the second tile of a wide event must count');
  assert.deepEqual(ids(wide.$gameMap.eventsXyNt(5, 0)), [2]);

  // a plugin's own event list
  const listed = makeRt();
  listed.Game_Map.prototype.events = function () { return this._events.filter((e) => e && e._eventId !== 2); };
  start(listed);
  assert.deepEqual(ids(listed.$gameMap.eventsXy(4, 0)), []);
  assert.deepEqual(ids(listed.$gameMap.eventsXy(6, 0)), [3]);

  // an event removed in the middle of a frame
  const gone = makeRt();
  start(gone);
  assert.equal(gone.$gameMap.eventsXy(4, 0).length, 1);
  gone.$gameMap._events[2] = null;
  assert.deepEqual(gone.$gameMap.eventsXy(4, 0), []);

  console.log('[PASS] Phase 4 event lookup keeps plugin code');

  // map sprites: a plugin's own drawing order (VE_TilePriority, TF_LayeredMap)
  const orders = {
    stock(a, b) { if (a.z !== b.z) { return a.z - b.z; } else if (a.y !== b.y) { return a.y - b.y; } else { return a.spriteId - b.spriteId; } },
    tall(a, b) { if (a.z !== b.z) { return a.z - b.z; } return (a.y + (a.h || 0)) - (b.y + (b.h || 0)); },
  };
  for (const [name, order] of Object.entries(orders)) {
    function Tilemap() { this.children = [{ z: 3, y: 10, spriteId: 1, h: 50 }, { z: 3, y: 20, spriteId: 2 }, { z: 1, y: 99, spriteId: 3 }]; }
    Tilemap.prototype._sortChildren = function () { this.children.sort(this._compareChildOrder.bind(this)); };
    Tilemap.prototype._compareChildOrder = new Function(`return function ${String(order).replace(/^\w+/, '')}`)();
    mod.installMvCompat({ Tilemap, SceneManager: {}, Graphics: {} }, { isDirectGpu: () => false, getWebGLContext: () => null }, {});
    const map = new Tilemap();
    for (let i = 0; i < 2; i++) map._sortChildren();
    assert.deepEqual(map.children.map((c) => c.spriteId), name === 'stock' ? [3, 1, 2] : [3, 2, 1], `${name} drawing order`);
  }
  console.log('[PASS] map sprite drawing order');

  // battle fade: shorter by default, a plugin's own stays (MPP_EncounterEffect)
  for (const own of [null, () => 60]) {
    function Scene_Base() {}
    Scene_Base.prototype.fadeSpeed = function () { return 24; };
    function Scene_Battle() {}
    Scene_Battle.prototype = Object.create(Scene_Base.prototype);
    if (own) Scene_Battle.prototype.fadeSpeed = own;
    mod.installMvCompat({ Scene_Base, Scene_Battle, SceneManager: {}, Graphics: {} }, { isDirectGpu: () => false, getWebGLContext: () => null }, {});
    assert.equal(new Scene_Battle().fadeSpeed(), own ? 60 : 15);
  }
  console.log('[PASS] battle fade follows plugins');
}

// The Quick Menu shared by MV and MZ
for (const [engine, filterModes] of [['MV', ['auto', 'nearest', 'bilinear', 'trilinear', 'bicubic']], ['MZ', ['auto', 'nearest', 'bilinear']]]) {
  let display = 'fit', filter = 'auto', pad = null, closed = 0, hud = null;
  const overlay = [];
  const menu = mod.createQuickMenu({
    engine, filterModes, hint: 'h', accent: '#fff', highlight: '#000', runtime: {},
    host: { getDisplayMode: () => display, setDisplayMode: (m) => { display = m; }, getFilterMode: () => filter, setFilterMode: (m) => { filter = m; } },
    input: { setOverlayOpen: (o) => overlay.push(o), pollGamepadRaw: () => pad },
    game: { title: 'T', gameDir: 'sdmc:/g', saveDir: 'sdmc:/g/save' },
    onClose: () => { closed++; }, onHudMode: (m) => { hud = m; },
  });
  const press = (button) => {
    pad = { axes: [0, 0], buttons: Array.from({ length: 20 }, (_, i) => ({ pressed: i === button, value: i === button ? 1 : 0 })) };
    menu.handleInput();
    pad = { axes: [0, 0], buttons: Array.from({ length: 20 }, () => ({ pressed: false, value: 0 })) };
    menu.handleInput();
  };
  const A = 1, B = 0, DOWN = 13; // Switch layout
  menu.handleInput();
  assert.equal(menu.isOpen(), false);
  menu.toggle();
  press(-1);
  const key0 = menu.key();
  press(DOWN); press(A);
  assert.equal(display, 'pixel', `${engine}: second row changes the display mode`);
  assert.notEqual(menu.key(), key0, 'a change must redraw the menu');
  press(DOWN);
  for (let i = 0; i < filterModes.length; i++) press(A);
  assert.equal(filter, 'auto', `${engine}: the filter list must wrap around`);
  press(DOWN); press(DOWN); press(DOWN); press(A);
  assert.equal(hud, menu.hudMode());
  assert.notEqual(hud, 'off');
  const texts = [];
  menu.draw(new Proxy({ canvas: { width: 1280, height: 720 }, measureText: (s) => ({ width: s.length * 8 }), fillText: (s) => texts.push(s) }, { get: (o, k) => (k in o ? o[k] : () => {}), set: () => true }), 1280, 720, 1);
  assert.ok(texts.includes(`T - Switch 2 (${engine})`) && texts.some((s) => s.includes('Display Mode: PIXEL')));
  press(B);
  assert.deepEqual([menu.isOpen(), closed, overlay], [false, 1, [true, false]]);
}
console.log('[PASS] Shared Quick Menu (MV & MZ)');
{
  // Volume row: Left / Right change it, A mutes, it is saved once (when the row is left) and other settings stay
  const g = 'sdmc:/switch/SW2RPGMGL/games/Loud';
  const file = `${g}/sw2rpgmgl.json`;
  const sw = createMockSwitch({ [file]: '{"log":"advanced"}' });
  let writes = 0;
  const write = sw.writeFileSync;
  sw.writeFileSync = (...a) => { writes++; return write.apply(sw, a); };
  const saved = () => JSON.parse(new TextDecoder().decode(sw.readFileSync(file)));
  const old = { Switch: globalThis.Switch, native: globalThis.__drNative };
  const gains = [];
  globalThis.Switch = sw;
  globalThis.__drNative = { ...old.native, setMasterVolume: (v) => gains.push(Number(v.toFixed(4))) };
  try {
    let pad = null;
    mod.configureVolume(undefined);
    assert.deepEqual(gains, [], '100% needs no call');
    const menu = mod.createQuickMenu({
      engine: 'MZ', filterModes: ['auto'], hint: 'h', accent: '#fff', highlight: '#000', runtime: {},
      host: { getDisplayMode: () => 'fit', setDisplayMode: () => {}, getFilterMode: () => 'auto', setFilterMode: () => {} },
      input: { setOverlayOpen: () => {}, pollGamepadRaw: () => pad },
      game: { title: 'T', gameDir: g, saveDir: `${g}/save` },
    });
    const press = (button) => {
      for (const on of [true, false]) {
        pad = { axes: [0, 0], buttons: Array.from({ length: 20 }, (_, i) => ({ pressed: on && i === button, value: 0 })) };
        menu.handleInput();
      }
    };
    const [A, B, UP, DOWN, LEFT, RIGHT] = [1, 0, 12, 13, 14, 15];
    menu.toggle();
    press(-1);
    press(LEFT);
    assert.equal(mod.volume.percent, 100, 'Left does nothing on the other rows');
    press(DOWN); press(DOWN); press(DOWN);
    press(RIGHT);
    assert.equal(mod.volume.percent, 100, 'not above 100');
    press(LEFT); press(LEFT); press(LEFT);
    assert.equal(mod.volume.percent, 70);
    assert.equal(gains.at(-1), 0.49);
    assert.ok(menu.key().includes('Volume: <  70%  >'));
    assert.equal(writes, 0, 'not written on every step');
    press(UP);
    assert.ok(menu.key().includes('Volume: 70%'));
    assert.deepEqual([writes, saved()], [1, { log: 'advanced', volume: 70 }]);
    press(DOWN); press(A);
    assert.deepEqual([mod.volume.percent, gains.at(-1)], [0, 0], 'A mutes');
    press(LEFT);
    assert.equal(mod.volume.percent, 0, 'not below 0');
    press(A);
    assert.equal(mod.volume.percent, 70, 'A again: as before');
    press(RIGHT); press(RIGHT); press(RIGHT); press(B);
    assert.deepEqual(saved(), { log: 'advanced' }, 'the default is not written');
    mod.configureVolume(35);
    mod.changeVolume(-1);
    assert.equal(mod.volume.percent, 30);
    mod.configureVolume(35);
    mod.changeVolume(1);
    assert.equal(mod.volume.percent, 40);
  } finally {
    mod.configureVolume(undefined);
    globalThis.Switch = old.Switch;
    if (old.native === undefined) delete globalThis.__drNative; else globalThis.__drNative = old.native;
  }
  console.log('[PASS] Quick Menu volume');
}
{
  // advanced log: opening and closing the Quick Menu is logged (a long frame right after is the menu time)
  const make = () => mod.createQuickMenu({
    engine: 'MZ', filterModes: ['auto'], hint: 'h', accent: '#fff', highlight: '#000', runtime: {},
    host: { getDisplayMode: () => 'fit', setDisplayMode: () => {}, getFilterMode: () => 'auto', setFilterMode: () => {} },
    input: { setOverlayOpen: () => {}, pollGamepadRaw: () => null },
    game: { title: 'T', gameDir: 'sdmc:/g', saveDir: 'sdmc:/g/save' },
  });
  const lines = [];
  const origConsole = console.log;
  const wasAdvanced = mod.isAdvancedLog();
  try {
    console.log = (m) => { lines.push(String(m)); };
    mod.setAdvancedLog(false);
    const quiet = make();
    quiet.toggle(); quiet.toggle();
    assert.equal(lines.filter((l) => l.includes('quick menu')).length, 0, 'basic log: nothing');
    mod.setAdvancedLog(true);
    const menu = make();
    menu.toggle(); menu.toggle();
    const ql = lines.filter((l) => l.includes('quick menu'));
    assert.equal(ql.length, 2, 'opened and closed');
    assert.ok(ql[0].includes('[mz-overlay] quick menu opened') && /quick menu closed after \d+\.\d s/.test(ql[1]));
  } finally {
    console.log = origConsole;
    mod.setAdvancedLog(wasAdvanced);
  }
}


{
  // A save the game ships in www/save: existsSync finds it, so MZ moves it away before saving (a throw stopped the game)
  const g = 'sdmc:/switch/SW2RPGMGL/games/Shipped/bin';
  const sw = createMockSwitch({ [`${g}/www/save/config.rmmzsave`]: 'shipped', [`${g}/www/index.html`]: '' });
  const rt = {};
  mod.installNodeCompat(rt, sw, `${g}/www`, `${g}/save`, undefined, g);
  const fs = rt.require('fs');
  const file = `${g}/www/save/config.rmmzsave`;
  assert.equal(fs.existsSync(file), true);
  fs.renameSync(file, `${file}_`);
  fs.writeFileSync(file, 'new');
  fs.unlinkSync(`${file}_`);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.equal(new TextDecoder().decode(sw.readFileSync(`${g}/save/config.rmmzsave`)), 'new');
  assert.equal(new TextDecoder().decode(sw.readFileSync(file)), 'shipped', 'the shipped file stays');
  assert.throws(() => fs.renameSync(`${g}/www/save/none.rmmzsave`, `${g}/www/save/x`), (e) => e.code === 'ENOENT');
}
console.log('[PASS] Saves shipped with the game can be replaced');

{
  const actors = { 1: { n: 'Boku', name() { return this.n; } }, 3: { n: 'Aya', name() { return this.n; } } };
  const rt = {
    $gameActors: { actor: (id) => actors[id] },
    $gameVariables: { value: (id) => ({ 5: 'five', 7: 11 })[id] ?? 0 },
    $dataSystem: { variables: [null, 'a', 'Hero'] },
  };
  assert.deepEqual(mod.parseInputForm('x=270;y=170;n=1;max=15;btn_x=0;btn_y=30;init_n=1;', rt),
    { varId: 0, actorId: 1, max: 15, initial: 'Boku' });
  assert.deepEqual(mod.parseInputForm('v=5;placeholder=$', rt), { varId: 5, actorId: 0, max: 0, initial: 'five' });
  assert.deepEqual(mod.parseInputForm('v=Hero;init=;max=8', rt), { varId: 2, actorId: 0, max: 8, initial: '' });
  assert.deepEqual(mod.parseInputForm('v=V7;init_n=3', rt), { varId: 11, actorId: 0, max: 0, initial: 'Aya' });
}
console.log('[PASS] InputForm: actor names, length and suggested text');

{
  // a font with only A-Z
  const dv = new DataView(new ArrayBuffer(28 + 4 + 8 + 32));
  dv.setUint16(4, 1); dv.setUint32(12, 0x636d6170); dv.setUint32(20, 28);
  dv.setUint16(30, 1); dv.setUint16(32, 3); dv.setUint16(34, 1); dv.setUint32(36, 12);
  const s = 40; // format 4, two segments
  dv.setUint16(s, 4); dv.setUint16(s + 2, 32); dv.setUint16(s + 6, 4);
  dv.setUint16(s + 14, 0x5a); dv.setUint16(s + 16, 0xffff);
  dv.setUint16(s + 20, 0x41); dv.setUint16(s + 22, 0xffff);
  dv.setUint16(s + 24, 1); dv.setUint16(s + 26, 1);
  mod.registerFontCoverage('HeartlessFont', dv.buffer);
  assert.deepEqual(mod.splitByCoverage('HI❤️', 'heartlessfont'), [['HI', false], ['♥', true]]);
  assert.deepEqual(mod.splitByCoverage('️', 'heartlessfont'), []);
}
console.log('[PASS] Hearts the Switch font lacks are drawn as ♥');

{
  // QJ-MapProjectileMZ decodes its preload list on every map change; only the plugin's own version is replaced
  const qj = new Function(`const preloadImgList = []; return function() {
    if (!this._transfer) return;
    this._needPreloadMPMZ = true;
    let loadFunc = ImageManager.loadProjectileQJ.bind(ImageManager);
    for (let path of preloadImgList) {
        loadFunc(path);
    }
};`)();
  assert.equal(mod.isStock('Scene_Map.preloadImgQJ', qj), true, 'QJ preload must be recognized');
  assert.equal(mod.isStock('Scene_Map.preloadImgQJ', function () { orig.call(this); extra(); }), false);
  console.log('[PASS] QJ effect pictures are not decoded on every map change');
}
{
  // PIXI's stock packInterleavedGeometry (v6) and the written-out copy fill the buffers the same way
  const premultiplyTint = (rgb, alpha) => (alpha * 255 << 24) + ((rgb >> 16 & 255) * alpha + 0.5 << 16) + ((rgb >> 8 & 255) * alpha + 0.5 << 8) + ((rgb & 255) * alpha + 0.5 | 0);
  function Stock() {}
  Stock.prototype.packInterleavedGeometry = function (element, attributeBuffer, indexBuffer, aIndex, iIndex) {
    var uint32View = attributeBuffer.uint32View, float32View = attributeBuffer.float32View;
    var packedVertices = aIndex / this.vertexSize;
    var uvs = element.uvs;
    var indicies = element.indices;
    var vertexData = element.vertexData;
    var textureId = element._texture.baseTexture._batchLocation;
    var alpha = Math.min(element.worldAlpha, 1.0);
    var argb = (alpha < 1.0 && element._texture.baseTexture.alphaMode) ? premultiplyTint(element._tintRGB, alpha) : element._tintRGB + (alpha * 255 << 24);
    for (var i = 0; i < vertexData.length; i += 2) {
      float32View[aIndex++] = vertexData[i];
      float32View[aIndex++] = vertexData[i + 1];
      float32View[aIndex++] = uvs[i];
      float32View[aIndex++] = uvs[i + 1];
      uint32View[aIndex++] = argb;
      float32View[aIndex++] = textureId;
    }
    for (var i = 0; i < indicies.length; i++) {
      indexBuffer[iIndex++] = packedVertices + indicies[i];
    }
  };
  function Fast() {}
  Fast.prototype.packInterleavedGeometry = Stock.prototype.packInterleavedGeometry;
  const PIXI = { AbstractBatchRenderer: Fast, utils: { premultiplyTint } };
  assert.equal(mod.installFastSpritePacking(PIXI), true, 'stock packing must be replaced');
  assert.equal(mod.installFastSpritePacking(PIXI), false, 'only once');
  const stock = new Stock(); stock.vertexSize = 6;
  const fast = new Fast(); fast.vertexSize = 6;
  const mk = () => { const ab = new ArrayBuffer(4 * 6 * 4 * 3); return { float32View: new Float32Array(ab), uint32View: new Uint32Array(ab) }; };
  const sprite = (alpha, alphaMode, n) => ({
    vertexData: Float32Array.from({ length: n * 2 }, (_, i) => i * 1.5 + 3), uvs: Float32Array.from({ length: n * 2 }, (_, i) => i / 16),
    indices: n === 4 ? Uint16Array.from([0, 1, 2, 0, 2, 3]) : Uint16Array.from([0, 1, 2]),
    worldAlpha: alpha, _tintRGB: 0x336699, _texture: { baseTexture: { _batchLocation: 2, alphaMode: alphaMode } },
  });
  for (const [alpha, mode, n] of [[1, 1, 4], [0.5, 1, 4], [0.5, 0, 4], [1.5, 1, 4], [0.25, 1, 3]]) {
    const a = mk(), b = mk(); const ia = new Uint16Array(18), ib = new Uint16Array(18);
    stock.packInterleavedGeometry(sprite(alpha, mode, n), a, ia, 24, 6);
    fast.packInterleavedGeometry(sprite(alpha, mode, n), b, ib, 24, 6);
    assert.deepEqual(Array.from(b.uint32View), Array.from(a.uint32View), `vertex buffer alpha=${alpha} mode=${mode} n=${n}`);
    assert.deepEqual(Array.from(ib), Array.from(ia), `index buffer alpha=${alpha} n=${n}`);
  }
  console.log('[PASS] Sprites are packed for drawing exactly like PIXI does');
}
// --- Characters the Standard system font lacks: the Switch's Korean / Chinese built-in fonts (glyph-fallback.ts)
{
  const makeFont = (ranges) => {  // a font whose cmap (format 4) maps these ranges
    const segs = [...ranges, [0xffff, 0xffff]];
    const segX2 = segs.length * 2;
    const sub = new DataView(new ArrayBuffer(16 + segX2 * 4));
    sub.setUint16(0, 4); sub.setUint16(2, sub.byteLength); sub.setUint16(6, segX2);
    segs.forEach(([st, en], k) => {
      sub.setUint16(14 + k * 2, en);
      sub.setUint16(16 + segX2 + k * 2, st);
      sub.setUint16(16 + segX2 * 2 + k * 2, 1);
    });
    const head = 12;
    const font = new DataView(new ArrayBuffer(12 + 16 + head + sub.byteLength));
    font.setUint32(0, 0x00010000); font.setUint16(4, 1);
    font.setUint32(12, 0x636d6170); font.setUint32(20, 28); font.setUint32(24, head + sub.byteLength);
    font.setUint16(28 + 2, 1); font.setUint16(28 + 4, 3); font.setUint16(28 + 6, 1); font.setUint32(28 + 8, head);
    new Uint8Array(font.buffer, 28 + head).set(new Uint8Array(sub.buffer));
    return font.buffer;
  };
  const sysFonts = { 0: makeFont([[0x20, 0x20], [0x41, 0x5a], [0x25bc, 0x25bc]]), 4: makeFont([[0xac00, 0xd7a3]]), 1: makeFont([[0x4e00, 0x9fff]]) };
  const requested = [];
  const added = [];
  class FakeSet { add(f) { added.push(f.family); return this; } }
  class FakeFace { constructor(family, data) { this.family = family; this.data = data; } }
  const prev = { $: globalThis.$, __drNative: globalThis.__drNative, FontFace: globalThis.FontFace, fonts: globalThis.fonts };
  // the runtime deletes `$` before game code runs: only __drNative has getSystemFont there
  globalThis.$ = { getSystemFont: () => { throw new Error('$ is gone at runtime'); } };
  globalThis.__drNative = { getSystemFont: (t) => { requested.push(t); return sysFonts[t] ?? makeFont([]); } };
  const fontLogs = [];
  globalThis.FontFace = FakeFace;
  globalThis.fonts = new FakeSet();
  try {
    mod.installGlyphFallback((m) => fontLogs.push(m));
    mod.resetSystemFonts();
    assert.equal(mod.systemFamilyFor(0x41), 'system-ui', 'the Standard font has it');
    assert.deepEqual(requested, [0], 'no other font loaded for a character Standard has');
    assert.equal(mod.systemFamilyFor(0xc635), 'sw2-system-ko', 'Hangul from the Korean font');
    assert.equal(mod.systemFamilyFor(0x7b80), 'sw2-system-sc', 'a Simplified Chinese character');
    assert.equal(mod.systemFamilyFor(0x1ec7), 'system-ui', 'in no font: stays with system-ui');
    assert.deepEqual(added, ['sw2-system-ko', 'sw2-system-sc', 'sw2-system-scx', 'sw2-system-tc'], 'loaded one by one, as characters need them');
    assert.deepEqual(requested, [0, 4, 1, 2, 3], 'each built-in font read once');
    mod.systemFamilyFor(0xc636);
    assert.equal(requested.length, 5, 'loaded fonts are not read again');
    assert.ok(fontLogs.some((m) => m.includes("'sw2-system-ko' loaded")), 'loading a built-in font is logged');
    assert.ok(fontLogs.some((m) => m.includes('U+1EC7')), 'a character no Switch font has is logged');
    // a PC font the Switch does not have ("Segoe UI Symbol"): drawn with the system font, so its characters count
    assert.equal(mod.substituteLookalikes('A\u25be', 'segoe ui symbol'), 'A\u25bc', 'small triangle -> the one the system font has');
    assert.deepEqual(mod.splitByCoverage('A\uc635', 'segoe ui symbol'), [['A', false], ['\uc635', true]], 'Korean from the other fonts');
    assert.deepEqual(mod.splitByCoverage('A\uc635', 'sans-serif'), [['A', false], ['\uc635', true]], 'generic families too');
    globalThis.fonts.add(new FakeFace('Own Font', new ArrayBuffer(4)));
    assert.equal(mod.splitByCoverage('A\uc635', 'own font'), null, 'a known family without a readable table: left alone');
    assert.deepEqual(mod.fontRunsFor([['A', false], ['\uc635\uc158 \u7b80', true]]),
      [['A', null], ['\uc635\uc158 ', 'sw2-system-ko'], ['\u7b80', 'sw2-system-sc']]);
  } finally {
    Object.assign(globalThis, prev);
    mod.resetSystemFonts();
  }
  console.log('[PASS] Korean / Chinese characters from the Switch built-in fonts');
}

// --- WOFF2 fonts through the runtime's decoder (woff.ts)
{
  const prevNative = globalThis.__drNative;
  const woff2 = new ArrayBuffer(64);
  new DataView(woff2).setUint32(0, 0x774f4632);
  const ttf = new ArrayBuffer(100);
  new DataView(ttf).setUint32(0, 0x00010000);
  try {
    globalThis.__drNative = undefined;
    assert.equal(mod.hasWoff2Decoder(), false);
    assert.equal(mod.decodeWoffToSfnt(woff2), null, 'no decoder: not used (the game font falls back)');
    let got = null;
    globalThis.__drNative = { woff2Decode: (u8) => { got = u8; return ttf; } };
    assert.equal(mod.decodeWoffToSfnt(woff2), ttf, 'WOFF2 unpacked by the runtime');
    assert.ok(got instanceof Uint8Array && got.byteLength === 64);
    assert.equal(mod.unpackWoffFont(woff2, 'a.woff2'), ttf, 'MV fonts too');
    globalThis.__drNative = { woff2Decode: () => null };
    assert.equal(mod.decodeWoffToSfnt(woff2), null, 'a broken file: null');
    assert.equal(mod.unpackWoffFont(woff2, 'a.woff2'), woff2, 'MV: left as it is');
  } finally {
    globalThis.__drNative = prevNative;
  }
  console.log('[PASS] WOFF2 fonts through the runtime decoder');
}

// --- Window size set to the size it has (window-size.ts)
{
  const make = () => {
    function Window() { this._width = 0; this._height = 0; this.rebuilds = 0; }
    Window.prototype._refreshAllParts = function() { this.rebuilds++; };
    Object.defineProperty(Window.prototype, 'width', {
      get: function() { return this._width; },
      set: function(value) { this._width = value; this._refreshAllParts(); },
      configurable: true,
    });
    Object.defineProperty(Window.prototype, 'height', {
      get: function() { return this._height; },
      set: function(value) { this._height = value; this._refreshAllParts(); },
      configurable: true,
    });
    return Window;
  };
  const Window = make();
  const logs = [];
  assert.equal(mod.installWindowSizeSkip({ Window }, (m) => logs.push(m)), true);
  const w = new Window();
  w.width = 400; w.height = 72;
  assert.equal(w.rebuilds, 2);
  for (let i = 0; i < 10; i++) { w.width = 400; w.height = 72; }
  assert.equal(w.rebuilds, 2, 'the same size: no rebuild');
  w.width = 401;
  assert.equal(w.rebuilds, 3, 'a new size still rebuilds');
  assert.equal(w.width, 401);
  assert.equal(logs.length, 1, 'logged once');
  // a plugin's own setter stays
  const Own = make();
  Object.defineProperty(Own.prototype, 'width', { get() { return this._width; }, set(v) { this._width = v; this._refreshAllParts(); this.extra = true; }, configurable: true });
  mod.installWindowSizeSkip({ Window: Own });
  const o = new Own();
  o.width = 5; o.width = 5;
  assert.equal(o.rebuilds, 2, 'not the stock setter: left alone');
  o.height = 3; o.height = 3;
  assert.equal(o.rebuilds, 3, 'the stock height setter is still replaced');
  console.log('[PASS] Window size set to the size it has');
}
// --- Torch lights on the GPU (torch-lights.ts)
{
  // the plugin's own hueShift, for comparison
  const hexToRgb = (hex) => { const c = hex.replace('#', ''); return [0, 2, 4].map((i) => parseInt(c.substring(i, i + 2), 16)); };
  const rgbToHsv = (r, g, b) => { r /= 255; g /= 255; b /= 255; const max = Math.max(r, g, b), min = Math.min(r, g, b); let h; const v = max; const d = max - min; const s = max === 0 ? 0 : d / max;
    if (max === min) h = 0; else { switch (max) { case r: h = (g - b) / d + (g < b ? 6 : 0); break; case g: h = (b - r) / d + 2; break; case b: h = (r - g) / d + 4; break; } h /= 6; } return [h, s, v]; };
  const hsvToRgb = (h, s, v) => { let r, g, b; const i = Math.floor(h * 6); const f = h * 6 - i; const p = v * (1 - s); const q = v * (1 - f * s); const t = v * (1 - (1 - f) * s);
    switch (i % 6) { case 0: r = v, g = t, b = p; break; case 1: r = q, g = v, b = p; break; case 2: r = p, g = v, b = t; break; case 3: r = p, g = q, b = v; break; case 4: r = t, g = p, b = v; break; case 5: r = v, g = p, b = q; break; }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)]; };
  const hueShift = (hex, shift) => { const [h, s, v] = rgbToHsv(...hexToRgb(hex)); const [r, g, b] = hsvToRgb((h + shift * 0.02) % 1, s, v); return (r << 16) | (g << 8) | b; };
  for (const [hex, sh] of [['#BF804D', 0.3], ['#807468', 0.97], ['#ffaa66', 0], ['#00ff00', 0.5], ['#ff0000', 0.999]]) {
    assert.equal(mod.torchHueShift(hex, sh), hueShift(hex, sh), `hue shift ${hex} ${sh}`);
  }
  assert.equal(mod.readTorchPluginConstants('const PLAYER_LIGHT_RADIUS = 250; const PLAYER_LIGHT_COLOR = "#fff6cc"; const PLAYER_LIGHT_ALPHA = 0.15;'), null, 'not the known plugin: left alone');
  assert.equal(mod.installTorchLightGpu({ Spriteset_Map: function () {}, PIXI: {} }, { readSync: () => null }, () => {}), false, 'no light plugin: nothing changed');
  console.log('[PASS] Torch lights on the GPU');
}
// --- Fade-in waits for its pictures (fade-wait.ts)
{
  function Game_Screen() { this._brightness = 0; this._fadeInDuration = 0; this._pictures = []; }
  Game_Screen.prototype.startFadeIn = function (d) { this._fadeInDuration = d; };
  Game_Screen.prototype.updateFadeIn = function () {
    if (this._fadeInDuration > 0) { const d = this._fadeInDuration; this._brightness = (this._brightness * (d - 1) + 255) / d; this._fadeInDuration--; }
  };
  const ready = new Map();
  const ImageManager = { loadPicture: (n) => ({ isReady: () => ready.get(n) === true, isError: () => ready.get(n) === 'error' }) };
  const logs = [];
  assert.equal(mod.installFadeInWait({ Game_Screen, ImageManager }, (p) => p !== 'img/pictures/spring.png', (m) => logs.push(m)), true);
  const s = new Game_Screen();
  s._pictures = [null, { _name: 'Bed' }];
  s.startFadeIn(24);
  for (let i = 0; i < 5; i++) s.updateFadeIn();
  assert.equal(s._brightness, 0, 'stays black while the picture loads');
  assert.equal(s._fadeInDuration, 24);
  ready.set('Bed', true);
  s.updateFadeIn();
  assert.ok(s._brightness > 0, 'fades in once loaded');
  assert.equal(logs.length, 1);
  const s2 = new Game_Screen();
  s2._pictures = [{ _name: 'Missing' }];
  s2.startFadeIn(10);
  for (let i = 0; i < 31; i++) s2.updateFadeIn();
  assert.ok(s2._brightness > 0, 'gives up after 30 frames');
  ready.set('Missing', 'error');
  const s3 = new Game_Screen();
  s3._pictures = [{ _name: 'Missing' }];
  s3.startFadeIn(10); s3.updateFadeIn();
  assert.ok(s3._brightness > 0, 'a failed picture does not hold the fade');
  assert.equal(Object.keys(s).some((k) => k.startsWith('__dr')), false, 'nothing added to the saved screen');
  // made-up text-picture names (DTextPicture memo) are never loaded as files
  const asked = [];
  const IM2 = { loadPicture: (n) => { asked.push(n); return { isReady: () => false }; } };
  function GS2() { this._brightness = 0; this._fadeInDuration = 0; this._pictures = [{ _name: '__dtext:1|200|0|||0|0' }, { _name: 'a|b' }]; }
  GS2.prototype.updateFadeIn = Game_Screen.prototype.updateFadeIn;
  mod.installFadeInWait({ Game_Screen: GS2, ImageManager: IM2 }, () => true);
  const s4 = new GS2();
  s4._fadeInDuration = 10; s4.updateFadeIn();
  assert.deepEqual(asked, [], 'no file load for made-up picture names');
  // a picture that a plugin keeps in another folder (Sister Compass: busts/Alhena/spring) is not asked for either
  function GS3() { this._brightness = 0; this._fadeInDuration = 10; this._pictures = [{ _name: 'spring' }, { _name: 'Bed' }]; }
  GS3.prototype.updateFadeIn = function () { this._fadeInDuration--; this._brightness = 25; };
  mod.installFadeInWait({ Game_Screen: GS3, ImageManager: IM2 }, (p) => p === 'img/pictures/Bed.png_');
  const s5 = new GS3();
  s5.updateFadeIn();
  assert.deepEqual(asked, ['Bed'], 'only files that are in img/pictures');
  assert.equal(s5._brightness, 0, 'an encrypted one is waited for');
  console.log('[PASS] Fade-in waits for its pictures');
}
// --- A changed picture keeps the old one until loaded (picture-swap.ts)
{
  const state = new Map();
  const bmp = (n) => ({ n, width: 10, isReady: () => state.get(n) === 'ok', isError: () => state.get(n) === 'err' });
  const cache = new Map();
  const ImageManager = { loadPicture: (n) => { if (!cache.has(n)) cache.set(n, bmp(n)); return cache.get(n); } };
  function Sprite_Picture() { this.bitmap = null; this._pictureName = ''; }
  Sprite_Picture.prototype.loadBitmap = function () { this.bitmap = ImageManager.loadPicture(this._pictureName); };
  Sprite_Picture.prototype.update = function () {};
  assert.equal(mod.installPictureSwapKeep({ Sprite_Picture }), true);
  const sp = new Sprite_Picture();
  state.set('A', 'ok');
  sp._pictureName = 'A'; sp.loadBitmap();
  assert.equal(sp.bitmap.n, 'A');
  sp._pictureName = 'B'; sp.loadBitmap();
  assert.equal(sp.bitmap.n, 'A', 'old picture stays while B loads');
  sp.update();
  assert.equal(sp.bitmap.n, 'A');
  state.set('B', 'ok'); sp.update();
  assert.equal(sp.bitmap.n, 'B', 'switched once B is ready');
  sp._pictureName = 'C'; sp.loadBitmap();
  assert.equal(sp.bitmap.n, 'B');
  state.set('C', 'err'); sp.update();
  assert.equal(sp.bitmap.n, 'C', 'a failed file switches like before');
  state.set('D', undefined);
  sp._pictureName = 'C2'; state.set('C2', 'ok'); sp.loadBitmap();
  sp._pictureName = 'D'; sp.loadBitmap();
  sp._pictureName = ''; sp.bitmap = null; // erased meanwhile
  state.set('D', 'ok'); sp.update();
  assert.equal(sp.bitmap, null, 'an erased picture stays erased');
  console.log('[PASS] A changed picture keeps the old one until loaded');
}
// --- Spine models posed every other frame when slow (spine-rate.ts)
{
  const Graphics = { frameCount: 0 };
  let cost = 0;
  function Spine() { this.time = 0; this.calls = 0; }
  Spine.prototype.update = function (dt) { this.time += dt; this.calls++; const t = performance.now(); while (performance.now() - t < cost) { /* busy */ } };
  const logs = [];
  assert.equal(mod.installSpineHalfRate({ PIXI: { spine: { Spine } }, Graphics }, (m) => logs.push(m)), true);
  const s = new Spine();
  for (let i = 0; i < 40; i++) { Graphics.frameCount++; s.update(1 / 60); }
  assert.equal(s.calls, 40, 'cheap models update every frame');
  cost = 5;
  for (let i = 0; i < 60; i++) { Graphics.frameCount++; s.update(1 / 60); }
  assert.ok(logs.some((l) => l.includes('every other frame')), 'slow model switches');
  cost = 0;
  const before = s.calls;
  for (let i = 0; i < 10; i++) { Graphics.frameCount++; s.update(1 / 60); s.update(0); }
  assert.ok(s.calls - before < 20, 'some frames skipped');
  assert.ok(Math.abs(s.time - 110 / 60) < 2 / 60, 'skipped time carried over');
  for (const [mode, want] of [['full', 20], ['half', 10]]) {
    function Sp() { this.calls = 0; this.time = 0; }
    Sp.prototype.update = function (dt) { this.calls++; this.time += dt; };
    mod.installSpineHalfRate({ PIXI: { spine: { Spine: Sp } }, Graphics }, () => {}, mode);
    const m = new Sp();
    for (let i = 0; i < 20; i++) { Graphics.frameCount++; m.update(1 / 60); }
    assert.equal(m.calls, want, `live2dUpdateRate ${mode}`);
  }
  console.log('[PASS] Spine models posed every other frame when slow');
}
// --- LandlordExpertScenery composite only replaced for the known text (scenery-composite.ts)
{
  const src = '(() => {\n    const mix = (a, b, t) => a;\n    function composite(bitmap, edges, placement) {\n    }\n    function prepare(scene) {\n    }\n})();\n';
  assert.equal(mod.fastSceneryComposite(src, 'js/plugins/LandlordExpertScenery.js'), src, 'other text: unchanged');
  assert.equal(mod.fastSceneryComposite('x', 'js/plugins/Other.js'), 'x');
  console.log('[PASS] Scenery composite only for the known plugin text');
}
// --- LandlordExpertViewport offscreen SceneSurround skipped (scenery-composite.ts)
{
  const src =
    'class SceneSurround {\n' +
    '    ensure() { canvas.id = "landlordSceneSurround"; }\n' +
    '    update(now) {\n' +
    '            if (this.disabled || document.hidden || !Graphics._canvas || !this.ensure()) return;\n' +
    '            paintPixels();\n' +
    '    }\n' +
    '}\n';
  const logs = [];
  const out = mod.skipOffscreenSurround(src, 'js/plugins/LandlordExpertViewport.js', (m) => logs.push(m));
  assert.ok(out.includes('update(now) { return;'), 'SceneSurround.update short-circuited');
  assert.equal(logs.length, 1, 'logged skip once');
  assert.equal(mod.skipOffscreenSurround(src, 'js/plugins/Other.js'), src, 'unrelated plugin untouched');
  console.log('[PASS] Offscreen letterbox surround skipped on Switch');
}
// --- Community Lighting masks at half size (light-mask-half.ts)
{
  class Bitmap {
    constructor(w, h) {
      this.width = w; this.height = h; this.destroyed = false; this.calls = [];
      const calls = this.calls;
      this.context = { setTransform(...a) { calls.push(['set', ...a]); }, resetTransform() { calls.push(['reset']); }, clearRect(...a) { calls.push(['clear', ...a]); } };
    }
    clearRect(x, y, w, h) { this.context.clearRect(x, y, w, h); }
    destroy() { this.destroyed = true; }
  }
  function Lightmask() { this._sprites = []; this.children = []; this._createBitmaps(); }
  Lightmask.prototype._createBitmaps = function () { this._maskBitmaps = { multiply: new Bitmap(1664, 900), additive: new Bitmap(1664, 900) }; };
  Lightmask.prototype._addSprite = function (x, y, bitmap) { const sp = { bitmap, scale: { x: 1, y: 1, set(a, b) { this.x = a; this.y = b; } } }; this._sprites.push(sp); };
  function Spriteset_Map() { this.children = []; this.createLowerLayer(); }
  Spriteset_Map.prototype.createLowerLayer = function () { this.children.push(new Lightmask()); };
  Spriteset_Map.prototype.update = function () {};
  const logs = [];
  assert.equal(mod.installHalfLightMask({ Spriteset_Map, Bitmap }, (m) => logs.push(m)), true);
  const ss = new Spriteset_Map();
  ss.update();
  const lm = ss.children[0];
  assert.equal(lm._maskBitmaps.multiply.width, 832, 'half width');
  assert.equal(lm._maskBitmaps.multiply.height, 450);
  const ctx = lm._maskBitmaps.multiply.context;
  ctx.setTransform(1, 0, 0, 2, 10, 20);
  ctx.resetTransform();
  const sets = lm._maskBitmaps.multiply.calls.filter((c) => c[0] === 'set');
  assert.deepEqual(sets.slice(-2), [['set', 0.5, 0, 0, 1, 5, 10], ['set', 0.5, 0, 0, 0.5, 0, 0]], 'transforms keep the half scale');
  lm._maskBitmaps.multiply.clear();
  assert.deepEqual(lm._maskBitmaps.multiply.calls.at(-1), ['clear', 0, 0, 1664, 900], 'clear covers the full-size area');
  lm._addSprite(0, 0, lm._maskBitmaps.multiply);
  assert.equal(lm._sprites.at(-1).scale.x, 2, 'shown at 2x');
  const lm2 = new Lightmask();
  assert.equal(lm2._maskBitmaps.additive.width, 832, 'new masks are half size too');
  assert.equal(logs.length, 1);
  console.log('[PASS] Community Lighting masks at half size');
}

// --- No GPU upload for a bitmap redrawn the same (redraw-skip.ts)
{
  // like the loader's CanvasNode: the native canvas is surface()
  class Native { constructor(w, h) { this.width = w; this.height = h; this.pixels = ''; this.gpu = false; } }
  class Canvas {
    constructor(w, h) { this._n = new Native(w, h); }
    surface() { return this._n; }
    get width() { return this._n.width; } set width(v) { this._n.width = v; }
    get height() { return this._n.height; } set height(v) { this._n.height = v; }
  }
  let uploads = 0;
  class BaseTexture { constructor(src) { this.resource = { source: src }; } update() { uploads++; return this; } }
  let renders = 0;
  class Renderer { render() { renders++; } }
  const Graphics = { frameCount: 0 };
  const rt = { Graphics, PIXI: { Renderer, BaseTexture } };
  const prevNative = globalThis.__drNative;
  let hashes = 0;
  globalThis.__drNative = { canvasHash: (c) => { hashes++; if (!(c instanceof Native) || c.gpu) return null; return [...`${c.width}x${c.height}:${c.pixels}`].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 1e9, 7); } };
  try {
    const logs = [];
    assert.equal(mod.installRedrawSkip({ PIXI: { Renderer } }), false, 'no BaseTexture: not installed');
    assert.equal(mod.installRedrawSkip(rt, (m) => logs.push(m)), true);
    const renderer = new Renderer();
    const cv = new Canvas(1152, 648);
    const bt = new BaseTexture(cv);
    const frame = (t, b = bt, c = cv, updates = 2) => {
      Graphics.frameCount++;
      const before = uploads;
      c._n.pixels = t;
      for (let i = 0; i < updates; i++) b.update();
      renderer.render();
      return uploads - before;
    };
    for (let i = 0; i < 3; i++) assert.ok(frame('HP 10') >= 1, 'uploads as usual until the texture is followed');
    assert.equal(mod.redrawSkipState(bt).followed, true, 'followed after updates in frames in a row');
    assert.equal(frame('HP 10'), 0, 'the same pixels: no upload');
    assert.equal(frame('HP 10'), 0);
    assert.equal(frame('HP 9'), 1, 'other pixels: one upload');
    assert.equal(frame('HP 9'), 0);
    assert.equal(mod.redrawSkipState(bt).skips, 3);
    assert.equal(logs.filter((m) => m.includes('same redraw: 1152x648')).length, 1, 'logged once');
    cv._n.gpu = true;
    assert.equal(frame('HP 9'), 1, 'no hash (GPU canvas): uploaded');
    cv._n.gpu = false;
    cv.width = 1000;
    assert.equal(frame('HP 9'), 1, 'resized: other hash, uploaded');
    bt.destroyed = true;
    assert.equal(frame('HP 9'), 0, 'destroyed: nothing uploaded');
    // a texture that changes every frame is let go after GIVE_UP uploads
    const ac = new Canvas(512, 512);
    const anim = new BaseTexture(ac);
    for (let i = 0; i < 3; i++) frame(`f${i}`, anim, ac);
    assert.equal(mod.redrawSkipState(anim).followed, true);
    for (let i = 0; i < mod.GIVE_UP; i++) frame(`g${i}`, anim, ac);
    assert.equal(mod.redrawSkipState(anim).followed, false, 'always different: let go');
    assert.ok(logs.some((m) => m.includes('512x512 bitmap changes every time')), 'letting go is logged');
    hashes = 0;
    assert.equal(frame('same', anim, ac, 1), 1);
    assert.equal(frame('same', anim, ac, 1), 1);
    assert.equal(hashes, 0, 'no hashing once let go');
    const sc = new Canvas(100, 100);
    const small = new BaseTexture(sc);
    for (let i = 0; i < 5; i++) frame('x', small, sc);
    assert.equal(mod.redrawSkipState(small).followed, false, 'small textures are not followed');
    const img = new BaseTexture({ width: 2000, height: 2000 });
    for (let i = 0; i < 5; i++) { Graphics.frameCount++; img.update(); }
    assert.equal(mod.redrawSkipState(img).followed, false, 'images (no canvas) are not followed');
    assert.ok(renders > 0);
  } finally {
    globalThis.__drNative = prevNative;
  }
  console.log('[PASS] No GPU upload for a bitmap redrawn the same');
}

// --- Plugin settings that cost too much on the Switch (plugin-params.ts)
{
  const plugins = [
    { name: 'LL_StandingPicture', status: true, parameters: { catheBootPicture: 'true', other: '1' } },
    { name: 'LL_StandingPicture', status: false, parameters: {} },
    { name: 'Other', status: true, parameters: { catheBootPicture: 'true' } },
  ];
  const changed = mod.relaxHeavyPluginSettings(plugins);
  assert.deepEqual(changed, ['LL_StandingPicture: catheBootPicture']);
  assert.equal(plugins[0].parameters.catheBootPicture, 'false');
  assert.equal(plugins[0].parameters.other, '1', 'other settings stay');
  assert.deepEqual(plugins[1].parameters, {}, 'disabled plugins stay');
  assert.equal(plugins[2].parameters.catheBootPicture, 'true', 'other plugins stay');
  const noParam = [{ name: 'LL_StandingPicture', status: true, parameters: {} }];
  mod.relaxHeavyPluginSettings(noParam);
  assert.equal(noParam[0].parameters.catheBootPicture, 'false', 'the default (on) is turned off too');
  const newer = [{ name: 'LL_StandingPicture', status: true, parameters: { catheBootPicture: 'false', bootCachePictures: 'true' } }];
  assert.deepEqual(mod.relaxHeavyPluginSettings(newer), ['LL_StandingPicture: bootCachePictures'], 'the newer name');
  assert.equal(newer[0].parameters.bootCachePictures, 'false');
  console.log('[PASS] LL_StandingPicture pictures loaded when first shown');
}

// --- MV: small image folders stay cached across ImageManager.clear (mv-image-keep.ts)
{
  class ImageCache { constructor() { this._items = {}; } get(k) { return this._items[k]?.bitmap ?? null; } add(k, b) { this._items[k] = { bitmap: b, key: k }; } }
  const bm = (ready = true) => ({ isReady: () => ready, isError: () => false });
  const IM = {
    _imageCache: new ImageCache(),
    loadNormalBitmap() {},
    clear() { this._imageCache = new ImageCache(); },
  };
  const logs = [];
  assert.equal(mod.installMvImageKeep(IM, (m) => logs.push(m)), false, 'needs the runtime object');
  assert.equal(mod.installMvImageKeep({ ImageManager: IM }, (m) => logs.push(m)), true);
  const skin = bm(), face = bm(), pic = bm(), loading = bm(false);
  IM._imageCache.add('img/system/Window.png:0', skin);
  IM._imageCache._items['img/system/Window.png:0'].reservationId = 7;
  IM._imageCache.add('img/faces/Actor1.png:0', face);
  IM._imageCache.add('img/pictures/Big.png:0', pic);
  IM._imageCache.add('img/characters/Walk.png:0', loading);
  IM.clear();
  assert.equal(IM._imageCache.get('img/system/Window.png:0'), skin, 'the window skin stays');
  assert.equal(IM._imageCache._items['img/system/Window.png:0'].reservationId, 7, 'with its reservation');
  assert.equal(IM._imageCache.get('img/faces/Actor1.png:0'), face);
  assert.equal(IM._imageCache.get('img/pictures/Big.png:0'), null, 'pictures are dropped like before');
  assert.equal(IM._imageCache.get('img/characters/Walk.png:0'), null, 'one still loading is dropped');
  assert.equal(logs.length, 1);
  console.log('[PASS] MV: window skins and sprite sheets stay cached across ImageManager.clear');
}

// --- Canvas helpers a plugin adds reach the OffscreenCanvas contexts too (browser-host.ts)
{
  class C2D {}
  class Off {}
  C2D.prototype.radialGradient = function () { return 'drawn'; };
  Off.prototype.fillRect = function () {};
  const rt = { CanvasRenderingContext2D: C2D, OffscreenCanvasRenderingContext2D: Off };
  mod.syncCanvas2DPluginPrototypes(rt);
  assert.equal(new Off().radialGradient(), 'drawn', 'OcRam_Lights: ctx.radialGradient on a bitmap context');
  console.log('[PASS] Plugin canvas helpers reach OffscreenCanvas contexts');
}

// --- A game's own 111_InputForm (xoForm) is kept; the standard one is replaced (mv-compat.ts)
{
  const prep = mod.createScriptPreparer();
  assert.equal(prep('js/plugins/111_InputForm.js', '(function(){ /* standard */ })();'), null, 'the standard plugin is skipped');
  assert.notEqual(prep('js/plugins/111_InputForm.js', '(function(){ window.xoForm = []; })();'), null, 'the game\'s own form runs');
  assert.equal(mod.createScriptPreparer(['111_InputForm'])('js/plugins/111_InputForm.js', 'window.xoForm = [];'), null, 'skipPlugins still wins');
  console.log('[PASS] A game\'s own 111_InputForm is kept');
}

// --- Map refresh for a variable that changes every frame (map-refresh.ts)
{
  let refreshes = 0;
  let needs = false;
  class Game_Map { requestRefresh() { needs = true; } refresh() { refreshes++; } update() { if (needs) { needs = false; this.refresh(); } } }
  class Game_Variables { setValue(id, v) { this._v = v; this.onChange(); } }
  Game_Variables.prototype.onChange = function() { $gameMap.requestRefresh(); };
  const rt = { Game_Map, Game_Variables, Graphics: { frameCount: 0 }, $dataMap: { events: [null, { pages: [{ conditions: { variableValid: true, variableId: 7 } }] }] },
    $dataSystem: { variables: [] } };
  rt.$gameMap = new Game_Map();
  const logs = [];
  assert.ok(mod.installMapRefreshThrottle(rt, (m) => logs.push(m)));
  assert.ok(!mod.installMapRefreshThrottle(rt), 'only once');
  const vars = new Game_Variables();
  const run = (frames, ids) => { const r0 = refreshes; for (let f = 0; f < frames; f++) { rt.Graphics.frameCount++; for (const id of ids) vars.setValue(id, f); rt.$gameMap.update(); } return refreshes - r0; };
  assert.equal(run(mod.HOT_STREAK - 1, [22]), mod.HOT_STREAK - 1, 'refreshed every frame until the variable proves to change every frame');
  const later = run(100, [22]);
  assert.ok(later >= 9 && later <= 11, `then about every ${mod.REFRESH_EVERY} frames (got ${later} in 100)`);
  assert.equal(run(40, [7]), 40, 'a variable in a page condition always refreshes');
  assert.equal(run(1, [22, 3]), 1, 'another variable refreshes at once (and counts for the pending one)');
  assert.match(logs[0], /variable 22 changes every frame/);
  // a plugin's own onChange: not touched
  class GV2 { setValue() {} }
  GV2.prototype.onChange = function() { $gameMap.requestRefresh(); someOtherThing(); };
  assert.equal(mod.installMapRefreshThrottle({ Game_Map, Game_Variables: GV2 }), false);
  console.log('[PASS] Map refresh for a variable that changes every frame');
}

// --- make-ftp-safe-pack.bat is make-ftp-safe.bat under another name (the name switches packing on)
{
  const a = readFileSync(resolve(loaderDir, '..', 'make-ftp-safe.bat'));
  const b = readFileSync(resolve(loaderDir, '..', 'make-ftp-safe-pack.bat'));
  assert.ok(a.equals(b), 'make-ftp-safe-pack.bat must be an identical copy of make-ftp-safe.bat');
  console.log('[PASS] make-ftp-safe-pack.bat = make-ftp-safe.bat');
}

// --- MV preload burst pacing (mv-preload-pace.ts)
{
  let requested = [];
  let truncates = 0;
  class ImageCache {
    constructor() { this._items = {}; }
    get(k) { return this._items[k]?.bitmap ?? null; }
    add(k, b) { this._items[k] = { key: k, bitmap: b }; this._truncateCache(); }
    reserve(k, b, id) { if (!this._items[k]) this._items[k] = { key: k, bitmap: b }; this._items[k].reservationId = id; }
    _truncateCache() { truncates++; }
    isReady() { return Object.values(this._items).every((it) => it.bitmap.isReady()); }
  }
  class Bitmap {
    constructor() { this._loadingState = 'none'; this._url = ''; this._loadListeners = []; }
    static load(url) {
      const b = new Bitmap();
      b._decodeAfterRequest = true;
      b._requestImage(url);
      return b;
    }
    _requestImage(url) { this._url = url; this._loadingState = 'requesting'; requested.push(url); }
    _onLoad() { this._loadingState = 'loaded'; }
    _onError() { this._loadingState = 'error'; }
    decode() { if (this._loadingState === 'pending') this._requestImage(this._url); }
    addLoadListener(fn) { this._loadListeners.push(fn); }
    isReady() { return this._loadingState === 'loaded'; }
  }
  const cache = new ImageCache();
  const IM = {
    _imageCache: cache,
    _generateCacheKey(path, hue) { return `${path}:${hue}`; },
    loadNormalBitmap(path, hue) {
      const k = this._generateCacheKey(path, hue);
      let b = this._imageCache.get(k);
      if (!b) { b = Bitmap.load(path); this._imageCache.add(k, b); }
      else if (!b.isReady()) { b.decode(); }
      return b;
    },
    reserveNormalBitmap(path, hue, id) {
      const b = this.loadNormalBitmap(path, hue);
      this._imageCache.reserve(this._generateCacheKey(path, hue), b, id);
      return b;
    },
    clear() { this._imageCache = new ImageCache(); },
    isReady() { return this._imageCache.isReady(); },
  };
  const rt = {
    ImageManager: IM,
    ImageCache,
    Bitmap,
    Graphics: { frameCount: 10 },
    SceneManager: { _sceneStarted: true, updateMain() {} },
  };
  const logs = [];
  assert.ok(mod.installMvPreloadPace(rt, (m) => logs.push(m)));
  assert.ok(!mod.installMvPreloadPace(rt), 'only once');
  // Burst of 20 uncached reservations in one frame: first BURST_THRESHOLD start immediately, rest queued
  const bmps = [];
  for (let i = 0; i < 20; i++) bmps.push(IM.reserveNormalBitmap(`img/pictures/p${i}.png`, 0, 1));
  assert.equal(requested.length, mod.BURST_THRESHOLD, 'only first BURST_THRESHOLD start immediately');
  assert.equal(IM.__drPreloadPaceState().queued, 20 - mod.BURST_THRESHOLD, 'remaining queued');
  assert.equal(truncates, mod.BURST_THRESHOLD, '_truncateCache throttled during burst');
  assert.match(logs[0], /MV preload bursts paced/);
  // Queued speculative preloads must NOT block ImageManager.isReady() once the non-queued ones finish
  for (let i = 0; i < mod.BURST_THRESHOLD; i++) bmps[i]._onLoad();
  assert.equal(IM.isReady(), true, 'queued speculative preloads do not stall ImageManager.isReady()');
  // Immediate promotion when actually loaded outside reserveNormalBitmap
  const promoIdx = 15;
  IM.loadNormalBitmap(`img/pictures/p${promoIdx}.png`, 0);
  assert.ok(requested.includes(`img/pictures/p${promoIdx}.png`), 'promoted immediately on real load');
  // Frame drain starts at most MAX_IN_FLIGHT
  rt.SceneManager.updateMain();
  assert.equal(IM.__drPreloadPaceState().inFlight, mod.MAX_IN_FLIGHT);
  assert.equal(truncates, mod.BURST_THRESHOLD + 1, 'deferred _truncateCache ran once on next frame');
  // In-flight background preloads must STILL not block ImageManager.isReady() (e.g. CG Show Picture waitMode)
  bmps[promoIdx]._onLoad();
  assert.equal(IM.isReady(), true, 'in-flight background preloads do not stall ImageManager.isReady()');
  // Promoting an already in-flight background preload makes ImageManager.isReady() wait for THAT specific image
  IM.loadNormalBitmap(`img/pictures/p${mod.BURST_THRESHOLD}.png`, 0);
  assert.equal(IM.isReady(), false, 'promoted in-flight bitmap DOES block ImageManager.isReady() until loaded');
  bmps[mod.BURST_THRESHOLD]._onLoad();
  assert.equal(IM.isReady(), true, 'ready again once promoted bitmap finishes');
  // ImageManager.clear() drops remaining queued preloads
  IM.clear();
  assert.equal(IM.__drPreloadPaceState().queued, 0, 'clear() drops stale queued preloads');
  console.log('[PASS] MV preload burst pacing (mv-preload-pace.ts)');
}

// --- MZ identity ColorMatrixFilter auto-bypass (filter-bypass.ts)
{
  const idMat = [1,0,0,0,0, 0,1,0,0,0, 0,0,1,0,0, 0,0,0,1,0];
  class ColorMatrixFilter {
    constructor() {
      this.enabled = true;
      this.uniforms = { m: idMat.slice(), uAlpha: 1 };
    }
    get matrix() { return this.uniforms.m; }
    set matrix(v) { this.uniforms.m = v; }
    get alpha() { return this.uniforms.uAlpha; }
    set alpha(v) { this.uniforms.uAlpha = v; }
    _loadMatrix(m) { this.uniforms.m = m.slice(); }
    brightness(b) { this._loadMatrix([b,0,0,0,0, 0,b,0,0,0, 0,0,b,0,0, 0,0,0,1,0]); }
    reset() { this._loadMatrix(idMat); }
  }
  class Container {
    constructor() { this.filters = null; }
    renderAdvanced() {}
  }
  const rt = { PIXI: { filters: { ColorMatrixFilter }, Container } };
  const logs = [];
  assert.ok(mod.installColorMatrixBypass(rt, (m) => logs.push(m)));
  assert.ok(!mod.installColorMatrixBypass(rt), 'only once');
  const f = new ColorMatrixFilter();
  const c = new Container();
  c.filters = [f];
  assert.equal(f.enabled, true, 'starts enabled before first renderAdvanced or mutation');
  c.renderAdvanced({});
  assert.equal(f.enabled, false, 'auto-disabled on first render when identity');
  assert.match(logs[0], /identity ColorMatrixFilter bypassed/);
  f.brightness(0.4);
  assert.equal(f.enabled, true, 're-enabled when brightness becomes non-identity');
  f.brightness(1.0);
  assert.equal(f.enabled, false, 'auto-disabled again when brightness returns to 1.0');
  // Explicit user disable must be preserved when matrix changes
  f.brightness(0.5);
  f.enabled = false;
  f.brightness(0.3);
  assert.equal(f.enabled, false, 'explicitly disabled filter stays disabled');
  console.log('[PASS] MZ identity ColorMatrixFilter auto-bypass (filter-bypass.ts)');
}

// --- MZ Window_CustomHUD unchanged periodic redraw skip (hud-refresh-skip.ts)
{
  let refreshes = 0;
  let vars = { 5: 1, 8: 0 };
  let sws = { 6: false };
  class Window_CustomHUD {
    constructor() { this._elements = []; this._timer = 0; }
    drawCustomHStatus() {}
    refresh() { refreshes++; this.drawCustomHStatus(); }
    updateContent() { this.refresh(); }
  }
  class Scene_Map {
    createCustomHUD() { this._customHudWindow = new Window_CustomHUD(); }
  }
  const rt = {
    Scene_Map,
    $gameVariables: { value(id) { return vars[id] ?? 0; } },
    $gameSwitches: { value(id) { return Boolean(sws[id]); } },
    $dataSystem: { locale: 'zh-CN' },
    ImageManager: { loadPicture() { return { isReady: () => true }; } },
  };
  const logs = [];
  assert.ok(mod.installHudRefreshSkip(rt, (m) => logs.push(m)));
  const scene = new Scene_Map();
  scene.createCustomHUD();
  const win = scene._customHudWindow;
  win.updateContent();
  assert.equal(refreshes, 1, 'first refresh runs');
  win.updateContent();
  win.updateContent();
  assert.equal(refreshes, 1, 'unchanged periodic refreshes are skipped');
  assert.match(logs[0], /Window_CustomHUD: unchanged periodic redraws skipped/);
  vars[8] = 2; // lustLevel changed
  win.updateContent();
  assert.equal(refreshes, 2, 'refreshes immediately when a variable changes');
  sws[6] = true; // night switched on
  win.updateContent();
  assert.equal(refreshes, 3, 'refreshes immediately when day/night switch changes');
  win.refresh();
  assert.equal(refreshes, 4, 'direct refresh() outside updateContent() always runs');
  // HUD texts use the plugin's own codes ({V12}, {V13:pad3}, {S20?a:b}) and drawTextEx's \V[n]: all watched
  const win2 = new Window_CustomHUD();
  win2._elements = [{ Content: 'Gold {V12} / {V13:pad3}' }, { Content: '{S20?Open:Closed}' }, { Content: 'x \\V[14]' }];
  Object.setPrototypeOf(win2, Window_CustomHUD.prototype);
  const before = refreshes;
  win2.updateContent(); win2.updateContent();
  assert.equal(refreshes, before + 1, 'second unchanged refresh skipped');
  for (const [k, set] of [[12, () => { vars[12] = 7; }], [13, () => { vars[13] = 8; }], [20, () => { sws[20] = true; }], [14, () => { vars[14] = 9; }]]) {
    const n = refreshes;
    set();
    win2.updateContent();
    assert.equal(refreshes, n + 1, `a change of ${k} shown in a HUD text redraws it`);
  }
  const win3 = new Window_CustomHUD();
  win3._elements = [{ Content: 'Leader \\N[1]' }];
  const n3 = refreshes;
  win3.updateContent(); win3.updateContent();
  assert.equal(refreshes, n3 + 2, 'texts with names are never skipped');
  console.log('[PASS] MZ Window_CustomHUD unchanged periodic redraw skip (hud-refresh-skip.ts)');
}

// --- MZ DCP_MapUI drawDcpHud unchanged redraw skip (hud-refresh-skip.ts)
{
  let draws = 0;
  let gold = 100;
  let clock = '08:00';
  let arousal = 10;
  class Scene_Map {
    constructor() { this._dcpHud = { bitmap: {} }; }
    drawDcpHud() { draws++; }
  }
  const rt = {
    Scene_Map,
    DCPNative: {
      active: () => true,
      ACTORS: { hero: 1, heroine: 2 },
      itemCount: () => 3,
      itemLimit: () => 10,
      model: {
        get noelArousal() { return arousal; },
        heroes: [],
        state: {
          revision: 1, turn: 1, day: 1, headerNoelAdjacent: false,
          hero: { name: 'Hero', hp: 50, maxHp: 50 },
          heroine: { name: 'Noel', hp: 40, maxHp: 40, status: 'active' },
          noelStatus: { depravity: 0 },
        },
      },
    },
    DCPDailyLife: { isSleepFastForwarding: () => false, displayedDay: () => 1, clockText: () => clock },
    DCPMapUI: { headerFace: () => ({ bitmap: { isReady: () => true } }) },
    $gameActors: { actor: () => ({ level: 5, mp: 20, mmp: 20, tp: 0 }) },
    $gameParty: { gold: () => gold },
  };
  const logs = [];
  assert.ok(mod.installHudRefreshSkip(rt, (m) => logs.push(m)));
  const scene = new Scene_Map();
  scene.drawDcpHud();
  scene.drawDcpHud();
  scene.drawDcpHud();
  assert.equal(draws, 1, 'unchanged drawDcpHud skipped');
  assert.match(logs[0], /DCP_MapUI: unchanged drawDcpHud redraws skipped/);
  clock = '08:05';
  scene.drawDcpHud();
  assert.equal(draws, 2, 'redraws immediately when clock changes');
  gold = 150;
  scene.drawDcpHud();
  assert.equal(draws, 3, 'redraws immediately when gold changes');
  arousal = 20;
  scene.drawDcpHud();
  scene.drawDcpHud();
  assert.equal(draws, 5, 'keeps animating during arousal/depravity meter gain window');
  console.log('[PASS] MZ DCP_MapUI drawDcpHud unchanged redraw skip (hud-refresh-skip.ts)');
}

// --- MV: event pictures are not loaded ahead, missing pictures are empty (mv-image-requests.ts)
{
  const make = () => {
    const loads = [];
    const timers = [];
    const setTimeout = (fn) => timers.push(fn);
    const errors = [];
    const Graphics = { printLoadingError: (u) => errors.push(u) };
    const SceneManager = { stop() { errors.push('stopped'); } };
    const ResourceHandler = { _reloaders: [], _defaultRetryInterval: [500, 1000, 3000] };
    ResourceHandler.createLoader = function(url, retryMethod, resignMethod, retryInterval) {
      retryInterval = retryInterval || this._defaultRetryInterval;
      var reloaders = this._reloaders;
      var retryCount = 0;
      return function() {
        if (retryCount < retryInterval.length) {
          setTimeout(retryMethod, retryInterval[retryCount]);
          retryCount++;
        } else {
          if (resignMethod) resignMethod();
          if (url) { Graphics.printLoadingError(url); SceneManager.stop(); }
        }
      };
    };
    function Bitmap() {}
    Bitmap._reuseImages = [];
    Bitmap.request = (url) => Object.assign(new Bitmap(), { _url: url, _loadingState: 'pending', _loadListeners: [] });
    Bitmap.load = (url) => {
      const b = Object.assign(new Bitmap(), { _loadListeners: [], _decodeAfterRequest: true });
      b._requestImage(url);
      return b;
    };
    const BP = Bitmap.prototype;
    BP.isReady = function() { return this._loadingState === 'loaded' || this._loadingState === 'none'; };
    BP.addLoadListener = function(l) { if (!this.isReady()) this._loadListeners.push(l); else l(this); };
    BP._callLoadListeners = function() { while (this._loadListeners.length) this._loadListeners.shift()(this); };
    BP._renewCanvas = () => {};
    BP._createBaseTexture = () => {};
    BP._setDirty = () => {};
    BP._createCanvas = function(w, h) { this.size = [w, h]; };
    BP.rotateHue = function(h) { this.hue = h; };
    BP._requestImage = function(url) {
      loads.push(url);
      this._image = { width: 9, removeEventListener() {}, addEventListener() {} };
      if (this._decodeAfterRequest && !this._loader) {
        this._loader = ResourceHandler.createLoader(url, this._requestImage.bind(this, url), () => {});
      }
      this._url = url;
      this._loadingState = 'requesting';
    };
    BP._clearImgInstance = function() { this._image = null; };
    BP._onLoad = function() {
        this._image.removeEventListener('load', this._loadListener);
        this._renewCanvas();
        switch(this._loadingState){
            case 'requesting':
                this._loadingState = 'requestCompleted';
                if(this._decodeAfterRequest){
                    this.decode();
                }else{
                    this._loadingState = 'purged';
                    this._clearImgInstance();
                }
                break;
        }
    };
    BP.decode = function() {
      switch (this._loadingState) {
        case 'requestCompleted': this._loadingState = 'loaded'; this._callLoadListeners(); break;
        case 'pending': case 'purged': case 'error': this._decodeAfterRequest = true; this._requestImage(this._url); break;
      }
    };
    BP.startRequest = function(){
        if(this._loadingState === 'pending'){
            this._decodeAfterRequest = false;
            this._requestImage(this._url);
        }
    };
    const ImageManager = {
      items: {},
      queued: 0,
      _generateCacheKey: (p, h) => `${p}:${h}`,
    };
    ImageManager._imageCache = { get: (k) => ImageManager.items[k] || null, add: (k, b) => { ImageManager.items[k] = b; } };
    ImageManager._requestQueue = { enqueue: () => { ImageManager.queued++; }, raisePriority() {} };
    ImageManager.requestNormalBitmap = function(path, hue){
        var key = this._generateCacheKey(path, hue);
        var bitmap = this._imageCache.get(key);
        if(!bitmap){
            bitmap = Bitmap.request(path);
            bitmap.addLoadListener(function(){
                bitmap.rotateHue(hue);
            });
            this._imageCache.add(key, bitmap);
            this._requestQueue.enqueue(key, bitmap);
        }else{
            this._requestQueue.raisePriority(key);
        }

        return bitmap;
    };
    return { rt: { Bitmap, ImageManager, ResourceHandler }, loads, timers, errors, Bitmap, ImageManager };
  };

  const g = make();
  assert.equal(mod.installMvRequestSkip(g.rt), true);
  for (let i = 0; i < 400; i++) g.ImageManager.requestNormalBitmap(`img/pictures/${i}.png`, 0);
  assert.equal(g.loads.length, 0, 'nothing is loaded ahead');
  assert.equal(Object.keys(g.ImageManager.items).length, 0, 'and the cache stays small');
  const held = g.ImageManager.requestNormalBitmap('img/faces/a.png', 30);
  held.decode();
  assert.deepEqual(g.loads, ['img/faces/a.png'], 'a requested picture still loads when it is needed');
  held._onLoad();
  assert.equal(held.isReady(), true);
  assert.equal(held.hue, 30, 'with its hue');
  assert.notEqual(g.ImageManager.requestNormalBitmap('img/faces/a.png', 30), held, 'a loaded one is not handed out again');
  const own = g.Bitmap.request('img/x.png');
  own.startRequest();
  assert.equal(own._loadingState, 'purged');
  own.decode();
  assert.equal(g.loads.at(-1), 'img/x.png');

  const keeps = make();
  keeps.Bitmap.prototype._onLoad = function() { this._loadingState = 'requestCompleted'; };
  assert.equal(mod.installMvRequestSkip(keeps.rt), false, 'a game that keeps finished requests is left alone');

  const m = make();
  mod.installMvMissingImages(m.rt, (p) => p === 'img/pictures/there.png' || p === 'img/pictures/enc.rpgmvp');
  const gone = m.Bitmap.load('img/battlebacks2/gone.png');
  let told = 0;
  gone.addLoadListener(() => told++);
  gone._loader();
  assert.equal(gone.isReady(), true, 'a missing picture counts as loaded');
  assert.deepEqual(gone.size, [1, 1]);
  assert.equal(told, 1);
  for (const url of ['img/pictures/there.png', 'img/pictures/enc.png', 'data/a.png']) {
    const b = m.Bitmap.load(url);
    for (let i = 0; i < 4; i++) b._loader();
    assert.equal(b.isReady(), false);
  }
  assert.deepEqual(m.errors, ['img/pictures/there.png', 'stopped', 'img/pictures/enc.png', 'stopped', 'data/a.png', 'stopped'], 'other errors are reported as before');
  console.log('[PASS] MV event pictures load when shown, missing pictures are empty (mv-image-requests.ts)');
}

// --- MZ: js/main.js `main` object (mz-main-object.ts), video frames (video-frame-skip.ts)
{
  const order = [];
  const rt = { SceneManager: { run: (s) => order.push(s) }, Scene_Boot: 'boot' };
  const obj = mod.installMainObject(rt);
  assert.equal(obj.hooked(), false);
  const old = rt.main.onEffekseerLoad;
  rt.main.onEffekseerLoad = function() { order.push('plugin'); old.apply(this, arguments); };
  assert.equal(obj.hooked(), true);
  obj.start();
  assert.deepEqual(order, ['plugin', 'boot'], 'a plugin hook runs before the game starts');
  const mine = {};
  mod.installMainObject({ main: mine });

  let uploads = 0;
  class Base { upload() { uploads++; return true; } }
  const vrt = { PIXI: { resources: { BaseImageResource: Base } } };
  assert.equal(mod.installVideoFrameSkip(vrt), true);
  const res = new Base();
  const video = { nativeVideo: {}, frameNumber: 1 };
  res.source = video;
  const base = { realWidth: 4, realHeight: 4 };
  const tex = { width: 4, height: 4 };
  const up = () => { const n = uploads; res.upload(null, base, tex); return uploads - n; };
  assert.equal(up(), 1);
  assert.equal(up(), 0, 'same frame: not uploaded again');
  video.frameNumber = 2;
  assert.equal(up(), 1);
  video.nativeVideo = {};
  assert.equal(up(), 1, 'another video');
  tex.width = 5;
  assert.equal(up(), 1, 'another size');
  tex.width = 4;
  assert.equal(res.upload(null, base, { width: 4, height: 4 }), true);
  assert.equal(uploads, 5, 'another texture');
  video.frameNumber = -1;
  assert.equal(up() + up(), 2, 'unknown frame number: always');
  res.source = {};
  assert.equal(up() + up(), 2, 'pictures: always');
  console.log('[PASS] MZ main object for plugins, only new video frames uploaded');
}

// --- MV memory cleanup: when (gc-policy.ts)
{
  const s = (o) => ({ now: 100000, lastGcAt: 60000, lastGcMs: 100, grownMiB: 0, imageMiB: 0, ...o });
  assert.equal(mod.gcBetweenScenes(s({})), false);
  assert.equal(mod.gcBetweenScenes(s({ lastGcAt: 50000 })), true, 'every 45 s');
  assert.equal(mod.gcBetweenScenes(s({ imageMiB: 600 })), true);
  assert.equal(mod.gcBetweenScenes(s({ grownMiB: 60 })), false);
  assert.equal(mod.gcBetweenScenes(s({ grownMiB: 60, lastGcMs: 350 })), true, 'slow ones use every black moment');
  assert.equal(mod.gcBetweenScenes(s({ grownMiB: 60, lastGcMs: 350, lastGcAt: 95000 })), false);
  assert.equal(mod.gcDuringPlay(s({ grownMiB: 60 }), true), true);
  assert.equal(mod.gcDuringPlay(s({ grownMiB: 60 }), false), false);
  assert.equal(mod.gcDuringPlay(s({ grownMiB: 60, lastGcMs: 350 }), true), false, 'a slow one waits for the next map');
  assert.equal(mod.gcDuringPlay(s({ grownMiB: 150, lastGcMs: 350 }), true), true);
  assert.equal(mod.gcDuringPlay(s({ imageMiB: 1400 }), false), false, 'no stop in the middle of a scene');
  assert.equal(mod.gcDuringPlay(s({ imageMiB: 2100, lastGcAt: 99000 }), false), true, 'before memory runs out: always');
  assert.equal(mod.gcDuringPlay(s({ video: true }), true), true);
  console.log('[PASS] MV memory cleanup between scenes (gc-policy.ts)');
}

// --- MZ: standing events and far sprites (still-events.ts); equality with the real scripts is checked separately
{
  assert.equal(mod.installStillEvents({ Game_Event: function () {} }), false, 'not the shipped functions: left alone');
  assert.equal(mod.farSpriteCheck({ Sprite_Character: function () {}, Game_Event: function () {} }), null);
  const table = { 'Sprite.update': 'function(){for(childofthis.children){if(child.update){child.update();}}}' };
  function Sprite() {}
  Sprite.prototype.update = function () { for (const child of this.children) { if (child.update) { child.update(); } } };
  assert.deepEqual(mod.changedFunctions({ Sprite }, table), []);
  Sprite.prototype.update = function () { this.other(); };
  assert.deepEqual(mod.changedFunctions({ Sprite }, table), ['Sprite.update']);
  Sprite.prototype.update.__drSameAsStock = true; // mz-compat's faster Sprite.update
  assert.deepEqual(mod.changedFunctions({ Sprite }, table), []);
  console.log('[PASS] MZ standing events: only with the shipped functions (still-events.ts)');
}

// --- MZ DCP_BattleUI: battle screen only redrawn when something changed (battle-ink.ts)
{
  let done = []; // what really reached the canvas
  const ctx = { globalAlpha: 1, save() { done.push('ctx.save'); } };
  class Bitmap {
    constructor() {
      Object.assign(this, { width: 1152, height: 648, fontFace: 'a', fontSize: 20, fontBold: false, fontItalic: false,
        textColor: '#fff', outlineColor: '#000', outlineWidth: 0, _paintOpacity: 255 });
    }
    get context() { return ctx; }
    get canvas() { return {}; }
    clear() { done.push('clear'); }
    fillRect(...a) { done.push(`fill ${a.join()}`); }
    strokeRect(...a) { done.push(`stroke ${a.join()}`); }
    drawText(t, ...a) { done.push(`text ${DCP._bypassDrawTextTr ? t : `${t}/${locale}`} ${this.fontSize} ${this.textColor} ${a.join()}`); }
    measureTextWidth(t) { return this.context.globalAlpha * String(t).length * this.fontSize; }
    blt(...a) { done.push(`blt ${a.join()}`); }
  }
  let locale = 'en';
  const DCP = { _bypassDrawTextTr: false, locale: () => locale };
  const game = { hp: 50, glow: false, blt: false, fail: false };
  let sprites = 0;
  class BattleView {
    constructor() { this.ink = { bitmap: new Bitmap() }; }
    drawBattle() {
      const b = this.ink.bitmap;
      sprites++;
      b.clear();
      b.fontSize = 16; b.textColor = game.hp < 20 ? 'red' : 'white';
      b.drawText(`HP ${game.hp}`, 0, 0, b.measureTextWidth('HP'), 20, 'left');
      DCP._bypassDrawTextTr = true;
      b.drawText('Name', 0, 30, 100, 20);
      DCP._bypassDrawTextTr = false;
      const c = b.context; // taken in every frame, used only while a meter glows
      if (game.glow) { c.save(); c.globalAlpha = 0.5; }
      b.fillRect(0, 0, 5, 5, 'x');
      if (game.blt) b.blt(1, 2);
      b.fontSize = 11;
      if (game.fail) throw new Error('plugin');
    }
  }
  class Scene_Map {
    constructor() { this._dcpBattleView = new BattleView(); }
    update() { this._dcpBattleView.drawBattle(); }
  }
  const logs = [];
  assert.equal(mod.installBattleInkSkip({ Scene_Map }, () => {}), false, 'other games are left alone');
  assert.ok(mod.installBattleInkSkip({ Scene_Map, DCP, DCPNative: {}, DCPMapUI: {} }, (m) => logs.push(m)));
  const scene = new Scene_Map();
  const b = scene._dcpBattleView.ink.bitmap;
  const frame = () => { done = []; scene.update(); return done; };
  const full = ['clear', 'text HP 50/en 16 white 0,0,32,20,left', 'text Name 16 white 0,30,100,20', 'fill 0,0,5,5,x'];
  assert.deepEqual(frame(), full, 'the first frame is drawn, each text with its own font and translation state');
  assert.equal(b.fontSize, 11, 'the bitmap keeps the settings the game made last');
  assert.deepEqual(frame(), [], 'the same frame is not drawn again');
  assert.equal(sprites, 2, 'the rest of drawBattle still runs');
  assert.match(logs[0], /DCP_BattleUI: battle screen only redrawn/);
  assert.deepEqual(Object.keys(Object.getOwnPropertyDescriptors(b)).filter((k) => /clear|Rect|Text$|context|canvas|Width$/.test(k)), ['outlineWidth'], 'nothing is left on the bitmap');
  game.hp = 10;
  assert.equal(frame()[1], 'text HP 10/en 16 red 0,0,32,20,left', 'a change is drawn at once');
  assert.deepEqual(frame(), []);
  locale = 'ko';
  assert.equal(frame()[1], 'text HP 10/ko 16 red 0,0,32,20,left', 'another language is drawn');
  game.glow = true;
  for (let i = 0; i < 2; i++) {
    ctx.globalAlpha = 1;
    assert.deepEqual(frame().map((x) => x.split(' ')[0]), ['clear', 'text', 'text', 'ctx.save', 'fill'], 'canvas effects: drawn in every frame, in order');
    assert.equal(ctx.globalAlpha, 0.5, 'and on the real canvas');
  }
  ctx.globalAlpha = 1;
  game.glow = false;
  assert.equal(frame().length, 4, 'drawn once after the effect');
  assert.deepEqual(frame(), []);
  game.blt = true;
  assert.deepEqual(frame().slice(-1), ['blt 1,2']);
  assert.equal(frame().length, 5, 'pictures are not compared: always drawn');
  game.blt = false;
  frame();
  game.fail = true;
  assert.throws(() => frame(), /plugin/);
  assert.ok(!Object.hasOwn(b, 'clear') && !Object.hasOwn(b, 'context'), 'an error in the plugin leaves the bitmap usable');
  game.fail = false;
  assert.equal(frame().length, 4, 'and the next frame is drawn');
  const ownClear = () => { done.push('own clear'); };
  b.clear = ownClear;
  game.hp = 30;
  assert.equal(frame()[0], 'own clear', "a bitmap's own method is used");
  frame();
  assert.equal(b.clear, ownClear, 'and kept');
  delete b.clear;
  let drawn = 0;
  for (let i = 0; i < mod.REDRAW_EVERY + 1; i++) drawn += frame().length ? 1 : 0;
  assert.equal(drawn, 1, 'drawn anyway once in a while');
  console.log('[PASS] MZ DCP_BattleUI battle screen redraw skip (battle-ink.ts)');
}

// --- MV SRD_BattleStatusCustomizer: boxes only redrawn when something in them changed (status-ink.ts)
{
  // A small canvas of cells: what is painted last wins, so a wrong partial redraw shows.
  class Bitmap {
    constructor() {
      Object.assign(this, { width: 40, height: 30, fontFace: 'a', fontSize: 4, fontItalic: false, textColor: '#fff',
        outlineColor: '#000', outlineWidth: 0, paintOpacity: 255, cells: new Map(), calls: 0 });
    }
    get context() { return this; }
    put(x, y, w, h, v) { this.calls++; for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) this.cells.set(`${i},${j}`, `${v}@${this.paintOpacity}`); }
    clear() { this.calls++; this.cells.clear(); }
    fillRect(x, y, w, h, c) { this.put(x, y, w, h, c); }
    gradientFillRect(x, y, w, h, a, c) { for (let i = 0; i < w; i++) this.put(x + i, y, 1, h, `${a}${c}${(i / w).toFixed(3)}`); }
    drawText(t, x, y, w, lh) { if (t !== undefined) this.put(x, y + 1, String(t).length, lh - 2, `${t}${this.fontFace}${this.textColor}`); }
    blt(s, sx, sy, sw, sh, x, y) { if (s.isReady()) this.put(x, y, sw, sh, `${s._url}${sx}`); }
  }
  const picture = (url) => ({ _url: url, ready: true, width: 99, isReady() { return this.ready; } });
  const face = picture('face'), icons = picture('icons');
  const make = (over = {}) => {
    function Window_BattleStatusUpgrade() { this.contents = new Bitmap(); this._actor = { hp: 90, atb: 5, face: 0, icons: [] }; }
    Window_BattleStatusUpgrade.prototype.refresh = function() {
      this.contents.clear();
      this._checkForRefresh = [];
      if(this._actor) this.drawItem();
    };
    Window_BattleStatusUpgrade.prototype.drawItem = function() {
      const c = this.contents, a = this._actor;
      c.blt(face, a.face, 0, 14, 14, 2, 0);
      c.fillRect(0, 15, 40, 6, '#000000');
      c.fontFace = 'g'; c.textColor = a.hp < 20 ? 'red' : '#fff';
      c.drawText(a.hp, 2, 14, 10, 6);
      c.fillRect(0, 22, 40, 6, '#000000');
      c.fillRect(1, 23, 38, 4, over.back ?? '#111111');
      if (a.atb) c.gradientFillRect(1, 23, a.atb, 4, 'x', 'y');
      c.drawText(undefined, 1, 23, 10, 6);
      a.icons.forEach((n, i) => c.blt(icons, n, 0, 3, 3, 4 + i * 4, over.iconY ?? 8));
      if (a.glow) c.context.put(0, 0, 1, 1, 'glow');
    };
    Object.assign(Bitmap.prototype, { drawText: over.drawText ?? Bitmap.prototype.drawText });
    const rt = { Window_BattleStatusUpgrade }, logs = [];
    const plain = new Window_BattleStatusUpgrade(), plainRefresh = Window_BattleStatusUpgrade.prototype.refresh;
    const ok = mod.installStatusInk(rt, (m) => logs.push(m));
    const win = new Window_BattleStatusUpgrade();
    const tick = (change = {}) => {
      Object.assign(win._actor, change); Object.assign(plain._actor, change);
      const n = win.contents.calls;
      win.refresh(); plainRefresh.call(plain);
      assert.deepEqual([...win.contents.cells].sort(), [...plain.contents.cells].sort(), JSON.stringify(change));
      assert.ok(!Object.hasOwn(win.contents, 'drawText') && !Object.hasOwn(win.contents, 'context'), 'bitmap left as it was');
      return win.contents.calls - n;
    };
    return { ok, tick, win, logs, rt };
  };
  const st = mod.statusInkStats;
  const reset = () => { st.full = st.partial = st.skipped = st.direct = 0; };
  let g = make();
  assert.equal(g.ok, true);
  assert.equal(mod.installStatusInk(g.rt), false, 'only once');
  reset();
  assert.ok(g.tick() > 5);
  assert.equal(g.tick(), 0, 'the same: nothing drawn');
  assert.equal(g.tick({ atb: 6 }), 7, 'longer bar: background and bar only');
  g.tick({ atb: 3 });
  assert.deepEqual([st.full, st.partial, st.skipped], [1, 2, 1], 'shorter bar too');
  for (const c of [{ hp: 80 }, { hp: 10 }, { face: 14 }, { icons: [1] }, { icons: [1, 2] }, { icons: [] }, { atb: 0 }, { atb: 9 }]) g.tick(c);
  assert.equal(st.partial, 2, 'anything else is drawn in full');
  assert.equal(st.full, 9);
  face.ready = false; g.tick(); face.ready = true; g.tick();
  assert.equal(st.full, 11, 'a picture that arrives is drawn');
  g.tick({ glow: true }); assert.equal(st.direct, 1); g.tick({ glow: false }); g.tick();
  reset();
  for (let i = 0; i <= mod.STATUS_REDRAW_EVERY; i++) g.tick();
  assert.equal(st.full, 1, 'redrawn now and then anyway');
  // an icon on the bar, or a background that lets things through: no partial redraw
  for (const over of [{ iconY: 22 }, { back: 'rgba(0,0,0,0.5)' }]) {
    g = make(over); reset();
    g.tick({ icons: [1], atb: 5 }); g.tick({ atb: 8 });
    // the outer background still covers the bar in the second case, but it is not the one right below
    assert.equal(st.partial, 0);
  }
  // drawText that changes the font: texts after it would be measured with the wrong one, so it is switched off
  const text = Bitmap.prototype.drawText;
  g = make({ drawText(...a) { this.fontFace = 'lang'; text.apply(this, a); } });
  const n = st.full;
  g.tick(); g.tick(); g.tick();
  assert.ok(st.full <= n + 1 && /in full every time/.test(g.logs[0]));
  Bitmap.prototype.drawText = text;
  // another version of the plugin stays as it is
  const other = { Window_BattleStatusUpgrade: function() {} };
  other.Window_BattleStatusUpgrade.prototype.refresh = function() { this.contents.clear(); this.drawItem(); };
  assert.equal(mod.installStatusInk(other), false);
  assert.ok(readFileSync(join(loaderDir, 'src/main.ts'), 'utf8').includes('installStatusInk(runtime, log)'));
  // the status window that is not on the screen
  const seen = [];
  const hid = { SRD: { BattleStatusCustomizer: { statusVisible: false } }, Window_BattleStatus: class { redrawATB() { seen.push(this.n); } } };
  assert.equal(mod.installHiddenStatusSkip(hid), true);
  const w1 = Object.assign(new hid.Window_BattleStatus(), { n: 1, parent: null }), w2 = Object.assign(new hid.Window_BattleStatus(), { n: 2, parent: {} });
  w1.redrawATB(); w2.redrawATB();
  assert.deepEqual(seen, [2]);
  assert.equal(mod.installHiddenStatusSkip({ Window_BattleStatus: class { redrawATB() {} } }), false, 'only with that plugin');
  // text colors
  let reads = 0, tone = 'a';
  function Window_Base() {}
  Window_Base.prototype.textColor = function(n) {
    var px = 96 + (n % 8) * 12 + 6;
    var py = 144 + Math.floor(n / 8) * 12 + 6;
    return this.windowskin.getPixel(px, py);
  };
  assert.equal(mod.installTextColorCache({ Window_Base }), true);
  const skin = { _url: 'img/system/Window.png', ready: false, isReady() { return this.ready; }, _setDirty() {}, getPixel(x, y) { reads++; return `${tone}${x},${y}`; } };
  const wb = Object.assign(new Window_Base(), { windowskin: skin });
  wb.textColor(1); wb.textColor(1); assert.equal(reads, 2, 'not kept while the picture loads');
  skin.ready = true;
  assert.equal(wb.textColor(9), 'a114,162'); wb.textColor(9); wb.textColor(0); assert.equal(reads, 4);
  tone = 'b'; skin._setDirty(); assert.equal(wb.textColor(9), 'b114,162', 'picture changed');
  // drawing from a canvas nothing was drawn on must erase with 'copy' / 'destination-in' (white box around flashing enemies)
  const patch = readFileSync(join(loaderDir, '../nxjs-switch2/patch-nxjs-exit.py'), 'utf8');
  assert.ok(/\[switch2-blank-source\]/.test(patch) && /SkBlendMode::kDstIn/.test(patch) && /memset\(dst->data, 0/.test(patch));
  console.log('[PASS] MV battle status boxes only redrawn when they changed (status-ink.ts)');
}

// --- HalfMove spatial table in event-lookup.ts
{
  function _Game_CharacterBase_pos(x, y) { return this._x === x && this._y === y; }
  class Game_CharacterBase {
    constructor(x, y, id, w = 0, h = 0) {
      this._x = x; this._y = y; this._eventId = id; this._eventWidth = w; this._eventHeight = h; this._through = false;
    }
    isThrough() { return this._through; }
    pos(x, y) {
      if (this._eventWidth || this._eventHeight) {
        return this._x <= x && this._x + (this._eventWidth || 1) - 1 >= x &&
          this._y <= y && this._y + (this._eventHeight || 1) - 1 >= y;
      } else {
        return _Game_CharacterBase_pos.apply(this, arguments);
      }
    }
    posNt(x, y) { return this.pos(x, y) && !this.isThrough(); }
  }
  class Game_Event extends Game_CharacterBase {}
  class Game_Map {
    constructor(evs) { this._events = evs; }
  }
  Game_Map.prototype.events = function() {
    return this._events.filter(event => !!event);
  };
  Game_Map.prototype.eventsXy = function(x, y) {
    return this.events().filter(event => event.pos(x, y));
  };
  Game_Map.prototype.eventsXyNt = function(x, y) {
    return this.events().filter(event => event.posNt(x, y));
  };
  Game_CharacterBase.prototype.posNt = function(x, y) {
    return this.pos(x, y) && !this.isThrough();
  };
  const rt = { Game_Map, Game_CharacterBase, Game_Event, Graphics: { frameCount: 1 } };
  const done = mod.installFastEventLookup(rt);
  assert.ok(done.includes('eventsXy (half-table)'), `expected half-table, got ${done}`);
  assert.ok(done.includes('eventsXyNt (half-table)'), `expected half-table Nt, got ${done}`);
  const evs = [null];
  for (let i = 1; i <= 20; i++) evs.push(new Game_Event(i * 0.5, 2.5, i));
  // Wide 2x2 event at (1.0, 2.0) covering x in [1,2], y in [2,3]
  evs.push(new Game_Event(1.0, 2.0, 21, 2, 2));
  const gm = new Game_Map(evs);
  assert.deepEqual(gm.eventsXy(1.5, 2.5).map((e) => e._eventId), [3, 21], 'merges half-tile and wide events in list order');
  assert.deepEqual(gm.eventsXy(2.5, 2.5).map((e) => e._eventId), [5], 'exact half-tile hit without wide');
  console.log('[PASS] HalfMove spatial hash table (event-lookup.ts)');
}

// --- PlayerEventChecker fast pre-check (player-checker.ts)
{
  let npcCalls = 0;
  class Game_Event {
    constructor(id, x, y, npc = false) { this._id = id; this.x = x; this.y = y; this._npc = npc; this._canStart = false; }
    start() { if (rt.$gameMap._canStartEventOnlyHere || rt.$gameMap._canStartEventOnlyThere) this._canStart = true; }
  }
  class Game_Player {
    constructor() { this.x = 5; this.y = 5; this._dir = 6; }
    direction() { return this._dir; }
    checkEventTriggerHere() { rt.$gameMap._events[2].start(); }
    checkEventTriggerThere() { rt.$gameMap._events[3].start(); }
    checkEventTriggerHerePrev(triggers) { $gameMap._canStartEventOnlyHere = true; this.checkEventTriggerHere(triggers); return []; }
    checkEventTriggerTherePrev(triggers) { $gameMap._canStartEventOnlyThere = true; this.checkEventTriggerThere(triggers); return []; }
    checkEventTriggerTalkPrev() { return $gameMap.events().filter((e) => Iz.GlobalMap.IsNPC(e)); }
  }
  const evs = [null, new Game_Event(1, 20, 20, true), new Game_Event(2, 5, 5), new Game_Event(3, 6, 5, true)];
  const rt = {
    Game_Player, Game_Event,
    $gameMap: { _events: evs },
    $gamePlayer: new Game_Player(),
    Iz: { GlobalMap: { IsNPC: (e) => { npcCalls++; return e._npc; } } },
  };
  const logs = [];
  assert.ok(mod.installFastPlayerEventChecker(rt, (m) => logs.push(m)));
  assert.deepEqual(rt.$gamePlayer.checkEventTriggerHerePrev([0]).map((e) => e._id), [2]);
  assert.equal(evs[2]._canStart, false, '_canStart reset');
  assert.deepEqual(rt.$gamePlayer.checkEventTriggerTherePrev([0]).map((e) => e._id), [3]);
  const talk = rt.$gamePlayer.checkEventTriggerTalkPrev();
  assert.deepEqual(talk.map((e) => e._id), [3]);
  assert.equal(npcCalls, 2, 'distant NPC (20,20) rejected before calling Iz.GlobalMap.IsNPC');
  console.log('[PASS] PlayerEventChecker fast zero-scan pre-check (player-checker.ts)');
}

// --- SAN_MapGenerator pickaxe: no whole-map rebuild when nothing changed (map-gen-skip.ts)
{
  /* eslint-disable */
  function G() { this._symbolTable = {}; this._data = []; this._symbolMap = []; for (let x = 0; x < 6; x++) { this._symbolMap.push(['space', 'space', 'room', 'room', 'space', 'space']); } }
  G.prototype.isGround = function (x, y) { return !!this._symbolMap[x] && (this._symbolMap[x][y] === 'room' || this._symbolMap[x][y] === 'pass'); };
  G.prototype.notGroundToPass = function (x, y) { if (x < 1 || x > 4 || y < 1 || y > 4) return; if (!this.isGround(x, y)) this._symbolMap[x][y] = 'pass'; };
  G.prototype.refreshWallAndRoofUpperSide = function () {};
  G.prototype.refreshWallAndRoofUpper = function (x, y) { if (this._symbolMap[x] && this._symbolMap[x][y] === 'space') this._symbolMap[x][y] = 'wall'; };
  G.prototype.refreshWallAndRoofSide = function () {};
  G.prototype.refreshWallAndRoofDowner = function () {};
  let tiles = 0;
  G.prototype.autoTileId = function (x, y, z) { tiles++; return this._symbolMap[x][y].length * 10 + z; };
  G.prototype.pickel = function() {
    this.notGroundToPass(
        $gameMap.xWithDirection($gamePlayer.x, $gamePlayer.direction()),
        $gameMap.yWithDirection($gamePlayer.y, $gamePlayer.direction())
    );
    this.refreshWallAndRoof();
    this.makeData();
    if (Imported.SAN_AnalogMove) {
        Game_CollideMap.setup();
    }
  };
  G.prototype.makeData = function() {
    var width = $dataMap.width;
    var height = $dataMap.height;
    for (var x = 0; x < this._symbolMap.length; x++) {
        for (var y = 0; y < this._symbolMap[x].length; y++) {
            for (var z = 0; z < 6; z++) {
                this._data[(z * height + y) * width + x] = this.autoTileId(x, y, z);
            }
        }
    }
  };
  G.prototype.refreshWallAndRoof = function() {
    for (var x = 0; x < this._symbolMap.length; x++) {
        for (var y = 0; y < this._symbolMap[x].length; y++) {
            if (!this.isGround(x, y)) {
                continue;
            }
            this.refreshWallAndRoofUpperSide(x - 1, y - 1);  // 左上
            this.refreshWallAndRoofUpper(x, y - 1);          // 上
            this.refreshWallAndRoofUpperSide(x + 1, y - 1);  // 右上
            this.refreshWallAndRoofSide(x - 1, y);           // 左
            this.refreshWallAndRoofSide(x + 1, y);           // 右
            this.refreshWallAndRoofDowner(x - 1, y + 1);     // 左下
            this.refreshWallAndRoofDowner(x, y + 1);         // 下
            this.refreshWallAndRoofDowner(x + 1, y + 1);     // 右下
        }
    }
    for (var x = this._symbolMap.length - 1; x >= 0; x--) {
        for (var y = this._symbolMap[x].length - 1; y >= 0; y--) {
            if (this._symbolMap[x][y] === 'roof' && this._symbolMap[x][y - 1] === 'wall') {
                this._symbolMap[x][y - 1] = 'roof';
            }
        }
    }
  };
  /* eslint-enable */
  const player = { x: 2, y: 2, d: 6, direction() { return this.d; } };
  const rt = {
    Game_MapGenerator: G, Imported: {}, $dataMap: { width: 6, height: 6 }, $gamePlayer: player,
    $gameMap: { xWithDirection: (x, d) => x + (d === 6 ? 1 : d === 4 ? -1 : 0), yWithDirection: (y, d) => y + (d === 2 ? 1 : d === 8 ? -1 : 0) },
  };
  const orig = G.prototype.pickel;
  for (const k of ['$dataMap', '$gamePlayer', '$gameMap', 'Imported']) globalThis[k] = rt[k];
  const ref = new G(); const refTiles = () => { const t = tiles; return t; };
  const logs = [];
  assert.equal(mod.installMapGenPickelSkip(rt), false, 'not the plugin\'s own tile code: left alone');
  mod.replacePickel(rt, G.prototype, (m) => logs.push(m));
  const fast = new G();
  const steps = [[6, 2, 2], [6, 2, 2], [6, 2, 2], [4, 1, 2], [4, 1, 2], [2, 3, 3], [2, 3, 3], [6, 3, 3], [6, 3, 3]];
  let fastTiles = 0;
  for (const [d, x, y] of steps) {
    Object.assign(player, { d, x, y });
    tiles = 0; orig.call(ref);
    tiles = 0; fast.pickel(); fastTiles += tiles;
    assert.deepEqual(fast._symbolMap, ref._symbolMap, 'same symbols as the plugin');
    assert.deepEqual(fast._data, ref._data, 'same tile data as the plugin');
  }
  assert.ok(fastTiles < steps.length * 36 * 6, 'repeated pickaxe on unchanged tiles skipped');
  fast._symbolMap[1][1] = 'pass'; // bomb: symbols change without a rebuild
  ref._symbolMap[1][1] = 'pass';
  tiles = 0; orig.call(ref); fast.pickel();
  assert.deepEqual(fast._data, ref._data, 'a changed tile rebuilds');
  assert.equal(logs.length, 2, 'skip and column rebuild both used');
  // a plugin's own pickel stays
  function H() {} H.prototype = Object.create(G.prototype); H.prototype.pickel = function () { orig.call(this); };
  assert.equal(mod.installMapGenPickelSkip({ ...rt, Game_MapGenerator: H }), false, 'changed pickel: left alone');
  for (const k of ['$dataMap', '$gamePlayer', '$gameMap', 'Imported']) delete globalThis[k];
  console.log('[PASS] SAN_MapGenerator pickaxe skips the unchanged-map rebuild (map-gen-skip.ts)');
}

// --- off-screen sprites (sprite-cull.ts)
{
  const mkPixi = (render) => {
    function Sprite() {}
    Sprite.prototype.calculateVertices = function () { this.calc = (this.calc || 0) + 1; };
    Sprite.prototype._render = render;
    return { Sprite };
  };
  const stock = function (renderer) {
    this.calculateVertices();
    renderer.batch.setObjectRenderer(renderer.plugins[this.pluginName]);
    renderer.plugins[this.pluginName].render(this);
  };
  const named = function _render(renderer) {
    this.calculateVertices();
    renderer.batch.setObjectRenderer(renderer.plugins[this.pluginName]);
    renderer.plugins[this.pluginName].render(this);
  };
  assert.equal(mod.installSpriteCulling(mkPixi(named)), true, 'PIXI 5.2.4 names the function');
  assert.equal(mod.installSpriteCulling(mkPixi(function (r) { stock.call(this, r); this.extra = 1; })), false, "a plugin's _render is kept");
  const PIXI = mkPixi(stock);
  const logs = [];
  assert.equal(mod.installSpriteCulling(PIXI, (m) => logs.push(m)), true);
  assert.equal(mod.installSpriteCulling(PIXI), false, 'only once');
  const drawn = [];
  const plugin = { render: (s) => drawn.push(s) };
  const renderer = {
    CONTEXT_UID: 1, batch: { setObjectRenderer() {} }, plugins: { batch: plugin, custom: plugin }, projection: { transform: null },
    renderTexture: { sourceFrame: { x: 0, y: 0, width: 800, height: 600 } }, textureGC: { count: 77 },
  };
  const quad = (x, y, w = 48, h = 48) => [x, y, x + w, y, x + w, y + h, x, y + h];
  const draws = (v, opts = {}) => {
    const sp = new PIXI.Sprite();
    sp.pluginName = opts.plugin ?? 'batch';
    sp.vertexData = v;
    const base = { dirtyId: 3, touched: 0, _glTextures: opts.fresh ? {} : { 1: { dirtyId: opts.dirty ? 2 : 3 } } };
    sp._texture = { baseTexture: base };
    renderer.projection.transform = opts.transform ?? null;
    drawn.length = 0;
    sp._render(renderer);
    assert.equal(sp.calc, 1, 'corners are always calculated');
    if (!drawn.length) assert.equal(base.touched, 77, 'a skipped texture must stay loaded');
    return drawn.length === 1;
  };
  assert.equal(draws(quad(100, 100)), true);
  for (const v of [quad(-60, 100), quad(900, 100), quad(100, -60), quad(100, 700)]) assert.equal(draws(v), false, 'beyond one edge');
  for (const v of [quad(-47, 100), quad(799, 100), quad(100, -47), quad(100, 599)]) assert.equal(draws(v), true, 'partly visible');
  assert.equal(draws(quad(-50, -50, 2000, 2000)), true, 'larger than the screen');
  assert.equal(draws([-100, 300, 400, -200, 900, 300, 400, 800]), true, 'turned, all corners outside');
  assert.equal(draws(quad(NaN, NaN)), true);
  assert.equal(draws(quad(900, 100), { fresh: true }), true, 'not uploaded yet');
  assert.equal(draws(quad(900, 100), { dirty: true }), true, 'changed picture');
  assert.equal(draws(quad(900, 100), { transform: {} }), true, 'moved on the chip');
  assert.equal(draws(quad(900, 100), { plugin: 'custom' }), true, "a plugin's renderer");
  renderer.renderTexture.sourceFrame = { x: 850, y: 0, width: 100, height: 200 };
  assert.equal(draws(quad(900, 100)), true, 'the area of a filter counts, not the screen');
  assert.equal(logs.length, 1);
  console.log('[PASS] off-screen sprites are not drawn (sprite-cull.ts)');
}

// --- starting events without copying the event list (event-lookup.ts), MV and MZ source
for (const kind of ['MV', 'MZ']) {
  const mk = () => {
    class Game_Event {
      constructor(id) { this._eventId = id; this._starting = false; this.n = 0; }
      eventId() { return this._eventId; }
      list() { return [`list${this._eventId}`]; }
      update() { this.n++; }
    }
    Game_Event.prototype.isStarting = function () { return this._starting; };
    Game_Event.prototype.clearStartingFlag = function () { this._starting = false; };
    function Game_Map() { this._events = [null, new Game_Event(1), null, new Game_Event(3), new Game_Event(4)]; this._commonEvents = [{ n: 0, update() { this.n++; } }]; this.set = []; this._interpreter = { setup: (l, i) => this.set.push([l[0], i]) }; }
    const P = Game_Map.prototype;
    P.events = function () { return this._events.filter((event) => !!event); };
    if (kind === 'MZ') {
      P.updateEvents = function () {
        for (const event of this.events()) {
          event.update();
        }
        for (const commonEvent of this._commonEvents) {
          commonEvent.update();
        }
      };
      P.isAnyEventStarting = function () { return this.events().some(event => event.isStarting()); };
      P.setupStartingMapEvent = function () {
        for (const event of this.events()) {
          if (event.isStarting()) {
            event.clearStartingFlag();
            this._interpreter.setup(event.list(), event.eventId());
            return true;
          }
        }
        return false;
      };
    } else {
      P.updateEvents = function () { this.events().forEach(function (event) { event.update(); }); this._commonEvents.forEach(function (event) { event.update(); }); };
      P.isAnyEventStarting = function () {
        return this.events().some(function (event) {
          return event.isStarting();
        });
      };
      P.setupStartingMapEvent = function () {
        var events = this.events();
        for (var i = 0; i < events.length; i++) {
          var event = events[i];
          if (event.isStarting()) {
            event.clearStartingFlag();
            this._interpreter.setup(event.list(), event.eventId());
            return true;
          }
        }
        return false;
      };
    }
    return { Graphics: { frameCount: 1 }, Game_Event, Game_Map, Game_CharacterBase: function () {} };
  };
  const rt = mk();
  const done = mod.installFastEventLookup(rt);
  for (const f of ['updateEvents', 'isAnyEventStarting', 'setupStartingMapEvent']) assert.ok(done.includes(f), `${kind} ${f}: ${done}`);
  const m = new rt.Game_Map();
  assert.equal(m.isAnyEventStarting(), false);
  assert.equal(m.setupStartingMapEvent(), false);
  m._events[4]._starting = true; m._events[3]._starting = true;
  assert.equal(m.isAnyEventStarting(), true);
  assert.equal(m.setupStartingMapEvent(), true);
  assert.deepEqual([m.set, m._events[3]._starting, m._events[4]._starting], [[['list3', 3]], false, true], 'the first one in order');
  m._events[4]._starting = false;
  m._events[1].isStarting = () => true; // one event with its own rule
  assert.equal(m.isAnyEventStarting(), true);
  m.updateEvents();
  assert.deepEqual([m._events[1].n, m._events[4].n, m._commonEvents[0].n], [1, 1, 1]);
  // a plugin's own isStarting for all events
  const pl = mk();
  pl.Game_Event.prototype.isStarting = function () { return this._starting || this.forced; };
  mod.installFastEventLookup(pl);
  const pm = new pl.Game_Map();
  assert.equal(pm.isAnyEventStarting(), false);
  pm._events[3].forced = true;
  assert.equal(pm.isAnyEventStarting(), true, "the plugin's rule must count");
  // a plugin's wrapper around the map function stays
  const wr = mk();
  const inner = wr.Game_Map.prototype.isAnyEventStarting;
  wr.Game_Map.prototype.isAnyEventStarting = function () { return inner.call(this) || this.busy; };
  assert.ok(!mod.installFastEventLookup(wr).includes('isAnyEventStarting'));
  if (kind === 'MZ') console.log('[PASS] starting events without copying the list');
}

// --- Node / NW.js functions games call (node-compat.ts)
{
  const g = 'sdmc:/games/G';
  const sw = createMockSwitch({ [`${g}/www/data/a.json`]: '{}', [`${g}/package.json`]: '{"version":"1.2"}', [`${g}/www/tmp/x/1.txt`]: 'one', [`${g}/www/save/file1.rpgsave`]: 'save', 'sdmc:/games/G 2/www/data/a.json': 'other' });
  const st0 = sw.statSync;
  sw.statSync = (p) => { const s = st0(p); return s && { ...s, mtime: 1700000000, atime: 1700000001, ctime: 1600000000 }; };
  let appended = 0;
  const env = {};
  mod.installNodeCompat(env, sw, `${g}/www`, `${g}/www/save`, undefined, g);
  const fs2 = env.require('fs');
  const path2 = env.require('path');
  const st = fs2.statSync('data/a.json');
  assert.equal(st.mtime.getTime(), 1700000000000);
  assert.deepEqual([st.mtimeMs, st.ctimeMs], [1700000000000, 1600000000000]);
  assert.equal(fs2.statSync('data/none.json', { throwIfNoEntry: false }), undefined);
  assert.throws(() => fs2.statSync('data/none.json'), /ENOENT/);
  const viaCb = await new Promise((r) => fs2.stat('data/a.json', { bigint: false }, (e, s) => r([e, s.mtimeMs])));
  assert.deepEqual(viaCb, [null, 1700000000000]);

  fs2.appendFileSync('data/log.txt', 'a'); fs2.appendFileSync('data/log.txt', 'b');
  sw.appendFileSync = (p, d) => { appended++; const o = new Uint8Array(sw.readFileSync(p) ?? 0); const n = new Uint8Array(o.length + d.byteLength); n.set(o); n.set(new Uint8Array(d), o.length); sw.writeFileSync(p, n.buffer); };
  fs2.appendFileSync('data/log.txt', 'c');
  assert.deepEqual([fs2.readFileSync('data/log.txt', 'utf8'), appended], ['abc', 1]);
  await fs2.promises.copyFile('data/log.txt', 'data/log2.txt');
  assert.equal(await new Promise((r) => fs2.copyFile('data/log.txt', 'data/log3.txt', r)), null);
  assert.equal(fs2.readFileSync('data/log3.txt', 'utf8'), 'abc');
  assert.equal((await new Promise((r) => fs2.copyFile('data/none', 'data/n2', r))).code, 'ENOENT');

  // files by number
  if (!fs2.existsSync('marker')) fs2.openSync('marker', 'w'); // an event script does this (YARISUTEMESUBUTA)
  assert.equal(fs2.existsSync('marker'), true);
  assert.equal(fs2.readFileSync('marker', 'utf8'), '');
  const fd = fs2.openSync('data/fd.txt', 'w+');
  assert.equal(fs2.writeSync(fd, 'hello '), 6);
  assert.equal(fs2.writeSync(fd, new Uint8Array([120, 119, 111, 114, 108, 100, 120]), 1, 5), 5);
  fs2.writeSync(fd, 'J', 0);
  const got = new Uint8Array(8);
  assert.equal(fs2.readSync(fd, got, 1, 5, 0), 5);
  assert.equal(String.fromCharCode(...got.subarray(1, 6)), 'Jello');
  assert.equal(fs2.fstatSync(fd).isFile(), true);
  fs2.closeSync(fd);
  assert.throws(() => fs2.closeSync(fd), /EBADF/);
  assert.equal(fs2.readFileSync('data/fd.txt', 'utf8'), 'Jello world');
  const more = fs2.openSync('data/fd.txt', 'a');
  fs2.writeSync(more, '!');
  assert.throws(() => fs2.readSync(more, got), /EBADF/);
  fs2.closeSync(more);
  assert.equal(fs2.readFileSync('data/fd.txt', 'utf8'), 'Jello world!');
  assert.throws(() => fs2.openSync('data/none.txt', 'r'), /ENOENT/);
  assert.throws(() => fs2.openSync('data/fd.txt', 'wx'), /EEXIST/);
  const ro = await new Promise((r) => fs2.open('data/fd.txt', 'r', (e, n) => r([e, n])));
  assert.equal(ro[0], null);
  assert.throws(() => fs2.writeSync(ro[1], 'x'), /EBADF/);
  assert.equal(await new Promise((r) => fs2.close(ro[1], r)), null);

  // deleting: guarded
  assert.throws(() => fs2.rmSync(`${g}/www/tmp`), /EISDIR/);
  assert.throws(() => fs2.rmdirSync(`${g}/www/tmp`), /ENOTEMPTY/);
  for (const p of [g, `${g}/www`, `${g}/www/save`]) assert.throws(() => fs2.rmSync(p, { recursive: true, force: true }), /EPERM/, p);
  assert.ok(st0(`${g}/www/data/a.json`));
  assert.throws(() => fs2.rmSync('data/none.json'), /ENOENT/);
  fs2.rmSync('data/none.json', { force: true });
  fs2.rmSync("data/log3.txt");
  assert.equal(fs2.existsSync('data/log3.txt'), false);
  // another game whose folder name starts the same is out of reach
  fs2.writeFileSync('sdmc:/games/G 2/www/data/a.json', 'changed');
  assert.equal(new TextDecoder().decode(sw.readFileSync('sdmc:/games/G 2/www/data/a.json')), 'other');

  assert.equal(path2.resolve('data', '../x'), `${g}/x`);
  assert.equal(path2.resolve('sdmc:/a/b', 'c'), 'sdmc:/a/b/c');
  assert.equal(path2.resolve('sdmc:/a', 'sdmc:/b/c'), 'sdmc:/b/c');

  const cp = env.require('child_process');
  assert.deepEqual(await new Promise((r) => cp.exec('x', { cwd: '.' }, (...a) => r(a))), [null, '', '']);
  cp.exec('x').on('exit', () => {});
  const gui = env.require('nw.gui');
  const win = gui.Window.get();
  win.on('close', () => {}); win.maximize(); win.resizeBy(1, 1); win.setMinimumSize(1, 1); win.removeAllListeners();
  gui.App.registerGlobalHotKey(new gui.Shortcut({ key: 'F4' }));
  assert.equal(gui.App.manifest.version, '1.2');
  env.process.on('uncaughtException', () => {});
  assert.ok(env.process.uptime() >= 0);
  fs2.watch('data', () => {}).close();
  console.log('[PASS] Node / NW.js functions: file times, append, copy, guarded delete, path.resolve, window, exec');
}

// --- MZ: the event shortcuts also work behind the per-frame events() cache of mz-compat.ts
{
  class Game_Event { constructor() { this._starting = false; } }
  Game_Event.prototype.isStarting = function () { return this._starting; };
  const mk = (stock) => {
    function Game_Map() { this._events = [null, new Game_Event()]; }
    Game_Map.prototype.events = function () { cached++; return this._events.filter((e) => !!e); };
    Game_Map.prototype.events.__drStockEvents = stock;
    Game_Map.prototype.isAnyEventStarting = function () { return this.events().some(event => event.isStarting()); };
    return { Game_Map, Game_Event, Game_CharacterBase: function () {} };
  };
  let cached = 0;
  const rt = mk(true);
  const cache = rt.Game_Map.prototype.events;
  const done = mod.installFastEventLookup(rt);
  assert.ok(done.includes('isAnyEventStarting') && !done.includes('events'), String(done));
  assert.equal(rt.Game_Map.prototype.events, cache, 'the cache stays');
  const m = new rt.Game_Map();
  assert.equal(m.isAnyEventStarting(), false);
  m._events[1]._starting = true;
  assert.equal(m.isAnyEventStarting(), true);
  assert.equal(cached, 0);
  assert.ok(!mod.installFastEventLookup(mk(false)).includes('isAnyEventStarting'), "a plugin's events() behind the cache");
  console.log('[PASS] MZ event shortcuts behind the events() cache');
}

// --- VisuMZ MessageCore: a picture's text window only when it has text (visu-picture-text.ts)
{
  const mk = () => new Function(`
    let made = 0; const _0xdec = 1;
    class Window_Base { constructor() { made++; this.drawn = []; } }
    class Sprite_Picture { constructor(id) { this._pictureId = id; this.visible = true; this.kids = []; } addChildAt(c) { this.kids.unshift(c); } }
    class Game_Screen { realPictureId(id) { return id; } }
    const P = Sprite_Picture.prototype, S = Game_Screen.prototype, rt = { Sprite_Picture, Game_Screen, made: () => made };
    P.createPictureText = function(){const _0x1=_0xdec;if(this._pictureTextWindow)return;this._pictureTextWindow=new Window_Base(),this.addChildAt({},0);};
    P.updatePictureText = function(){const _0x2=_0xdec;if(!this.visible)return;this.drawPictureText();};
    P.resizePictureText = function(){const _0x3=_0xdec;};
    P.anchorPictureText = function(){const _0x4=_0xdec;};
    P.attachPictureText = function(){const _0x5=_0xdec;};
    P.anyPictureTextChanges = function(){const _0x6=_0xdec;return rt.$gameScreen.needsPictureTextRefresh(this._pictureId);};
    P.drawPictureText = function(){const _0x7=_0xdec;if(!this._pictureTextWindow||!this.anyPictureTextChanges())return;rt.$gameScreen.clearPictureTextRefresh(this._pictureId);this._pictureTextWindow.drawn.push(rt.$gameScreen.getPictureText(this._pictureId,'up'));};
    P.update = function(){this.createPictureText();this.updatePictureText();};
    S.getPictureTextData = function(_0xa){const _0x8=_0xdec;this._pictureText=this._pictureText||[];return this._pictureText[_0xa]=this._pictureText[_0xa]||{};};
    S.getPictureText = function(_0xa,_0xb){const _0x9=_0xdec;return this.getPictureTextData(_0xa)[_0xb]||'';};
    S.setPictureText = function(_0xa,_0xb,_0xc){const _0xd=_0xdec;this.getPictureTextData(_0xa)[_0xc]=_0xb;this._pictureTextRefresh.push(_0xa);};
    S.needsPictureTextRefresh = function(_0xa){const _0xe=_0xdec;return this._pictureTextRefresh.includes(_0xa);};
    S.clearPictureTextRefresh = function(_0xa){const _0xf=_0xdec;this._pictureTextRefresh=this._pictureTextRefresh.filter((x)=>x!==_0xa);};
    rt.$gameScreen = new Game_Screen(); rt.$gameScreen._pictureTextRefresh = [];
    return rt;`)();
  const rt = mk();
  assert.equal(mod.installLazyPictureText(rt), true);
  assert.equal(mod.installLazyPictureText(rt), false, 'only once');
  const a = new rt.Sprite_Picture(1), b = new rt.Sprite_Picture(2);
  a.update(); b.update();
  assert.equal(rt.made(), 0, 'no text, no window');
  rt.$gameScreen._pictureTextRefresh.push(1); // erasePicture asks for a redraw
  a.visible = false; a.update();
  assert.deepEqual(rt.$gameScreen._pictureTextRefresh, [1], 'kept while hidden, like the plugin');
  a.visible = true; a.update();
  assert.deepEqual(rt.$gameScreen._pictureTextRefresh, [], 'the saved list does not grow');
  rt.$gameScreen.setPictureText(2, 'Hello', 'up');
  a.update(); b.update(); b.update();
  assert.deepEqual([rt.made(), b._pictureTextWindow.drawn, a._pictureTextWindow, b.kids.length], [1, ['Hello'], undefined, 1], 'made and drawn in the same frame');
  const pl = mk(); // another plugin replaced one of the functions
  pl.Sprite_Picture.prototype.drawPictureText = function () { this._pictureTextWindow.drawn.push(1); };
  assert.equal(mod.installLazyPictureText(pl), false);
  assert.equal(mod.installLazyPictureText({ Sprite_Picture: class {}, Game_Screen: class {} }), false, 'game without MessageCore');
  console.log('[PASS] VisuMZ MessageCore picture text windows on demand');
}

// --- scene probe of the advanced log (scene-probe.ts)
{
  let t = 0;
  const logs = [];
  class Window_A { make() { t += 60; } }
  class Scene_Map { constructor() { this.s = false; } isStarted() { return this.s; } create() { t += 40; for (let i = 0; i < 3; i++) new Window_A().make(); return 'ok'; } update() { t += 20; } boom() { throw new Error('x'); } }
  const rt = { Window_A, Scene_Map, SceneManager: { _scene: new Scene_Map(), _nextScene: null } };
  const before = [Scene_Map.prototype.create, Window_A.prototype.make];
  const probe = mod.createSceneProbe(rt, (m) => logs.push(m), () => t);
  const scene = rt.SceneManager._scene;
  assert.equal(probe.run(() => scene.create()), 'ok');
  assert.match(logs[0], /Scene_Map built in 220ms .*Scene_Map\.create=220\.0 Window_A\.make=180\.0x3/);
  assert.match(logs[1], /own time: Window_A\.make=180\.0x3 Scene_Map\.create=40\.0/);
  assert.deepEqual([Scene_Map.prototype.create, Window_A.prototype.make], before, 'nothing stays wrapped');
  assert.throws(() => probe.run(() => scene.boom()), /x/);
  logs.length = 0;
  rt.SceneManager._scene = new Scene_Map();
  probe.run(() => rt.SceneManager._scene.create());
  assert.equal(logs.length, 0, 'every second scene runs unmeasured');
  rt.SceneManager._scene = scene;
  scene.s = true; logs.length = 0;
  probe.run(() => scene.update());
  assert.equal(logs.length, 0, 'normal frames are not measured');
  probe.armFrames(1);
  probe.run(() => scene.update()); probe.run(() => scene.update());
  assert.equal(logs.length, 1);
  assert.match(logs[0], /frame of Scene_Map took 20ms .*Scene_Map\.update=20\.0/);
  console.log('[PASS] scene probe (advanced log)');
}

// --- GOSSSave: a save picture that is still loading (save-thumbs.ts)
{
  const drawn = [];
  let done, fail;
  const DM = { _snapUrls: { 1: 'data:a', 2: new Promise((r) => { done = r; }), 3: new Promise((_, r) => { fail = r; }) }, getThumbnail(id) { return this._snapUrls[id]; } };
  DM._snapUrls[2] = DM._snapUrls[2].then((u) => { DM._snapUrls[2] = u; return 0; });
  const rt = { DataManager: DM, ImageManager: { loadThumbnailFromUrl() {} }, SceneManager: { _scene: { _statusWindow: { _id: 2, drawSnappedImage() {}, refresh() { drawn.push(DM.getThumbnail(this._id)); } } } } };
  assert.equal(mod.installSaveThumbs({ DataManager: {} }, () => {}), false, 'other games are left alone');
  assert.equal(mod.installSaveThumbs(rt, () => {}), true);
  assert.equal(mod.installSaveThumbs(rt, () => {}), false, 'only once');
  assert.equal(DM.getThumbnail(1), 'data:a');
  assert.equal(DM.getThumbnail(2), null);
  assert.equal(DM.getThumbnail(2), null);
  assert.equal(DM.getThumbnail(3), null);
  assert.equal(DM.getThumbnail(9), undefined);
  done('data:b');
  fail(new Error('unreadable'));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(drawn, ['data:b'], 'drawn once when it is there');
  assert.equal(DM._snapUrls[3], null);
  const src = readFileSync(new URL('../src/browser-host.ts', import.meta.url), 'utf8');
  assert.ok(/surface\.toDataURL\(type/.test(src), 'canvas.toDataURL gives the real picture');
  console.log('[PASS] GOSSSave: save pictures that are still loading');
}

// --- TSR_Mirror: mirrors looked up once per tile (mirror-check.ts)
{
  const text = readFileSync(new URL('../src/mirror-check.ts', import.meta.url), 'utf8');
  assert.ok(/checkMapMirrorInfos: "function/.test(text));
  const rt = { TSR: { mirror: {} }, Game_Map: class {}, Game_Character: class {} };
  const CP = rt.Game_Character.prototype;
  const src = {};
  for (const m of text.matchAll(/^  (\w+): ("(?:function|\w+=>).*"),$/gm)) src[m[1]] = JSON.parse(m[2]);
  const names = ['checkMirrorTiles', 'isFrontOfMirror', 'isMirrorColumn', 'isNearReflectTile', 'checkReflectY', 'checkMapMirrorInfos', 'setCurrentMirrorInfo', 'isFrontMirrorTile', 'getMapMirrorInfos'];
  for (const n of names) assert.ok(src[n], n);
  assert.equal(mod.installMirrorCheck({ TSR: rt.TSR, Game_Map: rt.Game_Map, Game_Character: rt.Game_Character, DataManager: {} }, () => {}), false, 'no plugin functions');
  const near = { TSR: rt.TSR, Game_Map: rt.Game_Map, Game_Character: rt.Game_Character, DataManager: {} };
  CP.checkMirrorTiles = function () { return false; };
  const said = [];
  assert.equal(mod.installMirrorCheck(near, (m) => said.push(m)), false, 'another version keeps its own way');
  assert.match(said[0], /normal way/);
  console.log('[PASS] TSR_Mirror fast path only for the known version');
}

// --- battle windows that are closed already (battle-windows.ts)
{
  const calls = [];
  class Win {
    constructor(name) { this.name = name; this._index = 0; this.active = true; this.visible = true; }
    select(i) { this._index = i; calls.push(`${this.name}.select`); }
    deactivate() { this.active = false; this.select(this._index); }
    hide() { this.visible = false; }
    show() { this.visible = true; }
  }
  const rt = { $gameParty: { select() {} }, $gameTroop: { select() {} } };
  for (const c of ['Window_BattleActor', 'Window_BattleEnemy', 'Window_BattleSkill', 'Window_BattleItem']) rt[c] = class extends Win {};
  rt.Window_BattleEnemy.prototype.hide = function () { Win.prototype.hide.call(this); this._index = null; };
  rt.Scene_Battle = class {
    constructor() {
      this._actorWindow = new rt.Window_BattleActor('actor');
      this._enemyWindow = new rt.Window_BattleEnemy('enemy');
      this._skillWindow = new rt.Window_BattleSkill('skill');
      this._itemWindow = new rt.Window_BattleItem('item');
      this.all = [this._actorWindow, this._enemyWindow, this._skillWindow, this._itemWindow];
      this.extra = 0;
    }
    hideSubInputWindows() {
      for (const w of this.all) w.deactivate();
      for (const w of this.all) w.hide();
      this.extra++;
    }
  };
  const said = [];
  assert.equal(mod.installClosedBattleWindows(rt, (m) => said.push(m)), true);
  assert.equal(mod.installClosedBattleWindows(rt, () => {}), false, 'only once');
  const s = new rt.Scene_Battle();
  s.hideSubInputWindows();
  assert.equal(calls.length, 4, 'the first closing runs in full');
  s.hideSubInputWindows();
  s.hideSubInputWindows();
  assert.equal(calls.length, 4, 'closed windows are left alone');
  assert.equal(s.extra, 3, 'the rest of the function still runs');
  assert.equal(said.length, 1);
  s._enemyWindow.show();
  s._enemyWindow.active = true;
  s._enemyWindow.select(1);
  calls.length = 0;
  s.hideSubInputWindows();
  assert.deepEqual(calls, ['enemy.select'], 'an opened window is closed again');
  assert.equal(s._enemyWindow.visible, false);
  assert.equal(s._enemyWindow._index, null);
  s._skillWindow._index = 3;
  calls.length = 0;
  s.hideSubInputWindows();
  assert.deepEqual(calls, ['skill.select'], 'a changed selection too');
  s._itemWindow.deactivate();
  assert.equal(calls.length, 2, 'other callers are not affected');
  console.log('[PASS] Battle windows that are closed already are not closed again');
}

// --- The pointer over the black bars: the bars are cleaned (overlay.ts)
{
  const vp = { x: 240, y: 0, w: 1440, h: 1080 };
  assert.equal(mod.pointerLeavesPicture(900, 500, 1.5, vp), false);
  assert.equal(mod.pointerLeavesPicture(1678, 500, 1.5, vp), true, 'right bar');
  assert.equal(mod.pointerLeavesPicture(240, 500, 1.5, vp), true, 'left bar (outline)');
  // every pixel the arrow draws outside the picture is covered by the check
  for (const [x, y] of [[1660, 500], [1661, 500], [241, 500], [900, 1049]]) {
    const pts = []; let tx = 0, ty = 0, k = 1;
    const c = { save() {}, restore() {}, setTransform() {}, translate(a, b) { tx = a; ty = b; }, scale(a) { k = a; }, beginPath() {}, closePath() {}, fill() {}, stroke() {},
      moveTo(a, b) { pts.push([tx + a * k, ty + b * k]); }, lineTo(a, b) { pts.push([tx + a * k, ty + b * k]); } };
    mod.drawPointerArrow(c, x, y, 1.5);
    const r = 0.7 * 1.5;
    const out = pts.some(([a, b]) => a - r < vp.x || a + r > vp.x + vp.w || b - r < vp.y || b + r > vp.y + vp.h);
    if (out) assert.equal(mod.pointerLeavesPicture(x, y, 1.5, vp), true, `${x},${y}`);
  }
  const src = readFileSync(new URL('../src/overlay.ts', import.meta.url), 'utf8');
  assert.ok(/pointerLeavesPicture\(px, py, ui, vp\)\) host\.markLetterboxDirty\(\)/.test(src));
  assert.ok(/menu\.hudMode\(\) !== 'off'\)\) host\.markLetterboxDirty\(\)/.test(src), 'performance display');
  console.log('[PASS] The mouse pointer and the performance display leave nothing behind on the black bars');
}

// --- OrangeMouseData gets the stick mouse's position and buttons (stick-mouse.ts)
{
  const saved = { O: globalThis.OrangeMouseData, G: globalThis.Graphics };
  const seen = [];
  globalThis.Graphics = { pageToCanvasX: (v) => Math.round((v - 240) / 1.5), pageToCanvasY: (v) => Math.round(v / 1.5) };
  globalThis.OrangeMouseData = {
    _onMouseMove(ev) { seen.push(['move', Graphics.pageToCanvasX(ev.pageX), Graphics.pageToCanvasY(ev.pageY)]); },
    _onMouseDown(ev) { seen.push(['down', ev.button]); },
    _onMouseUp(ev) { seen.push(['up', ev.button]); },
  };
  try {
    const calls = [];
    const TI = { _onMouseMove() { calls.push('move'); }, _onTrigger() { calls.push('trigger'); }, _onRelease() { calls.push('release'); }, _onCancel() {} };
    const sm = { mode: 'right', x: 690, y: 344, left: false, right: false, hidden: false, precise: false, prevPressed: [] };
    const pad = (on) => ({ axes: [0, 0, 0, 0], buttons: Array.from({ length: 24 }, () => ({ pressed: on })) });
    mod.updateStickMouse(sm, pad(false), 960, 720, TI);
    assert.deepEqual(seen, [], 'nothing changed: no events');
    mod.updateStickMouse(sm, pad(true), 960, 720, TI);
    assert.deepEqual(seen, [['move', 690, 344], ['down', 0], ['down', 2]]);
    seen.length = 0;
    mod.updateStickMouse(sm, pad(true), 960, 720, TI);
    assert.deepEqual(seen, [], 'a held button is reported once');
    mod.updateStickMouse(sm, pad(false), 960, 720, TI);
    assert.deepEqual(seen, [['move', 690, 344], ['up', 0], ['up', 2]]);
    assert.deepEqual(calls, ['move', 'trigger', 'move', 'release'], 'TouchInput still sees one click');
    sm.left = true; seen.length = 0;
    mod.releaseStickMouse(sm, TI);
    assert.deepEqual(seen, [['up', 0]]);
  } finally { globalThis.OrangeMouseData = saved.O; globalThis.Graphics = saved.G; }
  console.log('[PASS] OrangeMouseData gets the pointer position and mouse buttons');
}

// --- MZ: a sprite kept in an actor does not stop the save (mz-json.ts)
{
  class DisplayObject { constructor() { this._events = Object.create(Object.create(null)); this.parent = this; } }
  class Sprite extends DisplayObject {}
  class Game_Actor { constructor() { this._hp = 5; this._stateHook = new Sprite(); } }
  const JsonEx = {
    maxDepth: 100,
    stringify(object) { return JSON.stringify(this._encode(object, 0)); },
    _encode: function (value, depth) {
      if (depth >= this.maxDepth) { throw new Error("Object too deep"); }
      const type = Object.prototype.toString.call(value);
      if (type === "[object Object]" || type === "[object Array]") {
        const constructorName = value.constructor.name;
        if (constructorName !== "Object" && constructorName !== "Array") { value["@"] = constructorName; }
        for (const key of Object.keys(value)) { value[key] = this._encode(value[key], depth + 1); }
      }
      return value;
    },
    _decode: (v) => v,
  };
  assert.throws(() => JsonEx.stringify({ a: new Game_Actor() }), 'the stock code cannot save it');
  assert.equal(mod.installMzFastJsonEx({ JsonEx, PIXI: { DisplayObject } }, () => {}), true);
  const actor = new Game_Actor(), hook = actor._stateHook;
  assert.equal(JsonEx.stringify({ a: actor }), '{"a":{"_hp":5,"_stateHook":null,"@":"Game_Actor"}}');
  assert.equal(actor._stateHook, hook, 'the running game keeps its sprite');
  console.log('[PASS] MZ saves leave out sprites kept in game objects');
}

// --- MV: graphics buffers keep their size (mv-buffer-reuse.ts)
{
  const calls = [];
  const gl = { bufferData: (t, d) => calls.push('new' + d.byteLength), bufferSubData: (t, o, d) => calls.push('sub' + d.byteLength) };
  class GLBuffer { constructor() { this.gl = gl; this.type = 1; this.drawType = 2; this.data = new ArrayBuffer(0); } bind() { calls.push('bind'); } }
  GLBuffer.prototype.upload = new Function(`return function(data, offset, dontBind)
{
	// todo - needed?
	if(!dontBind) this.bind();
	var gl = this.gl;
	data = data || this.data;
	offset = offset || 0;
	if(this.data.byteLength >= data.byteLength)
	{
		gl.bufferSubData(this.type, offset, data);
	}
	else
	{
		gl.bufferData(this.type, data, this.drawType);
	}
	this.data = data;
}`)();
  const rt = { PIXI: { glCore: { GLBuffer } } };
  assert.equal(mod.installMvBufferReuse(rt), true);
  assert.equal(mod.installMvBufferReuse(rt), false, 'only once');
  const b = new GLBuffer();
  const small = new ArrayBuffer(80), big = new ArrayBuffer(640);
  b.upload(big, 0, true); b.upload(small, 0, true); b.upload(big, 0, true); b.upload(); b.upload(new ArrayBuffer(1280), 0, true);
  assert.deepEqual(calls, ['new640', 'sub80', 'sub640', 'bind', 'sub640', 'new1280']);
  assert.equal(b.data.byteLength, 1280);
  class Other { upload(d) { return d; } }
  assert.equal(mod.installMvBufferReuse({ PIXI: { glCore: { GLBuffer: Other } } }), false, 'not the shipped code');
  assert.equal(mod.installMvBufferReuse({ PIXI: {} }), false, 'PIXI v5');
  console.log('[PASS] MV graphics buffers keep their size (mv-buffer-reuse.ts)');
}

// --- MZ: database files a plugin adds after the early load (mz-main.ts)
{
  const src = readFileSync(join(loaderDir, 'src', 'mz-main.ts'), 'utf8').replace(/\r\n/g, '\n'); // a checkout on Windows has CRLF
  const at = src.indexOf('export function skipPreloadedDatabase');
  const body = src.slice(at, src.indexOf('\n}\n', at) + 3).replace('export ', '')
    .replace('(DM: any, files: Array<{ name: string; src: string }>): void', '(DM, files)')
    .replace('(this: any)', '()').replace(' as Array<{ name: string; src: string }>', '').replace(' as any', '');
  const skip = new Function('log', body + ';return skipPreloadedDatabase')(() => {});
  const got = [];
  const DM = {
    _databaseFiles: [{ name: '$dataActors', src: 'Actors.json' }],
    loadDataFile(n, s) { got.push(n + ':' + s); },
    loadDatabase() { for (const f of this._databaseFiles) this.loadDataFile(f.name, f.src); },
  };
  skip(DM, DM._databaseFiles);
  DM._databaseFiles.push({ name: '$dataTrpSkit', src: '../dataEx/TRPSkitData.json' });
  DM.loadDatabase();
  assert.deepEqual(got, ['$dataTrpSkit:../dataEx/TRPSkitData.json'], 'only the added file');
  got.length = 0; DM.loadDatabase();
  assert.equal(got.length, 2, 'later calls load everything');
  console.log('[PASS] MZ database files added after the early load');
}

// --- MV: PictureSpine models a game keeps elsewhere are not taken for idle (mv-compat.ts)
{
  const src = readFileSync(join(loaderDir, 'src', 'mv-compat.ts'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('    SpriteSpineProto.update = function () {');
  const body = src.slice(at, src.indexOf('\n    };', at) + 7);
  let n = 0;
  class Sprite_Spine { constructor() { this._pictureId = 5; } spine() { return runtime.$gameScreen.picture(5)._spine; } update() { n++; } }
  class Sprite_SpineMap extends Sprite_Spine { spine() { return runtime.$gameScreen.picture(5)._spineMap; } update() { super.update(); } }
  const pic = { _spine: null, _spineMap: null };
  const runtime = { $gameScreen: { picture: () => pic } };
  new Function('SpriteSpineProto', 'origSpineUpdate', 'runtime', body)(Sprite_Spine.prototype, Sprite_Spine.prototype.update, runtime);
  new Sprite_Spine().update(); new Sprite_SpineMap().update();
  assert.equal(n, 0, 'no model: skipped');
  pic._spineMap = {}; new Sprite_Spine().update();
  assert.equal(n, 0);
  new Sprite_SpineMap().update();
  assert.equal(n, 1, 'model in picture._spineMap');
  pic._spine = {}; new Sprite_Spine().update();
  assert.equal(n, 2);
  console.log('[PASS] PictureSpine models of a game\'s own class are updated');
}

// TYA_SwitchControl: "all self switches off" only touches those that are on, with the plugin's own result
{
  const plugin = `(function () {
    var _p = Game_Interpreter.prototype.pluginCommand;
    Game_Interpreter.prototype.pluginCommand = function (command, args) {
        _p.call(this, command, args);

        if (command === 'TYA_SelfSwitchAll') {
          for (var mi = 1; mi <= 1000; mi++) {
            for (var ei = 1; ei <= 2500; ei++) {
              $gameSelfSwitches.setValue([mi, ei, args[1]], eval(args[0]));
            }
          }
        }
    };
})();`;
  const patched = mod.patchSelfSwitchAll(plugin.split('\n').join('\r\n'));
  assert.ok(patched.includes('__drClearSelfSwitches'));
  assert.equal(mod.patchSelfSwitchAll('for (;;) {} // TYA_SelfSwitchAll'), 'for (;;) {} // TYA_SelfSwitchAll');
  const run = (src, args) => {
    const calls = [];
    const sw = {
      _data: { '12,3,D': true, '2,40,D': true, '2,5,D': true, '2,5,A': true, '1001,1,D': true, '1,2501,D': true, '3,4,Dx': true },
      setValue(key, v) { if (!!this._data[key] !== v) calls.push(String(key)); if (v) this._data[key] = true; else delete this._data[key]; },
    };
    const GI = function () {};
    GI.prototype.pluginCommand = function () {};
    new Function('Game_Interpreter', '$gameSelfSwitches', src)(GI, sw);
    new GI().pluginCommand('TYA_SelfSwitchAll', args);
    return { data: sw._data, calls };
  };
  const small = (s) => s.replace('mi <= 1000', 'mi <= 20').replace('ei <= 2500', 'ei <= 50');
  assert.deepEqual(run(patched, ['false', 'D']).calls, ['2,5,D', '2,40,D', '12,3,D']);
  assert.deepEqual(run(mod.patchSelfSwitchAll(small(plugin)), ['false', 'D']), run(small(plugin), ['false', 'D']));
  assert.deepEqual(run(mod.patchSelfSwitchAll(small(plugin)), ['true', 'B']), run(small(plugin), ['true', 'B']));
}
console.log('\nALL UNIVERSAL SW2RPGMGL TESTS PASSED!');
