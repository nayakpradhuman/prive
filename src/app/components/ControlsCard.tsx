import { useState, useEffect, useRef, useCallback } from 'react';
import { Rive, EventType } from '@rive-app/webgl2';
import { RiveFileInfo } from '../types';
import { Select } from './Select';
import {
  DataProp, collectDataProps, propertyHandle, readHandle, writeHandle,
  enumValues, isEditable, argbToHex,
} from '../vmProps';

interface FiredEvent {
  id: number;
  name: string;
  type: string;
  props: Record<string, unknown>;
  ts: number;
}

function Toggle({ on, onToggle, disabled }: { on: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <button className="tog" data-on={on ? '1' : '0'} onClick={onToggle} disabled={disabled} style={disabled ? { opacity: 0.4 } : {}}>
      <span className="tog-thumb" />
    </button>
  );
}

function Section({ label, sub, children, defaultOpen = true }: { label: string; sub?: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="insp-section">
      <button className="insp-section-head" onClick={() => setOpen(o => !o)}>
        <svg className="insp-chevron" data-open={open ? '1' : '0'} width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <polyline points="6 9 12 15 18 9"/>
        </svg>
        <span className="insp-section-label">{label}</span>
        {sub && <span className="insp-section-sub">{sub}</span>}
      </button>
      {open && <div className="insp-section-body">{children}</div>}
    </div>
  );
}

function NumberRow({ name, value, onChange, disabled, step }: {
  name: string; value: number; onChange: (v: number) => void; disabled?: boolean; step?: number;
}) {
  // Whole numbers step by 1, fractional ones by 0.1 — stepping a font size in
  // hundredths (the old fixed 0.01) was unusable.
  const s = step ?? (Number.isInteger(value) ? 1 : 0.1);
  return (
    <div className="insp-row insp-row-num">
      <span className="insp-prop-name">{name}</span>
      <span className="insp-val-label">V</span>
      <input
        className="insp-num-field"
        type="number"
        value={value}
        step={s}
        disabled={disabled}
        onChange={e => {
          const raw = e.target.value;
          if (raw === '' || raw === '-') return;   // mid-edit, not a value yet
          const n = Number(raw);
          if (!Number.isNaN(n)) onChange(n);
        }}
      />
      <button className="insp-stepper" disabled={disabled} onClick={() => onChange(+(value - s).toFixed(6))}>−</button>
      <button className="insp-stepper" disabled={disabled} onClick={() => onChange(+(value + s).toFixed(6))}>+</button>
    </div>
  );
}

/** Nesting tree built from the flat, path-addressed property list. */
interface VMNode { prop: DataProp; children: VMNode[] }

