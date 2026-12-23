import { useCallback, useEffect, useState } from 'react';
import type {
  CandidateRecord,
  PagedResponse,
  SummaryPayload,
  TimeZoneKey,
} from '../types/osint';
import {
  abbreviateModel,
  formatNumber,
  formatPct,
  formatRelative,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';
import { CandidateImage } from './CandidateImage';

interface SightingsTabProps {
  summary: SummaryPayload | null;
  timezone: TimeZoneKey;
  refreshTick: number;
  onOpenCandidateLightbox: (items: CandidateRecord[], index: number) => void;
  onInspectInRaw: (candidateId: string) => void;
  onOpenHelp: () => void;
}

const PAGE_SIZE = 50;

export function SightingsTab({
  summary,
  timezone,
  refreshTick,
  onOpenCandidateLightbox,
  onInspectInRaw,
  onOpenHelp,
}: SightingsTabProps) {
  const [verdict, setVerdict] = useState<'hits' | 'confirmed_cybercab' | 'possible_needs_review' | 'human'>('hits');
  const [minConf, setMinConf] = useState<string>('0');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [offset, setOffset] = useState(0);

  const [data, setData] = useState<PagedResponse<CandidateRecord> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setOffset(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  const fetchSightings = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset),
        minConf,
      });
      if (verdict === 'human') {
        params.set('humanOnly', 'true');
      } else {
        params.set('verdict', verdict);
      }
      if (search) params.set('q', search);
      const res = await fetch(`/api/sightings?${params.toString()}`);
      if (!res.ok) throw new Error(`Failed to load sightings (${res.status})`);
      const payload = (await res.json()) as PagedResponse<CandidateRecord>;
      setData(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sightings');
    } finally {
      setLoading(false);
    }
  }, [offset, verdict, minConf, search, refreshTick]);

  useEffect(() => {
    void fetchSightings();
  }, [fetchSightings]);

  const stats = summary?.confirmedStats;
  const timeline = summary?.timeline ?? [];
  const maxConfirmed = Math.max(1, ...timeline.map((b) => b.confirmed + b.review));
  const maxFrames = Math.max(1, ...timeline.map((b) => b.frames));
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const showingFrom = total === 0 ? 0 : offset + 1;
  const showingTo = Math.min(total, offset + items.length);

  const detShort = abbreviateModel(summary?.models?.detector || 'yolo11n.pt');
  const embShort = abbreviateModel(summary?.models?.embeddingModel || 'stage2_dinov2_v1.joblib');
  const vlmShort = abbreviateModel(summary?.models?.vlmModel || 'gemini-3.5-flash-lite');

  return (
    <section className="tab-view" aria-label="Chronological Cybercab sightings">
      {/* Sleek single-line summary bar */}
      <div className="panel compact-summary-bar">
        <div className="inline-stats">
          <div className="inline-stat">
            <span className="inline-stat-val good mono">
              {stats ? formatNumber(stats.confirmedCount) : '—'}
            </span>
            <span className="inline-stat-lbl">confirmed</span>
          </div>
          {stats && stats.reviewCount > 0 && (
            <>
              <span className="inline-sep" />
              <div className="inline-stat">
                <span className="inline-stat-val amber mono">{formatNumber(stats.reviewCount)}</span>
                <span className="inline-stat-lbl">review</span>
              </div>
            </>
          )}
          <span className="inline-sep" />
          <div className="inline-stat">
            <span className="inline-stat-val mono">
              {stats ? formatNumber(stats.distinctCamerasWithHits) : '—'}
            </span>
            <span className="inline-stat-lbl">cameras</span>
          </div>
          <span className="inline-sep" />
          <div className="inline-stat">
            <span className="inline-stat-val good mono">
              {stats ? formatPct(stats.avgVlmConf, 1) : '—'}
            </span>
            <span className="inline-stat-lbl">{vlmShort} avg</span>
          </div>
          <span className="inline-sep" />
          <div className="inline-stat">
            <span className="inline-stat-val cyan mono">
              {stats ? formatScore(stats.avgYolo, 2) : '—'}
            </span>
            <span className="inline-stat-lbl">{detShort}</span>
          </div>
          <span className="inline-sep" />
          <div className="inline-stat">
            <span className="inline-stat-val amber mono">
              {stats ? formatScore(stats.avgHeuristic, 2) : '—'}
            </span>
            <span className="inline-stat-lbl">HSV/Lab</span>
          </div>
        </div>

        <div className="inline-summary-right">
          {timeline.length > 0 && (
            <svg
              className="mini-timeline-svg"
              viewBox={`0 0 ${Math.max(110, timeline.length * 14)} 28`}
              preserveAspectRatio="none"
              role="img"
              aria-label="Recent sightings timeline"
            >
              {timeline.map((b, i) => {
                const x = i * 14 + 2;
                const fH = Math.max(2, (b.frames / maxFrames) * 22);
                const hTotal = b.confirmed + b.review;
                const cH = hTotal > 0 ? Math.max(4, (hTotal / maxConfirmed) * 22) : 0;
                return (
                  <g key={b.bucketStartIso}>
                    <title>{`${formatTimestamp(b.bucketStartIso, timezone)} ${timezone}: ${b.frames} frames, ${b.confirmed} confirmed, ${b.review} review`}</title>
                    <rect x={x} y={26 - fH} width="9" height={fH} rx="1" fill="#1c2636" />
                    {cH > 0 && (
                      <rect
                        x={x + 1.5}
                        y={26 - cH}
                        width="6"
                        height={cH}
                        rx="1"
                        fill={b.confirmed > 0 ? '#10b981' : '#f59e0b'}
                      />
                    )}
                  </g>
                );
              })}
            </svg>
          )}
          <button type="button" className="link-btn mono xs" onClick={onOpenHelp}>
            ? Models
          </button>
        </div>
      </div>

      {/* Minimal Filter Bar */}
      <div className="panel toolbar-panel">
        <div className="filter-group">
          <div className="seg-group" role="group" aria-label="Sighting filter">
            <button
              type="button"
              className={`btn btn-xs${verdict === 'hits' ? ' btn-toggle-on' : ''}`}
              onClick={() => {
                setVerdict('hits');
                setOffset(0);
              }}
            >
              All Hits
            </button>
            <button
              type="button"
              className={`btn btn-xs${verdict === 'confirmed_cybercab' ? ' btn-toggle-on' : ''}`}
              onClick={() => {
                setVerdict('confirmed_cybercab');
                setOffset(0);
              }}
            >
              Confirmed
            </button>
            <button
              type="button"
              className={`btn btn-xs${verdict === 'possible_needs_review' ? ' btn-toggle-on' : ''}`}
              onClick={() => {
                setVerdict('possible_needs_review');
                setOffset(0);
              }}
            >
              Review
            </button>
            <button
              type="button"
              className={`btn btn-xs${verdict === 'human' ? ' btn-toggle-on' : ''}`}
              onClick={() => {
                setVerdict('human');
                setOffset(0);
              }}
            >
              Human
            </button>
          </div>

          <select
            className="control-select"
            value={minConf}
            onChange={(e) => {
              setMinConf(e.target.value);
              setOffset(0);
            }}
            aria-label={`Minimum ${vlmShort} confidence`}
          >
            <option value="0">{vlmShort}: All</option>
            <option value="0.9">{vlmShort}: ≥ 90%</option>
            <option value="0.95">{vlmShort}: ≥ 95%</option>
            <option value="0.98">{vlmShort}: ≥ 98%</option>
          </select>

          <input
            type="search"
            className="search-input"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search street, camera ID, cue…"
            aria-label="Search sightings"
          />
        </div>

        <div className="filter-group">
          <span className="result-count">
            {total > 0 ? `${showingFrom}–${showingTo} of ${formatNumber(total)}` : '0 sightings'}
          </span>

          <div className="seg-group" role="group" aria-label="View mode">
            <button
              type="button"
              className={`btn btn-xs${viewMode === 'list' ? ' btn-toggle-on' : ''}`}
              onClick={() => setViewMode('list')}
            >
              List
            </button>
            <button
              type="button"
              className={`btn btn-xs${viewMode === 'grid' ? ' btn-toggle-on' : ''}`}
              onClick={() => setViewMode('grid')}
            >
              Grid
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {/* Sightings Feed */}
      {loading && !data ? (
        <div className="panel empty-state">Loading sightings…</div>
      ) : items.length === 0 ? (
        <div className="panel empty-state">
          <p>No sightings match the current filters.</p>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => {
              setVerdict('hits');
              setMinConf('0');
              setSearchInput('');
            }}
          >
            Reset Filters
          </button>
        </div>
      ) : viewMode === 'list' ? (
        <div className="panel feed-panel">
          <div className="feed-header-row">
            <span>CROP</span>
            <span>LOCATION &amp; TIME ({timezone})</span>
            <span>SCORES</span>
            <span>VERDICT &amp; CUES</span>
            <span className="text-right">PIPE</span>
          </div>

          <div className="feed-list">
            {items.map((item, idx) => {
              const vMeta = verdictMeta(item.vlmVerdict);
              const hMeta = item.humanLabel ? humanLabelMeta(item.humanLabel) : null;
              const cues = (item.vlm?.observed_cues || []).slice(0, 4).join(' · ');
              return (
                <article key={item.candidateId} className="sighting-row">
                  <div className="sighting-thumb-wrap">
                    <CandidateImage
                      candidate={item}
                      mode="crop"
                      lazy
                      onClick={() => onOpenCandidateLightbox(items, idx)}
                    />
                  </div>

                  <div className="sighting-loc-col">
                    <div className="loc-title">
                      <span className="cam-chip">CAM {item.cameraId}</span>
                      <span className="intersection-text">{item.locationName}</span>
                    </div>
                    <div className="loc-meta mono">
                      <span>{formatTimestamp(item.capturedAt, timezone)}</span>
                      <span>·</span>
                      <span>{formatRelative(item.capturedAt)}</span>
                      <span>·</span>
                      <span>{item.isDaytime ? 'DAY' : 'NIGHT'}</span>
                    </div>
                  </div>

                  <div className="score-chips-col mono">
                    <span
                      className="score-pill tone-cyan"
                      title={`Stage 1 detector: ${summary?.models?.detector || 'yolo11n.pt'}`}
                    >
                      {detShort} {formatScore(item.yoloConf, 2)}
                    </span>
                    <span
                      className="score-pill tone-amber"
                      title={`Stage 1 heuristic: ${summary?.models?.heuristic || 'hsv-lab-gold-v1'}`}
                    >
                      HSV {formatScore(item.heuristicScore, 2)}
                    </span>
                    {item.embeddingScore != null && (
                      <span
                        className="score-pill tone-muted"
                        title={`Stage 2 classifier: ${summary?.models?.embeddingModel || 'stage2_dinov2_v1.joblib'}`}
                      >
                        {embShort} {formatScore(item.embeddingScore, 2)}
                      </span>
                    )}
                    <span
                      className={`score-pill tone-${vMeta.tone}`}
                      title={`Stage 3 verifier: ${summary?.models?.vlmModel || 'gemini-3.5-flash-lite'}`}
                    >
                      {vlmShort} {formatPct(item.vlmConfidence, 0)}
                    </span>
                  </div>

                  <div className="sighting-cues-col">
                    <div className="badge-row">
                      <span className={`badge badge-${vMeta.tone}`}>{vMeta.shortLabel}</span>
                      {hMeta && <span className={`badge badge-${hMeta.tone}`}>{hMeta.shortLabel}</span>}
                      {item.vlm?.image_quality && (
                        <span className="quality-tag mono">{item.vlm.image_quality}</span>
                      )}
                    </div>
                    <div className="cues-wrap" title={item.vlm?.confuser_check || cues}>
                      {cues || item.vlm?.confuser_check || '—'}
                    </div>
                  </div>

                  <div className="sighting-actions-col">
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost-cyan"
                      onClick={() => onInspectInRaw(item.candidateId)}
                      title="Open in Pipeline inspector"
                    >
                      →
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="image-grid">
          {items.map((item, idx) => {
            const vMeta = verdictMeta(item.vlmVerdict);
            const hMeta = item.humanLabel ? humanLabelMeta(item.humanLabel) : null;
            return (
              <article key={item.candidateId} className="panel grid-card">
                <CandidateImage
                  candidate={item}
                  mode="crop"
                  lazy
                  onClick={() => onOpenCandidateLightbox(items, idx)}
                />
                <div className="grid-card-body">
                  <div className="grid-card-top">
                    <div className="badge-row">
                      <span className="cam-chip">CAM {item.cameraId}</span>
                      <span className={`badge badge-${vMeta.tone}`}>
                        {vlmShort} {formatPct(item.vlmConfidence, 0)}
                      </span>
                      {hMeta && <span className={`badge badge-${hMeta.tone}`}>{hMeta.shortLabel}</span>}
                    </div>
                  </div>
                  <div className="intersection-text">{item.locationName}</div>
                  <div className="loc-meta mono">
                    <span>{formatTimestamp(item.capturedAt, timezone)}</span>
                    <span>·</span>
                    <span>{detShort} {formatScore(item.yoloConf, 2)}</span>
                    <span>·</span>
                    <span>HSV {formatScore(item.heuristicScore, 2)}</span>
                  </div>
                  <div className="grid-card-footer">
                    <span className="mono text-muted sm">
                      {item.isDaytime ? 'DAY' : 'NIGHT'} · {item.vlm?.image_quality || '—'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost-cyan"
                      onClick={() => onInspectInRaw(item.candidateId)}
                    >
                      Pipeline →
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {total > PAGE_SIZE && (
        <div className="pagination-bar">
          <button
            type="button"
            className="btn btn-xs"
            disabled={offset <= 0}
            onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
          >
            ‹ Previous
          </button>
          <span className="mono text-secondary sm">
            Showing {showingFrom}–{showingTo} of {formatNumber(total)}
          </span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={offset + PAGE_SIZE >= total}
            onClick={() => setOffset((o) => o + PAGE_SIZE)}
          >
            Next ›
          </button>
        </div>
      )}
    </section>
  );
}
