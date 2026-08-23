// Analysis for the Compress feature.
//
// A .riv is an uncompressed container: embedded fonts, images and audio are
// stored as raw bytes. On text-heavy files the fonts dominate — a full Noto
// Sans TTF is ~440 KB whether the artboard uses ten glyphs or ten thousand — so
// the size report has to attribute bytes per asset and, for fonts, work out how
// much of the glyph data is actually reachable.
//
// Nothing here modifies a file. It reports what could be saved and how risky
// each option is, which is the part worth getting right before any rewriting.

export interface FontTable {
  tag: string;
  offset: number;
  length: number;
}

export interface FontInfo {
  outlines: 'truetype' | 'cff' | 'unknown';
  family: string;
  subfamily: string;
  unitsPerEm: number;
  numGlyphs: number;
  bytes: number;
  tables: FontTable[];
  /** Codepoints the font's cmap can map. */
  codepoints: Set<number>;
  /** Byte size of the outline table (glyf for TrueType, CFF/CFF2 otherwise). */
  outlineBytes: number;
  /** Per-glyph outline sizes, TrueType only (from loca). */
  glyphSizes: number[] | null;
  cmap: Map<number, number> | null;
}

const u16 = (d: DataView, o: number) => d.getUint16(o);
const u32 = (d: DataView, o: number) => d.getUint32(o);
const i16 = (d: DataView, o: number) => d.getInt16(o);

function readTag(d: DataView, o: number): string {
  return String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));
}

/** Decode the `name` table entries we care about (family / subfamily). */
function readNames(d: DataView, off: number): { family: string; subfamily: string } {
  const out = { family: '', subfamily: '' };
  try {
    const count = u16(d, off + 2);
    const stringOffset = u16(d, off + 4);
    for (let i = 0; i < count; i++) {
      const rec = off + 6 + i * 12;
      const platformId = u16(d, rec);
      const encodingId = u16(d, rec + 2);
      const nameId = u16(d, rec + 6);
      const len = u16(d, rec + 8);
      const strOff = off + stringOffset + u16(d, rec + 10);
      if (nameId !== 1 && nameId !== 2) continue;

      // Windows platform strings are UTF-16BE; Macintosh Roman is single byte.
      const wide = platformId === 3 || (platformId === 0 && encodingId !== 0);
      let s = '';
      if (wide) {
        for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(u16(d, strOff + k));
      } else {
        for (let k = 0; k < len; k++) s += String.fromCharCode(d.getUint8(strOff + k));
      }
      if (nameId === 1 && !out.family) out.family = s;
      if (nameId === 2 && !out.subfamily) out.subfamily = s;
    }
  } catch { /* malformed name table — the rest of the report is still useful */ }
  return out;
}

/** Parse cmap formats 4 and 12, preferring the wider one. */
function readCmap(d: DataView, off: number): Map<number, number> {
  const map = new Map<number, number>();
  const numTables = u16(d, off + 2);
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = off + 4 + i * 8;
    const platformId = u16(d, rec);
    const encodingId = u16(d, rec + 2);
    const sub = off + u32(d, rec + 4);
    const format = u16(d, sub);
    // Prefer full-Unicode (format 12) over BMP-only (format 4).
    let score = -1;
    if (format === 12 && (platformId === 3 && encodingId === 10)) score = 4;
    else if (format === 12) score = 3;
    else if (format === 4 && platformId === 3 && encodingId === 1) score = 2;
    else if (format === 4) score = 1;
    if (score > bestScore) { bestScore = score; best = sub; }
  }
  if (best < 0) return map;

  const format = u16(d, best);
  if (format === 4) {
    const segX2 = u16(d, best + 6);
    const seg = segX2 / 2;
    const endO = best + 14;
    const startO = endO + segX2 + 2;
    const deltaO = startO + segX2;
    const rangeO = deltaO + segX2;
    for (let s = 0; s < seg; s++) {
      const end = u16(d, endO + s * 2);
      const start = u16(d, startO + s * 2);
      const delta = i16(d, deltaO + s * 2);
      const rangeOffset = u16(d, rangeO + s * 2);
      if (start === 0xffff) continue;
      for (let c = start; c <= end && c !== 0x10000; c++) {
        let g: number;
        if (rangeOffset === 0) {
          g = (c + delta) & 0xffff;
        } else {
          const gi = rangeO + s * 2 + rangeOffset + (c - start) * 2;
          if (gi + 1 >= d.byteLength) continue;
          g = u16(d, gi);
          if (g !== 0) g = (g + delta) & 0xffff;
        }
        if (g) map.set(c, g);
      }
    }
  } else if (format === 12) {
    const nGroups = u32(d, best + 12);
    for (let g = 0; g < nGroups; g++) {
      const rec = best + 16 + g * 12;
      const start = u32(d, rec);
      const end = u32(d, rec + 4);
      const startGid = u32(d, rec + 8);
      // Guard against absurd ranges in malformed fonts.
      if (end - start > 0x10ffff) continue;
      for (let c = start; c <= end; c++) map.set(c, startGid + (c - start));
    }
  }
  return map;
}

