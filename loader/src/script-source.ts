/** Changes to a game's script text before it runs (MV and MZ). */
import { log } from './log';
/** Remove only a top-level 'use strict' directive (preserving function-body directives). */
export function stripTopLevelUseStrict(source: string): string {
  const lines = source.split('\n');
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end >= 0) { inBlock = false; line = line.slice(end + 2); }
      else continue;
    }
    let rest = line;
    for (;;) {
      const s = rest.indexOf('/*');
      if (s < 0) break;
      const e = rest.indexOf('*/', s + 2);
      if (e < 0) { inBlock = true; rest = rest.slice(0, s); break; }
      rest = rest.slice(0, s) + rest.slice(e + 2);
    }
    const c = rest.indexOf('//');
    if (c >= 0) rest = rest.slice(0, c);
    const trimmed = rest.trim();
    if (!trimmed) continue;
    if (/^(['"])use strict\1;?$/.test(trimmed)) {
      lines[i] = ''; // blank, so line numbers in error messages still match the game's file
      return lines.join('\n');
    }
    return source;
  }
  return source;
}

/**
 * Rewrite top-level (depth 0) `const` / `let` / `class` declarations to `var` so
 * indirect `(0, eval)` places them on `globalThis` (matching browser `<script>` tag
 * shared Global Lexical Environment semantics across multiple plugin files).
 */
