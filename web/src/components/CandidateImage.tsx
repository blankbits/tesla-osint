import { useState } from 'react';
import type { CandidateRecord } from '../types/osint';
import { verdictMeta } from '../utils/format';

export type MediaSourceMode = 'crop' | 'raw' | 'context';

interface CandidateImageProps {
  candidate: CandidateRecord;
  mode: MediaSourceMode;
  showBox?: boolean;
  lazy?: boolean;
  onClick?: () => void;
  className?: string;
}

function strokeForVerdict(verdict: string | null): string {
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
      return '#94a3b8';
  }
}

export function CandidateImage({
  candidate,
  mode,
  showBox = true,
  lazy = false,
  onClick,
  className = '',
}: CandidateImageProps) {
  const src =
    mode === 'raw'
      ? candidate.rawUrl
      : mode === 'context'
        ? candidate.contextUrl
        : candidate.cropUrl;
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const stroke = strokeForVerdict(candidate.vlmVerdict);
  const vMeta = verdictMeta(candidate.vlmVerdict);
  const isFrame = mode === 'raw' || mode === 'context';
  const Wrapper = onClick ? 'button' : 'div';
  const isLoading = loadedSrc !== src;

  const badgeText = `${vMeta.shortLabel}${candidate.vlmConfidence != null ? ` ${(candidate.vlmConfidence * 100).toFixed(0)}%` : ''}`;
  const badgeW = Math.min(34, badgeText.length * 1.15 + 2.4);
  const badgeX = candidate.normBbox
    ? Math.max(0.4, Math.min(99.6 - badgeW, candidate.normBbox.x))
    : 0;
  const badgeY = candidate.normBbox
    ? candidate.normBbox.y < 4.5
      ? Math.min(96.2, candidate.normBbox.y + candidate.normBbox.h + 0.6)
      : candidate.normBbox.y - 3.6
    : 0;

  return (
    <Wrapper
      type={onClick ? 'button' : undefined}
      className={`media-frame${isFrame ? ' ratio-16-9' : ' ratio-crop'}${onClick ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick}
    >
      <img
        key={src}
        src={src}
        alt={`Camera ${candidate.cameraId} — ${candidate.locationName}`}
        className={`${isFrame ? 'media-img-cover' : 'media-img-contain'}${isLoading ? ' is-loading' : ''}`}
        loading={lazy ? 'lazy' : 'eager'}
        onLoad={() => setLoadedSrc(src)}
        onError={() => setLoadedSrc(src)}
        draggable={false}
      />

      {isLoading && <div className="media-loading mono">Loading image…</div>}

      {mode === 'raw' && showBox && candidate.normBbox && !isLoading && (
        <svg
          className="media-svg"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <rect
            x={candidate.normBbox.x}
            y={candidate.normBbox.y}
            width={candidate.normBbox.w}
            height={candidate.normBbox.h}
            fill={`${stroke}1a`}
            stroke={stroke}
            strokeWidth={0.45}
          />
          <rect
            x={badgeX}
            y={badgeY}
            width={badgeW}
            height={3.2}
            fill={stroke}
            rx={0.4}
          />
          <text
            x={badgeX + 0.7}
            y={badgeY + 2.35}
            fill="#05080d"
            fontSize="2.1"
            fontWeight="700"
            fontFamily="JetBrains Mono, ui-monospace, monospace"
          >
            {badgeText}
          </text>
        </svg>
      )}
    </Wrapper>
  );
}
