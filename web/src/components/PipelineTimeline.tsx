import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  TimelineGranularity,
  TimelinePayload,
  TimeRangeSelection,
} from '../types/osint';
import { formatNumber } from '../utils/format';

interface PipelineTimelineProps {
  data: TimelinePayload | null;
  loading: boolean;
  granularity: TimelineGranularity;
  onGranularityChange: (g: TimelineGranularity) => void;
  selection: TimeRangeSelection;
  onSelectionChange: (sel: TimeRangeSelection) => void;
}

const PLOT_H = 96;
const PAD_T = 8;
const STRIP_GAP = 3;
const STRIP_H = 4;
const INNER_H = PLOT_H - PAD_T - STRIP_GAP - STRIP_H - 1;
const STRIP_Y = PAD_T + INNER_H + STRIP_GAP;

function formatDurationShort(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h > 0 && rem > 0) return `${h}h ${rem}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

const GRAN_OPTIONS: { key: TimelineGranularity; label: string; title: string }[] = [
  { key: 'hour', label: '1h', title: 'Hourly totals (Austin CT)' },
  { key: 'day', label: '1d', title: 'Daily totals (Austin CT)' },
  { key: 'week', label: '1w', title: 'Weekly totals (Mon–Sun, Austin CT)' },
];

export function formatSelectionLabel(
  data: TimelinePayload | null,
  selection: TimeRangeSelection
): string | null {
  if (!data || !selection || data.buckets.length === 0) return null;
  if (
    selection.startIdx < 0 ||
    selection.endIdx >= data.buckets.length ||
    selection.startIdx > selection.endIdx
  ) {
    return null;
  }
  const lo = selection.startIdx;
  const hi = selection.endIdx;
  if (lo === hi) return data.buckets[lo].shortRangeLabel;
  const startPart = data.buckets[lo].shortRangeLabel.replace(/ CT$/, '');
  const endPart = data.buckets[hi].shortRangeLabel;
  // Clean up duplicate date prefix for same-day hourly spans like "Dec 24 14:00–18:00 CT"
  if (data.granularity === 'hour') {
    const startHead = startPart.split('–')[0];
    const endTail = endPart.replace(/ CT$/, '').split('–')[1] || endPart.replace(/ CT$/, '');
    const startDate = data.buckets[lo].label.slice(0, 6);
    const endDate = data.buckets[hi].label.slice(0, 6);
    if (startDate === endDate) {
      return `${startHead}–${endTail} CT`;
    }
    return `${startHead} – ${endDate} ${endTail} CT`;
  }
  return `${data.buckets[lo].label} – ${data.buckets[hi].label} CT`;
}

export function PipelineTimeline({
  data,
  loading,
  granularity,
  onGranularityChange,
  selection,
  onSelectionChange,
}: PipelineTimelineProps) {
  const plotWrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [plotW, setPlotW] = useState(640);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [dragAnchor, setDragAnchor] = useState<number | null>(null);
  const [dragCurrent, setDragCurrent] = useState<number | null>(null);
  const [dragMode, setDragMode] = useState<'brush' | 'resize' | null>(null);

  const buckets = data?.buckets ?? [];
  const count = buckets.length;

  useEffect(() => {
    const el = plotWrapRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = Math.max(200, Math.round(el.getBoundingClientRect().width));
      setPlotW((prev) => (prev === next ? prev : next));
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count > 0]);

  useEffect(() => {
    setHoveredIdx(null);
    setDragAnchor(null);
    setDragCurrent(null);
    setDragMode(null);
  }, [granularity, data?.granularity]);

  const slotW = count > 0 ? plotW / count : plotW;
  const barW = count > 0 ? Math.max(2, Math.min(44, slotW * 0.72)) : 0;
  const maxVal = Math.max(1, data?.maxBucketCount ?? 1);

  const safeSelection = useMemo<TimeRangeSelection>(() => {
    if (!selection || !data || data.granularity !== granularity || count === 0) return null;
    if (
      selection.startIdx < 0 ||
      selection.endIdx >= count ||
      selection.startIdx > selection.endIdx
    ) {
      return null;
    }
    return selection;
  }, [selection, data, granularity, count]);

  const activeRange = useMemo<TimeRangeSelection>(() => {
    if (dragAnchor !== null && dragCurrent !== null) {
      return {
        startIdx: Math.min(dragAnchor, dragCurrent),
        endIdx: Math.max(dragAnchor, dragCurrent),
      };
    }
    return safeSelection;
  }, [dragAnchor, dragCurrent, safeSelection]);

  const activeSum = useMemo(() => {
    if (buckets.length === 0) return 0;
    if (!safeSelection) return data?.totalTruePositives ?? 0;
    let sum = 0;
    for (let i = safeSelection.startIdx; i <= safeSelection.endIdx && i < buckets.length; i += 1) {
      sum += buckets[i].truePositives;
    }
    return sum;
  }, [buckets, safeSelection, data?.totalTruePositives]);

  const windowCoverage = useMemo(() => {
    const startIdx = safeSelection ? safeSelection.startIdx : 0;
    const endIdx = safeSelection ? safeSelection.endIdx : buckets.length - 1;
    let missingCount = 0;
    let partialCount = 0;
    let missingMinutes = 0;
    let hasInProgress = false;

    for (let i = startIdx; i <= endIdx && i < buckets.length; i += 1) {
      const st = buckets[i].dataStatus ?? 'complete';
      if (st === 'missing') {
        missingCount += 1;
        missingMinutes += buckets[i].missingMinutes ?? 0;
      } else if (st === 'partial') {
        partialCount += 1;
        missingMinutes += buckets[i].missingMinutes ?? 0;
      } else if (st === 'in_progress') {
        hasInProgress = true;
      }
    }

    const winStart = buckets[startIdx]?.startSec ?? null;
    const winEnd = buckets[endIdx]?.endSec ?? null;
    const overlappingGaps =
      winStart !== null && winEnd !== null
        ? (data?.gaps ?? []).filter((g) => g.startSec < winEnd && g.endSec > winStart)
        : [];

    const anyMissing = buckets.some((b) => b.dataStatus === 'missing');
    const anyPartial = buckets.some((b) => b.dataStatus === 'partial');
    const anyInProgress = buckets.some((b) => b.dataStatus === 'in_progress');

    return {
      missingCount,
      partialCount,
      missingMinutes,
      hasInProgress,
      overlappingGaps,
      showLegend: anyMissing || anyPartial || anyInProgress,
      anyMissing,
      anyPartial,
      anyInProgress,
    };
  }, [buckets, safeSelection, data?.gaps]);

  // Evenly sampled X-axis tick indices based on measured container width
  const tickIndices = useMemo(() => {
    if (count === 0) return [];
    const maxTicks = Math.min(9, Math.max(2, Math.floor(plotW / 76) + 1));
    if (count <= maxTicks) return buckets.map((_, i) => i);
    const out: number[] = [];
    for (let k = 0; k < maxTicks; k += 1) {
      const idx = Math.round((k * (count - 1)) / (maxTicks - 1));
      if (out[out.length - 1] !== idx) out.push(idx);
    }
    return out;
  }, [buckets, count, plotW]);

  const indexFromClientX = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg || count === 0) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return Math.max(0, Math.min(count - 1, Math.floor(((clientX - rect.left) / rect.width) * count)));
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || count === 0) return;
    const idx = indexFromClientX(e.clientX);
    if (idx === null) return;
    if (e.pointerType !== 'touch') {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    setDragMode('brush');
    setDragAnchor(idx);
    setDragCurrent(idx);
  };

  const handleResizeDown = (e: React.PointerEvent<SVGRectElement>, side: 'left' | 'right') => {
    if (e.button !== 0 || !safeSelection || count === 0) return;
    e.stopPropagation();
    const svg = svgRef.current;
    if (svg && e.pointerType !== 'touch') {
      svg.setPointerCapture(e.pointerId);
    }
    setDragMode('resize');
    if (side === 'left') {
      setDragAnchor(safeSelection.endIdx);
      setDragCurrent(safeSelection.startIdx);
    } else {
      setDragAnchor(safeSelection.startIdx);
      setDragCurrent(safeSelection.endIdx);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const idx = indexFromClientX(e.clientX);
    setHoveredIdx(idx);
    if (dragAnchor !== null && idx !== null) {
      setDragCurrent(idx);
    }
  };

  const cancelDrag = () => {
    setDragAnchor(null);
    setDragCurrent(null);
    setDragMode(null);
  };

  const commitDrag = () => {
    if (dragAnchor === null || dragCurrent === null) {
      cancelDrag();
      return;
    }
    const lo = Math.min(dragAnchor, dragCurrent);
    const hi = Math.max(dragAnchor, dragCurrent);
    const mode = dragMode;
    cancelDrag();

    // Clicking the same single selected bar toggles back to All Period
    if (
      mode === 'brush' &&
      lo === hi &&
      safeSelection !== null &&
      safeSelection.startIdx === lo &&
      safeSelection.endIdx === hi
    ) {
      onSelectionChange(null);
      return;
    }
    // Selecting the entire range normalizes to All Period
    if (lo === 0 && hi === count - 1) {
      onSelectionChange(null);
      return;
    }
    onSelectionChange({ startIdx: lo, endIdx: hi });
  };

  const handlePointerLeave = () => {
    if (dragAnchor === null) setHoveredIdx(null);
  };

  const stepSelection = (dir: -1 | 1) => {
    if (count === 0) return;
    if (!safeSelection) {
      const target = Math.max(0, count - 1);
      onSelectionChange({ startIdx: target, endIdx: target });
      return;
    }
    const span = safeSelection.endIdx - safeSelection.startIdx;
    const nextStart = Math.max(0, Math.min(count - 1 - span, safeSelection.startIdx + dir));
    onSelectionChange({ startIdx: nextStart, endIdx: nextStart + span });
  };

  const handleFromChange = (nextFrom: number) => {
    if (count === 0) return;
    const curEnd = safeSelection ? safeSelection.endIdx : count - 1;
    const nextEnd = Math.max(nextFrom, curEnd);
    if (nextFrom === 0 && nextEnd === count - 1) {
      onSelectionChange(null);
    } else {
      onSelectionChange({ startIdx: nextFrom, endIdx: nextEnd });
    }
  };

  const handleToChange = (nextTo: number) => {
    if (count === 0) return;
    const curStart = safeSelection ? safeSelection.startIdx : 0;
    const nextStart = Math.min(curStart, nextTo);
    if (nextStart === 0 && nextTo === count - 1) {
      onSelectionChange(null);
    } else {
      onSelectionChange({ startIdx: nextStart, endIdx: nextTo });
    }
  };

  const canStepPrev = count > 0 && (!safeSelection || safeSelection.startIdx > 0);
  const canStepNext = count > 0 && safeSelection !== null && safeSelection.endIdx < count - 1;
  const hoveredBucket = hoveredIdx !== null ? buckets[hoveredIdx] : null;
  const periodLabel = formatSelectionLabel(data, safeSelection);
  const midTick = maxVal >= 4 ? Math.round(maxVal / 2) : null;
  const bandX = activeRange ? activeRange.startIdx * slotW : 0;
  const bandW = activeRange ? (activeRange.endIdx - activeRange.startIdx + 1) * slotW : 0;

  const gapPillTooltip =
    windowCoverage.overlappingGaps.length > 0
      ? windowCoverage.overlappingGaps
          .map(
            (g) =>
              `${g.label} (${formatDurationShort(g.durationMin)}): ${g.reason || 'Unscheduled ingestion gap'}`
          )
          .join('\n')
      : `${formatDurationShort(windowCoverage.missingMinutes)} of missing or partial polling coverage in this view`;

  const renderHoveredReadout = () => {
    if (!hoveredBucket) return null;
    const st = hoveredBucket.dataStatus ?? 'complete';
    if (st === 'missing') {
      return (
        <>
          <span className="text-secondary">{hoveredBucket.shortRangeLabel}</span>
          {' · '}
          <strong className="danger-text">⊘ No data</strong>
          <span className="text-muted"> (0 frames)</span>
          {hoveredBucket.gapReason && (
            <span className="text-muted"> · {hoveredBucket.gapReason}</span>
          )}
        </>
      );
    }
    if (st === 'partial') {
      const pct = Math.round((hoveredBucket.coveragePct ?? 1) * 100);
      const dur = formatDurationShort(hoveredBucket.missingMinutes ?? 0);
      const showRate =
        (granularity === 'day' || granularity === 'week') &&
        hoveredBucket.ratePerObservedHour != null;
      return (
        <>
          <span className="text-secondary">{hoveredBucket.shortRangeLabel}</span>
          {' · '}
          <strong className="good-text">{formatNumber(hoveredBucket.truePositives)}</strong>
          {' true pos'}
          <span className="amber-text">
            {' · '}⚠ {pct}% cov (−{dur}
            {showRate ? `, ${hoveredBucket.ratePerObservedHour!.toFixed(1)}/hr` : ''})
          </span>
          {hoveredBucket.gapReason && (
            <span className="text-muted"> · {hoveredBucket.gapReason}</span>
          )}
        </>
      );
    }
    if (st === 'in_progress') {
      return (
        <>
          <span className="text-secondary">{hoveredBucket.shortRangeLabel}</span>
          {' · '}
          <strong className="good-text">{formatNumber(hoveredBucket.truePositives)}</strong>
          {' true pos'}
          <span className="text-muted">
            {' · '}in progress ({formatNumber(hoveredBucket.frames)} frames)
          </span>
        </>
      );
    }
    return (
      <>
        <span className="text-secondary">{hoveredBucket.shortRangeLabel}</span>
        {' · '}
        <strong className="good-text">{formatNumber(hoveredBucket.truePositives)}</strong>
        {' true pos'}
        <span className="text-muted"> · {formatNumber(hoveredBucket.frames)} frames</span>
      </>
    );
  };

  return (
    <div className="panel timeline-panel" aria-label="True positives timeline filter">
      <div className="timeline-head">
        <div className="timeline-title-wrap">
          <span className="section-title">True Positives Timeline</span>
          {periodLabel && (
            <span className="timeline-period-pill mono">
              <span>{periodLabel}</span>
              <button
                type="button"
                className="timeline-pill-clear"
                onClick={() => onSelectionChange(null)}
                aria-label="Clear time filter"
                title="Reset to all time"
              >
                ×
              </button>
            </span>
          )}
          {(windowCoverage.missingCount > 0 || windowCoverage.partialCount > 0) && (
            <span
              className={`timeline-gap-pill mono${windowCoverage.missingCount > 0 ? ' is-missing' : ' is-partial'}`}
              title={gapPillTooltip}
            >
              {windowCoverage.missingCount > 0
                ? `⊘ ${formatDurationShort(windowCoverage.missingMinutes)} missing`
                : `⚠ ${formatDurationShort(windowCoverage.missingMinutes)} partial`}
            </span>
          )}
        </div>
        <span className="timeline-readout mono">
          {hoveredBucket ? (
            renderHoveredReadout()
          ) : loading && !data ? (
            'Loading timeline…'
          ) : (
            <>
              <strong className="good-text">{formatNumber(activeSum)}</strong>
              {' true pos · '}
              {safeSelection ? 'in window' : 'all time'}
              <span className="timeline-drag-hint text-muted"> · click or drag bars</span>
            </>
          )}
        </span>
      </div>

      <div className="timeline-controls-row">
        <div className="timeline-controls-top">
          <div className="seg-group timeline-gran-seg" role="group" aria-label="Time aggregate">
            {GRAN_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                title={opt.title}
                className={`btn btn-xs${granularity === opt.key ? ' btn-toggle-on' : ''}`}
                onClick={() => onGranularityChange(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="timeline-nav-group">
            <button
              type="button"
              className={`btn btn-xs timeline-all-btn${safeSelection === null ? ' btn-toggle-on' : ''}`}
              onClick={() => onSelectionChange(null)}
              title="Show entire time period"
            >
              All
            </button>
            <div className="timeline-stepper" role="group" aria-label="Step time window">
              <button
                type="button"
                className="btn btn-xs timeline-step-btn"
                disabled={!canStepPrev}
                onClick={() => stepSelection(-1)}
                title="Previous period"
                aria-label="Previous period"
              >
                ‹
              </button>
              <button
                type="button"
                className="btn btn-xs timeline-step-btn"
                disabled={!canStepNext}
                onClick={() => stepSelection(1)}
                title="Next period"
                aria-label="Next period"
              >
                ›
              </button>
            </div>
          </div>
        </div>

        <div className={`timeline-range-pill${safeSelection !== null ? ' is-scoped' : ''}`}>
          <select
            className="timeline-range-select"
            value={safeSelection ? safeSelection.startIdx : 0}
            disabled={count === 0}
            onChange={(e) => handleFromChange(Number(e.target.value))}
            aria-label="Start period"
            title="Subset start"
          >
            {buckets.map((b, i) => (
              <option key={b.startSec} value={i}>
                {b.label}
              </option>
            ))}
          </select>
          <span className="timeline-arrow" aria-hidden="true">→</span>
          <select
            className="timeline-range-select"
            value={safeSelection ? safeSelection.endIdx : Math.max(0, count - 1)}
            disabled={count === 0}
            onChange={(e) => handleToChange(Number(e.target.value))}
            aria-label="End period"
            title="Subset end"
          >
            {buckets.map((b, i) => (
              <option key={b.startSec} value={i}>
                {b.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {count === 0 ? (
        <div className="timeline-empty muted">
          {loading ? 'Loading timeline…' : 'No frames recorded yet.'}
        </div>
      ) : (
        <div className="timeline-chart-grid">
          <div className="timeline-y-axis mono" aria-hidden="true">
            <span className="timeline-y-tick" style={{ top: `${PAD_T}px` }}>
              {maxVal}
            </span>
            {midTick !== null && (
              <span
                className="timeline-y-tick"
                style={{ top: `${PAD_T + INNER_H - (midTick / maxVal) * INNER_H}px` }}
              >
                {midTick}
              </span>
            )}
            <span className="timeline-y-tick" style={{ top: `${PAD_T + INNER_H}px` }}>
              0
            </span>
          </div>

          <div className="timeline-plot-col">
            <div className="timeline-plot-area" ref={plotWrapRef}>
              <svg
                ref={svgRef}
                className="timeline-svg"
                viewBox={`0 0 ${plotW} ${PLOT_H}`}
                width="100%"
                height={PLOT_H}
                role="img"
                aria-label={`Bar chart of confirmed Cybercabs aggregated by ${granularity}`}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={commitDrag}
                onPointerCancel={cancelDrag}
                onPointerLeave={handlePointerLeave}
              >
                <defs>
                  <pattern
                    id="timeline-missing-hatch"
                    width="6"
                    height="6"
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <rect width="6" height="6" fill="rgba(220, 38, 38, 0.14)" />
                    <line
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="6"
                      stroke="rgba(248, 113, 113, 0.42)"
                      strokeWidth="1.5"
                    />
                  </pattern>
                </defs>

                {/* Horizontal gridlines */}
                <line
                  x1={0}
                  y1={PAD_T + INNER_H}
                  x2={plotW}
                  y2={PAD_T + INNER_H}
                  stroke="#1c2636"
                  strokeWidth="1"
                />
                {midTick !== null && (
                  <line
                    x1={0}
                    y1={PAD_T + INNER_H - (midTick / maxVal) * INNER_H}
                    x2={plotW}
                    y2={PAD_T + INNER_H - (midTick / maxVal) * INNER_H}
                    stroke="#141c28"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                )}
                <line
                  x1={0}
                  y1={PAD_T}
                  x2={plotW}
                  y2={PAD_T}
                  stroke="#141c28"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />

                {/* Selection / Brush band */}
                {activeRange && (
                  <g>
                    <rect
                      x={bandX}
                      y={PAD_T - 2}
                      width={bandW}
                      height={INNER_H + 2}
                      fill="rgba(56, 189, 248, 0.14)"
                      rx="2"
                      pointerEvents="none"
                    />
                    <line
                      x1={bandX}
                      y1={PAD_T - 2}
                      x2={bandX}
                      y2={PAD_T + INNER_H}
                      stroke="#38bdf8"
                      strokeWidth="1.5"
                      pointerEvents="none"
                    />
                    <line
                      x1={bandX + bandW}
                      y1={PAD_T - 2}
                      x2={bandX + bandW}
                      y2={PAD_T + INNER_H}
                      stroke="#38bdf8"
                      strokeWidth="1.5"
                      pointerEvents="none"
                    />
                    <rect
                      x={bandX - 1.5}
                      y={PAD_T + INNER_H / 2 - 9}
                      width="3"
                      height="18"
                      rx="1.5"
                      fill="#38bdf8"
                      pointerEvents="none"
                    />
                    <rect
                      x={bandX + bandW - 1.5}
                      y={PAD_T + INNER_H / 2 - 9}
                      width="3"
                      height="18"
                      rx="1.5"
                      fill="#38bdf8"
                      pointerEvents="none"
                    />
                  </g>
                )}

                {/* Bars & coverage strip */}
                {buckets.map((b, i) => {
                  const x = i * slotW + (slotW - barW) / 2;
                  const isSelected =
                    activeRange === null ||
                    (i >= activeRange.startIdx && i <= activeRange.endIdx);
                  const isHovered = hoveredIdx === i;
                  const st = b.dataStatus ?? 'complete';
                  const pct = Math.round((b.coveragePct ?? 1) * 100);
                  const missDur = formatDurationShort(b.missingMinutes ?? 0);
                  const rateSuffix =
                    (granularity === 'day' || granularity === 'week') &&
                    b.ratePerObservedHour != null
                      ? `, ${b.ratePerObservedHour.toFixed(1)}/hr active`
                      : '';
                  const titleText =
                    st === 'missing'
                      ? `${b.shortRangeLabel}: ⊘ No data (0 frames)${b.gapReason ? ` — ${b.gapReason}` : ''}`
                      : st === 'partial'
                        ? `${b.shortRangeLabel}: ${b.truePositives} true positives (${b.frames} frames) · ⚠ ${pct}% coverage (−${missDur}${rateSuffix})${b.gapReason ? ` — ${b.gapReason}` : ''}`
                        : st === 'in_progress'
                          ? `${b.shortRangeLabel}: ${b.truePositives} true positives (${b.frames} frames) · In progress`
                          : `${b.shortRangeLabel}: ${b.truePositives} true positives (${b.frames} frames)`;

                  if (st === 'missing') {
                    const marker = slotW >= 14 ? '⊘' : slotW >= 8 ? '!' : '';
                    return (
                      <g key={b.startSec} opacity={isSelected ? 1 : 0.45}>
                        <title>{titleText}</title>
                        <rect
                          x={x}
                          y={PAD_T}
                          width={barW}
                          height={INNER_H}
                          rx={barW >= 6 ? 2 : 0.5}
                          fill="url(#timeline-missing-hatch)"
                          stroke={isHovered ? '#f87171' : 'rgba(248, 113, 113, 0.5)'}
                          strokeWidth={isHovered ? '1.1' : '0.75'}
                        />
                        {marker && (
                          <text
                            x={x + barW / 2}
                            y={PAD_T + INNER_H / 2 + 3.5}
                            textAnchor="middle"
                            fontSize={slotW >= 14 ? '10' : '9'}
                            fontWeight="700"
                            fill="#f87171"
                            pointerEvents="none"
                          >
                            {marker}
                          </text>
                        )}
                        <rect
                          x={x}
                          y={STRIP_Y}
                          width={barW}
                          height={STRIP_H}
                          rx="1"
                          fill="#dc2626"
                          pointerEvents="none"
                        />
                      </g>
                    );
                  }

                  const h =
                    b.truePositives > 0
                      ? Math.max(3, (b.truePositives / maxVal) * INNER_H)
                      : 2;
                  const y = PAD_T + INNER_H - h;
                  const fill =
                    b.truePositives === 0
                      ? isSelected
                        ? 'rgba(71, 85, 105, 0.45)'
                        : 'rgba(51, 65, 85, 0.22)'
                      : isHovered
                        ? '#34d399'
                        : isSelected
                          ? '#10b981'
                          : 'rgba(148, 163, 184, 0.24)';

                  const diamondY = Math.max(3, y - 4);
                  const cx = x + barW / 2;

                  return (
                    <g key={b.startSec}>
                      <title>{titleText}</title>
                      <rect
                        x={x}
                        y={y}
                        width={barW}
                        height={h}
                        rx={barW >= 6 ? 2 : 0.5}
                        fill={fill}
                        opacity={st === 'in_progress' ? 0.82 : 1}
                      />
                      {st === 'partial' && (
                        <>
                          {slotW >= 8 ? (
                            <polygon
                              points={`${cx},${diamondY - 2.6} ${cx + 2.6},${diamondY} ${cx},${diamondY + 2.6} ${cx - 2.6},${diamondY}`}
                              fill="#f59e0b"
                              opacity={isSelected ? 1 : 0.45}
                              pointerEvents="none"
                            />
                          ) : (
                            <rect
                              x={x}
                              y={y}
                              width={barW}
                              height="2"
                              fill="#f59e0b"
                              opacity={isSelected ? 1 : 0.45}
                              pointerEvents="none"
                            />
                          )}
                          <rect
                            x={x}
                            y={STRIP_Y}
                            width={barW}
                            height={STRIP_H}
                            rx="1"
                            fill="#f59e0b"
                            opacity={isSelected ? 0.95 : 0.4}
                            pointerEvents="none"
                          />
                        </>
                      )}
                      {st === 'in_progress' && (
                        <line
                          x1={x}
                          y1={STRIP_Y + STRIP_H / 2}
                          x2={x + barW}
                          y2={STRIP_Y + STRIP_H / 2}
                          stroke="#64748b"
                          strokeWidth="1.5"
                          strokeDasharray="2 2"
                          pointerEvents="none"
                        />
                      )}
                    </g>
                  );
                })}

                {/* Invisible resize handles on active selection edges */}
                {safeSelection !== null && dragAnchor === null && (
                  <g>
                    <rect
                      x={Math.max(0, bandX - 6)}
                      y={PAD_T - 2}
                      width="12"
                      height={INNER_H + 2}
                      fill="transparent"
                      style={{ cursor: 'ew-resize' }}
                      onPointerDown={(e) => handleResizeDown(e, 'left')}
                    />
                    <rect
                      x={Math.min(plotW - 12, bandX + bandW - 6)}
                      y={PAD_T - 2}
                      width="12"
                      height={INNER_H + 2}
                      fill="transparent"
                      style={{ cursor: 'ew-resize' }}
                      onPointerDown={(e) => handleResizeDown(e, 'right')}
                    />
                  </g>
                )}
              </svg>
            </div>

            <div className="timeline-x-axis mono" aria-hidden="true">
              {tickIndices.map((idx, pos) => {
                const b = buckets[idx];
                const pct = ((idx + 0.5) / count) * 100;
                const style =
                  pos === 0 && pct < 12
                    ? { left: '0px' }
                    : pos === tickIndices.length - 1 && pct > 88
                      ? { right: '0px' }
                      : { left: `${pct}%`, transform: 'translateX(-50%)' };
                return (
                  <span key={b.startSec} className="timeline-x-tick" style={style}>
                    {b.axisLabel}
                  </span>
                );
              })}
            </div>

            {windowCoverage.showLegend && (
              <div className="timeline-legend mono" aria-label="Coverage legend">
                {windowCoverage.anyMissing && (
                  <span className="timeline-legend-item">
                    <span className="timeline-swatch swatch-missing" aria-hidden="true" />
                    <span>⊘ No data</span>
                  </span>
                )}
                {windowCoverage.anyPartial && (
                  <span className="timeline-legend-item">
                    <span className="timeline-swatch swatch-partial" aria-hidden="true" />
                    <span>⚠ Partial coverage</span>
                  </span>
                )}
                {windowCoverage.anyInProgress && (
                  <span className="timeline-legend-item">
                    <span className="timeline-swatch swatch-progress" aria-hidden="true" />
                    <span>In progress</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
