import { useState, useEffect, useCallback } from 'react';
import { Rive } from '@rive-app/webgl2';
import { RiveFileInfo } from '../types';
import {
  CompressReport, CoverageScope, COVERAGE_LABELS, RawAsset,
  buildReport, collectUsedCodepoints, formatBytes,
} from '../rivAnalyze';

const SCOPES: CoverageScope[] = ['used', 'usedLatin', 'usedScript', 'none'];

/** How safe each scope is for text that changes at runtime. */
const SCOPE_RISK: Record<CoverageScope, { level: 'safe' | 'caution' | 'unsafe'; note: string }> = {
  used: {
    level: 'unsafe',
    note: 'Only the characters this file already renders survive. Any other character — typed by a user, returned by an API, or set through data binding — renders blank.',
  },
  usedLatin: {
    level: 'caution',
    note: 'Safe for runtime text in Latin letters, digits and common punctuation. Text in the file\'s other scripts is limited to the characters already present.',
  },
  usedScript: {
    level: 'safe',
    note: 'Keeps every character of the scripts this file uses, so data-bound text stays fully editable in those languages.',
  },
  none: {
    level: 'safe',
    note: 'Fonts are left exactly as they are. Nothing can regress.',
  },
};

interface Props {
  info: RiveFileInfo;
  rive: Rive;
  buffer: ArrayBuffer;
}