export function parseFont(data: Uint8Array): FontInfo | null {
  try {
    const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const version = u32(d, 0);
    const isOtto = version === 0x4f54544f;
    if (version !== 0x00010000 && !isOtto && version !== 0x74727565) return null;

    const numTables = u16(d, 4);
    const tables: FontTable[] = [];
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      tables.push({ tag: readTag(d, rec), offset: u32(d, rec + 8), length: u32(d, rec + 12) });
    }
    const find = (tag: string) => tables.find(t => t.tag === tag);

    const head = find('head');
    const maxp = find('maxp');
    const unitsPerEm = head ? u16(d, head.offset + 18) : 1000;
    const indexToLocFormat = head ? i16(d, head.offset + 50) : 0;
    const numGlyphs = maxp ? u16(d, maxp.offset + 4) : 0;

    const nameT = find('name');
    const { family, subfamily } = nameT ? readNames(d, nameT.offset) : { family: '', subfamily: '' };

    const cmapT = find('cmap');
    const cmap = cmapT ? readCmap(d, cmapT.offset) : null;

    const glyf = find('glyf');
    const loca = find('loca');
    const cff = find('CFF ') ?? find('CFF2');

    let glyphSizes: number[] | null = null;
    if (glyf && loca && numGlyphs > 0) {
      glyphSizes = [];
      for (let g = 0; g < numGlyphs; g++) {
        const a = indexToLocFormat
          ? u32(d, loca.offset + g * 4)
          : u16(d, loca.offset + g * 2) * 2;
        const b = indexToLocFormat
          ? u32(d, loca.offset + (g + 1) * 4)
          : u16(d, loca.offset + (g + 1) * 2) * 2;
        glyphSizes.push(Math.max(0, b - a));
      }
    }

    return {
      outlines: glyf ? 'truetype' : cff ? 'cff' : 'unknown',
      family, subfamily, unitsPerEm, numGlyphs,
      bytes: data.byteLength,
      tables,
      codepoints: new Set(cmap ? cmap.keys() : []),
      outlineBytes: glyf?.length ?? cff?.length ?? 0,
      glyphSizes,
      cmap,
    };
  } catch {
    return null;
  }
}

/** Glyph ids a composite glyph pulls in, so a subset stays renderable. */
function componentGlyphs(
  data: Uint8Array, glyfOffset: number, loca: FontTable, indexToLocFormat: number, gid: number,
): number[] {
  const out: number[] = [];
  try {
    const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const a = indexToLocFormat ? u32(d, loca.offset + gid * 4) : u16(d, loca.offset + gid * 2) * 2;
    const b = indexToLocFormat ? u32(d, loca.offset + (gid + 1) * 4) : u16(d, loca.offset + (gid + 1) * 2) * 2;
    if (b <= a) return out;
    const g = glyfOffset + a;
    if (i16(d, g) >= 0) return out;          // simple glyph — no components

    let p = g + 10;
    for (;;) {
      const flags = u16(d, p);
      const glyphIndex = u16(d, p + 2);
      out.push(glyphIndex);
      p += 4;
      p += (flags & 1) ? 4 : 2;              // ARG_1_AND_2_ARE_WORDS
      if (flags & 8) p += 2;                 // WE_HAVE_A_SCALE
      else if (flags & 0x40) p += 4;         // X_AND_Y_SCALE
      else if (flags & 0x80) p += 8;         // TWO_BY_TWO
      if (!(flags & 0x20)) break;            // MORE_COMPONENTS
    }
  } catch { /* fall through with what we have */ }
  return out;
}

