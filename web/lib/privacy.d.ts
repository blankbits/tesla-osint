export interface NormBoxPct {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PlateBoxTuple = [number, number, number, number];

export interface PlateRedactionInfo {
  checked: boolean;
  boxes: PlateBoxTuple[];
}

export function isPublicCybercabCandidate(cand: unknown): boolean;
export function extractPlateRedactionInfo(vlmPayload: unknown): PlateRedactionInfo;
export function blurCropJpeg(
  jpegBuffer: Buffer,
  opts?: { plateBoxes?: PlateBoxTuple[] | null; plateChecked?: boolean; quality?: number }
): Buffer;
export function blurContextJpeg(
  jpegBuffer: Buffer,
  targetNormBboxPct: NormBoxPct | null | undefined,
  otherNormBboxesPct?: NormBoxPct[],
  opts?: {
    plateBoxes?: PlateBoxTuple[] | null;
    plateChecked?: boolean;
    targetBboxPx?: [number, number, number, number] | null;
    frameWidth?: number;
    frameHeight?: number;
    quality?: number;
  }
): Buffer;
export function getOrBlurCached(
  cacheKey: string,
  producerFn: () => Promise<Buffer | null>
): Promise<Buffer | null>;