export function CompressCard({ info, rive, buffer }: Props) {
  const [report, setReport] = useState<CompressReport | null>(null);
  const [scope, setScope] = useState<CoverageScope>('usedScript');
  const [status, setStatus] = useState<'idle' | 'running' | 'error'>('idle');
  const [error, setError] = useState('');

  // Assets are only handed to an assetLoader during load, so the report needs a
  // second, throwaway Rive instance built from the same buffer.
  const analyze = useCallback(async () => {
    setStatus('running');
    setError('');
    try {
      const assets: RawAsset[] = [];
      const canvas = document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;

      const used = await new Promise<Set<number>>((resolve, reject) => {
        const probe: Rive = new Rive({
          buffer: buffer.slice(0),
          canvas,
          autoplay: false,
          autoBind: true,
          enableRiveAssetCDN: false,
          assetLoader: (asset: any, bytes: Uint8Array) => {
            // The runtime only wraps image/audio/font assets — anything else
            // arrives as `undefined`, and throwing in here aborts the load.
            try {
              // `bytes` is a view into WASM memory and goes stale once loading
              // finishes — copy it now or it reads as garbage later.
              assets.push({
                name: asset?.name || '(unnamed)',
                ext: asset?.fileExtension || '',
                isFont: !!asset?.isFont,
                isImage: !!asset?.isImage,
                isAudio: !!asset?.isAudio,
                bytes: bytes ? new Uint8Array(bytes.slice(0)) : null,
              });
            } catch { /* skip an asset we cannot describe */ }
            return false;                 // let the runtime load it as usual
          },
          onLoad: () => {
            const cps = collectUsedCodepoints(probe, info.textRunsByArtboard);
            resolve(cps);
            try { probe.cleanup(); } catch {}
          },
          onLoadError: () => reject(new Error('Could not read this file for analysis.')),
        } as any);
      });

      setReport(await buildReport(info.fileName, buffer.byteLength, assets, used));
      setStatus('idle');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }, [buffer, info.fileName, info.textRunsByArtboard]);

  useEffect(() => { setReport(null); setStatus('idle'); }, [buffer]);

  const downloadReport = () => {
    if (!report) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    a.download = `${info.fileName.replace(/\.riv$/i, '')}-compress-report.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const risk = SCOPE_RISK[scope];
  const total = report?.totals[scope];

  return (
    <div className="card cmp-card">
      <div className="card-head">
        <div className="card-title">
          Compress <span className="cmp-debug-tag">debug</span>
        </div>
        <div className="card-sub">
          Analysis only — this reads your file and reports what could be removed. It does not write anything.
        </div>
      </div>

      {!report && (
        <div className="cmp-empty">
          <button className="cmp-run-btn" onClick={analyze} disabled={status === 'running'}>
            {status === 'running' ? 'Analysing…' : 'Analyse file'}
          </button>
          {status === 'error' && <span className="cmp-err">{error}</span>}
        </div>
      )}

      {report && (
        <div className="cmp-body">
          {/* Size breakdown */}
          <div className="cmp-section">
            <div className="cmp-section-title">Where the bytes are</div>
            <div className="cmp-bar">
              {report.assets.map(a => (
                <div
                  key={a.name}
                  className="cmp-bar-seg"
                  data-kind={a.kind}
                  style={{ width: `${a.shareOfFile * 100}%` }}
                  title={`${a.name} — ${formatBytes(a.bytes)}`}
                />
              ))}
              <div
                className="cmp-bar-seg"
                data-kind="other"
                style={{ width: `${(report.otherBytes / report.fileBytes) * 100}%` }}
                title={`Artboards, animations, data binding — ${formatBytes(report.otherBytes)}`}
              />
            </div>
            <div className="cmp-rows">
              {report.assets.map(a => (
                <div className="cmp-row" key={a.name}>
                  <span className="cmp-dot" data-kind={a.kind} />
                  <span className="cmp-row-name">{a.name}</span>
                  <span className="cmp-row-meta">
                    {a.duplicateOf
                      ? `duplicate of ${a.duplicateOf}`
                      : a.font
                        ? `${a.font.numGlyphs} glyphs · ${a.font.mappedCodepoints} mapped`
                        : a.image
                          ? `${a.image.format} ${a.image.width}×${a.image.height}` +
                            (a.image.webpBytes ? ` · webp ${formatBytes(a.image.webpBytes)}` : '')
                          : a.kind}
                  </span>
                  <span className="cmp-row-size">{formatBytes(a.bytes)}</span>
                  <span className="cmp-row-pct">{(a.shareOfFile * 100).toFixed(1)}%</span>
                </div>
              ))}
              <div className="cmp-row">
                <span className="cmp-dot" data-kind="other" />
                <span className="cmp-row-name">Artboards, animations, data binding</span>
                <span className="cmp-row-meta">never modified</span>
                <span className="cmp-row-size">{formatBytes(report.otherBytes)}</span>
                <span className="cmp-row-pct">{((report.otherBytes / report.fileBytes) * 100).toFixed(1)}%</span>
              </div>
            </div>
          </div>

          {/* Coverage scope */}
          <div className="cmp-section">
            <div className="cmp-section-title">
              Font coverage to keep
              <span className="cmp-section-hint">{report.usedCodepoints.length} characters are used by this file</span>
            </div>
            <div className="cmp-scopes">
              {SCOPES.map(s => {
                const t = report.totals[s];
                return (
                  <button key={s} className="cmp-scope" data-on={scope === s ? '1' : '0'} onClick={() => setScope(s)}>
                    <span className="cmp-scope-label">{COVERAGE_LABELS[s]}</span>
                    <span className="cmp-scope-size">{formatBytes(t.bytes)}</span>
                    <span className="cmp-scope-saved">
                      {t.saved > 0 ? `−${((t.saved / report.fileBytes) * 100).toFixed(0)}%` : '—'}
                    </span>
                    <span className="cmp-scope-risk" data-level={SCOPE_RISK[s].level}>{SCOPE_RISK[s].level}</span>
                  </button>
                );
              })}
            </div>
            <div className="cmp-risk-note" data-level={risk.level}>{risk.note}</div>
          </div>

          {/* Per-font detail for the selected scope */}
          {report.assets.filter(a => a.font).length > 0 && (
            <div className="cmp-section">
              <div className="cmp-section-title">Per font · {COVERAGE_LABELS[scope]}</div>
              <div className="cmp-rows">
                {report.assets.filter(a => a.font).map(a => {
                  const est = a.font!.scopes[scope];
                  return (
                    <div className="cmp-font" key={a.name}>
                      <div className="cmp-font-head">
                        <span className="cmp-row-name">{a.font!.family || a.name}</span>
                        <span className="cmp-row-meta">{a.font!.subfamily} · {a.font!.outlines}</span>
                        <span className="cmp-row-size">
                          {formatBytes(a.bytes)}
                          {est && <> → <strong>{formatBytes(est.estimatedBytes)}</strong></>}
                        </span>
                      </div>
                      {est ? (
                        <div className="cmp-font-detail">
                          <span>{est.keptGlyphs} of {est.totalGlyphs} glyphs kept</span>
                          <span>outlines {formatBytes(est.outlineBytesKept)}</span>
                          <span>shaping {formatBytes(est.layoutBytesKept)} (kept whole)</span>
                          {est.missingCodepoints.length > 0 && (
                            <span className="cmp-warn">
                              {est.missingCodepoints.length} used characters are not in this font
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="cmp-font-detail"><span>Left unchanged</span></div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Characters in use */}
          <div className="cmp-section">
            <div className="cmp-section-title">Characters this file renders</div>
            <div className="cmp-chars">{report.usedSample || '—'}</div>
          </div>

          {/* Caveats */}
          <div className="cmp-section">
            <div className="cmp-section-title">Before you compress</div>
            <ul className="cmp-notes">
              {report.notes.map((n, i) => <li key={i}>{n}</li>)}
            </ul>
          </div>

          <div className="cmp-actions">
            <button className="cmp-run-btn" onClick={analyze}>Re-analyse</button>
            <button className="cmp-dl-btn" onClick={downloadReport}>Download report (JSON)</button>
            <span className="cmp-summary">
              {total && total.saved > 0
                ? `${formatBytes(report.fileBytes)} → ${formatBytes(total.bytes)} · saves ${formatBytes(total.saved)}`
                : `${formatBytes(report.fileBytes)} · no change`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
