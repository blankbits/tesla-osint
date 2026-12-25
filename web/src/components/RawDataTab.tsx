import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CandidateRecord,
  PagedResponse,
  PipelineFlowSummary,
  SummaryPayload,
  TimelineGranularity,
  TimelinePayload,
  TimeRangeSelection,
  TimeZoneKey,
} from '../types/osint';
import { abbreviateModel, formatNumber } from '../utils/format';
import type { MediaSourceMode } from './CandidateImage';
import { EventLogView } from './EventLogView';
import { PipelineSankey, type SankeyFilterValue } from './PipelineSankey';
import { formatSelectionLabel, PipelineTimeline } from './PipelineTimeline';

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
  // Timeline state
  const [granularity, setGranularity] = useState<TimelineGranularity>('hour');
  const [timelineData, setTimelineData] = useState<TimelinePayload | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timeSelection, setTimeSelection] = useState<TimeRangeSelection>(null);
  const [filteredFlow, setFilteredFlow] = useState<PipelineFlowSummary | null>(null);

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
  const autoSelectFirstRef = useRef(false);

  // Refresh timeline whenever granularity, manual refreshTick, or latest frame timestamp changes
  const latestFrameIso = summary?.frames.maxCapturedAt ?? '';
  useEffect(() => {
    const ctrl = new AbortController();
    setTimelineLoading(true);
    fetch(`/api/timeline?granularity=${encodeURIComponent(granularity)}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload: TimelinePayload | null) => {
        if (!ctrl.signal.aborted && payload) setTimelineData(payload);
      })
      .catch(() => {})
      .finally(() => {
        if (!ctrl.signal.aborted) setTimelineLoading(false);
      });
    return () => ctrl.abort();
  }, [granularity, refreshTick, latestFrameIso]);

  const { activeStartTs, activeEndTs, activePeriodLabel } = useMemo(() => {
    if (
      !timelineData ||
      !timeSelection ||
      timelineData.granularity !== granularity ||
      timelineData.buckets.length === 0 ||
      timeSelection.startIdx < 0 ||
      timeSelection.endIdx >= timelineData.buckets.length ||
      timeSelection.startIdx > timeSelection.endIdx
    ) {
      return { activeStartTs: null, activeEndTs: null, activePeriodLabel: null };
    }
    const { startIdx: lo, endIdx: hi } = timeSelection;
    return {
      activeStartTs: timelineData.buckets[lo].startSec,
      activeEndTs: timelineData.buckets[hi].endSec,
      activePeriodLabel: formatSelectionLabel(timelineData, { startIdx: lo, endIdx: hi }),
    };
  }, [timelineData, granularity, timeSelection]);

  // Fetch scoped Sankey flow when a time subset is selected
  useEffect(() => {
    if (activeStartTs == null || activeEndTs == null) {
      setFilteredFlow(null);
      return;
    }
    const ctrl = new AbortController();
    fetch(`/api/pipeline-flow?startTs=${activeStartTs}&endTs=${activeEndTs}`, {
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload: { pipelineFlow?: PipelineFlowSummary } | null) => {
        if (!ctrl.signal.aborted && payload?.pipelineFlow) {
          setFilteredFlow(payload.pipelineFlow);
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [activeStartTs, activeEndTs, refreshTick, latestFrameIso]);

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
      if (activeStartTs != null) params.set('startTs', String(activeStartTs));
      if (activeEndTs != null) params.set('endTs', String(activeEndTs));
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
  }, [
    candOffset,
    verdict,
    humanLabel,
    minHeuristic,
    sort,
    search,
    activeStartTs,
    activeEndTs,
    refreshTick,
    onSelectCandidateId,
  ]);

  useEffect(() => {
    void fetchCandidates();
  }, [fetchCandidates]);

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

  const candItems = candData?.items ?? [];
  const candTotal = candData?.total ?? 0;

  const detShort = abbreviateModel(summary?.models?.detector || 'yolo11n.pt');
  const vlmFull = summary?.models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);

  const handleSankeyFilter = (next: SankeyFilterValue) => {
    if (verdict === next && candOffset === 0) {
      const first = candData?.items[0] ?? null;
      setActiveDetail(first);
      onSelectCandidateId(first ? first.candidateId : null);
      autoSelectFirstRef.current = false;
      return;
    }
    autoSelectFirstRef.current = true;
    setVerdict(next);
    setCandOffset(0);
  };

  const handleGranularityChange = (next: TimelineGranularity) => {
    if (next === granularity) return;
    autoSelectFirstRef.current = true;
    setGranularity(next);
    setTimeSelection(null);
    setCandOffset(0);
  };

  const handleTimeSelectionChange = (next: TimeRangeSelection) => {
    autoSelectFirstRef.current = true;
    setTimeSelection(next);
    setCandOffset(0);
  };

  return (
    <section className="tab-view" aria-label="Pipeline flow and sightings">
      {/* Interactive Sankey Pipeline Visualization */}
      <PipelineSankey
        flow={timeSelection ? (filteredFlow ?? summary?.pipelineFlow) : summary?.pipelineFlow}
        frames={summary?.frames}
        models={summary?.models}
        detShort={detShort}
        vlmShort={vlmShort}
        activeFilter={verdict}
        periodLabel={activePeriodLabel}
        onSelectFilter={handleSankeyFilter}
      />

      {/* Interactive True Positives Timeline Bar Plot */}
      <PipelineTimeline
        data={timelineData}
        loading={timelineLoading}
        granularity={granularity}
        onGranularityChange={handleGranularityChange}
        selection={timeSelection}
        onSelectionChange={handleTimeSelectionChange}
      />

      {/* Event Log Header & Filter Controls */}
      <div className="panel event-log-panel">
        <div className="event-log-head">
          <div className="event-log-title-group">
            <span className="section-title">Event Log</span>
            {activePeriodLabel && (
              <span className="sankey-period-pill mono">{activePeriodLabel}</span>
            )}
          </div>
          <span className="result-count">{formatNumber(candTotal)} candidates</span>
        </div>

        <div className="event-log-filters">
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
            <option value="embedding_desc">Sort: DINOv2 ↓</option>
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
        </div>
      </div>

      {/* Shared Event Log Table + Sticky Cascade Inspector */}
      <EventLogView
        items={candItems}
        total={candTotal}
        offset={candOffset}
        pageSize={CAND_PAGE_SIZE}
        loading={candLoading && !candData}
        error={candError}
        timezone={timezone}
        summary={summary}
        activeDetail={activeDetail}
        onSelectCandidate={(item) => {
          setActiveDetail(item);
          onSelectCandidateId(item.candidateId);
        }}
        onOffsetChange={setCandOffset}
        onOpenCandidateLightbox={onOpenCandidateLightbox}
      />
    </section>
  );
}
