import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AssetsPayload,
  CandidateRecord,
  PagedResponse,
  SummaryPayload,
  TimeZoneKey,
} from '../types/osint';
import {
  abbreviateModel,
  compactModelLabel,
  formatBytes,
  formatNumber,
  formatPct,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';
import { CandidateImage, type MediaSourceMode } from './CandidateImage';
import { PipelineSankey, type SankeyFilterValue } from './PipelineSankey';

interface RawDataTabProps {
  summary: SummaryPayload | null;
  timezone: TimeZoneKey;
  refreshTick: number;
  selectedCandidateId: string | null;
  onSelectCandidateId: (id: string | null) => void;
  onOpenCandidateLightbox: (
    items: CandidateRecord[],
    index: number,
    initialMode?: MediaSourceMode
  ) => void;
}

const CAND_PAGE_SIZE = 50;

export function RawDataTab({
  summary,
  timezone,
  refreshTick,
  selectedCandidateId,
  onSelectCandidateId,
  onOpenCandidateLightbox,
}: RawDataTabProps) {
  const [subView, setSubView] = useState<'candidates' | 'assets'>('candidates');

  // Candidates state
  const [verdict, setVerdict] = useState<string>('confirmed_cybercab');
  const [humanLabel, setHumanLabel] = useState<string>('all');
  const [minHeuristic, setMinHeuristic] = useState<string>('0');
  const [sort, setSort] = useState<string>('newest');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [candOffset, setCandOffset] = useState(0);
  const [candData, setCandData] = useState<PagedResponse<CandidateRecord> | null>(null);
  const [candLoading, setCandLoading] = useState(false);
  const [candError, setCandError] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<CandidateRecord | null>(null);

  const [mediaMode, setMediaMode] = useState<MediaSourceMode>('crop');
  const [showJson, setShowJson] = useState(false);
  const [copied, setCopied] = useState(false);
  const autoSelectFirstRef = useRef(false);

  // Assets state
  const [assets, setAssets] = useState<AssetsPayload | null>(null);
  const [assetsLoading, setAssetsLoading] = useState(false);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === search) return;
    const id = window.setTimeout(() => {
      autoSelectFirstRef.current = true;
      setSearch(trimmed);
      setCandOffset(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [searchInput, search]);

  const fetchCandidates = useCallback(async () => {
    try {
      setCandLoading(true);
      setCandError(null);
      const params = new URLSearchParams({
        limit: String(CAND_PAGE_SIZE),
        offset: String(candOffset),
        verdict,
        humanLabel,
        minHeuristic,
        sort,
      });
      if (search) params.set('q', search);
      const res = await fetch(`/api/candidates?${params.toString()}`);
      if (!res.ok) throw new Error(`Failed to load candidates (${res.status})`);
      const payload = (await res.json()) as PagedResponse<CandidateRecord>;
      setCandData(payload);
      if (autoSelectFirstRef.current) {
        autoSelectFirstRef.current = false;
        const first = payload.items[0] ?? null;
        setActiveDetail(first);
        onSelectCandidateId(first ? first.candidateId : null);
      }
    } catch (err) {
      setCandError(err instanceof Error ? err.message : 'Unable to load candidates');
    } finally {
      setCandLoading(false);
    }
  }, [candOffset, verdict, humanLabel, minHeuristic, sort, search, refreshTick, onSelectCandidateId]);

  useEffect(() => {
    if (subView === 'candidates') {
      void fetchCandidates();
    }
  }, [subView, fetchCandidates]);

  // Fetch specific selected candidate if jumped from Map tab and not on current page
  useEffect(() => {
    if (!selectedCandidateId) return;
    const inPage = candData?.items.find((c) => c.candidateId === selectedCandidateId);
    if (inPage) {
      setActiveDetail(inPage);
      return;
    }
    let cancelled = false;
    fetch(`/api/candidates/${encodeURIComponent(selectedCandidateId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((doc: CandidateRecord | null) => {
        if (!cancelled && doc) setActiveDetail(doc);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedCandidateId, candData]);

  // Default to first row if none selected
  useEffect(() => {
    if (!selectedCandidateId && !activeDetail && candData?.items.length) {
      setActiveDetail(candData.items[0]);
      onSelectCandidateId(candData.items[0].candidateId);
    }
  }, [selectedCandidateId, activeDetail, candData, onSelectCandidateId]);

  useEffect(() => {
    if (subView !== 'assets') return;
    let cancelled = false;
    setAssetsLoading(true);
    fetch('/api/assets')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: AssetsPayload | null) => {
        if (!cancelled && d) setAssets(d);
      })
      .finally(() => {
        if (!cancelled) setAssetsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subView, refreshTick]);

  const candItems = candData?.items ?? [];
  const candTotal = candData?.total ?? 0;
  const activeIdx = activeDetail
    ? candItems.findIndex((c) => c.candidateId === activeDetail.candidateId)
    : -1;

  const detShort = abbreviateModel(summary?.models?.detector || 'yolo11n.pt');
  const vlmFull = summary?.models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);
  const vlmCompact = compactModelLabel(vlmFull);

  const handleSankeyFilter = (next: SankeyFilterValue) => {
    if (verdict === next && subView === 'candidates' && candOffset === 0) {
      const first = candData?.items[0] ?? null;
      setActiveDetail(first);
      onSelectCandidateId(first ? first.candidateId : null);
      autoSelectFirstRef.current = false;
      return;
    }
    autoSelectFirstRef.current = true;
    setSubView('candidates');
    setVerdict(next);
    setCandOffset(0);
  };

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
    <section className="tab-view" aria-label="Pipeline flow and raw images">
      {/* Interactive Sankey Pipeline Visualization */}
      <PipelineSankey
        flow={summary?.pipelineFlow}
        models={summary?.models}
        detShort={detShort}
        vlmShort={vlmShort}
        activeFilter={subView === 'candidates' ? verdict : 'all'}
        onSelectFilter={handleSankeyFilter}
      />

      {/* Sub-View Switcher + Active Filter Bar */}
      <div className="panel toolbar-panel">
        <div className="filter-group">
          <div className="seg-group" role="tablist" aria-label="Pipeline explorer view">
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'candidates'}
              className={`btn btn-xs${subView === 'candidates' ? ' btn-toggle-on' : ''}`}
              onClick={() => setSubView('candidates')}
            >
              Recent Images &amp; Cascade
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'assets'}
              className={`btn btn-xs${subView === 'assets' ? ' btn-toggle-on' : ''}`}
              onClick={() => setSubView('assets')}
            >
              Models &amp; Manifests
            </button>
          </div>

          {subView === 'candidates' && (
            <>
              <select
                className="control-select"
                value={verdict}
                onChange={(e) => {
                  autoSelectFirstRef.current = true;
                  setVerdict(e.target.value);
                  setCandOffset(0);
                }}
                aria-label="Filter by pipeline outcome"
              >
                <option value="all">Outcome: All</option>
                <option value="verified">{vlmShort} Screened</option>
                <option value="confirmed_cybercab">True Positives</option>
                <option value="possible_needs_review">Human Review</option>
                <option value="unidentifiable">Unidentifiable</option>
                <option value="not_cybercab">Rejected</option>
                <option value="queued">Queued ≥ 0.32</option>
                <option value="below_gate">Below Gate &lt; 0.32</option>
              </select>

              <select
                className="control-select"
                value={humanLabel}
                onChange={(e) => {
                  autoSelectFirstRef.current = true;
                  setHumanLabel(e.target.value);
                  setCandOffset(0);
                }}
                aria-label="Filter by human label"
              >
                <option value="all">Human: All</option>
                <option value="any">Any Labeled</option>
                <option value="tesla_cybercab">Cybercab</option>
                <option value="hard_negative">Hard Negative</option>
                <option value="waymo">Waymo</option>
                <option value="unidentifiable">Unidentifiable</option>
              </select>

              <select
                className="control-select"
                value={minHeuristic}
                onChange={(e) => {
                  autoSelectFirstRef.current = true;
                  setMinHeuristic(e.target.value);
                  setCandOffset(0);
                }}
                aria-label="Minimum heuristic score"
              >
                <option value="0">Color: All</option>
                <option value="0.32">Color: ≥ 0.32</option>
                <option value="0.5">Color: ≥ 0.50</option>
                <option value="0.75">Color: ≥ 0.75</option>
              </select>

              <select
                className="control-select"
                value={sort}
                onChange={(e) => {
                  autoSelectFirstRef.current = true;
                  setSort(e.target.value);
                  setCandOffset(0);
                }}
                aria-label="Sort candidates"
              >
                <option value="newest">Sort: Newest</option>
                <option value="heuristic_desc">Sort: Color ↓</option>
                <option value="vlm_desc">Sort: {vlmShort} ↓</option>
                <option value="yolo_desc">Sort: {detShort} ↓</option>
              </select>

              <input
                type="search"
                className="search-input"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search ID, street, rationale…"
                aria-label="Search candidates"
              />
            </>
          )}
        </div>

        <div className="filter-group">
          {subView === 'candidates' && (
            <span className="result-count">{formatNumber(candTotal)} candidates</span>
          )}
          {subView === 'assets' && assets && (
            <span className="result-count">
              {assets.models.length} models · {assets.humanLabelCount} labels
            </span>
          )}
        </div>
      </div>

      {/* Sub-view 1: Candidates & Cascade Split Inspector */}
      {subView === 'candidates' && (
        <>
          {candError && (
            <div className="error-banner" role="alert">
              {candError}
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
                <span className="text-right" title={vlmFull}>{vlmCompact}</span>
                <span>VERDICT</span>
              </div>

              <div className="raw-table-body">
                {candLoading && !candData ? (
                  <div className="empty-state">Loading candidates…</div>
                ) : candItems.length === 0 ? (
                  <div className="empty-state">No candidates match filters.</div>
                ) : (
                  candItems.map((item) => {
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
                        onClick={() => {
                          setActiveDetail(item);
                          onSelectCandidateId(item.candidateId);
                        }}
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

              {candTotal > CAND_PAGE_SIZE && (
                <div className="table-pagination">
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={candOffset <= 0}
                    onClick={() => setCandOffset((o) => Math.max(0, o - CAND_PAGE_SIZE))}
                  >
                    ‹ Prev
                  </button>
                  <span className="mono text-secondary xs">
                    {candOffset + 1}–{Math.min(candTotal, candOffset + candItems.length)} /{' '}
                    {formatNumber(candTotal)}
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={candOffset + CAND_PAGE_SIZE >= candTotal}
                    onClick={() => setCandOffset((o) => o + CAND_PAGE_SIZE)}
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
                            activeIdx >= 0 ? candItems : [activeDetail],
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
                        activeIdx >= 0 ? candItems : [activeDetail],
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
                        <span className="cc-model mono" title={summary?.sync.latestCycle?.verifyModel || vlmFull}>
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
      )}

      {/* Sub-view 2: Models & Recent Manifests */}
      {subView === 'assets' && (
        <div className="assets-layout">
          {assetsLoading && !assets ? (
            <div className="panel empty-state">Loading pipeline artifacts…</div>
          ) : assets ? (
            <>
              <div className="panel assets-section">
                <div className="assets-head">
                  <span className="stat-label">
                    TRAINING ASSETS ({assets.seedCount ?? 0} private night seeds ·{' '}
                    {assets.humanLabelCount} human labels)
                  </span>
                </div>
                <p className="assets-privacy-note">
                  Raw training seed imagery and full intersection frames are stored privately in GCS
                  and disabled from public serving to comply with City of Austin Open Data privacy
                  terms. Only plate-blurred confirmed Cybercab sightings are exposed publicly.
                </p>
              </div>

              <div className="assets-two-col">
                <div className="panel assets-section">
                  <div className="assets-head">
                    <span className="stat-label">TRAINED MODELS ({assets.models.length})</span>
                  </div>
                  <div className="artifact-list">
                    {assets.models.map((m) => (
                      <div key={m.fileName} className="artifact-row mono">
                        <span className="text-primary">{m.fileName}</span>
                        <span className="text-secondary">{formatBytes(m.sizeBytes)}</span>
                        <span className="text-muted">
                          {formatTimestamp(m.updated, timezone)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="panel assets-section">
                  <div className="assets-head">
                    <span className="stat-label">RECENT CYCLE MANIFESTS</span>
                  </div>
                  <div className="artifact-list">
                    {assets.recentManifests.slice(0, 8).map((m) => (
                      <div key={m.fileName} className="artifact-row mono">
                        <span className="text-primary">{m.fileName}</span>
                        <span className="text-secondary">{formatBytes(m.size)}</span>
                        <span className="text-muted">
                          {formatTimestamp(m.updated, timezone)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="panel empty-state">Unable to load artifacts.</div>
          )}
        </div>
      )}
    </section>
  );
}
