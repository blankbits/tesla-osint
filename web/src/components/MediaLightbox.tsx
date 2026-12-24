import { useEffect, useState } from 'react';
import type { CandidateRecord, TimeZoneKey } from '../types/osint';
import {
  formatPct,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';
import { CandidateImage, type MediaSourceMode } from './CandidateImage';

export type LightboxState = {
  kind: 'candidate';
  items: CandidateRecord[];
  index: number;
  initialMode?: MediaSourceMode;
};

interface MediaLightboxProps {
  state: LightboxState;
  timezone: TimeZoneKey;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onInspectInRaw?: (candidateId: string) => void;
}

export function MediaLightbox({
  state,
  timezone,
  onClose,
  onNavigate,
  onInspectInRaw,
}: MediaLightboxProps) {
  const [candMode, setCandMode] = useState<MediaSourceMode>(
    state.initialMode === 'context' ? 'context' : 'crop'
  );

  const length = state.items.length;
  const idx = state.index;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && idx > 0) onNavigate(idx - 1);
      else if (e.key === 'ArrowRight' && idx < length - 1) onNavigate(idx + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [idx, length, onClose, onNavigate]);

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
                className={`btn btn-xs${candMode === 'context' ? ' btn-toggle-on' : ''}`}
                onClick={() => setCandMode('context')}
                disabled={!item.hasContext}
              >
                SoM Context
              </button>
            </div>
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
              <CandidateImage candidate={item} mode={candMode} />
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
          <span>← / → navigate · Esc closes</span>
          <span className="mono">{item.candidateId}</span>
        </div>
      </div>
    </div>
  );
}
