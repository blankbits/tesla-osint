import { useEffect, useState } from 'react';
import type { CandidateRecord, SummaryPayload, TimeZoneKey } from '../types/osint';
import {
  abbreviateModel,
  compactModelLabel,
  formatNumber,
  formatPct,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';
import { CandidateImage, type MediaSourceMode } from './CandidateImage';

interface EventLogViewProps {
  items: CandidateRecord[];
  total: number;
  offset: number;
  pageSize: number;
  loading: boolean;
  error?: string | null;
  timezone: TimeZoneKey;
  summary: SummaryPayload | null;
  activeDetail: CandidateRecord | null;
  onSelectCandidate: (item: CandidateRecord) => void;
  onOffsetChange: (nextOffset: number) => void;
  onOpenCandidateLightbox: (
    items: CandidateRecord[],
    index: number,
    initialMode?: MediaSourceMode
  ) => void;
}

export function EventLogView({
  items,
  total,
  offset,
  pageSize,
  loading,
  error,
  timezone,
  summary,
  activeDetail,
  onSelectCandidate,
  onOffsetChange,
  onOpenCandidateLightbox,
}: EventLogViewProps) {
  const [mediaMode, setMediaMode] = useState<MediaSourceMode>('crop');
  const [showJson, setShowJson] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (activeDetail && !activeDetail.hasContext && mediaMode === 'context') {
      setMediaMode('crop');
    }
  }, [activeDetail, mediaMode]);

  const detShort = abbreviateModel(summary?.models?.detector || 'yolo11n.pt');
  const vlmFull = summary?.models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmCompact = compactModelLabel(vlmFull);
  const activeIdx = activeDetail
    ? items.findIndex((c) => c.candidateId === activeDetail.candidateId)
    : -1;

  const copyJson = async () => {
    if (!activeDetail) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(activeDetail, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  return (
    <>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      <div className="split-layout">
        <div className="panel raw-table-panel">
          <div className="raw-table-header">
            <span>CROP</span>
            <span>TIME ({timezone})</span>
            <span>CAMERA</span>
            <span className="text-right">{detShort}</span>
            <span className="text-right">COLOR</span>
            <span className="text-right" title={vlmFull}>
              {vlmCompact}
            </span>
            <span>VERDICT</span>
          </div>

          <div className="raw-table-body">
            {loading && items.length === 0 ? (
              <div className="empty-state">Loading candidates…</div>
            ) : items.length === 0 ? (
              <div className="empty-state">No candidates match filters.</div>
            ) : (
              items.map((item) => {
                const vMeta = verdictMeta(item.vlmVerdict);
                const isSelected = activeDetail?.candidateId === item.candidateId;
                const cuesText =
                  (item.vlm?.observed_cues || []).slice(0, 4).join(' · ') ||
                  item.vlm?.confuser_check ||
                  '';
                return (
                  <button
                    key={item.candidateId}
                    type="button"
                    className={`raw-row${isSelected ? ' selected' : ''}`}
                    onClick={() => onSelectCandidate(item)}
                  >
                    <div className="raw-thumb">
                      {item.cropUrl ? (
                        <img src={item.cropUrl} alt="" loading="lazy" />
                      ) : (
                        <span className="raw-thumb-placeholder" aria-label="Hidden for privacy">
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.75"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                          </svg>
                        </span>
                      )}
                    </div>
                    <div className="raw-cell-stack">
                      <span className="mono text-primary">
                        {formatTimestamp(item.capturedAt, timezone)}
                      </span>
                      <span className="mono text-muted xs">
                        {item.cropWidth}×{item.cropHeight}
                        {item.humanLabel ? ` · ${item.humanLabel}` : ''}
                      </span>
                    </div>
                    <div className="raw-cell-stack">
                      <span className="mono">CAM {item.cameraId}</span>
                      <span className="text-muted xs truncate">{item.locationName}</span>
                    </div>
                    <span className="mono text-right">{formatScore(item.yoloConf, 2)}</span>
                    <span className="mono text-right amber-text">
                      {formatScore(item.heuristicScore, 2)}
                    </span>
                    <span className="mono text-right">
                      {item.vlmConfidence != null ? formatPct(item.vlmConfidence, 0) : '—'}
                    </span>
                    <div>
                      <span className={`badge badge-${vMeta.tone}`}>{vMeta.shortLabel}</span>
                    </div>
                    {cuesText && (
                      <div className="raw-row-cues" title={item.vlm?.confuser_check || cuesText}>
                        {cuesText}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {total > pageSize && (
            <div className="table-pagination">
              <button
                type="button"
                className="btn btn-xs"
                disabled={offset <= 0}
                onClick={() => onOffsetChange(Math.max(0, offset - pageSize))}
              >
                ‹ Prev
              </button>
              <span className="mono text-secondary xs">
                {offset + 1}–{Math.min(total, offset + items.length)} / {formatNumber(total)}
              </span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={offset + pageSize >= total}
                onClick={() => onOffsetChange(offset + pageSize)}
              >
                Next ›
              </button>
            </div>
          )}
        </div>

        {/* Right Sticky Cascade Inspector */}
        <div className="panel inspector-panel">
          {!activeDetail ? (
            <div className="empty-state">Select a candidate to inspect its real model cascade.</div>
          ) : (
            <>
              <div className="inspector-header">
                <div className="inspector-title-wrap">
                  <span className={`badge badge-${verdictMeta(activeDetail.vlmVerdict).tone}`}>
                    {verdictMeta(activeDetail.vlmVerdict).shortLabel}
                  </span>
                  {activeDetail.humanLabel && (
                    <span className={`badge badge-${humanLabelMeta(activeDetail.humanLabel).tone}`}>
                      {humanLabelMeta(activeDetail.humanLabel).shortLabel}
                    </span>
                  )}
                  <span className="mono bold inspector-id">CAM {activeDetail.cameraId}</span>
                  <span className="text-secondary truncate">{activeDetail.locationName}</span>
                </div>
                <div className="inspector-nav">
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() =>
                      onOpenCandidateLightbox(
                        activeIdx >= 0 ? items : [activeDetail],
                        activeIdx >= 0 ? activeIdx : 0,
                        mediaMode
                      )
                    }
                  >
                    Expand
                  </button>
                </div>
              </div>

              <div className="inspector-controls">
                <div className="seg-group">
                  <button
                    type="button"
                    className={`btn btn-xs${mediaMode === 'crop' ? ' btn-toggle-on' : ''}`}
                    onClick={() => setMediaMode('crop')}
                  >
                    Crop
                  </button>
                  <button
                    type="button"
                    className={`btn btn-xs${mediaMode === 'context' ? ' btn-toggle-on' : ''}`}
                    disabled={!activeDetail.hasContext}
                    onClick={() => setMediaMode('context')}
                  >
                    SoM Context
                  </button>
                </div>
                <span className="mono text-muted xs">
                  {formatTimestamp(activeDetail.capturedAt, timezone)} {timezone}
                </span>
              </div>

              <CandidateImage
                candidate={activeDetail}
                mode={mediaMode}
                onClick={() =>
                  onOpenCandidateLightbox(
                    activeIdx >= 0 ? items : [activeDetail],
                    activeIdx >= 0 ? activeIdx : 0,
                    mediaMode
                  )
                }
              />

              <div className="cascade-cards">
                {/* Stage 1 */}
                <div className="cascade-card">
                  <div className="cc-head">
                    <span className="funnel-badge">S1</span>
                    <span className="cc-title">{detShort} + Color Heuristic</span>
                    <span className="stage-mini pass">
                      COLOR {formatScore(activeDetail.heuristicScore, 4)}
                    </span>
                  </div>
                  <div className="cc-metrics mono">
                    <span>yolo_conf: {formatScore(activeDetail.yoloConf, 4)}</span>
                    <span>
                      crop: {activeDetail.cropWidth}×{activeDetail.cropHeight}
                    </span>
                    {activeDetail.heuristic?.gold_frac != null && (
                      <span>gold: {formatPct(activeDetail.heuristic.gold_frac, 1)}</span>
                    )}
                    {activeDetail.heuristic?.hsv_only_frac != null && (
                      <span>hsv: {formatPct(activeDetail.heuristic.hsv_only_frac, 1)}</span>
                    )}
                    {activeDetail.heuristic?.lightbar_score != null && (
                      <span>lightbar: {formatScore(activeDetail.heuristic.lightbar_score, 3)}</span>
                    )}
                    {activeDetail.heuristic?.aspect_ratio != null && (
                      <span>ar: {formatScore(activeDetail.heuristic.aspect_ratio, 2)}</span>
                    )}
                    {activeDetail.heuristic?.oversat_frac != null && (
                      <span>oversat: {formatPct(activeDetail.heuristic.oversat_frac, 1)}</span>
                    )}
                    <span>luma: {activeDetail.meanLuma.toFixed(0)}</span>
                  </div>
                </div>

                {/* Stage 2 */}
                <div className="cascade-card">
                  <div className="cc-head">
                    <span className="funnel-badge">S2</span>
                    <span className="cc-title">DINOv2 Embedding Classifier</span>
                    <span
                      className={`stage-mini ${activeDetail.embeddingScore != null ? 'pass' : 'skipped'}`}
                    >
                      {activeDetail.embeddingScore != null
                        ? formatScore(activeDetail.embeddingScore, 4)
                        : 'NOT SCORED'}
                    </span>
                  </div>
                  {activeDetail.embeddingScore == null && (
                    <p className="cc-note muted">
                      No Stage 2 embedding score stored for this candidate yet.
                    </p>
                  )}
                </div>

                {/* Stage 3 */}
                <div className="cascade-card">
                  <div className="cc-head">
                    <span className="funnel-badge">S3</span>
                    <span className="cc-title">VLM Verifier</span>
                    <span
                      className="cc-model mono"
                      title={summary?.sync.latestCycle?.verifyModel || vlmFull}
                    >
                      {abbreviateModel(summary?.sync.latestCycle?.verifyModel || vlmFull)}
                    </span>
                    <span
                      className={`stage-mini ${
                        activeDetail.vlmVerdict === 'confirmed_cybercab'
                          ? 'pass'
                          : activeDetail.vlmVerdict === 'possible_needs_review'
                            ? 'review'
                            : activeDetail.vlmVerdict === 'not_cybercab'
                              ? 'drop'
                              : 'skipped'
                      }`}
                    >
                      {activeDetail.vlmVerdict
                        ? `${verdictMeta(activeDetail.vlmVerdict).shortLabel}${
                            activeDetail.vlmConfidence != null
                              ? ` · ${formatPct(activeDetail.vlmConfidence, 0)}`
                              : ''
                          }`
                        : 'UNVERIFIED'}
                    </span>
                  </div>

                  {activeDetail.vlm ? (
                    <>
                      {activeDetail.vlm.observed_cues &&
                        activeDetail.vlm.observed_cues.length > 0 && (
                          <div className="cue-tags">
                            {activeDetail.vlm.observed_cues.map((cue) => (
                              <span key={cue} className="cue-tag">
                                {cue}
                              </span>
                            ))}
                          </div>
                        )}
                      {activeDetail.vlm.confuser_check && (
                        <p className="cc-note">{activeDetail.vlm.confuser_check}</p>
                      )}
                      <div className="cc-metrics mono">
                        <span>quality: {activeDetail.vlm.image_quality || '—'}</span>
                        {activeDetail.humanLabel && (
                          <span>human_label: {activeDetail.humanLabel}</span>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="cc-note muted">
                      Heuristic score below Stage 3 verification queue threshold (or not yet screened).
                    </p>
                  )}
                </div>
              </div>

              {/* Raw JSON */}
              <div className="json-drawer">
                <div className="json-drawer-head">
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setShowJson((v) => !v)}
                  >
                    {showJson ? '▾ Hide Raw Record JSON' : '▸ Show Raw Record JSON'}
                  </button>
                  {showJson && (
                    <button type="button" className="btn btn-xs" onClick={copyJson}>
                      {copied ? 'Copied' : 'Copy JSON'}
                    </button>
                  )}
                </div>
                {showJson && (
                  <pre className="json-pre">{JSON.stringify(activeDetail, null, 2)}</pre>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
