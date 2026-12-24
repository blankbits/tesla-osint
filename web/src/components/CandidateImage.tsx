import { useState } from 'react';
import type { CandidateRecord } from '../types/osint';

export type MediaSourceMode = 'crop' | 'context';

interface CandidateImageProps {
  candidate: CandidateRecord;
  mode: MediaSourceMode;
  lazy?: boolean;
  onClick?: () => void;
  className?: string;
}

export function isCandidatePubliclyCleared(candidate: CandidateRecord): boolean {
  if (typeof candidate.publicMediaAllowed === 'boolean') {
    return candidate.publicMediaAllowed;
  }
  return (
    candidate.vlmVerdict === 'confirmed_cybercab' ||
    candidate.humanLabel === 'tesla_cybercab'
  );
}

export function CandidateImage({
  candidate,
  mode,
  lazy = false,
  onClick,
  className = '',
}: CandidateImageProps) {
  const allowed = isCandidatePubliclyCleared(candidate);
  const src =
    allowed
      ? mode === 'context'
        ? candidate.contextUrl
        : candidate.cropUrl
      : null;
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const isFrame = mode === 'context';
  const Wrapper = onClick && src ? 'button' : 'div';
  const isLoading = Boolean(src) && loadedSrc !== src;

  if (!allowed || !src) {
    return (
      <div
        className={`media-frame${isFrame ? ' ratio-16-9' : ' ratio-crop'} candidate-privacy-placeholder${className ? ` ${className}` : ''}`}
        role="img"
        aria-label="Bystander media hidden for privacy compliance"
      >
        <div className="privacy-placeholder-inner">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <rect x="9" y="10" width="6" height="5" rx="1" />
            <path d="M10 10V8.5a2 2 0 1 1 4 0V10" />
          </svg>
          <span className="privacy-placeholder-title">Bystander media hidden for privacy</span>
          <span className="privacy-placeholder-sub">
            Public view serves plate-blurred confirmed Cybercab sightings only.
          </span>
        </div>
      </div>
    );
  }

  return (
    <Wrapper
      type={onClick && src ? 'button' : undefined}
      className={`media-frame${isFrame ? ' ratio-16-9' : ' ratio-crop'}${onClick && src ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick && src ? onClick : undefined}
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

      {isLoading && <div className="media-loading mono">Loading blurred image…</div>}
    </Wrapper>
  );
}
