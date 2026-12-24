export interface NormBoxPct {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function isPublicCybercabCandidate(cand: unknown): boolean;
export function blurCropJpeg(jpegBuffer: Buffer, opts?: { quality?: number }): Buffer;
export function blurContextJpeg(
  jpegBuffer: Buffer,
  targetNormBboxPct: NormBoxPct | null | undefined,
  otherNormBboxesPct?: NormBoxPct[],
  opts?: { quality?: number }
): Buffer;
export function getOrBlurCached(
  cacheKey: string,
  producerFn: () => Promise<Buffer | null>
): Promise<Buffer | null>;
