/**
 * Convert WOFF 1.0 (`wOFF` + zlib-compressed SFNT tables) to a raw TrueType/OpenType
 * SFNT `ArrayBuffer` that FreeType / Skia (`nx.js` `FontFace`) can render cleanly.
 * Passes valid raw TTF/OTF/TTC files through unchanged; returns `null` for unsupported
 * formats (such as `.woff2` Brotli) so we never register a broken tofu-box font face.
 */
/** True when the runtime can unpack .woff2 fonts (__drNative.woff2Decode: Brotli + Google's woff2 decoder). */
export function hasWoff2Decoder(): boolean {
  return typeof (globalThis as any).__drNative?.woff2Decode === 'function';
}

/** A .woff2 font as TTF/OTF, or null (no decoder in the runtime, or a broken file). */
export function decodeWoff2(raw: ArrayBuffer): ArrayBuffer | null {
  if (!hasWoff2Decoder() || raw.byteLength < 48 || new DataView(raw).getUint32(0, false) !== 0x774f4632) return null;
  try {
    const out = (globalThis as any).__drNative.woff2Decode(new Uint8Array(raw));
    return out instanceof ArrayBuffer && out.byteLength > 12 ? out : null;
  } catch {
    return null;
  }
}

export function decodeWoffToSfnt(
  raw: ArrayBuffer,
  inflate?: (data: Uint8Array) => Uint8Array,
): ArrayBuffer | null {
  if (!raw || raw.byteLength < 12) return null;
  const view = new DataView(raw);
  const sig = view.getUint32(0, false);

  // Already a valid raw SFNT / TrueType / OpenType / TTC font
  if (
    sig === 0x00010000 || // TrueType
    sig === 0x4f54544f || // 'OTTO' (CFF OpenType)
    sig === 0x74727565 || // 'true' (Apple TrueType)
    sig === 0x74746366    // 'ttcf' (TrueType Collection)
  ) {
    return raw;
  }

  // WOFF 2.0 ('wOF2'): native decoder
  if (sig === 0x774f4632) return decodeWoff2(raw);

  // WOFF 1.0 ('wOFF' = 0x774F4646)
  if (sig !== 0x774f4646 || raw.byteLength < 44) return null;

  const flavor = view.getUint32(4, false);
  const numTables = view.getUint16(12, false);
  const totalSfntSize = view.getUint32(16, false);
  if (numTables === 0 || 44 + numTables * 20 > raw.byteLength) return null;

  interface WoffEntry {
    tag: number;
    offset: number;
    compLength: number;
    origLength: number;
    origChecksum: number;
  }
  const entries: WoffEntry[] = [];
  for (let i = 0; i < numTables; i++) {
    const off = 44 + i * 20;
    entries.push({
      tag: view.getUint32(off, false),
      offset: view.getUint32(off + 4, false),
      compLength: view.getUint32(off + 8, false),
      origLength: view.getUint32(off + 12, false),
      origChecksum: view.getUint32(off + 16, false),
    });
  }

  // Compute SFNT offset table fields
  let entrySelector = 0;
  let searchRange = 16;
  while (searchRange * 2 <= numTables * 16) {
    searchRange *= 2;
    entrySelector++;
  }
  const rangeShift = numTables * 16 - searchRange;

  // Compute exact output buffer size (12-byte header + 16*numTables directory + 4-byte aligned tables)
  const dirEnd = 12 + numTables * 16;
  let calcSize = dirEnd;
  for (const e of entries) {
    calcSize += (e.origLength + 3) & ~3;
  }
  const outSize = Math.max(totalSfntSize, calcSize);
  const outBuf = new ArrayBuffer(outSize);
  const outBytes = new Uint8Array(outBuf);
  const outView = new DataView(outBuf);

  outView.setUint32(0, flavor, false);
  outView.setUint16(4, numTables, false);
  outView.setUint16(6, searchRange, false);
  outView.setUint16(8, entrySelector, false);
  outView.setUint16(10, rangeShift, false);

  const srcBytes = new Uint8Array(raw);
  let writeOff = dirEnd;
  for (let i = 0; i < numTables; i++) {
    const e = entries[i];
    if (e.offset + e.compLength > srcBytes.byteLength) return null;
    const compSlice = srcBytes.subarray(e.offset, e.offset + e.compLength);
    let tableData: Uint8Array;
    if (e.compLength < e.origLength) {
      if (typeof inflate !== 'function') return null;
      tableData = inflate(compSlice);
      if (!tableData || tableData.byteLength < e.origLength) return null;
    } else {
      tableData = compSlice;
    }

    const dirOff = 12 + i * 16;
    outView.setUint32(dirOff, e.tag, false);
    outView.setUint32(dirOff + 4, e.origChecksum, false);
    outView.setUint32(dirOff + 8, writeOff, false);
    outView.setUint32(dirOff + 12, e.origLength, false);

    outBytes.set(tableData.subarray(0, e.origLength), writeOff);
    writeOff += (e.origLength + 3) & ~3;
  }

  return outBuf;
}