function buildPropTree(props: DataProp[]): VMNode[] {
  const byPath = new Map<string, VMNode>();
  const roots: VMNode[] = [];
  for (const prop of props) {
    const node: VMNode = { prop, children: [] };
    byPath.set(prop.path, node);
    const cut = prop.path.lastIndexOf('/');
    const parent = cut < 0 ? undefined : byPath.get(prop.path.slice(0, cut));
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}

/** '' for the file's default instance, otherwise a named instance. */
const DEFAULT_INSTANCE = '';

interface Props {
  info: RiveFileInfo;
  rive: Rive;
  selectedArtboard: string;
  selectedSM: string;
  /** Whether the user has playback running — a paused preview needs a manual
   *  one-frame nudge for data edits to become visible. */
  playing: boolean;
  /** Bumped whenever the artboard is re-initialised (Reset), so the data
   *  controls re-adopt the freshly bound instance. */
  resetKey?: number;
  onArtboardChange: (ab: string) => void;
  onSMChange: (sm: string) => void;
  /** A text run confirmed present in this artboard by the probe below. */
  onTextRunFound: (artboard: string, name: string) => void;
}

export function ControlsCard({ info, rive, selectedArtboard, selectedSM, playing, resetKey = 0, onArtboardChange, onSMChange, onTextRunFound }: Props) {
  const [boolVals, setBoolVals] = useState<Record<string, boolean>>({});
  const [numVals, setNumVals] = useState<Record<string, number>>({});
  const [textVals, setTextVals] = useState<Record<string, string>>({});
  const [runProbe, setRunProbe] = useState('');
  const [runMiss, setRunMiss] = useState<string | null>(null);
  const [firedEvents, setFiredEvents] = useState<FiredEvent[]>([]);
  const counterRef = useRef(0);

  // ── Data (ViewModel) state ───────────────────────────────────────
  // One instance is bound at a time — the one the artboard is actually reading
  // from. Everything below is addressed by path off that root instance.
  const [vmRoot, setVmRoot] = useState<any>(null);
  const [vmName, setVmName] = useState('');
  const [vmProps, setVmProps] = useState<DataProp[]>([]);
  const [vmVals, setVmVals] = useState<Record<string, any>>({});
  const [vmInstance, setVmInstance] = useState<string>(DEFAULT_INSTANCE);
  // Resolved property wrappers, cached per path. Reusing them keeps the
  // runtime's change callbacks registered and avoids reallocating per keystroke.
  const handlesRef = useRef<Map<string, any>>(new Map());
  const nudgingRef = useRef(false);
  // Read inside the nudge callback, which outlives the render that scheduled it.
  const playingRef = useRef(playing);
  playingRef.current = playing;

  const artboardSMs = info.stateMachinesByArtboard[selectedArtboard] ?? [];
  const animations = info.animationsByArtboard[selectedArtboard] ?? [];
  const definedEvents = info.eventsByArtboard?.[selectedArtboard] ?? [];
  const textRuns = info.textRunsByArtboard?.[selectedArtboard] ?? [];
  const inputKey = `${selectedArtboard}::${selectedSM}`;
  const inputs = info.inputsByStateMachine[inputKey] ?? [];
  const viewModels = info.viewModels ?? [];

  useEffect(() => {
    setBoolVals({});
    setNumVals({});
    setTextVals({});
    setFiredEvents([]);
  }, [rive]);

  useEffect(() => {
    const handler = (e: any) => {
      const d = e?.data ?? e ?? {};
      setFiredEvents(prev => [
        { id: counterRef.current++, name: d.name ?? '(unknown)', type: d.type ?? 'general', props: d.properties ?? {}, ts: Date.now() },
        ...prev.slice(0, 49),
      ]);
    };
    rive.on(EventType.RiveEvent, handler);
    return () => rive.off(EventType.RiveEvent, handler);
  }, [rive]);

  // ── SM inputs ────────────────────────────────────────────────────
  const setBool = (name: string, val: boolean) => {
    setBoolVals(v => ({ ...v, [name]: val }));
    rive.stateMachineInputs(selectedSM)?.find(i => i.name === name && (i.value = val));
  };

  const setNum = (name: string, val: number) => {
    setNumVals(v => ({ ...v, [name]: val }));
    const inp = rive.stateMachineInputs(selectedSM)?.find(i => i.name === name);
    if (inp) inp.value = val;
  };

  const fireTrigger = (name: string) => {
    rive.stateMachineInputs(selectedSM)?.find(i => i.name === name)?.fire();
  };

  // No Rive web runtime can list an artboard's text runs — `rive.contents` reports only
  // animations and state machines, and the API is lookup-by-name only. So the list starts
  // empty and the user names a run to check it. A run is only queryable at all if it was
  // renamed in the Rive editor, which is the usual reason a lookup misses.
  const probeTextRun = () => {
    const name = runProbe.trim();
    if (!name) return;
    if (textRuns.includes(name)) { setRunProbe(''); setRunMiss(null); return; }
    // A run holding an empty string is still a hit, so test the type, not truthiness.
    // getTextRunValue returns undefined for an absent run (and console.warns).
    let val: unknown;
    try { val = (rive as any).getTextRunValue?.(name); } catch { val = undefined; }
    if (typeof val === 'string') {
      onTextRunFound(selectedArtboard, name);
      setRunProbe('');
      setRunMiss(null);
    } else {
      setRunMiss(name);
    }
  };

  const setTextRun = (runName: string, val: string) => {
    setTextVals(v => ({ ...v, [runName]: val }));
    // (name, value) only — the runtime takes no artboard argument, and `rive` is already
    // the instance for the selected artboard.
    try { (rive as any).setTextRunValue(runName, val); } catch {}
  };

  // ── ViewModel binding ────────────────────────────────────────────
  // The artboard's own instance is already bound (RiveCanvas passes
  // autoBind: true), so there is nothing to "connect" — we adopt whatever the
  // runtime bound and read through it. Binding a *fresh* instance instead, as
  // this panel used to, silently detaches the values you edit from what the
  // artboard renders.

  /** Nudge one frame so an edit is visible even when playback is paused. */
  const nudgeFrame = useCallback(() => {
    if (playingRef.current) return;        // the running loop will pick it up
    if (nudgingRef.current) return;
    const r = rive as any;
    try {
      // A paused state machine never advances, so a new value never reaches the
      // artboard and drawFrame() alone redraws the same thing. Advance one
      // frame, then restore the paused state — unless the user hit Play while
      // the nudge was in flight, in which case leave it playing.
      nudgingRef.current = true;
      r.play();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        nudgingRef.current = false;
        try { if (!playingRef.current) r.pause(); } catch {}
      }));
    } catch { nudgingRef.current = false; }
  }, [rive]);

  /** Take over an already-bound instance: enumerate, read, and subscribe. */
  const adoptInstance = useCallback((root: any) => {
    handlesRef.current.clear();
    if (!root) {
      setVmRoot(null); setVmName(''); setVmProps([]); setVmVals({});
      return;
    }

    const props = collectDataProps(root);
    const vals: Record<string, any> = {};

    for (const p of props) {
      if (p.type === 'viewModel') continue;
      const handle = propertyHandle(root, p.path, p.type);
      if (!handle) continue;
      handlesRef.current.set(p.path, handle);
      if (!isEditable(p.type)) continue;

      const value = readHandle(handle, p.type);
      if (value !== undefined) vals[p.path] = value;

      // Reflect changes driven by the state machine back into the panel.
      try {
        handle.on(() => {
          const next = readHandle(handle, p.type);
          setVmVals(prev => (prev[p.path] === next ? prev : { ...prev, [p.path]: next }));
        });
      } catch {}
    }

    let name = '';
    try { name = root.viewModelName ?? ''; } catch {}

    setVmRoot(root);
    setVmName(name || info.defaultViewModelName || viewModels[0]?.name || '');
    setVmProps(props);
    setVmVals(vals);
  }, [info.defaultViewModelName, viewModels]);

  // Adopt the auto-bound instance whenever the Rive instance changes (new file,
  // artboard, or state machine).
  useEffect(() => {
    setVmInstance(DEFAULT_INSTANCE);
    let root: any = null;
    try { root = (rive as any).viewModelInstance ?? null; } catch {}
    adoptInstance(root);
  }, [rive, resetKey, adoptInstance]);

  /** Switch which named instance drives the artboard (e.g. Hindi ⇄ English). */
  const selectInstance = (instanceName: string) => {
    const target = vmName || info.defaultViewModelName || viewModels[0]?.name;
    if (!target) return;
    try {
      const vmObj = (rive as any).viewModelByName(target);
      if (!vmObj) return;
      const next = instanceName ? vmObj.instanceByName(instanceName) : vmObj.defaultInstance();
      if (!next) return;
      (rive as any).bindViewModelInstance(next);
      setVmInstance(instanceName);
      adoptInstance(next);
      nudgeFrame();
    } catch {}
  };

  const setVMValue = (prop: DataProp, value: any) => {
    setVmVals(prev => ({ ...prev, [prop.path]: value }));
    let handle = handlesRef.current.get(prop.path);
    if (!handle) {
      handle = propertyHandle(vmRoot, prop.path, prop.type);
      if (handle) handlesRef.current.set(prop.path, handle);
    }
    if (!handle) return;
    writeHandle(handle, prop.type, value);
    nudgeFrame();
  };

  const fireVMTrigger = (prop: DataProp) => {
    let handle = handlesRef.current.get(prop.path);
    if (!handle) {
      handle = propertyHandle(vmRoot, prop.path, 'trigger');
      if (handle) handlesRef.current.set(prop.path, handle);
    }
    try { handle?.trigger(); } catch {}
    nudgeFrame();
  };

  // ── Prop editor renderers ─────────────────────────────────────────

  const renderPropRow = (prop: DataProp) => {
    const { path, name, type } = prop;
    const val = vmVals[path];
    const onSet = (v: any) => setVMValue(prop, v);

    if (type === 'trigger') {
      return (
        <div key={path} className="insp-row" onClick={() => fireVMTrigger(prop)} style={{ cursor: 'pointer' }}>
          <span className="insp-prop-name">{name}</span>
          <span className="insp-type-label insp-type-trigger">trigger</span>
        </div>
      );
    }
    if (type === 'boolean') {
      const on = val ?? false;
      return (
        <div key={path} className="insp-row">
          <span className="insp-prop-name">{name}</span>
          <Toggle on={on} onToggle={() => onSet(!on)} />
        </div>
      );
    }
    if (type === 'number' || type === 'integer') {
      return (
        <NumberRow
          key={path}
          name={name}
          value={val ?? 0}
          step={type === 'integer' ? 1 : undefined}
          onChange={onSet}
        />
      );
    }
    if (type === 'string') {
      return (
        <div key={path} className="insp-row insp-row-text">
          <span className="insp-prop-name">{name}</span>
          <input
            className="insp-text-input"
            type="text"
            value={val ?? ''}
            placeholder="value…"
            onChange={e => onSet(e.target.value)}
          />
        </div>
      );
    }
    if (type === 'color') {
      const hex = argbToHex(val ?? 0xff000000);
      return (
        <div key={path} className="insp-row">
          <span className="insp-prop-name">{name}</span>
          <div className="data-color-wrap">
            <input type="color" className="data-color-input" value={hex} onChange={e => onSet(e.target.value)} />
            <span className="data-color-hex">{hex}</span>
          </div>
        </div>
      );
    }
    if (type === 'enumType') {
      const enumVals = enumValues(handlesRef.current.get(path));
      const cur = val ?? '';
      return (
        <div key={path} className="insp-row">
          <span className="insp-prop-name">{name}</span>
          <select className="data-enum-select" value={cur} onChange={e => onSet(e.target.value)}>
            {enumVals.length === 0 && <option value={cur}>{cur || '—'}</option>}
            {enumVals.map((v: string) => <option key={v} value={v}>{v}</option>)}
          </select>
        </div>
      );
    }
    // list / image / artboard / unknown — readonly
    return (
      <div key={path} className="insp-row">
        <span className="insp-prop-name">{name}</span>
        <span className="insp-type-label">{type}</span>
      </div>
    );
  };

  /** Leaves first, then each nested ViewModel as its own collapsible group. */
  const renderPropNodes = (nodes: VMNode[]): React.ReactNode => {
    const leaves = nodes.filter(n => n.prop.type !== 'viewModel');
    const groups = nodes.filter(n => n.prop.type === 'viewModel');
    return (
      <>
        {leaves.length > 0 && (
          <div className="insp-prop-list">{leaves.map(n => renderPropRow(n.prop))}</div>
        )}
        {groups.map(n => (
          <Section key={n.prop.path} label={n.prop.name} defaultOpen>
            {n.children.length > 0
              ? renderPropNodes(n.children)
              : <span className="empty-label" style={{ padding: '4px 14px', display: 'block' }}>No editable properties.</span>}
          </Section>
        ))}
      </>
    );
  };

  // Named instances of the ViewModel currently driving the artboard.
  const activeVMInstanceNames =
    viewModels.find(vm => vm.name === vmName)?.instanceNames ?? [];

  const bools = inputs.filter(i => i.type === 'boolean');
  const nums = inputs.filter(i => i.type === 'number');
  const triggers = inputs.filter(i => i.type === 'trigger');
  const hasInputs = inputs.length > 0;

  return (
    <div className="card ctrl-card">
      <div className="ctrl-card-head">
        <span className="ctrl-card-title">Controls</span>
      </div>

      <div className="ctrl-scroll">
        {/* Artboard selector */}
        {info.artboards.length > 1 && (
          <div style={{ padding: '10px 14px 0' }}>
            <div className="sec-label" style={{ marginBottom: 6 }}>Artboard</div>
            <div className="artboard-chips">
              {info.artboards.map(ab => (
                <button key={ab} className="ab-chip" data-on={selectedArtboard === ab ? '1' : '0'} onClick={() => onArtboardChange(ab)}>
                  {ab}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* ── State Machine inputs ── */}
        {artboardSMs.length > 0 && (
          <Section label="State Machine">
            <div style={{ padding: '6px 14px 4px' }}>
              <Select
                value={selectedSM}
                options={artboardSMs.map(sm => ({ value: sm, label: sm }))}
                onChange={onSMChange}
              />
            </div>

            {hasInputs ? (
              <div className="insp-prop-list">
                {triggers.map(inp => (
                  <div key={inp.name} className="insp-row" onClick={() => fireTrigger(inp.name)} style={{ cursor: 'pointer' }}>
                    <span className="insp-prop-name">{inp.name}</span>
                    <span className="insp-type-label insp-type-trigger">trigger</span>
                  </div>
                ))}
                {bools.map(inp => {
                  const on = boolVals[inp.name] ?? (inp.defaultValue as boolean) ?? false;
                  return (
                    <div key={inp.name} className="insp-row">
                      <span className="insp-prop-name">{inp.name}</span>
                      <Toggle on={on} onToggle={() => setBool(inp.name, !on)} />
                    </div>
                  );
                })}
                {nums.map(inp => {
                  const val = numVals[inp.name] ?? (inp.defaultValue as number) ?? 0;
                  const def = (inp.defaultValue as number) ?? 0;
                  const step = def > 0 && def <= 1 ? 0.01 : 1;
                  return (
                    <NumberRow
                      key={inp.name}
                      name={inp.name}
                      value={val}
                      step={step}
                      onChange={v => setNum(inp.name, v)}
                    />
                  );
                })}
              </div>
            ) : (
              <span className="empty-label" style={{ padding: '6px 14px', display: 'block' }}>No inputs in "{selectedSM}".</span>
            )}
          </Section>
        )}

        {/* ── Animations ── */}
        {animations.length > 0 && (
          <Section label="Animations" defaultOpen={false}>
            <div className="insp-prop-list">
              {animations.map(a => (
                <div key={a} className="insp-row" onClick={() => rive.play(a)} style={{ cursor: 'pointer' }}>
                  <span className="insp-prop-name">{a}</span>
                  <span className="insp-type-label">play</span>
                </div>
              ))}
            </div>
          </Section>
        )}

        {/* ── Text Runs ── */}
        {/* Always rendered: the list can only be filled by probing, so hiding the section
            when it is empty would make discovery impossible. */}
        <Section label="Text Runs" sub={textRuns.length ? String(textRuns.length) : undefined} defaultOpen={false}>
            <div className="insp-prop-list">
              {textRuns.map(runName => {
                const val = textVals[runName] ?? ((rive as any).getTextRunValue?.(runName) ?? '');
                return (
                  <div key={runName} className="insp-row insp-row-text">
                    <span className="insp-prop-name">{runName}</span>
                    <input
                      className="insp-text-input"
                      type="text"
                      value={val}
                      placeholder="value…"
                      onChange={e => setTextRun(runName, e.target.value)}
                    />
                  </div>
                );
              })}

              <div className="insp-row insp-row-text">
                <input
                  className="insp-text-input"
                  type="text"
                  value={runProbe}
                  placeholder="text run name…"
                  onChange={e => { setRunProbe(e.target.value); setRunMiss(null); }}
                  onKeyDown={e => { if (e.key === 'Enter') probeTextRun(); }}
                />
                <button className="ev-clear-btn" onClick={probeTextRun} disabled={!runProbe.trim()}>check</button>
              </div>
              {runMiss !== null ? (
                <span className="run-probe-note run-probe-miss">
                  No run named "{runMiss}" in this artboard. A run is only queryable if it was
                  renamed in the Rive editor.
                </span>
              ) : (
                <span className="run-probe-note">
                  Rive cannot list text runs — name one to check it. Hits are added here and to
                  the generated code.
                </span>
              )}
            </div>
        </Section>

        {/* ── Data (ViewModel) ── */}
        {vmRoot && (
          <Section label="data" sub={vmName}>
            {/* Instance switcher — stays available so you can flip between
                instances (e.g. Hindi ⇄ English) as often as you like. */}
            {activeVMInstanceNames.length > 0 && (
              <div style={{ padding: '6px 14px 8px' }}>
                <div className="artboard-chips">
                  <button
                    className="ab-chip"
                    data-on={vmInstance === DEFAULT_INSTANCE ? '1' : '0'}
                    onClick={() => selectInstance(DEFAULT_INSTANCE)}
                  >
                    Default
                  </button>
                  {activeVMInstanceNames.map(n => (
                    <button
                      key={n}
                      className="ab-chip"
                      data-on={vmInstance === n ? '1' : '0'}
                      onClick={() => selectInstance(n)}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {vmProps.length > 0
              ? renderPropNodes(buildPropTree(vmProps))
              : <span className="empty-label" style={{ padding: '6px 14px', display: 'block' }}>No properties on "{vmName}".</span>}
          </Section>
        )}

        {/* ── Events ── */}
        <Section label="Events" defaultOpen={false}>
          {definedEvents.length > 0 && (
            <div className="insp-prop-list" style={{ borderBottom: '1px solid var(--line)', marginBottom: 6 }}>
              {definedEvents.map(ev => (
                <div key={ev.name} className="insp-row">
                  <span className="insp-prop-name">{ev.name}</span>
                  <span className="insp-type-label">{ev.type === 'openUrl' ? 'url' : 'event'}</span>
                </div>
              ))}
            </div>
          )}

          <div style={{ padding: '0 14px 10px' }}>
            <div className="ev-log-head" style={{ marginBottom: 6 }}>
              <span className="insp-section-sub" style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 }}>Live log</span>
              {firedEvents.length > 0 && (
                <button className="ev-clear-btn" onClick={() => setFiredEvents([])}>Clear</button>
              )}
            </div>
            {firedEvents.length === 0 ? (
              <span className="empty-label">No events yet. Interact with the animation.</span>
            ) : (
              <div className="ev-log">
                {firedEvents.map(ev => {
                  const propEntries = Object.entries(ev.props);
                  const time = new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                  return (
                    <div key={ev.id} className="ev-log-row">
                      <span className="ev-log-time">{time}</span>
                      <span className="ev-log-name">{ev.name}</span>
                      {propEntries.length > 0 && (
                        <span className="ev-log-props">{propEntries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Section>

        {/* Empty state */}
        {artboardSMs.length === 0 && animations.length === 0 && textRuns.length === 0 && !vmRoot && (
          <span className="empty-label" style={{ padding: '16px 14px', display: 'block' }}>No state machines, animations or data in this artboard.</span>
        )}
      </div>
    </div>
  );
}
