import { useEffect, useMemo, useState } from 'react';
import type { PipelineFlowSummary, SummaryPayload } from '../types/osint';
import { formatNumber, formatPct } from '../utils/format';

export type SankeyFilterValue =
  | 'all'
  | 'verified'
  | 'confirmed_cybercab'
  | 'possible_needs_review'
  | 'unidentifiable'
  | 'not_cybercab'
  | 'queued'
  | 'below_gate';

type StageNumber = 1 | 2 | 3 | 4;

interface PipelineSankeyProps {
  flow: PipelineFlowSummary | undefined;
  models?: SummaryPayload['models'];
  detShort: string;
  vlmShort: string;
  activeFilter: string;
  onSelectFilter: (filter: SankeyFilterValue) => void;
}

interface NodeGeom {
  id: string;
  col: number;
  x: number;
  y: number;
  h: number;
  label: string;
  sublabel: string;
  count: number;
  pctText: string;
  color: string;
  filterKey?: SankeyFilterValue;
  labelSide: 'left' | 'right' | 'top';
}

interface LinkGeom {
  id: string;
  sourceId: string;
  targetId: string;
  x1: number;
  y1: number;
  h1: number;
  x2: number;
  y2: number;
  h2: number;
  color: string;
  label: string;
  count: number;
  pctOfParent: string;
  filterKey?: SankeyFilterValue;
}

const W = 1120;
const H = 352;
const BAR_W = 14;
const TOP_PAD = 80;
const BOT_PAD = 24;
const USABLE_H = H - TOP_PAD - BOT_PAD;

function allocateHeights(
  values: number[],
  totalHeight: number,
  gap: number,
  minH: number
): { y: number[]; h: number[] } {
  const n = values.length;
  const avail = Math.max(20, totalHeight - gap * Math.max(0, n - 1));
  const weights = values.map((v) => (v > 0 ? Math.pow(v, 0.42) : 0));
  const sumW = weights.reduce((a, b) => a + b, 0) || 1;
  const rawH = weights.map((w) => (w > 0 ? Math.max(minH, (w / sumW) * avail) : minH * 0.6));
  const sumRaw = rawH.reduce((a, b) => a + b, 0) || 1;
  const scale = sumRaw > avail ? avail / sumRaw : 1;
  const h = rawH.map((rh) => Math.max(8, rh * scale));
  const used = h.reduce((a, b) => a + b, 0) + gap * Math.max(0, n - 1);
  let curY = TOP_PAD + (totalHeight - used) / 2;
  const y: number[] = [];
  for (let i = 0; i < n; i += 1) {
    y.push(curY);
    curY += h[i] + gap;
  }
  return { y, h };
}

function makeRibbonPath(l: LinkGeom): string {
  const mx = (l.x1 + l.x2) / 2;
  return [
    `M ${l.x1.toFixed(1)} ${l.y1.toFixed(1)}`,
    `C ${mx.toFixed(1)} ${l.y1.toFixed(1)}, ${mx.toFixed(1)} ${l.y2.toFixed(1)}, ${l.x2.toFixed(1)} ${l.y2.toFixed(1)}`,
    `L ${l.x2.toFixed(1)} ${(l.y2 + l.h2).toFixed(1)}`,
    `C ${mx.toFixed(1)} ${(l.y2 + l.h2).toFixed(1)}, ${mx.toFixed(1)} ${(l.y1 + l.h1).toFixed(1)}, ${l.x1.toFixed(1)} ${(l.y1 + l.h1).toFixed(1)}`,
    'Z',
  ].join(' ');
}

