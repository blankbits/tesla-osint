import { useEffect, useState } from 'react';
import type { CandidateRecord, FrameRecord, TimeZoneKey } from '../types/osint';
import {
  formatPct,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';
import { CandidateImage, type MediaSourceMode } from './CandidateImage';

export type LightboxState =
  | { kind: 'candidate'; items: CandidateRecord[]; index: number; initialMode?: MediaSourceMode }
  | { kind: 'frame'; items: FrameRecord[]; index: number };

interface MediaLightboxProps {
  state: LightboxState;
  timezone: TimeZoneKey;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onInspectInRaw?: (candidateId: string) => void;
}

function strokeForFrameCand(verdict: string | null): string {
  switch (verdict) {
    case 'confirmed_cybercab':
      return '#10b981';
    case 'possible_needs_review':
      return '#f59e0b';
    case 'not_cybercab':
      return '#ef4444';
    case 'unidentifiable':
      return '#38bdf8';
    default:
      return '#64748b';
  }
}

export function MediaLightbox({
  state,
  timezone,
  onClose,
  onNavigate,
  onInspectInRaw,
}: MediaLightboxProps) {
  const [candMode, setCandMode] = useState<MediaSourceMode>(
    state.kind === 'candidate' && state.initialMode ? state.initialMode : 'crop'
  );
  const [showBoxes, setShowBoxes] = useState(true);

  const length = state.items.length;
  const idx = state.index;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && idx > 0) onNavigate(idx - 1);
      else if (e.key === 'ArrowRight' && idx < length - 1) onNavigate(idx + 1);
      else if (e.key.toLowerCase() === 'b') setShowBoxes((v) => !v);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [idx, length, onClose, onNavigate]);

  if (state.kind === 'candidate') {
    const item = state.items[idx];
    if (!item) return null;
    const vMeta = verdictMeta(item.vlmVerdict);
    const hMeta = item.humanLabel ? humanLabelMeta(item.humanLabel) : null;

    return (
      <div
        className="modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        role="dialog"
        aria-modal="true"
        aria-label={`Candidate ${item.candidateId}`}
      >
        <div className="lightbox-card">
          <div className="lightbox-header">
            <div className="lightbox-title-group">
              <span className={`badge badge-${vMeta.tone}`}>{vMeta.shortLabel}</span>
              {hMeta && <span className={`badge badge-${hMeta.tone}`}>{hMeta.shortLabel}</span>}
              <span className="lightbox-title">
                CAM {item.cameraId} — {item.locationName}
              </span>
            </div>

            <div className="lightbox-controls">
              <div className="seg-group">
                <button
                  type="button"
                  className={`btn btn-xs${candMode === 'crop' ? ' btn-toggle-on' : ''}`}
                  onClick={() => setCandMode('crop')}
                >
                  Crop
                </button>
                <button
                  type="button"
                  className={`btn btn-xs${candMode === 'raw' ? ' btn-toggle-on' : ''}`}
                  onClick={() => setCandMode('raw')}
                >
                  Raw + BBox
                </button>
                <button
                  type="button"
                  className={`btn btn-xs${candMode === 'context' ? ' btn-toggle-on' : ''}`}
                  onClick={() => setCandMode('context')}
                  disabled={!item.hasContext}
                >
                  SoM Context
                </button>
              </div>
              {candMode === 'raw' && (
                <button
                  type="button"
                  className={`btn btn-xs${showBoxes ? ' btn-toggle-on' : ''}`}
                  onClick={() => setShowBoxes((v) => !v)}
                >
                  BBox (B)
                </button>
              )}
              <button type="button" className="btn btn-xs" onClick={onClose}>
                Esc ✕
              </button>
            </div>
          </div>

          <div className="lightbox-body">
            <div className="lightbox-stage">
              <button
                type="button"
                className="lightbox-nav prev"
                disabled={idx <= 0}
                onClick={() => onNavigate(idx - 1)}
                aria-label="Previous"
              >
                ‹
              </button>
              <div className="lightbox-image-wrap">
                <CandidateImage candidate={item} mode={candMode} showBox={showBoxes} />
              </div>
              <button
                type="button"
                className="lightbox-nav next"
                disabled={idx >= length - 1}
                onClick={() => onNavigate(idx + 1)}
                aria-label="Next"
              >
                ›
              </button>
            </div>

            <aside className="lightbox-sidebar">
              <div className="lb-section">
                <div className="lb-section-title">Scores</div>
                <dl className="meta-kv">
                  <dt>VLM Conf</dt>
                  <dd>{formatPct(item.vlmConfidence, 1)}</dd>
                  <dt>Heuristic</dt>
                  <dd>{formatScore(item.heuristicScore, 4)}</dd>
                  <dt>YOLO Conf</dt>
                  <dd>{formatScore(item.yoloConf, 4)}</dd>
                  <dt>Embedding</dt>
                  <dd>{item.embeddingScore != null ? formatScore(item.embeddingScore, 4) : '—'}</dd>
                  <dt>Quality</dt>
                  <dd>{item.vlm?.image_quality || '—'}</dd>
                </dl>
              </div>

              <div className="lb-section">
                <div className="lb-section-title">Capture</div>
                <dl className="meta-kv">
                  <dt>Item</dt>
                  <dd>{idx + 1} / {length}</dd>
                  <dt>Captured</dt>
                  <dd>{formatTimestamp(item.capturedAt, timezone)} {timezone}</dd>
                  <dt>Lighting</dt>
                  <dd>{item.isDaytime ? 'Daytime' : 'Night'} (luma {item.meanLuma.toFixed(0)})</dd>
                  <dt>Crop Size</dt>
                  <dd>{item.cropWidth}×{item.cropHeight}px</dd>
                  <dt>Frame Size</dt>
                  <dd>{item.frameWidth}×{item.frameHeight}px</dd>
                  <dt>Sector</dt>
                  <dd>{item.signalEngArea || '—'}</dd>
                </dl>
              </div>

              {item.vlm && (
                <div className="lb-section">
                  <div className="lb-section-title">VLM Assessment</div>
                  {item.vlm.observed_cues && item.vlm.observed_cues.length > 0 && (
                    <div className="cue-tags">
                      {item.vlm.observed_cues.map((cue) => (
                        <span key={cue} className="cue-tag">
                          {cue}
                        </span>
                      ))}
                    </div>
                  )}
                  {item.vlm.confuser_check && (
                    <p className="lb-rationale">{item.vlm.confuser_check}</p>
                  )}
                </div>
              )}

              {onInspectInRaw && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    onInspectInRaw(item.candidateId);
                    onClose();
                  }}
                >
                  Open Full Cascade →
                </button>
              )}
            </aside>
          </div>

          <div className="lightbox-footer">
            <span>← / → navigate · B toggles box · Esc closes</span>
            <span className="mono">{item.candidateId}</span>
          </div>
        </div>
      </div>
    );
  }

  // Raw frame mode
  const frame = state.items[idx];
  if (!frame) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`Frame ${frame.frameId}`}
    >
      <div className="lightbox-card">
        <div className="lightbox-header">
          <div className="lightbox-title-group">
            <span className="cam-chip">CAM {frame.cameraId}</span>
            <span className="lightbox-title">{frame.locationName}</span>
            {frame.hitCount > 0 && (
              <span className="badge badge-green">{frame.hitCount} HIT{frame.hitCount > 1 ? 'S' : ''}</span>
            )}
          </div>
          <div className="lightbox-controls">
            <button
              type="button"
              className={`btn btn-xs${showBoxes ? ' btn-toggle-on' : ''}`}
              onClick={() => setShowBoxes((v) => !v)}
            >
              BBoxes (B)
            </button>
            <button type="button" className="btn btn-xs" onClick={onClose}>
              Esc ✕
            </button>
          </div>
        </div>

        <div className="lightbox-body">
          <div className="lightbox-stage">
            <button
              type="button"
              className="lightbox-nav prev"
              disabled={idx <= 0}
              onClick={() => onNavigate(idx - 1)}
              aria-label="Previous"
            >
              ‹
            </button>
            <div className="lightbox-image-wrap">
              <div className="media-frame ratio-16-9">
                <img
                  src={frame.rawUrl}
                  alt={`Camera ${frame.cameraId} — ${frame.locationName}`}
                  className="media-img-cover"
                />
                {showBoxes && frame.candidates.length > 0 && (
                  <svg className="media-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
                    {frame.candidates.map((c) =>
                      c.normBbox ? (
                        <rect
                          key={c.candidateId}
                          x={c.normBbox.x}
                          y={c.normBbox.y}
                          width={c.normBbox.w}
                          height={c.normBbox.h}
                          fill="none"
                          stroke={strokeForFrameCand(c.vlmVerdict)}
                          strokeWidth={c.vlmVerdict === 'confirmed_cybercab' ? 0.45 : 0.25}
                        />
                      ) : null
                    )}
                  </svg>
                )}
              </div>
            </div>
            <button
              type="button"
              className="lightbox-nav next"
              disabled={idx >= length - 1}
              onClick={() => onNavigate(idx + 1)}
              aria-label="Next"
            >
              ›
            </button>
          </div>

          <aside className="lightbox-sidebar">
            <div className="lb-section">
              <div className="lb-section-title">Frame Metadata</div>
              <dl className="meta-kv">
                <dt>Item</dt>
                <dd>{idx + 1} / {length}</dd>
                <dt>Captured</dt>
                <dd>{formatTimestamp(frame.capturedAt, timezone)} {timezone}</dd>
                <dt>Resolution</dt>
                <dd>{frame.width}×{frame.height}px</dd>
                <dt>Lighting</dt>
                <dd>{frame.isDaytime ? 'Daytime' : 'Night'} (luma {frame.meanLuma.toFixed(0)})</dd>
                <dt>Vehicles</dt>
                <dd>{frame.vehicleCount ?? '—'}</dd>
                <dt>Candidates</dt>
                <dd>{frame.candidateCount}</dd>
              </dl>
            </div>

            <div className="lb-section">
              <div className="lb-section-title">Detections ({frame.candidates.length})</div>
              {frame.candidates.length === 0 ? (
                <p className="lb-rationale muted">No candidate crops saved from this frame.</p>
              ) : (
                <div className="frame-cand-list">
                  {frame.candidates.slice(0, 12).map((c) => {
                    const vm = verdictMeta(c.vlmVerdict);
                    return (
                      <div key={c.candidateId} className="frame-cand-row mono">
                        <span className={`badge badge-${vm.tone}`}>{vm.shortLabel}</span>
                        <span>H {formatScore(c.heuristicScore, 2)}</span>
                        <span>Y {formatScore(c.yoloConf, 2)}</span>
                        {onInspectInRaw && (
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => {
                              onInspectInRaw(c.candidateId);
                              onClose();
                            }}
                          >
                            →
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        </div>

        <div className="lightbox-footer">
          <span>← / → navigate · B toggles boxes · Esc closes</span>
          <span className="mono">{frame.frameId}</span>
        </div>
      </div>
    </div>
  );
}