export function exposeTopLevelLexicals(source: string): string {
  if (!/(?:^|[;\r\n{}])\s*(?:const|let|class)\s+[A-Za-z_${[]/.test(source)) {
    return source;
  }
  const n = source.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const templateBraceDepths: number[] = [];
  let canStartRegex = true;
  let canStartStmt = true;
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const isIdentStart = (ch: number) =>
    (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36 || ch >= 0x80;
  const isIdentPart = (ch: number) =>
    isIdentStart(ch) || (ch >= 48 && ch <= 57);

  function scanTemplateLiteral(startIdx: number): number {
    let j = startIdx;
    while (j < n) {
      const ch = source.charCodeAt(j);
      if (ch === 92 /* \\ */) {
        j += 2;
        continue;
      }
      if (ch === 96 /* ` */) {
        return j + 1;
      }
      if (ch === 36 /* $ */ && j + 1 < n && source.charCodeAt(j + 1) === 123 /* { */) {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        return j + 2;
      }
      j++;
    }
    return j;
  }

  let i = 0;
  while (i < n) {
    const c = source.charCodeAt(i);

    // Whitespace & newlines
    if (c === 32 || c === 9 || c === 13 || c === 10) {
      if (c === 10 && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        canStartStmt = true;
      }
      i++;
      continue;
    }

    // Line comment (SIMD indexOf jump)
    if (c === 47 /* / */ && i + 1 < n && source.charCodeAt(i + 1) === 47 /* / */) {
      const nl = source.indexOf('\n', i + 2);
      i = nl < 0 ? n : nl;
      continue;
    }

    // Block comment (SIMD indexOf jump — skips 480 KB JSDoc headers in <0.1ms)
    if (c === 47 /* / */ && i + 1 < n && source.charCodeAt(i + 1) === 42 /* * */) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }

    // String literals
    if (c === 39 /* ' */ || c === 34 /* " */) {
      const quote = c;
      i++;
      while (i < n) {
        const sc = source.charCodeAt(i);
        if (sc === 92 /* \\ */) {
          i += 2;
          continue;
        }
        i++;
        if (sc === quote || sc === 10) break;
      }
      canStartRegex = false;
      canStartStmt = false;
      continue;
    }

    // Template literal
    if (c === 96 /* ` */) {
      i = scanTemplateLiteral(i + 1);
      canStartRegex = false;
      canStartStmt = false;
      continue;
    }

    // Regex literal
    if (c === 47 /* / */ && canStartRegex) {
      i++;
      let inClass = false;
      while (i < n) {
        const rc = source.charCodeAt(i);
        if (rc === 92 /* \\ */) {
          i += 2;
          continue;
        }
        if (rc === 91 /* [ */) inClass = true;
        else if (rc === 93 /* ] */) inClass = false;
        else if (rc === 47 /* / */ && !inClass) {
          i++;
          while (i < n && isIdentPart(source.charCodeAt(i))) i++;
          break;
        } else if (rc === 10) {
          break;
        }
        i++;
      }
      canStartRegex = false;
      canStartStmt = false;
      continue;
    }

    // Braces / parens / brackets
    if (c === 123 /* { */) {
      braceDepth++;
      canStartRegex = true;
      canStartStmt = true;
      i++;
      continue;
    }
    if (c === 125 /* } */) {
      if (braceDepth > 0) braceDepth--;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        i = scanTemplateLiteral(i + 1);
        canStartRegex = false;
        canStartStmt = false;
        continue;
      }
      canStartRegex = false;
      canStartStmt = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
      i++;
      continue;
    }
    if (c === 40 /* ( */) {
      parenDepth++;
      canStartRegex = true;
      canStartStmt = false;
      i++;
      continue;
    }
    if (c === 41 /* ) */) {
      if (parenDepth > 0) parenDepth--;
      canStartRegex = false;
      canStartStmt = false;
      i++;
      continue;
    }
    if (c === 91 /* [ */) {
      bracketDepth++;
      canStartRegex = true;
      canStartStmt = false;
      i++;
      continue;
    }
    if (c === 93 /* ] */) {
      if (bracketDepth > 0) bracketDepth--;
      canStartRegex = false;
      canStartStmt = false;
      i++;
      continue;
    }
    if (c === 59 /* ; */) {
      canStartRegex = true;
      canStartStmt = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
      i++;
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);

      if (canStartStmt && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (word === 'const' || word === 'let') {
          let k = i;
          while (k < n && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
          if (k > i && k < n && (isIdentStart(source.charCodeAt(k)) || source.charCodeAt(k) === 123 || source.charCodeAt(k) === 91)) {
            edits.push({ start, end: i, replacement: 'var' });
          }
        } else if (word === 'class') {
          let k = i;
          while (k < n && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
          if (k > i && k < n && isIdentStart(source.charCodeAt(k))) {
            const nameStart = k;
            k++;
            while (k < n && isIdentPart(source.charCodeAt(k))) k++;
            const className = source.slice(nameStart, k);
            edits.push({ start, end: k, replacement: `var ${className} = class ${className}` });
          }
        }
      }

      canStartRegex =
        word === 'return' ||
        word === 'case' ||
        word === 'throw' ||
        word === 'typeof' ||
        word === 'void' ||
        word === 'delete' ||
        word === 'in' ||
        word === 'of' ||
        word === 'instanceof' ||
        word === 'new' ||
        word === 'yield' ||
        word === 'await';
      canStartStmt = false;
      continue;
    }

    // Numbers
    if (c >= 48 && c <= 57) {
      i++;
      while (i < n && (isIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) i++;
      canStartRegex = false;
      canStartStmt = false;
      continue;
    }

    // Operators / punctuation
    canStartRegex = true;
    canStartStmt = false;
    i++;
  }

  if (edits.length === 0) return source;
  let out = '';
  let last = 0;
  for (const e of edits) {
    out += source.slice(last, e.start) + e.replacement;
    last = e.end;
  }
  out += source.slice(last);
  return out;
}

/**
 * Constant-fold `javascript-obfuscator` string-table indirections (`_0xabc(0x1f0)` -> `"apply"`,
 * `_0xabc('0x1f0')` -> `"apply"`, and `obj[_0xabc(0x1f0)]` -> `obj.apply`) in memory at script load time.
 *
 * Supports both top-of-file preludes (Live2D Cubism 4 `enc_lv2d.js`, older MV plugins) and hoisted
 * mid/end-of-file `function _0xTable()` + `function _0xDec()` layouts (VisuStella MZ & modern obfuscator).
 * Also flattens self-overwriting decoder wrappers (`return _0xDec = function...`) and pre-bakes rotated
 * string arrays so neither startup rotation IIFEs nor any dynamic fallback calls allocate closures on
 * `--jitless` V8!
 */
export function foldObfuscatedStringTable(code: string, pathLabel = ''): string {
  if (!code.includes('_0x')) return code;
  const t0 = performance.now();

  // 1. Locate ALL string tables anywhere in script (single plugin or multi-plugin bundle like FilterControllerMZ.js):
  //    - Modern hoisted function table: `function _0xTable(){ const a = [...]; _0xTable = function(){ return a; }; return _0xTable(); }`
  //    - Array literal table: `var/const/let _0xTable = [...];`
  type TableEntry = {
    tableName: string;
    tableCode: string;
    tableStart: number;
    tableEnd: number;
    isFnTable: boolean;
    decName: string;
    decCode: string;
    fastDecCode: string;
    decStart: number;
    decEnd: number;
    iifeStart: number;
    iifeEnd: number;
    decFn: (idx: number) => any;
    rotatedArr: string[] | null;
  };

  const candidates: Array<{ name: string; code: string; start: number; end: number; isFn: boolean }> = [];
  const seenTables = new Set<string>();

  const fnTableRe =
    /function\s+(_0x[0-9a-f]+)\s*\(\s*\)\s*\{\s*(?:const|var|let)\s+(_0x[0-9a-f]+)\s*=\s*\[[\s\S]*?\];\s*\1\s*=\s*function\s*\(\s*\)\s*\{\s*return\s+\2;\s*\};\s*return\s+\1\(\);\s*\}/g;
  let fm: RegExpExecArray | null;
  while ((fm = fnTableRe.exec(code)) !== null) {
    if (seenTables.has(fm[1])) continue;
    seenTables.add(fm[1]);
    candidates.push({ name: fm[1], code: fm[0], start: fm.index, end: fm.index + fm[0].length, isFn: true });
  }
  const arrTableRe =
    /(?:const|var|let)\s+(_0x[0-9a-f]+)\s*=\s*\[(?:'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|\s|,){8,}\];/g;
  let arm: RegExpExecArray | null;
  while ((arm = arrTableRe.exec(code)) !== null) {
    if (seenTables.has(arm[1])) continue;
    seenTables.add(arm[1]);
    candidates.push({ name: arm[1], code: arm[0], start: arm.index, end: arm.index + arm[0].length, isFn: false });
  }
  if (candidates.length === 0) return code;

  // 2 & 3. For each table, locate its decoder function and optional rotation IIFE, then evaluate safely
  const entries: TableEntry[] = [];
  for (const cand of candidates) {
    const tableName = cand.name;
    const escTable = tableName.replace(/\$/g, '\\$');
    const selfOverwriteRe = new RegExp(
      `function\\s+(_0x[0-9a-f]+)\\s*\\(\\s*(_0x[0-9a-f]+)\\s*,\\s*(_0x[0-9a-f]+)\\s*\\)\\s*\\{\\s*(?:const|var|let)\\s+(_0x[0-9a-f]+)\\s*=\\s*${escTable}\\(\\);\\s*return\\s+\\1\\s*=\\s*function\\s*\\(\\s*(_0x[0-9a-f]+)\\s*,\\s*(_0x[0-9a-f]+)\\s*\\)\\s*\\{([^}]{1,320})\\}\\s*,\\s*\\1\\(\\s*\\2\\s*,\\s*\\3\\s*\\);\\s*\\}`,
    );
    const directFnRe = new RegExp(
      `function\\s+(_0x[0-9a-f]+)\\s*\\(\\s*_0x[0-9a-f]+\\s*,\\s*_0x[0-9a-f]+\\s*\\)\\s*\\{[^}]{1,320}\\b${escTable}\\(\\)[^}]{1,160}\\}`,
    );
    const varFnRe = new RegExp(
      `(?:const|var|let)\\s+(_0x[0-9a-f]+)\\s*=\\s*function\\s*\\(\\s*_0x[0-9a-f]+\\s*,\\s*_0x[0-9a-f]+\\s*\\)\\s*\\{[^}]{1,320}\\b${escTable}\\[[^}]{1,160}\\};`,
    );

    let decName = '';
    let decCode = '';
    let fastDecCode = '';
    let decStart = -1;
    let decEnd = -1;

    const sm = selfOverwriteRe.exec(code);
    if (sm) {
      decName = sm[1];
      decCode = sm[0];
      // Flatten self-overwriting wrapper so outer aliases (`const _0xAlias = _0xDec`) NEVER allocate closures!
      fastDecCode = `function ${sm[1]}(${sm[5]},${sm[6]}){var ${sm[4]}=${tableName}();${sm[7]}}`;
      decStart = sm.index;
      decEnd = sm.index + sm[0].length;
    } else {
      const dm = directFnRe.exec(code) || varFnRe.exec(code);
      if (dm) {
        decName = dm[1];
        decCode = dm[0];
        fastDecCode = decCode;
        decStart = dm.index;
        decEnd = dm.index + dm[0].length;
      }
    }
    if (!decName) continue;

    // Locate optional rotation IIFE for this table by anchoring on its `}(_0xTable, ...)` tail
    // and picking the nearest preceding `(function(_0x..., _0x...){` head (never bridges across plugins).
    const tailRe = new RegExp(
      `\\}\\s*(?:(\\(\\s*${escTable}\\s*,[0-9a-fx+\\-*()\\s]{1,160}\\)\\s*\\)|\\)\\s*\\(\\s*${escTable}\\s*,[0-9a-fx+\\-*()\\s]{1,160}\\))|(\\(\\s*${escTable}\\s*,[0-9a-fx+\\-*()\\s]{1,160}\\))(?=\\s*,))`,
      'g',
    );
    const headRe = /(\(\s*)?function\s*\(\s*_0x[0-9a-f]+\s*,\s*_0x[0-9a-f]+\s*\)\s*\{/g;
    let iifeCode = '';
    let iifeEvalCode = '';
    let iifeStart = -1;
    let iifeEnd = -1;
    let tm: RegExpExecArray | null;
    while ((tm = tailRe.exec(code)) !== null) {
      const isCommaForm = Boolean(tm[2]);
      const winStart = Math.max(0, tm.index - 4000);
      const prefix = code.slice(winStart, tm.index);
      headRe.lastIndex = 0;
      let lastHead: RegExpExecArray | null = null;
      let hm: RegExpExecArray | null;
      while ((hm = headRe.exec(prefix)) !== null) {
        if (isCommaForm || Boolean(hm[1])) {
          lastHead = hm;
        }
      }
      if (lastHead) {
        const startOff = winStart + lastHead.index + (isCommaForm && lastHead[1] ? lastHead[1].length : 0);
        if (tm.index - startOff >= 40) {
          iifeStart = startOff;
          iifeEnd = tm.index + tm[0].length;
          iifeCode = code.slice(iifeStart, iifeEnd);
          iifeEvalCode = isCommaForm ? `(${iifeCode})` : iifeCode;
          break;
        }
      }
    }
    // Safety invariant: if `tableName` is passed as first argument to an unrecognized rotation call, skip this table!
    if (!iifeCode && new RegExp(`\\(\\s*${escTable}\\s*,`).test(code)) {
      continue;
    }

    const evalBundle = `${cand.code}\n${fastDecCode}\n${iifeEvalCode ? iifeEvalCode + ';' : ''}`;
    if (/\b(?:eval|Function|require|fetch|XMLHttpRequest|document|window|process)\b/.test(evalBundle)) {
      continue;
    }

    let decFn: ((idx: number) => any) | null = null;
    let rotatedArr: string[] | null = null;
    try {
      const res = new Function(
        `${evalBundle}\nreturn { dec: ${decName}, tbl: ${cand.isFn ? tableName + '()' : tableName} };`,
      )() as { dec: (idx: number) => any; tbl: unknown };
      decFn = res?.dec ?? null;
      if (Array.isArray(res?.tbl) && res.tbl.every((x) => typeof x === 'string')) {
        rotatedArr = res.tbl as string[];
      }
    } catch {
      continue;
    }
    if (typeof decFn !== 'function') continue;

    entries.push({
      tableName,
      tableCode: cand.code,
      tableStart: cand.start,
      tableEnd: cand.end,
      isFnTable: cand.isFn,
      decName,
      decCode,
      fastDecCode,
      decStart,
      decEnd,
      iifeStart,
      iifeEnd,
      decFn,
      rotatedArr,
    });
  }
  if (entries.length === 0) return code;

  // 4. Propagate direct decoder aliases (`_0xAlias = _0xDec;`) across all scopes for ALL tables;
  //    ONLY match bare identifier RHS (never `_0xVar = _0xDec(0x10)` or `_0xVar = _0xOther + ...`),
  //    and drop any alias name that collides between two different decoders or has a non-alias assignment.
  const aliasOwner = new Map<string, number>(); // alias -> entry index (-1 = ambiguous collision)
  for (let ei = 0; ei < entries.length; ei++) {
    const dn = entries[ei].decName;
    if (aliasOwner.has(dn) && aliasOwner.get(dn) !== ei) aliasOwner.set(dn, -1);
    else aliasOwner.set(dn, ei);
  }
  const pairs: Array<[string, string]> = [];
  const poisonedAliases = new Set<string>();
  const assignRe = /(?<![=!<>])\b(_0x[0-9a-f]+)\s*=(?!=)\s*(?:(_0x[0-9a-f]+)\b(?=\s*[;,\n\r})])|)/g;
  let am: RegExpExecArray | null;
  while ((am = assignRe.exec(code)) !== null) {
    if (am[2]) {
      pairs.push([am[1], am[2]]);
    } else {
      poisonedAliases.add(am[1]);
    }
  }
  // Never poison a real decoder name (its self-overwriting assignment `_0xDec = function(...)` matched the else branch)
  for (let ei = 0; ei < entries.length; ei++) {
    poisonedAliases.delete(entries[ei].decName);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < pairs.length; i++) {
      const [lhs, rhs] = pairs[i];
      if (poisonedAliases.has(lhs)) continue;
      const owner = aliasOwner.get(rhs);
      if (owner === undefined) continue;
      const cur = aliasOwner.get(lhs);
      if (cur === undefined) {
        aliasOwner.set(lhs, owner);
        changed = true;
      } else if (cur !== owner && cur !== -1) {
        aliasOwner.set(lhs, -1);
        changed = true;
      }
    }
  }
  const aliasToDec = new Map<string, (idx: number) => any>();
  for (const [alias, ei] of aliasOwner) {
    if (ei >= 0 && !poisonedAliases.has(alias)) aliasToDec.set(alias, entries[ei].decFn);
  }

  // Pre-bake rotated arrays + flattened decoders + elide rotation IIFEs in one pass
  let working = code;
  const protectedSpans: Array<{ start: number; end: number }> = [];
  const edits: Array<{ start: number; end: number; rep: string }> = [];
  for (const e of entries) {
    if (e.rotatedArr) {
      edits.push({
        start: e.tableStart,
        end: e.tableEnd,
        rep: e.isFnTable
          ? `function ${e.tableName}(){var a=${JSON.stringify(e.rotatedArr)};${e.tableName}=function(){return a;};return a;}`
          : `var ${e.tableName}=${JSON.stringify(e.rotatedArr)};`,
      });
      edits.push({ start: e.decStart, end: e.decEnd, rep: e.fastDecCode });
      if (e.iifeStart >= 0) {
        edits.push({ start: e.iifeStart, end: e.iifeEnd, rep: 'void 0' });
      }
    } else if (e.fastDecCode !== e.decCode) {
      edits.push({ start: e.decStart, end: e.decEnd, rep: e.fastDecCode });
    }
  }
  edits.sort((a, b) => a.start - b.start);
  let overlapping = false;
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].start < edits[i - 1].end) {
      overlapping = true;
      break;
    }
  }
  if (!overlapping && edits.length > 0) {
    let built = '';
    let cur = 0;
    for (const ed of edits) {
      built += working.slice(cur, ed.start);
      const ns = built.length;
      built += ed.rep;
      protectedSpans.push({ start: ns, end: built.length });
      cur = ed.end;
    }
    built += working.slice(cur);
    working = built;
  } else {
    for (const e of entries) {
      protectedSpans.push({ start: e.tableStart, end: e.tableEnd });
      protectedSpans.push({ start: e.decStart, end: e.decEnd });
      if (e.iifeStart >= 0) protectedSpans.push({ start: e.iifeStart, end: e.iifeEnd });
    }
  }

  const inProtectedSpan = (off: number): boolean => {
    for (let i = 0; i < protectedSpans.length; i++) {
      const sp = protectedSpans[i];
      if (off >= sp.start && off < sp.end) return true;
    }
    return false;
  };

  const NON_OBJ_KW = new Set([
    'return', 'case', 'throw', 'typeof', 'void', 'delete',
    'in', 'of', 'instanceof', 'new', 'yield', 'await', 'else', 'do',
  ]);
  const STMT_PAREN_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
  const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  const isIdentChar = (c: number) =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;

  const canEmitDotAt = (str: string, offset: number): boolean => {
    if (offset <= 0) return false;
    const pc = str.charCodeAt(offset - 1);
    if (pc === 93 /* ] */) return true;
    if (pc === 41 /* ) */) {
      let depth = 1;
      let k = offset - 2;
      while (k >= 0 && depth > 0) {
        const kc = str.charCodeAt(k);
        if (kc === 41) depth++;
        else if (kc === 40) depth--;
        k--;
      }
      if (depth === 0) {
        while (k >= 0 && (str.charCodeAt(k) === 32 || str.charCodeAt(k) === 9)) k--;
        const we = k + 1;
        while (k >= 0 && isIdentChar(str.charCodeAt(k))) k--;
        const kw = str.slice(k + 1, we);
        if (kw.length > 0 && !STMT_PAREN_KW.has(kw)) return true;
      }
    } else if (isIdentChar(pc)) {
      let ws = offset - 1;
      while (ws > 0 && isIdentChar(str.charCodeAt(ws - 1))) ws--;
      const prevWord = str.slice(ws, offset);
      const fc = prevWord.charCodeAt(0);
      if (!(fc >= 48 && fc <= 57) && !NON_OBJ_KW.has(prevWord)) return true;
    }
    return false;
  };

  const callRe =
    /(['"`])(?:\\[\s\S]|(?!\1)[\s\S])*?\1|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(\[\s*)?(\b_0x[0-9a-f]+)\((0x[0-9a-f]+|\d+|'(?:0x[0-9a-f]+|\d+)'|"(?:0x[0-9a-f]+|\d+)")\)(\s*\])?/g;
  let replaced = 0;
  let dotProps = 0;
  let rewritten = working.replace(
    callRe,
    (full, quote, openBr, fnId, argStr, closeBr, offset, str) => {
      if (quote || !fnId || inProtectedSpan(offset)) return full;
      const decFn = aliasToDec.get(fnId);
      if (!decFn) return full;
      const rawArg =
        argStr.charCodeAt(0) === 39 || argStr.charCodeAt(0) === 34
          ? argStr.slice(1, -1)
          : argStr;
      let val: any;
      try {
        val = decFn(Number(rawArg));
      } catch {
        return full;
      }
      if (typeof val !== 'string') return full;
      replaced++;
      const jsonLit = JSON.stringify(val);
      if (openBr && closeBr && val !== '__proto__' && IDENT_RE.test(val) && canEmitDotAt(str, offset)) {
        const afterIdx = offset + full.length;
        const trail = afterIdx < str.length && isIdentChar(str.charCodeAt(afterIdx)) ? ' ' : '';
        dotProps++;
        return '.' + val + trail;
      }
      return (openBr || '') + jsonLit + (closeBr || '');
    },
  );
  if (replaced === 0) return code;

  // Fold split-string bracket accesses `obj["foo" + "bar"]` -> `obj.foobar` (from `splitStrings: true`)
  if (rewritten.includes('"+') || rewritten.includes('" +')) {
    const concatBracketRe =
      /(`(?:\\[\s\S]|[^`\\])*`|'(?:\\[\s\S]|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|\[\s*("(?:\\[\s\S]|[^"\\])*"(?:\s*\+\s*"(?:\\[\s\S]|[^"\\])*")+)\s*\]/g;
    rewritten = rewritten.replace(concatBracketRe, (full, skip, chain, offset, str) => {
      if (skip || !chain) return full;
      let joined = '';
      const partRe = /"(?:\\[\s\S]|[^"\\])*"/g;
      let pm: RegExpExecArray | null;
      while ((pm = partRe.exec(chain)) !== null) {
        try {
          joined += JSON.parse(pm[0]);
        } catch {
          return full;
        }
      }
      if (joined !== '__proto__' && IDENT_RE.test(joined) && canEmitDotAt(str, offset)) {
        const afterIdx = offset + full.length;
        const trail = afterIdx < str.length && isIdentChar(str.charCodeAt(afterIdx)) ? ' ' : '';
        dotProps++;
        return '.' + joined + trail;
      }
      return '[' + JSON.stringify(joined) + ']';
    });
  }

  // Strip per-frame leaked `this.gl.createTexture(), this.gl.createFramebuffer(),` in Cubism4 setupClippingContext
  rewritten = rewritten.replace(
    /this(?:\.gl|\['gl'\]|\["gl"\])(?:\.createTexture|\["createTexture"\])\(\)\s*,\s*this(?:\.gl|\['gl'\]|\["gl"\])(?:\.createFramebuffer|\["createFramebuffer"\])\(\)\s*,/g,
    '',
  );
  try {
    // Verify syntax safety before committing the folded script
    new Function(rewritten);
  } catch {
    return code;
  }
  if (pathLabel) {
    const dt = performance.now() - t0;
    if (replaced >= 2000 || dt >= 25) {
      log(
        `[script] folded ${replaced} string-table calls (${dotProps} dot-props, ${entries.length} table(s)) in ${pathLabel} ` +
        `(${dt.toFixed(0)}ms)`,
      );
    }
  }
  return rewritten;
}

/**
 * Hoist top-level `const`, `let`, and `class` declarations to `var` so separate
 * `(0, eval)(...)` plugin loads share global bindings just like browser `<script>` tags
 * (e.g. `NUUN_Base.js`'s `const NUUN_Base_Ver = 140;` read by `NUUN_BattleStyleEX_Default.js`).
 */
export function hoistTopLevelLexicals(source: string): string {
  const len = source.length;
  let out = '';
  let lastEmit = 0;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  // Track template literal `${ ... }` brace depth stack
  const tplBraceStack: number[] = [];
  // Track top-level `class Name { ... }` closing brace so we can export to globalThis without ASI hazards
  let pendingClassExport: string | null = null;
  let expectingClassBody = false;
  // Track whether the previous significant token allows a regex literal (`/`)
  let canStartRegex = true;

  const isIdentStart = (c: number) =>
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
  const isIdentPart = (c: number) =>
    isIdentStart(c) || (c >= 48 && c <= 57);

  while (i < len) {
    const ch = source.charCodeAt(i);

    // Line comment
    if (ch === 47 /* / */ && i + 1 < len && source.charCodeAt(i + 1) === 47) {
      const nl = source.indexOf('\n', i + 2);
      i = nl < 0 ? len : nl;
      continue;
    }

    // Block comment
    if (ch === 47 /* / */ && i + 1 < len && source.charCodeAt(i + 1) === 42 /* * */) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }

    // Regex literal
    if (ch === 47 /* / */ && canStartRegex) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 /* \ */) { i += 2; continue; }
        if (c === 91 /* [ */) { inClass = true; i++; continue; }
        if (c === 93 /* ] */) { inClass = false; i++; continue; }
        if (c === 47 /* / */ && !inClass) { i++; break; }
        if (c === 10 || c === 13) break;
        i++;
      }
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      canStartRegex = false;
      continue;
    }

    // Single or double quoted string
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      const quote = ch;
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 /* \ */) { i += 2; continue; }
        if (c === quote) { i++; break; }
        if (c === 10 || c === 13) break;
        i++;
      }
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === 96 /* ` */) {
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 /* \ */) { i += 2; continue; }
        if (c === 96 /* ` */) { i++; break; }
        if (c === 36 /* $ */ && i + 1 < len && source.charCodeAt(i + 1) === 123 /* { */) {
          tplBraceStack.push(braceDepth);
          braceDepth++;
          i += 2;
          canStartRegex = true;
          break;
        }
        i++;
      }
      if (i <= len && source.charCodeAt(i - 1) === 96) canStartRegex = false;
      continue;
    }

    // Braces / Parens / Brackets
    if (ch === 123 /* { */) {
      if (braceDepth === 0 && expectingClassBody) expectingClassBody = false;
      braceDepth++;
      i++;
      canStartRegex = true;
      continue;
    }
    if (ch === 125 /* } */) {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      // Resume template literal if closing `${ ... }`
      if (tplBraceStack.length > 0 && braceDepth === tplBraceStack[tplBraceStack.length - 1]) {
        tplBraceStack.pop();
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 /* \ */) { i += 2; continue; }
          if (c === 96 /* ` */) { i++; break; }
          if (c === 36 /* $ */ && i + 1 < len && source.charCodeAt(i + 1) === 123 /* { */) {
            tplBraceStack.push(braceDepth);
            braceDepth++;
            i += 2;
            canStartRegex = true;
            break;
          }
          i++;
        }
        if (source.charCodeAt(i - 1) === 96) canStartRegex = false;
      } else {
        if (braceDepth === 0 && pendingClassExport && !expectingClassBody) {
          const cls = pendingClassExport;
          pendingClassExport = null;
          out += source.slice(lastEmit, i) + `;globalThis[${JSON.stringify(cls)}]=${cls};`;
          lastEmit = i;
        }
        canStartRegex = true;
      }
      continue;
    }
    if (ch === 40 /* ( */) { parenDepth++; i++; canStartRegex = true; continue; }
    if (ch === 41 /* ) */) { parenDepth = Math.max(0, parenDepth - 1); i++; canStartRegex = false; continue; }
    if (ch === 91 /* [ */) { bracketDepth++; i++; canStartRegex = true; continue; }
    if (ch === 93 /* ] */) { bracketDepth = Math.max(0, bracketDepth - 1); i++; canStartRegex = false; continue; }

    // Whitespace
    if (ch <= 32) { i++; continue; }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);

      // Check previous non-whitespace char to avoid rewriting property access like `obj.const`
      let prevIdx = start - 1;
      while (prevIdx >= 0 && source.charCodeAt(prevIdx) <= 32) prevIdx--;
      const prevChar = prevIdx >= 0 ? source.charCodeAt(prevIdx) : 0;
      const isProp = prevChar === 46 /* . */;

      if (!isProp && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (word === 'const' || word === 'let') {
          // Ensure followed by whitespace, `{`, or `[` (actual declaration, not `let = 1`)
          let j = i;
          while (j < len && source.charCodeAt(j) <= 32) j++;
          const nextCh = j < len ? source.charCodeAt(j) : 0;
          if (
            j > i &&
            (isIdentStart(nextCh) || nextCh === 123 /* { */ || nextCh === 91 /* [ */)
          ) {
            out += source.slice(lastEmit, start) + 'var';
            lastEmit = i;
            canStartRegex = true;
            continue;
          }
        } else if (
          word === 'class' &&
          prevChar !== 61 /* = */ &&
          prevChar !== 40 /* ( */ &&
          prevChar !== 44 /* , */ &&
          prevChar !== 58 /* : */ &&
          prevChar !== 63 /* ? */
        ) {
          // Top-level named `class Foo ... { ... }` -> keep declaration intact & export to globalThis after `}`
          let j = i;
          while (j < len && source.charCodeAt(j) <= 32) j++;
          if (j > i && j < len && isIdentStart(source.charCodeAt(j))) {
            const nameStart = j;
            j++;
            while (j < len && isIdentPart(source.charCodeAt(j))) j++;
            const className = source.slice(nameStart, j);
            if (className !== 'extends') {
              pendingClassExport = className;
              expectingClassBody = true;
              canStartRegex = false;
              continue;
            }
          }
        }
      }

      canStartRegex =
        word === 'return' || word === 'case' || word === 'throw' || word === 'in' ||
        word === 'of' || word === 'typeof' || word === 'void' || word === 'delete' ||
        word === 'new' || word === 'else' || word === 'do' || word === 'yield' || word === 'await';
      continue;
    }

    // Punctuation / numbers
    if (ch >= 48 && ch <= 57) {
      i++;
      while (i < len && (isIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) i++;
      canStartRegex = false;
      continue;
    }

    // Operators & punctuation (`+`, `-`, `*`, `=`, `,`, `;`, `:`, `?`, `!`, `&`, `|`, `^`, `~`, `<`, `>`, `%`)
    canStartRegex = !(ch === 46 /* . */);
    i++;
  }

  if (lastEmit === 0) return source;
  return out + source.slice(lastEmit);
}