export interface SubsetEstimate {
  requestedCodepoints: number;
  coveredCodepoints: number;
  missingCodepoints: number[];
  keptGlyphs: number;
  totalGlyphs: number;
  outlineBytesKept: number;
  /** GSUB/GPOS/GDEF — required for correct Devanagari shaping, so kept whole. */
  layoutBytesKept: number;
  estimatedBytes: number;
  savedBytes: number;
}

/**
 * Codepoint sets a subset can be widened to, so runtime text keeps working.
 *
 * Narrowing a font to only the characters present at design time is what makes
 * a data-bound field render blank the moment someone types something new — the
 * failure this app already ran into. Anything beyond "used" trades bytes for
 * that headroom.
 */
export type CoverageScope = 'used' | 'usedLatin' | 'usedScript' | 'none';

export const COVERAGE_LABELS: Record<CoverageScope, string> = {
  used: 'Used characters only',
  usedLatin: 'Used + Latin, digits, punctuation',
  usedScript: 'Used + full script blocks in use',
  none: 'No subsetting (keep fonts whole)',
};

/** Unicode blocks worth keeping whole when a font is used for that script. */
const SCRIPT_BLOCKS: [number, number][] = [
  [0x0900, 0x097f],   // Devanagari
  [0xa8e0, 0xa8ff],   // Devanagari Extended
  [0x0980, 0x09ff],   // Bengali
  [0x0a00, 0x0a7f],   // Gurmukhi
  [0x0a80, 0x0aff],   // Gujarati
  [0x0b80, 0x0bff],   // Tamil
  [0x0c00, 0x0c7f],   // Telugu
  [0x0c80, 0x0cff],   // Kannada
  [0x0d00, 0x0d7f],   // Malayalam
];

function addRange(set: Set<number>, from: number, to: number) {
  for (let c = from; c <= to; c++) set.add(c);
}

/** Expand a "used" codepoint set according to the chosen coverage scope. */
export function expandCoverage(used: Set<number>, scope: CoverageScope, font?: FontInfo): Set<number> {
  const out = new Set(used);
  if (scope === 'used') return out;

  if (scope === 'usedLatin' || scope === 'usedScript') {
    addRange(out, 0x20, 0x7e);          // Basic Latin: ASCII printable
    addRange(out, 0x00a0, 0x00ff);      // Latin-1 Supplement
    for (const c of [0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026, 0x20b9]) out.add(c);
  }

  if (scope === 'usedScript') {
    // Only pull in blocks the font (and the file) actually touch.
    for (const [from, to] of SCRIPT_BLOCKS) {
      let inUse = false;
      for (const c of used) if (c >= from && c <= to) { inUse = true; break; }
      if (inUse) addRange(out, from, to);
    }
  }

  // Never request a codepoint the font cannot map.
  if (font) for (const c of Array.from(out)) if (!font.codepoints.has(c)) out.delete(c);
  return out;
}

/**
 * Estimate a font's size if subset to `needed`.
 *
 * The outline bytes are summed exactly from `loca`, including composite
 * components; everything else is approximated from table sizes that scale with
 * glyph count (hmtx, loca) plus the tables that survive whole (head, hhea,
 * name, OS/2, post, and a rebuilt cmap).
 */
