const UNICODE_PROP_FALLBACKS: Record<string, string> = {
  L: 'A-Za-z\\u00C0-\\u024F\\u0370-\\u1FFF\\u3040-\\u30FF\\u3400-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF',
  Letter: 'A-Za-z\\u00C0-\\u024F\\u0370-\\u1FFF\\u3040-\\u30FF\\u3400-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF',
  N: '0-9\\uFF10-\\uFF19',
  Number: '0-9\\uFF10-\\uFF19',
  Nd: '0-9\\uFF10-\\uFF19',
  Pc: '_',
  M: '\\u0300-\\u036F',
  Cf: '\\u200B-\\u200F\\uFEFF',
  P: '\\u0021-\\u002F\\u003A-\\u0040\\u005B-\\u0060\\u007B-\\u007E\\u2000-\\u206F\\u3000-\\u303F\\uFF01-\\uFF0F',
  S: '$+<=>^|~',
  Z: ' \\u00A0\\u3000',
  C: '\\u0000-\\u001F\\u007F-\\u009F',
};

/** True when `pos` sits inside a regex character class `[...]` that opens earlier on the same line. */
function insideCharClass(source: string, pos: number): boolean {
  let open = false;
  const lineStart = Math.max(source.lastIndexOf('\n', pos - 1) + 1, pos - 400);
  for (let i = lineStart; i < pos; i++) {
    const c = source.charCodeAt(i);
    if (c === 92) { i++; continue; } // backslash: skip the escaped character
    if (c === 91) open = true; // [
    else if (c === 93) open = false; // ]
  }
  return open;
}

/**
 * Rewrite ES2018 `\p{...}` / `\P{...}` Unicode property escapes into BMP character ranges so
 * V8 built without full ICU (`v8_enable_i18n_support=false`) parses MZ plugins like `Fs.js`.
 * Inside a character class (`[\p{L}\d]`) the ranges are inserted as they are; on their own they get
 * brackets (`\p{M}` -> `[\u0300-\u036F]`, `\P{M}` -> `[^\u0300-\u036F]`). In a string
 * (`new RegExp("\\p{L}+", "u")`) the backslashes are doubled.
 */
export function rewriteUnsupportedUnicodeProps(source: string): string {
  if (!source.includes('\\p{') && !source.includes('\\P{')) return source;
  return source.replace(/(\\?)\\([pP])\{([^}]+)\}/g, (_match, strEsc: string, kind: string, rawProp: string, offset: number) => {
    const key = String(rawProp).trim().replace(/^(General_Category|gc)=/i, '');
    const ranges = UNICODE_PROP_FALLBACKS[key] ?? 'A-Za-z0-9_';
    const inClass = insideCharClass(source, offset);
    let out: string;
    if (inClass) {
      // a negated property inside a class has no simple range form; keep the class valid
      out = kind === 'P' ? '\\u0000-\\uFFFF' : ranges;
    } else {
      out = kind === 'P' ? `[^${ranges}]` : `[${ranges}]`;
    }
    if (strEsc) out = out.replace(/\\/g, '\\\\'); // inside a JS string: "\\u0300" stays "\\u0300"
    return out;
  });
}