export function PipelineSankey({
  flow,
  models,
  detShort,
  vlmShort,
  activeFilter,
  onSelectFilter,
}: PipelineSankeyProps) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [openStage, setOpenStage] = useState<StageNumber | null>(null);

  useEffect(() => {
    if (openStage === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenStage(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openStage]);

  const geom = useMemo(() => {
    if (!flow) return null;

    const totalVeh = Math.max(1, flow.vehiclesDetected);
    const totalCrops = Math.max(1, flow.candidatesSaved);
    const totalScreened = Math.max(1, flow.vlmScreened);

    // X coordinates for the 4 column bars
    const colX = [170, 386, 612, 874];

    // Col 1: Vehicles Detected
    const n1H = Math.min(200, USABLE_H - 20);
    const n1Y = TOP_PAD + (USABLE_H - n1H) / 2;
    const nVeh: NodeGeom = {
      id: 'vehicles',
      col: 0,
      x: colX[0],
      y: n1Y,
      h: n1H,
      label: 'Vehicles Detected',
      sublabel: `${formatNumber(flow.framesPolled)} frames`,
      count: flow.vehiclesDetected,
      pctText: '100%',
      color: '#38bdf8',
      labelSide: 'left',
    };

    // Col 2: Crops Saved vs Dropped <0.18
    const c2Vals = [flow.candidatesSaved, flow.stage1FilteredOut];
    const c2 = allocateHeights(c2Vals, USABLE_H - 16, 26, 36);
    const nCrops: NodeGeom = {
      id: 'crops',
      col: 1,
      x: colX[1],
      y: c2.y[0],
      h: c2.h[0],
      label: 'Crops Saved',
      sublabel: 'HSV ≥ 0.18',
      count: flow.candidatesSaved,
      pctText: formatPct(flow.candidatesSaved / totalVeh, 1),
      color: '#38bdf8',
      filterKey: 'all',
      labelSide: 'top',
    };
    const nDrop: NodeGeom = {
      id: 'dropped',
      col: 1,
      x: colX[1],
      y: c2.y[1],
      h: c2.h[1],
      label: 'Filtered Out',
      sublabel: '< 0.18 color',
      count: flow.stage1FilteredOut,
      pctText: formatPct(flow.stage1FilteredOut / totalVeh, 1),
      color: '#475569',
      labelSide: 'right',
    };

    // Col 3: Screened, Queued >=0.32, Below Gate <0.32
    const c3Vals = [flow.vlmScreened, flow.queuedForVlm, flow.belowVlmGate];
    const c3 = allocateHeights(c3Vals, USABLE_H - 8, 22, 26);
    const nScreen: NodeGeom = {
      id: 'screened',
      col: 2,
      x: colX[2],
      y: c3.y[0],
      h: c3.h[0],
      label: 'VLM Screened',
      sublabel: 'dual-image VLM',
      count: flow.vlmScreened,
      pctText: formatPct(flow.vlmScreened / totalCrops, 1),
      color: '#60a5fa',
      filterKey: 'verified',
      labelSide: 'top',
    };
    const nQueued: NodeGeom = {
      id: 'queued',
      col: 2,
      x: colX[2],
      y: c3.y[1],
      h: c3.h[1],
      label: 'Queued ≥ 0.32',
      sublabel: 'awaiting VLM',
      count: flow.queuedForVlm,
      pctText: formatPct(flow.queuedForVlm / totalCrops, 1),
      color: '#94a3b8',
      filterKey: 'queued',
      labelSide: 'right',
    };
    const nBelow: NodeGeom = {
      id: 'below_gate',
      col: 2,
      x: colX[2],
      y: c3.y[2],
      h: c3.h[2],
      label: 'Below Gate < 0.32',
      sublabel: 'low score',
      count: flow.belowVlmGate,
      pctText: formatPct(flow.belowVlmGate / totalCrops, 1),
      color: '#475569',
      filterKey: 'below_gate',
      labelSide: 'right',
    };

    // Col 4: Outcomes (Confirmed / True Positives, Human Review, Unidentifiable, Rejected)
    const c4Vals = [
      flow.confirmedCybercab,
      flow.needsHumanReview,
      flow.unidentifiable,
      flow.rejectedNotCybercab,
    ];
    const c4 = allocateHeights(c4Vals, USABLE_H, 16, 26);

    const nConfirmed: NodeGeom = {
      id: 'confirmed',
      col: 3,
      x: colX[3],
      y: c4.y[0],
      h: c4.h[0],
      label: 'True Positives',
      sublabel:
        flow.humanAudit.confirmedAndHumanPos > 0
          ? `${flow.humanAudit.confirmedAndHumanPos} human-verified`
          : 'confirmed cybercab',
      count: flow.confirmedCybercab,
      pctText: formatPct(flow.confirmedCybercab / totalScreened, 1),
      color: '#10b981',
      filterKey: 'confirmed_cybercab',
      labelSide: 'right',
    };
    const nReview: NodeGeom = {
      id: 'review',
      col: 3,
      x: colX[3],
      y: c4.y[1],
      h: c4.h[1],
      label: 'Human Review',
      sublabel: 'model uncertain',
      count: flow.needsHumanReview,
      pctText: formatPct(flow.needsHumanReview / totalScreened, 1),
      color: '#f59e0b',
      filterKey: 'possible_needs_review',
      labelSide: 'right',
    };
    const nUnident: NodeGeom = {
      id: 'unident',
      col: 3,
      x: colX[3],
      y: c4.y[2],
      h: c4.h[2],
      label: 'Unidentifiable',
      sublabel: 'blur / occlusion',
      count: flow.unidentifiable,
      pctText: formatPct(flow.unidentifiable / totalScreened, 1),
      color: '#818cf8',
      filterKey: 'unidentifiable',
      labelSide: 'right',
    };
    const nReject: NodeGeom = {
      id: 'rejected',
      col: 3,
      x: colX[3],
      y: c4.y[3],
      h: c4.h[3],
      label: 'Rejected',
      sublabel:
        flow.humanAudit.humanHardNegatives > 0
          ? `${flow.humanAudit.humanHardNegatives} hard neg · ${flow.humanAudit.humanWaymo} waymo`
          : 'not cybercab',
      count: flow.rejectedNotCybercab,
      pctText: formatPct(flow.rejectedNotCybercab / totalScreened, 1),
      color: '#ef4444',
      filterKey: 'not_cybercab',
      labelSide: 'right',
    };

    const nodes = [
      nVeh,
      nCrops,
      nDrop,
      nScreen,
      nQueued,
      nBelow,
      nConfirmed,
      nReview,
      nUnident,
      nReject,
    ];

    // Helper to slice source node proportionally to target heights
    const sliceSource = (src: NodeGeom, targets: NodeGeom[]): { y: number; h: number }[] => {
      const sumTargetH = targets.reduce((a, t) => a + t.h, 0) || 1;
      let cursor = src.y;
      return targets.map((t) => {
        const sh = (t.h / sumTargetH) * src.h;
        const out = { y: cursor, h: sh };
        cursor += sh;
        return out;
      });
    };

    const links: LinkGeom[] = [];

    // Col 1 -> Col 2
    const s1Slices = sliceSource(nVeh, [nCrops, nDrop]);
    [nCrops, nDrop].forEach((t, i) => {
      links.push({
        id: `veh-${t.id}`,
        sourceId: nVeh.id,
        targetId: t.id,
        x1: nVeh.x + BAR_W,
        y1: s1Slices[i].y,
        h1: s1Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nVeh.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    // Col 2 (Crops) -> Col 3
    const s2Slices = sliceSource(nCrops, [nScreen, nQueued, nBelow]);
    [nScreen, nQueued, nBelow].forEach((t, i) => {
      links.push({
        id: `crops-${t.id}`,
        sourceId: nCrops.id,
        targetId: t.id,
        x1: nCrops.x + BAR_W,
        y1: s2Slices[i].y,
        h1: s2Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nCrops.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    // Col 3 (Screened) -> Col 4
    const s3Slices = sliceSource(nScreen, [nConfirmed, nReview, nUnident, nReject]);
    [nConfirmed, nReview, nUnident, nReject].forEach((t, i) => {
      links.push({
        id: `screen-${t.id}`,
        sourceId: nScreen.id,
        targetId: t.id,
        x1: nScreen.x + BAR_W,
        y1: s3Slices[i].y,
        h1: s3Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nScreen.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    const stageHeaders: { stage: StageNumber; x: number; title: string; sub: string }[] = [
      {
        stage: 1,
        x: colX[0] + BAR_W / 2,
        title: 'STAGE 1',
        sub: `Vehicle Detection · ${detShort}`,
      },
      {
        stage: 2,
        x: colX[1] + BAR_W / 2,
        title: 'STAGE 2',
        sub: 'Color Filter · HSV/Lab',
      },
      {
        stage: 3,
        x: colX[2] + BAR_W / 2,
        title: 'STAGE 3',
        sub: `VLM Screening · ${vlmShort}`,
      },
      {
        stage: 4,
        x: colX[3] + BAR_W / 2,
        title: 'STAGE 4',
        sub: 'Verdicts & Human Review',
      },
    ];

    return { nodes, links, stageHeaders };
  }, [flow, detShort, vlmShort]);

  const hoveredLink = geom?.links.find((l) => l.id === hovered) ?? null;
  const hoveredNode = geom?.nodes.find((n) => n.id === hovered) ?? null;

  const detFull = models?.detector || 'yolo11n.pt';
  const heurFull = models?.heuristic || 'hsv-lab-gold-v1';
  const embFull = models?.embeddingModel || 'stage2_dinov2_v1.joblib';
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const exemplars = models?.exemplarsUsed ?? 7;

  const stageDetails: Record<
    StageNumber,
    {
      title: string;
      models: { label: string; id: string }[];
      stats: { label: string; value: string }[];
      bullets: string[];
    }
  > = {
    1: {
      title: 'Vehicle Detection',
      models: [{ label: detShort, id: detFull }],
      stats: flow
        ? [
            { label: 'Frames Polled', value: formatNumber(flow.framesPolled) },
            { label: 'Vehicles Detected', value: formatNumber(flow.vehiclesDetected) },
            {
              label: 'Avg per Frame',
              value: (flow.vehiclesDetected / Math.max(1, flow.framesPolled)).toFixed(1),
            },
          ]
        : [],
      bullets: [
        `Polls up to 825 austin_metro City of Austin — Austin Transportation & Public Works CCTV cameras (b4k4-adkb), with 60-min placeholder backoff, 240s restart poll-interval guard, and SHA-256 frozen-frame dedup.`,
        `Runs ${detShort} (${detFull}) at ${models?.detectorImgSz ?? 960}px with confidence ≥ ${models?.detectorConf ?? 0.25} on COCO car and truck classes.`,
        `Discards tiny bounding boxes under 32px wide/tall and extracts a 25%-padded vehicle crop plus a 1280px Set-of-Mark (SoM) intersection context image.`,
      ],
    },
    2: {
      title: 'Color & Lightbar Pre-Filter',
      models: [{ label: 'HSV/Lab Color', id: heurFull }],
      stats: flow
        ? [
            { label: 'Crops Saved', value: formatNumber(flow.candidatesSaved) },
            { label: 'Filtered Out', value: formatNumber(flow.stage1FilteredOut) },
            {
              label: 'Pass Rate',
              value: formatPct(flow.candidatesSaved / Math.max(1, flow.vehiclesDetected), 1),
            },
          ]
        : [],
      bullets: [
        `Applies vectorized sRGB → HSV and approximate CIE L*a*b* color scoring inside the inner vehicle bounding box to catch Cybercab metallic champagne-gold paint.`,
        `Daytime penalizes oversaturated yellow buses/taxis and checks aspect ratio; nighttime boosts horizontal front/rear lightbar and red tail-glow cues.`,
        `Saves crops scoring ≥ 0.18 (plus a 2% random negative sample for calibration). Only crops scoring ≥ 0.32 enter the Stage 3 screening queue.`,
      ],
    },
    3: {
      title: 'Vision-Language Screening',
      models: [
        { label: vlmShort, id: vlmFull },
        { label: 'DINOv2 (optional)', id: embFull },
      ],
      stats: flow
        ? [
            { label: 'VLM Screened', value: formatNumber(flow.vlmScreened) },
            { label: 'Queued ≥ 0.32', value: formatNumber(flow.queuedForVlm) },
            { label: 'Below Gate < 0.32', value: formatNumber(flow.belowVlmGate) },
          ]
        : [],
      bullets: [
        `Prioritizes the highest-scoring unverified crops (heuristic ≥ 0.32) each cycle for dual-image review using ${vlmShort} (${vlmFull}) at temperature 0.0, escalating positives to gemini-3.8-flash adversarial confirmation.`,
        `Sends both the tight vehicle crop and full intersection Set-of-Mark frame alongside ${exemplars} plate-blurred Austin CCTV few-shot exemplars (daytime/nighttime positives + hard negatives).`,
        `Enforces observe-then-decide JSON: lists visible cues and checks confusers (Model Y Juniper, Model 3, Cybertruck, Waymo I-PACE LiDAR dome, Prius/Ioniq 6) before emitting a verdict. Optional DINOv2 calibrated classifier (${embFull}) scores embeddings when enabled.`,
      ],
    },
    4: {
      title: 'Verdicts & Human Audit',
      models: [{ label: 'Human Labels', id: 'labels/*.json' }],
      stats: flow
        ? [
            { label: 'True Positives', value: formatNumber(flow.confirmedCybercab) },
            { label: 'Human Review', value: formatNumber(flow.needsHumanReview) },
            { label: 'Unidentifiable', value: formatNumber(flow.unidentifiable) },
            { label: 'Rejected', value: formatNumber(flow.rejectedNotCybercab) },
          ]
        : [],
      bullets: [
        `True Positives: confirmed Cybercabs backed by clear visual cues (gold finish, two-seat coupe profile, solid aero wheels, no side mirrors/LiDAR dome).`,
        `Human Review: uncertain borderline cases routed for manual inspection rather than auto-accepted or dropped.`,
        `Unidentifiable & Rejected: separated when motion blur/occlusion blocks verification, or when the vehicle matches another model. Manual ground-truth labels (H: CYBERCAB, H: NEGATIVE, H: WAYMO) audit precision and calibrate future thresholds.`,
      ],
    },
  };

  return (
    <div className="panel sankey-panel">
      <div className="sankey-header">
        <div className="sankey-title-group">
          <span className="sankey-title">Data Pipeline Flow</span>
          <span className="sankey-hint mono">
            {hoveredLink
              ? `${hoveredLink.label}: ${formatNumber(hoveredLink.count)} (${hoveredLink.pctOfParent})`
              : hoveredNode
                ? `${hoveredNode.label}: ${formatNumber(hoveredNode.count)} (${hoveredNode.pctText})`
                : 'Click any outcome or queue node to filter · click ? on a stage to learn more'}
          </span>
        </div>

        <div className="sankey-meta">
          {flow && flow.humanAudit.humanTruePositives + flow.humanAudit.humanHardNegatives > 0 && (
            <span className="human-audit-pill mono">
              Human labels: {flow.humanAudit.humanTruePositives} pos · {flow.humanAudit.humanHardNegatives} neg
              {flow.humanAudit.humanWaymo > 0 ? ` · ${flow.humanAudit.humanWaymo} waymo` : ''}
            </span>
          )}
          <span className="sankey-scale-note mono">balanced scale · exact counts</span>
          {activeFilter !== 'all' && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => onSelectFilter('all')}
            >
              Show all
            </button>
          )}
        </div>
      </div>

      <div className="sankey-scroll">
        {!geom ? (
          <div className="empty-state">Loading pipeline flow…</div>
        ) : (
          <svg
            className="sankey-svg"
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="Sankey diagram of Stage 1 vehicle detection, Stage 2 color filter, Stage 3 VLM screening, and Stage 4 verdicts and human review"
          >
            {/* Standardized Stage Column Headers */}
            {geom.stageHeaders.map((sh) => (
              <g key={sh.title}>
                <text
                  x={sh.x - 10}
                  y={17}
                  textAnchor="middle"
                  fill="#b8c9e0"
                  fontSize="10.5"
                  fontWeight="700"
                  letterSpacing="0.06em"
                  fontFamily="JetBrains Mono, ui-monospace, monospace"
                >
                  {sh.title}
                </text>
                <g
                  className="sankey-help-btn"
                  role="button"
                  tabIndex={0}
                  aria-label={`Learn how Stage ${sh.stage} works`}
                  onClick={() => setOpenStage(sh.stage)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setOpenStage(sh.stage);
                    }
                  }}
                >
                  <title>{`How ${sh.title} works`}</title>
                  <circle cx={sh.x + 25} cy={13.5} r={13} fill="transparent" />
                  <circle
                    className="sankey-help-ring"
                    cx={sh.x + 25}
                    cy={13.5}
                    r={7.5}
                    fill="#111824"
                    stroke="#38506e"
                    strokeWidth="1.1"
                  />
                  <text
                    className="sankey-help-glyph"
                    x={sh.x + 25}
                    y={17}
                    textAnchor="middle"
                    fill="#94b0d1"
                    fontSize="9.5"
                    fontWeight="700"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    ?
                  </text>
                </g>
                <text
                  x={sh.x}
                  y={32}
                  textAnchor="middle"
                  fill="#6c819d"
                  fontSize="9.5"
                  fontFamily="Inter, system-ui, sans-serif"
                >
                  {sh.sub}
                </text>
              </g>
            ))}

            {/* Ribbons */}
            <g>
              {geom.links.map((link) => {
                const isSelected = Boolean(link.filterKey && activeFilter === link.filterKey);
                const isHovered =
                  hovered === link.id ||
                  hovered === link.sourceId ||
                  hovered === link.targetId;
                const dimmed = hovered !== null && !isHovered;
                return (
                  <path
                    key={link.id}
                    d={makeRibbonPath(link)}
                    fill={link.color}
                    fillOpacity={isSelected ? 0.56 : isHovered ? 0.52 : dimmed ? 0.1 : 0.28}
                    className={link.filterKey ? 'sankey-link clickable' : 'sankey-link'}
                    onMouseEnter={() => setHovered(link.id)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      if (link.filterKey) onSelectFilter(link.filterKey);
                    }}
                  >
                    <title>{`${link.label}: ${formatNumber(link.count)} (${link.pctOfParent})`}</title>
                  </path>
                );
              })}
            </g>

            {/* Nodes */}
            <g>
              {geom.nodes.map((node) => {
                const isSelected = Boolean(node.filterKey && activeFilter === node.filterKey);
                const isHovered = hovered === node.id;
                const dimmed =
                  hovered !== null &&
                  !isHovered &&
                  !geom.links.some(
                    (l) =>
                      (l.id === hovered && (l.sourceId === node.id || l.targetId === node.id)) ||
                      (l.sourceId === hovered && l.targetId === node.id) ||
                      (l.targetId === hovered && l.sourceId === node.id)
                  );
                const midY = node.y + node.h / 2;

                return (
                  <g
                    key={node.id}
                    className={node.filterKey ? 'sankey-node clickable' : 'sankey-node'}
                    opacity={dimmed ? 0.45 : 1}
                    onMouseEnter={() => setHovered(node.id)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      if (node.filterKey) {
                        onSelectFilter(isSelected ? 'all' : node.filterKey);
                      }
                    }}
                  >
                    <rect
                      x={node.x}
                      y={node.y}
                      width={BAR_W}
                      height={node.h}
                      rx={3}
                      fill={node.color}
                      stroke={isSelected || isHovered ? '#ffffff' : 'rgba(7,10,15,0.6)'}
                      strokeWidth={isSelected ? 2 : 1}
                    />

                    {node.labelSide === 'left' && (
                      <g>
                        <text
                          x={node.x - 12}
                          y={midY - 8}
                          textAnchor="end"
                          fill="#e5edf8"
                          fontSize="12.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x - 12}
                          y={midY + 9}
                          textAnchor="end"
                          fill={node.color}
                          fontSize="14"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {formatNumber(node.count)}
                        </text>
                        <text
                          x={node.x - 12}
                          y={midY + 23}
                          textAnchor="end"
                          fill="#64748b"
                          fontSize="10"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {node.sublabel}
                        </text>
                      </g>
                    )}

                    {node.labelSide === 'top' && (
                      <g>
                        <text
                          x={node.x + BAR_W / 2}
                          y={node.y - 22}
                          textAnchor="middle"
                          fill="#e5edf8"
                          fontSize="11.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x + BAR_W / 2}
                          y={node.y - 8}
                          textAnchor="middle"
                          fill={node.color}
                          fontSize="10.5"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {formatNumber(node.count)} ({node.pctText})
                        </text>
                      </g>
                    )}

                    {node.labelSide === 'right' && (
                      <g>
                        <text
                          x={node.x + BAR_W + 10}
                          y={midY - 3}
                          textAnchor="start"
                          fill="#e5edf8"
                          fontSize="11.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x + BAR_W + 10}
                          y={midY + 12}
                          textAnchor="start"
                          fill="#91a4be"
                          fontSize="10"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          <tspan fill={node.color} fontWeight="700">
                            {formatNumber(node.count)}
                          </tspan>
                          {` · ${node.pctText}`}
                          {node.sublabel ? ` · ${node.sublabel}` : ''}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>

      {openStage !== null && (() => {
        const detail = stageDetails[openStage];
        return (
          <div
            className="modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setOpenStage(null);
            }}
            role="dialog"
            aria-modal="true"
            aria-label={`Stage ${openStage}: ${detail.title}`}
          >
            <div className="modal-card stage-modal-card">
              <div className="modal-header">
                <div className="inspector-title-wrap">
                  <span className="funnel-badge">STAGE {openStage}</span>
                  <span className="modal-title">{detail.title}</span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setOpenStage(null)}
                  aria-label="Close stage explanation"
                >
                  ✕
                </button>
              </div>

              <div className="modal-body">
                <div className="seg-group" role="tablist" aria-label="Pipeline stages">
                  {([1, 2, 3, 4] as StageNumber[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      role="tab"
                      aria-selected={openStage === st}
                      className={`btn btn-xs${openStage === st ? ' btn-toggle-on' : ''}`}
                      onClick={() => setOpenStage(st)}
                    >
                      Stage {st}
                    </button>
                  ))}
                </div>

                <div className="stage-modal-models">
                  {detail.models.map((m) => (
                    <span key={m.id} className="score-pill tone-cyan mono">
                      {m.label} <span className="text-muted">· {m.id}</span>
                    </span>
                  ))}
                </div>

                {detail.stats.length > 0 && (
                  <div className="stage-modal-stats">
                    {detail.stats.map((s) => (
                      <div key={s.label} className="stage-stat-pill">
                        <span className="stage-stat-val mono">{s.value}</span>
                        <span className="stage-stat-lbl">{s.label}</span>
                      </div>
                    ))}
                  </div>
                )}

                <ul className="stage-bullets">
                  {detail.bullets.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setOpenStage(null)}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
