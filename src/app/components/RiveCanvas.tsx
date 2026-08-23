import { useEffect, useRef, useCallback, useState } from 'react';
import { Rive, StateMachineInputType, EventType, Layout, Fit, Alignment } from '@rive-app/webgl2';
import { RiveFileInfo, RiveInputInfo, RiveEventInfo, RiveViewModelInfo } from '../types';
import { normalizeDataType } from '../vmProps';

const ALIGN_MAP: Record<string, Alignment> = {
  tl: Alignment.TopLeft,    tc: Alignment.TopCenter,    tr: Alignment.TopRight,
  ml: Alignment.CenterLeft, mc: Alignment.Center,       mr: Alignment.CenterRight,
  bl: Alignment.BottomLeft, bc: Alignment.BottomCenter, br: Alignment.BottomRight,
};

const FIT_MAP: Record<string, Fit> = {
  contain: Fit.Contain, cover: Fit.Cover, fill: Fit.Fill,
  fitWidth: Fit.FitWidth, fitHeight: Fit.FitHeight, none: Fit.None,
};

interface Props {
  buffer: ArrayBuffer;
  artboard: string;
  stateMachine: string;
  align?: string;
  fit?: string;
  onInfoExtracted: (info: Omit<RiveFileInfo, 'fileName' | 'fileSize'>) => void;
  onRiveReady: (rive: Rive) => void;
  bgColor: string;
}

export function RiveCanvas({ buffer, artboard, stateMachine, align = 'mc', fit = 'contain', onInfoExtracted, onRiveReady, bgColor }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const riveRef = useRef<Rive | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const cleanup = useCallback(() => {
    if (riveRef.current) {
      try { riveRef.current.cleanup(); } catch {}
      riveRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!canvasRef.current || !buffer) return;
    cleanup();
    setIsLoading(true);
    setError(null);

    const bufferCopy = buffer.slice(0);

    const r = new Rive({
      buffer: bufferCopy,
      canvas: canvasRef.current,
      artboard: artboard || undefined,
      // Only pass stateMachine if it is non-empty; empty string causes the
      // "not found, falling back" warning from the Rive runtime.
      stateMachines: stateMachine || undefined,
      autoplay: true,
      // Bind the artboard's own default ViewModel instance from the first frame.
      // Without this nothing is bound, so data-bound text/values render from
      // whatever was baked in at design time and edits have nowhere to land.
      autoBind: true,
      onLoad: () => {
        setIsLoading(false);

        const contents = r.contents;
        const allArtboards = contents?.artboards ?? [];

        const artboards = allArtboards.map((a) => a.name);

        // Per-artboard maps — never mix SMs across artboards.
        const stateMachinesByArtboard: Record<string, string[]> = {};
        const animationsByArtboard: Record<string, string[]> = {};
        const inputsByStateMachine: Record<string, RiveInputInfo[]> = {};
        const eventsByArtboard: Record<string, RiveEventInfo[]> = {};
        const textRunsByArtboard: Record<string, string[]> = {};

        for (const ab of allArtboards) {
          stateMachinesByArtboard[ab.name] = (ab.stateMachines ?? []).map((sm) => sm.name);
          animationsByArtboard[ab.name] = ab.animations ?? [];
          // Events and text runs are read defensively and always come back empty:
          // `rive.contents` reports only name/animations/stateMachines. Checked against
          // @rive-app/webgl2 2.37.8 and 2.40.1 (latest) — the string "textRuns" appears
          // nowhere in either package, so this was never an API, not version drift. The
          // only text-run access is by name (textRun / getTextRunValue). Don't build on
          // these lists without first enumerating runs from the .riv itself.
          // 131 = RiveEventType.OpenUrl in the Rive runtime
          const rawEvents: any[] = (ab as any).events ?? [];
          eventsByArtboard[ab.name] = rawEvents.map((e: any) => ({
            name: e.name,
            type: (e.type === 131 ? 'openUrl' : 'general') as RiveEventInfo['type'],
          }));
          const rawRuns: any[] = (ab as any).textRuns ?? [];
          textRunsByArtboard[ab.name] = rawRuns.map((t: any) => t.name ?? t).filter(Boolean);

          for (const sm of ab.stateMachines ?? []) {
            // Store inputs keyed by "artboardName::smName" to avoid collisions
            // when two artboards have a SM with the same name.
            const key = `${ab.name}::${sm.name}`;
            inputsByStateMachine[key] = (sm.inputs ?? []).map((inp) => {
              let type: RiveInputInfo['type'] = 'trigger';
              let defaultValue: number | boolean | undefined;
              if (inp.type === StateMachineInputType.Boolean) {
                type = 'boolean';
                defaultValue = inp.initialValue as boolean | undefined;
              } else if (inp.type === StateMachineInputType.Number) {
                type = 'number';
                defaultValue = inp.initialValue as number | undefined;
              }
              return { name: inp.name, type, defaultValue };
            });
          }
        }

        // Extract ViewModels (data binding). `type` is a DataType string on
        // current runtimes and an Emscripten enum object on older ones, so it
        // goes through normalizeDataType.
        const viewModels: RiveViewModelInfo[] = [];
        const vmCount = r.viewModelCount ?? 0;
        for (let vi = 0; vi < vmCount; vi++) {
          const vm = r.viewModelByIndex(vi);
          if (!vm) continue;
          viewModels.push({
            name: vm.name,
            instanceCount: vm.instanceCount ?? 0,
            instanceNames: (vm as any).instanceNames ?? [],
            properties: ((vm as any).properties ?? []).map((p: any) => ({
              name: p.name,
              dataType: normalizeDataType(p.type),
            })),
          });
        }

        // Which ViewModel this artboard is actually driven by — a file can hold
        // several, and only this one is bound by autoBind.
        let defaultViewModelName = '';
        try { defaultViewModelName = (r as any).defaultViewModel()?.name ?? ''; } catch {}

        onInfoExtracted({ artboards, stateMachinesByArtboard, animationsByArtboard, inputsByStateMachine, eventsByArtboard, textRunsByArtboard, viewModels, defaultViewModelName });
        onRiveReady(r);
        r.resizeDrawingSurfaceToCanvas();
      },
      onLoadError: () => {
        setIsLoading(false);
        setError('Failed to load Rive file. Make sure it is a valid .riv file.');
      },
    });

    riveRef.current = r;

    const observer = new ResizeObserver(() => {
      riveRef.current?.resizeDrawingSurfaceToCanvas();
    });
    if (containerRef.current) observer.observe(containerRef.current);

    return () => observer.disconnect();
  }, [buffer, artboard, stateMachine]);

  // Apply layout changes live without remounting
  useEffect(() => {
    if (!riveRef.current) return;
    riveRef.current.layout = new Layout({
      fit: FIT_MAP[fit] ?? Fit.Contain,
      alignment: ALIGN_MAP[align] ?? Alignment.Center,
    });
  }, [align, fit]);

  useEffect(() => () => cleanup(), []);

  return (
    <div ref={containerRef} style={{ position: 'absolute', inset: 0 }}>
      {isLoading && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, zIndex: 10 }}>
          <div className="spinner" />
          <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>Loading…</span>
        </div>
      )}
      {error && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10 }}>
          <div style={{ textAlign: 'center' }}>
            <p className="stage-err">{error}</p>
          </div>
        </div>
      )}
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', opacity: isLoading || error ? 0 : 1 }} />
    </div>
  );
}
