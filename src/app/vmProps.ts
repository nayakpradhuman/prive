// Helpers for reading/writing Rive data-binding (ViewModel) properties.
//
// Two things make this fiddly and are worth stating once here:
//
//  1. Property *types* must come from the runtime, not be guessed. Both
//     `ViewModel.properties` and `ViewModelInstance.properties` return
//     `{ name, type }` where `type` is a DataType string ('string', 'number',
//     'enumType', …). Older runtimes handed back an Emscripten enum object, so
//     `normalizeDataType` accepts either shape.
//
//  2. Every accessor (`vmi.string(path)`, `vmi.number(path)`, …) takes a
//     '/'-separated *path* and builds a brand new wrapper object on each call.
//     So we resolve a handle once per property, cache it, and reuse it — that
//     keeps change callbacks alive (the runtime dispatches them through the
//     wrappers it knows about) and avoids allocating on every keystroke.

const DATA_TYPES = [
  'none', 'string', 'number', 'boolean', 'color', 'list', 'enumType',
  'trigger', 'viewModel', 'integer', 'listIndex', 'image', 'artboard',
] as const;

const KNOWN = new Set<string>(DATA_TYPES);
const BY_INDEX: Record<number, string> = DATA_TYPES.reduce(
  (acc, name, i) => { acc[i] = name; return acc; },
  {} as Record<number, string>,
);

export function normalizeDataType(raw: unknown): string {
  if (typeof raw === 'string') return KNOWN.has(raw) ? raw : 'unknown';
  if (typeof raw === 'number') return BY_INDEX[raw] ?? 'unknown';
  if (raw && typeof raw === 'object') {
    const value = (raw as { value?: unknown }).value;
    if (typeof value === 'number') return BY_INDEX[value] ?? 'unknown';
    const asString = String(raw);
    if (KNOWN.has(asString)) return asString;
  }
  return 'unknown';
}

/** A single editable property, addressed by its path from the bound root instance. */
export interface DataProp {
  /** '/'-separated path usable with any `vmi.<type>(path)` accessor. */
  path: string;
  /** Leaf name, for display. */
  name: string;
  type: string;
  depth: number;
}

/** Resolve the typed handle for one property path. */
export function propertyHandle(vmi: any, path: string, type: string): any {
  if (!vmi) return null;
  try {
    switch (type) {
      case 'string':               return vmi.string(path);
      case 'number': case 'integer': return vmi.number(path);
      case 'boolean':              return vmi.boolean(path);
      case 'color':                return vmi.color(path);
      case 'enumType':             return vmi.enum(path);
      case 'trigger':              return vmi.trigger(path);
      case 'list':                 return vmi.list(path);
      case 'image':                return vmi.image(path);
      case 'artboard':             return vmi.artboard(path);
      default:                     return null;
    }
  } catch {
    return null;
  }
}

/** Types whose value we can show and edit in the inspector. */
export function isEditable(type: string): boolean {
  return type === 'string' || type === 'number' || type === 'integer'
      || type === 'boolean' || type === 'color' || type === 'enumType';
}

export function readHandle(handle: any, type: string): any {
  if (!handle) return undefined;
  try {
    switch (type) {
      case 'string':               return handle.value ?? '';
      case 'number': case 'integer': return handle.value ?? 0;
      case 'boolean':              return handle.value ?? false;
      case 'color':                return handle.value ?? 0xff000000;
      case 'enumType':             return handle.value ?? '';
      default:                     return undefined;
    }
  } catch {
    return undefined;
  }
}

export function writeHandle(handle: any, type: string, value: any): void {
  if (!handle) return;
  try {
    switch (type) {
      case 'string':
        handle.value = String(value);
        break;
      case 'number': case 'integer': {
        const n = Number(value);
        if (!Number.isNaN(n)) handle.value = n;
        break;
      }
      case 'boolean':
        handle.value = !!value;
        break;
      case 'color': {
        // Keep the property's current alpha — `rgb()` would force it to opaque.
        const [r, g, b] = hexToRgb(String(value));
        const alpha = (Number(handle.value ?? 0xff000000) >>> 24) & 0xff;
        handle.argb(alpha, r, g, b);
        break;
      }
      case 'enumType':
        handle.value = value;
        break;
    }
  } catch {
    /* a property that vanished with its instance — nothing useful to do */
  }
}

export function enumValues(handle: any): string[] {
  try { return handle?.values ?? []; } catch { return []; }
}

/**
 * Walk a bound instance and flatten every property — including those on nested
 * ViewModels — into path-addressed entries. `viewModel` entries are kept so the
 * UI can render them as groups.
 */
export function collectDataProps(
  vmi: any,
  prefix = '',
  depth = 0,
  out: DataProp[] = [],
  seen: Set<unknown> = new Set(),
): DataProp[] {
  if (!vmi || depth > 6 || seen.has(vmi)) return out;   // depth/seen guard: VMs may reference each other
  seen.add(vmi);

  let props: any[] = [];
  try { props = vmi.properties ?? []; } catch { return out; }

  for (const p of props) {
    const type = normalizeDataType(p?.type);
    const name = p?.name;
    if (!name) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    out.push({ path, name, type, depth });
    if (type === 'viewModel') {
      let child: any = null;
      try { child = vmi.viewModel(name); } catch {}
      collectDataProps(child, path, depth + 1, out, seen);
    }
  }
  return out;
}

export function argbToHex(argb: number): string {
  const u = Number(argb) >>> 0;
  const r = (u >> 16) & 0xff;
  const g = (u >> 8) & 0xff;
  const b = u & 0xff;
  return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
}

export function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) || 0,
    parseInt(hex.slice(3, 5), 16) || 0,
    parseInt(hex.slice(5, 7), 16) || 0,
  ];
}
