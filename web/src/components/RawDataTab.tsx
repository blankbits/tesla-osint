import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AssetsPayload,
  CandidateRecord,
  FrameRecord,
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
  onOpenFrameLightbox: (items: FrameRecord[], index: number) => void;
}

const CAND_PAGE_SIZE = 50;
const FRAME_PAGE_SIZE = 24;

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

export function RawDataTab({
  summary,
  timezone,
  refreshTick,
  selectedCandidateId,
  onSelectCandidateId,
  onOpenCandidateLightbox,
  onOpenFrameLightbox,
}: RawDataTabProps) {
  const [subView, setSubView] = useState<'candidates' | 'frames' | 'assets'>('candidates');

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

  // Frames state
  const [frameFilter, setFrameFilter] = useState<'all' | 'hasCandidates' | 'onlyWithHits'>('all');
  const [frameSearchInput, setFrameSearchInput] = useState('');
  const [frameSearch, setFrameSearch] = useState('');
  const [frameOffset, setFrameOffset] = useState(0);
  const [frameData, setFrameData] = useState<PagedResponse<FrameRecord> | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [frameShowBoxes, setFrameShowBoxes] = useState(true);
  const frameReqIdRef = useRef(0);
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

  useEffect(() => {
    const id = window.setTimeout(() => {
      setFrameSearch(frameSearchInput.trim());
      setFrameOffset(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [frameSearchInput]);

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

  // Fetch specific selected candidate if jumped from Sightings tab and not on current page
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

  const fetchFrames = useCallback(async (signal?: AbortSignal) => {
    const reqId = ++frameReqIdRef.current;
    try {
      setFrameLoading(true);
      const params = new URLSearchParams({
        limit: String(FRAME_PAGE_SIZE),
        offset: String(frameOffset),
      });
      if (frameFilter === 'hasCandidates') params.set('hasCandidates', 'true');
      if (frameFilter === 'onlyWithHits') params.set('onlyWithHits', 'true');
      if (frameSearch) params.set('q', frameSearch);
      const res = await fetch(`/api/frames?${params.toString()}`, { signal });
      if (!res.ok) throw new Error('Failed to load frames');
      const payload = (await res.json()) as PagedResponse<FrameRecord>;
      if (reqId === frameReqIdRef.current) {
        setFrameData(payload);
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError' && reqId === frameReqIdRef.current) {
        setFrameData(null);
      }
    } finally {
      if (!signal?.aborted && reqId === frameReqIdRef.current) {
        setFrameLoading(false);
      }
    }
  }, [frameOffset, frameFilter, frameSearch, refreshTick]);

  useEffect(() => {
    if (subView !== 'frames') return;
    const ctrl = new AbortController();
    void fetchFrames(ctrl.signal);
    return () => ctrl.abort();
  }, [subView, fetchFrames]);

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
              aria-selected={subView === 'frames'}
              className={`btn btn-xs${subView === 'frames' ? ' btn-toggle-on' : ''}`}
              onClick={() => setSubView('frames')}
            >
              Full Raw Frames
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'assets'}
              className={`btn btn-xs${subView === 'assets' ? ' btn-toggle-on' : ''}`}
              onClick={() => setSubView('assets')}
            >
              Seeds &amp; Models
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
                <option value="queued">Queued ≥ 0.28</option>
                <option value="below_gate">Below Gate &lt; 0.28</option>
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
                <option value="0.28">Color: ≥ 0.28</option>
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

          {subView === 'frames' && (
            <>
              <div className="seg-group">
                <button
                  type="button"
                  className={`btn btn-xs${frameFilter === 'all' ? ' btn-toggle-on' : ''}`}
                  onClick={() => {
                    setFrameFilter('all');
                    setFrameOffset(0);
                  }}
                >
                  All Frames
                </button>
                <button
                  type="button"
                  className={`btn btn-xs${frameFilter === 'hasCandidates' ? ' btn-toggle-on' : ''}`}
                  onClick={() => {
                    setFrameFilter('hasCandidates');
                    setFrameOffset(0);
                  }}
                >
                  With Candidates
                </button>
                <button
                  type="button"
                  className={`btn btn-xs${frameFilter === 'onlyWithHits' ? ' btn-toggle-on' : ''}`}
                  onClick={() => {
                    setFrameFilter('onlyWithHits');
                    setFrameOffset(0);
                  }}
                >
                  With Hits
                </button>
              </div>
              <input
                type="search"
                className="search-input"
                value={frameSearchInput}
                onChange={(e) => setFrameSearchInput(e.target.value)}
                placeholder="Search camera ID or street…"
                aria-label="Search frames"
              />
              <button
                type="button"
                className={`btn btn-xs${frameShowBoxes ? ' btn-toggle-on' : ''}`}
                onClick={() => setFrameShowBoxes((v) => !v)}
              >
                BBoxes
              </button>
            </>
          )}
        </div>

        <div className="filter-group">
          {subView === 'candidates' && (
            <span className="result-count">{formatNumber(candTotal)} candidates</span>
          )}
          {subView === 'frames' && frameData && (
            <span className="result-count">{formatNumber(frameData.total)} frames</span>
          )}
          {subView === 'assets' && assets && (
            <span className="result-count">
              {assets.seedPositives.length} seeds · {assets.models.length} models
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
                          <img src={item.cropUrl} alt="" loading="lazy" />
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
                        className={`btn btn-xs${mediaMode === 'raw' ? ' btn-toggle-on' : ''}`}
                        onClick={() => setMediaMode('raw')}
                      >
                        Raw + BBox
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
                    showBox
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

      {/* Sub-view 2: Raw Full Frames Gallery */}
      {subView === 'frames' && (
        <>
          {frameLoading && !frameData ? (
            <div className="panel empty-state">Loading raw Austin CCTV frames…</div>
          ) : !frameData || frameData.items.length === 0 ? (
            <div className="panel empty-state">No frames match the current filter.</div>
          ) : (
            <div className="image-grid">
              {frameData.items.map((frame, idx) => (
                <article key={frame.frameId} className="panel grid-card">
                  <button
                    type="button"
                    className="media-frame ratio-16-9 clickable"
                    onClick={() => onOpenFrameLightbox(frameData.items, idx)}
                  >
                    <img
                      src={frame.rawUrl}
                      alt={`Camera ${frame.cameraId} — ${frame.locationName}`}
                      className="media-img-cover"
                      loading="lazy"
                    />
                    {frameShowBoxes && frame.candidates.length > 0 && (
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
                              strokeWidth={c.vlmVerdict === 'confirmed_cybercab' ? 0.5 : 0.28}
                            />
                          ) : null
                        )}
                      </svg>
                    )}
                  </button>
                  <div className="grid-card-body">
                    <div className="grid-card-top">
                      <span className="cam-chip">CAM {frame.cameraId}</span>
                      <div className="badge-row">
                        {frame.hitCount > 0 && (
                          <span className="badge badge-green">
                            {frame.hitCount} HIT{frame.hitCount > 1 ? 'S' : ''}
                          </span>
                        )}
                        <span className="badge badge-muted">
                          {frame.candidateCount} cand
                        </span>
                      </div>
                    </div>
                    <div className="intersection-text">{frame.locationName}</div>
                    <div className="loc-meta mono">
                      <span>{formatTimestamp(frame.capturedAt, timezone)}</span>
                      <span>·</span>
                      <span>{frame.width}×{frame.height}</span>
                      <span>·</span>
                      <span>{frame.vehicleCount ?? 0} veh</span>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}

          {frameData && frameData.total > FRAME_PAGE_SIZE && (
            <div className="pagination-bar">
              <button
                type="button"
                className="btn btn-xs"
                disabled={frameOffset <= 0}
                onClick={() => setFrameOffset((o) => Math.max(0, o - FRAME_PAGE_SIZE))}
              >
                ‹ Previous
              </button>
              <span className="mono text-secondary sm">
                Showing {frameOffset + 1}–{Math.min(frameData.total, frameOffset + frameData.items.length)}{' '}
                of {formatNumber(frameData.total)}
              </span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={frameOffset + FRAME_PAGE_SIZE >= frameData.total}
                onClick={() => setFrameOffset((o) => o + FRAME_PAGE_SIZE)}
              >
                Next ›
              </button>
            </div>
          )}
        </>
      )}

      {/* Sub-view 3: Seeds, Models & Recent Manifests */}
      {subView === 'assets' && (
        <div className="assets-layout">
          {assetsLoading && !assets ? (
            <div className="panel empty-state">Loading pipeline artifacts…</div>
          ) : assets ? (
            <>
              <div className="panel assets-section">
                <div className="assets-head">
                  <span className="stat-label">
                    NIGHT SEED POSITIVES ({assets.seedPositives.length})
                  </span>
                </div>
                <div className="seed-grid">
                  {assets.seedPositives.map((s) => (
                    <div key={s.fileName} className="seed-card">
                      <img src={s.url} alt={s.fileName} loading="lazy" />
                      <div className="seed-meta mono">
                        <span>{s.fileName}</span>
                        <span className="text-muted">{formatBytes(s.sizeBytes)}</span>
                      </div>
                    </div>
                  ))}
                </div>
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