export function estimateSubset(font: FontInfo, needed: Set<number>, data?: Uint8Array): SubsetEstimate {
  const missing: number[] = [];
  const gids = new Set<number>([0]);                    // .notdef always survives
  for (const cp of needed) {
    const g = font.cmap?.get(cp);
    if (g === undefined) { missing.push(cp); continue; }
    gids.add(g);
  }

  // Pull in composite components so subset glyphs still render.
  if (data && font.outlines === 'truetype') {
    const glyf = font.tables.find(t => t.tag === 'glyf');
    const loca = font.tables.find(t => t.tag === 'loca');
    const head = font.tables.find(t => t.tag === 'head');
    if (glyf && loca && head) {
      const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const fmt = i16(d, head.offset + 50);
      for (const g of Array.from(gids)) {
        for (const c of componentGlyphs(data, glyf.offset, loca, fmt, g)) gids.add(c);
      }
    }
  }

  let outlineKept = 0;
  if (font.glyphSizes) {
    for (const g of gids) outlineKept += font.glyphSizes[g] ?? 0;
  } else {
    // CFF: no per-glyph index available here, so scale by glyph share.
    outlineKept = Math.round(font.outlineBytes * (gids.size / Math.max(1, font.numGlyphs)));
  }

  const fixedTags = new Set(['head', 'hhea', 'OS/2', 'post', 'name', 'fpgm', 'prep', 'cvt ', 'maxp']);
  let fixedBytes = 0;
  for (const t of font.tables) if (fixedTags.has(t.tag)) fixedBytes += t.length;

  // GSUB/GPOS/GDEF drive glyph substitution and positioning. Devanagari
  // conjuncts and matra reordering are entirely GSUB-driven, so these are
  // counted as kept in full rather than assumed away — trimming them per-glyph
  // is possible but is not what this estimate promises.
  let layoutBytes = 0;
  for (const t of font.tables) if (t.tag === 'GSUB' || t.tag === 'GPOS' || t.tag === 'GDEF') layoutBytes += t.length;

  const hmtxBytes = gids.size * 4;
  const locaBytes = (gids.size + 1) * 4;
  const cmapBytes = 16 + needed.size * 12;              // a format-12 table for the kept set
  const headerBytes = 12 + 16 * 12;

  const estimated = outlineKept + fixedBytes + layoutBytes + hmtxBytes + locaBytes + cmapBytes + headerBytes;

  return {
    requestedCodepoints: needed.size,
    coveredCodepoints: needed.size - missing.length,
    missingCodepoints: missing,
    keptGlyphs: gids.size,
    totalGlyphs: font.numGlyphs,
    outlineBytesKept: outlineKept,
    layoutBytesKept: layoutBytes,
    estimatedBytes: estimated,
    savedBytes: Math.max(0, font.bytes - estimated),
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// ── Report ───────────────────────────────────────────────────────

export interface AssetReport {
  name: string;
  kind: 'font' | 'image' | 'audio' | 'other';
  ext: string;
  bytes: number;
  shareOfFile: number;
  /** null when the bytes are not a font we could parse. */
  font: {
    family: string;
    subfamily: string;
    outlines: string;
    numGlyphs: number;
    mappedCodepoints: number;
    outlineBytes: number;
    layoutBytes: number;
    scopes: Record<CoverageScope, SubsetEstimate | null>;
  } | null;
  image: {
    format: string;
    width: number;
    height: number;
    /** Measured WebP size, or null when re-encoding was not possible. */
    webpBytes: number | null;
  } | null;
  /** Set when this asset's bytes are byte-identical to an earlier asset. */
  duplicateOf: string | null;
}

export interface CompressReport {
  fileName: string;
  fileBytes: number;
  assetBytes: number;
  /** Vector, animation, state-machine and data-binding data — never touched. */
  otherBytes: number;
  usedCodepoints: number[];
  usedSample: string;
  assets: AssetReport[];
  totals: Record<CoverageScope, { bytes: number; saved: number }>;
  notes: string[];
}

export interface RawAsset {
  name: string;
  ext: string;
  isFont: boolean;
  isImage: boolean;
  isAudio: boolean;
  bytes: Uint8Array | null;
}

const SCOPES: CoverageScope[] = ['used', 'usedLatin', 'usedScript', 'none'];

export async function buildReport(
  fileName: string, fileBytes: number, assets: RawAsset[], used: Set<number>,
): Promise<CompressReport> {
  const seenHashes = new Map<string, string>();
  const notes: string[] = [];
  let assetBytes = 0;
  const reports: AssetReport[] = [];

  for (const a of assets) {
    const bytes = a.bytes?.length ?? 0;
    assetBytes += bytes;
    const kind: AssetReport['kind'] = a.isFont ? 'font' : a.isImage ? 'image' : a.isAudio ? 'audio' : 'other';
    let fontRep: AssetReport['font'] = null;
    let imageRep: AssetReport['image'] = null;

    let duplicateOf: string | null = null;
    if (a.bytes && a.bytes.length > 0) {
      const h = contentHash(a.bytes);
      const prior = seenHashes.get(h);
      if (prior && prior !== a.name) duplicateOf = prior;
      else if (!prior) seenHashes.set(h, a.name);
    }

    if (a.isImage && a.bytes) {
      const img = parseImage(a.bytes);
      if (img) {
        const webpBytes = img.format === 'webp' ? null : await measureWebp(a.bytes);
        imageRep = { format: img.format, width: img.width, height: img.height, webpBytes };
      }
    }

    if (a.isFont && a.bytes) {
      const f = parseFont(a.bytes);
      if (f) {
        const scopes = {} as Record<CoverageScope, SubsetEstimate | null>;
        for (const scope of SCOPES) {
          if (scope === 'none') { scopes[scope] = null; continue; }
          scopes[scope] = estimateSubset(f, expandCoverage(used, scope, f), a.bytes);
        }
        let layoutBytes = 0;
        for (const t of f.tables) if (t.tag === 'GSUB' || t.tag === 'GPOS' || t.tag === 'GDEF') layoutBytes += t.length;
        fontRep = {
          family: f.family, subfamily: f.subfamily, outlines: f.outlines,
          numGlyphs: f.numGlyphs, mappedCodepoints: f.codepoints.size,
          outlineBytes: f.outlineBytes, layoutBytes, scopes,
        };
      } else {
        notes.push(`Could not parse '${a.name}' as a font — left untouched.`);
      }
    }

    reports.push({
      name: a.name, kind, ext: a.ext, bytes,
      shareOfFile: fileBytes > 0 ? bytes / fileBytes : 0,
      font: fontRep, image: imageRep, duplicateOf,
    });
  }

  const totals = {} as Record<CoverageScope, { bytes: number; saved: number }>;
  for (const scope of SCOPES) {
    let total = fileBytes;
    for (const r of reports) {
      const est = r.font?.scopes[scope];
      if (est) total -= est.savedBytes;
      if (scope !== 'none') {
        if (r.duplicateOf) total -= r.bytes;
        else if (r.image?.webpBytes && r.image.webpBytes < r.bytes) total -= r.bytes - r.image.webpBytes;
      }
    }
    totals[scope] = { bytes: total, saved: fileBytes - total };
  }

  // Duplicate payloads are worth calling out — two weights of one family often
  // share most of their tables but are stored as separate whole fonts.
  const fonts = reports.filter(r => r.kind === 'font');
  if (fonts.length > 1) {
    notes.push(
      `${fonts.length} fonts are embedded (${formatBytes(fonts.reduce((s, f) => s + f.bytes, 0))} total). ` +
      `Each weight is stored in full, even where the artboard uses only a few glyphs from it.`,
    );
  }
  const dupes = reports.filter(r => r.duplicateOf);
  if (dupes.length > 0) {
    notes.push(
      `${dupes.length} asset${dupes.length > 1 ? 's are' : ' is'} byte-identical to another and could be stored once ` +
      `(${formatBytes(dupes.reduce((s2, r) => s2 + r.bytes, 0))}).`,
    );
  }
  const imgs = reports.filter(r => r.image?.webpBytes && r.image.webpBytes < r.bytes);
  if (imgs.length > 0) {
    const saved = imgs.reduce((s2, r) => s2 + (r.bytes - (r.image!.webpBytes ?? r.bytes)), 0);
    notes.push(
      `${imgs.length} image${imgs.length > 1 ? 's' : ''} re-encode smaller as WebP (${formatBytes(saved)} measured, quality 0.9). ` +
      `Rive's runtimes decode WebP, but re-encoding is lossy — check the artwork afterwards.`,
    );
  }
  const hasDevanagari = [...used].some(c => c >= 0x900 && c <= 0x97f);
  if (hasDevanagari) {
    notes.push(
      'Devanagari text is present, so GSUB/GPOS must stay intact for conjuncts and matras. ' +
      'They are counted as kept in full in every estimate.',
    );
  }
  notes.push(
    'Subsetting to "used characters only" makes any new runtime text render blank. ' +
    'Pick a wider scope for fields driven by data binding.',
  );

  const usedList = [...used].sort((a, b) => a - b);
  return {
    fileName, fileBytes, assetBytes,
    otherBytes: Math.max(0, fileBytes - assetBytes),
    usedCodepoints: usedList,
    usedSample: usedList.map(c => String.fromCodePoint(c)).join(''),
    assets: reports, totals, notes,
  };
}

/**
 * Characters the file renders: data-binding strings, plus any text runs whose names the
 * caller already knows.
 *
 * Text run names cannot be enumerated — no Rive web runtime populates `ab.textRuns`
 * (checked 2.37.8 and 2.40.1) and the only access is lookup by name — so runs reach this
 * set only via `knownTextRuns`, which the Text Runs probe in ControlsCard fills in.
 * Two consequences worth knowing before trusting the report: names are resolved against
 * `rive`'s own artboard, so a name found on a different artboard contributes nothing; and
 * any run nobody has named yet is still missing, which overstates the estimated savings and
 * would blank that text if a subset were built from this set.
 */
export function collectUsedCodepoints(
  rive: any, knownTextRuns?: Record<string, string[]>,
): Set<number> {
  const used = new Set<number>();
  const add = (s: unknown) => {
    for (const ch of String(s ?? '')) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) used.add(cp);
    }
  };
  try {
    for (let i = 0; i < (rive.viewModelCount ?? 0); i++) {
      const vm = rive.viewModelByIndex(i);
      if (!vm) continue;
      const instances = [vm.defaultInstance(), ...(vm.instanceNames ?? []).map((n: string) => vm.instanceByName(n))];
      for (const vmi of instances) {
        if (!vmi) continue;
        for (const p of vmi.properties ?? []) {
          if (normalizeDataTypeName(p?.type) === 'string') add(vmi.string(p.name)?.value);
        }
      }
    }
  } catch { /* partial coverage still beats none */ }
  try {
    const names = new Set<string>();
    for (const list of Object.values(knownTextRuns ?? {})) for (const n of list) names.add(n);
    // A name from another artboard just misses here — getTextRunValue returns undefined.
    for (const name of names) add(rive.getTextRunValue?.(name));
  } catch { /* text runs are optional */ }
  return used;
}

function normalizeDataTypeName(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof (raw as any).value === 'number') {
    return ['none','string','number','boolean','color','list','enumType','trigger','viewModel','integer','listIndex','image','artboard'][(raw as any).value] ?? 'unknown';
  }
  return 'unknown';
}

// ── Images ───────────────────────────────────────────────────────

export interface ImageInfo {
  format: 'png' | 'jpeg' | 'webp' | 'unknown';
  width: number;
  height: number;
}

export function parseImage(data: Uint8Array): ImageInfo | null {
  try {
    const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
    // PNG: 8-byte signature then an IHDR chunk carrying the dimensions.
    if (data.length > 24 && d.getUint32(0) === 0x89504e47) {
      return { format: 'png', width: d.getUint32(16), height: d.getUint32(20) };
    }
    // WebP: RIFF....WEBP
    if (data.length > 30 && d.getUint32(0) === 0x52494646 && d.getUint32(8) === 0x57454250) {
      const fourcc = String.fromCharCode(data[12], data[13], data[14], data[15]);
      if (fourcc === 'VP8X') {
        const w = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
        const h = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
        return { format: 'webp', width: w, height: h };
      }
      if (fourcc === 'VP8 ') {
        // Lossy: 3-byte start code at 23..25, then 14-bit width and height.
        const w = (data[26] | (data[27] << 8)) & 0x3fff;
        const h = (data[28] | (data[29] << 8)) & 0x3fff;
        return { format: 'webp', width: w, height: h };
      }
      if (fourcc === 'VP8L') {
        // Lossless: signature byte at 20, then 14-bit (width-1) and (height-1).
        const bits = data[21] | (data[22] << 8) | (data[23] << 16) | (data[24] << 24);
        return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return { format: 'webp', width: 0, height: 0 };
    }
    // JPEG: walk the segment chain to the SOF marker.
    if (data.length > 4 && d.getUint16(0) === 0xffd8) {
      let p = 2;
      while (p + 9 < data.length) {
        if (data[p] !== 0xff) { p++; continue; }
        const marker = data[p + 1];
        const len = d.getUint16(p + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { format: 'jpeg', height: d.getUint16(p + 5), width: d.getUint16(p + 7) };
        }
        p += 2 + len;
      }
      return { format: 'jpeg', width: 0, height: 0 };
    }
  } catch { /* not an image we recognise */ }
  return null;
}

/**
 * Re-encode an image to WebP and report the real byte count.
 *
 * Measured rather than estimated — compression ratios vary far too much by
 * content for a rule of thumb to be worth printing next to a file size.
 */
export async function measureWebp(data: Uint8Array, quality = 0.9): Promise<number | null> {
  try {
    const blob = new Blob([data.slice(0) as unknown as BlobPart]);
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const out: Blob | null = await new Promise(res => canvas.toBlob(res, 'image/webp', quality));
    return out ? out.size : null;
  } catch {
    return null;
  }
}

/** FNV-1a over the bytes — enough to spot assets embedded more than once. */
export function contentHash(data: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}
