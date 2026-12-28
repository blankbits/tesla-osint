export type TimeZoneKey = 'CT' | 'ET' | 'PT' | 'UTC';

export type VlmVerdict =
  | 'confirmed_cybercab'
  | 'possible_needs_review'
  | 'not_cybercab'
  | 'unidentifiable'
  | 'missing_asset';

export interface NormBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HeuristicPayload {
  gold_frac?: number;
  hsv_only_frac?: number;
  oversat_frac?: number;
  aspect_ratio?: number;
  lightbar_score?: number;
  red_glow_frac?: number;
  mean_luma?: number;
  is_daytime?: boolean;
  reason?: string;
}

export interface VlmPayload {
  observed_cues?: string[];
  confuser_check?: string;
  image_quality?: string;
  verdict?: string;
  confidence?: number;
  error?: string;
}

export interface CandidateRecord {
  candidateId: string;
  frameId: string;
  cameraId: string;
  locationName: string;
  signalEngArea: string | null;
  lat: number | null;
  lon: number | null;
  capturedAt: string;
  capturedAtEpoch: number;
  isDaytime: boolean;
  frameWidth: number;
  frameHeight: number;
  meanLuma: number;
  vehicleCount: number | null;
  bbox: [number, number, number, number] | null;
  normBbox: NormBBox | null;
  cropWidth: number;
  cropHeight: number;
  yoloConf: number;
  heuristicScore: number;
  heuristic: HeuristicPayload | null;
  embeddingScore: number | null;
  vlmVerdict: string | null;
  vlmConfidence: number | null;
  vlm: VlmPayload | null;
  humanLabel: string | null;
  hasContext: boolean;
  publicMediaAllowed?: boolean;
  cropUrl: string | null;
  contextUrl: string | null;
  rawUrl: string | null;
  frameGcsUri: string | null;
}

export interface FrameCandidateSummary {
  candidateId: string;
  normBbox: NormBBox | null;
  yoloConf: number;
  heuristicScore: number;
  vlmVerdict: string | null;
  vlmConfidence: number | null;
  humanLabel: string | null;
}

export interface FrameRecord {
  frameId: string;
  cameraId: string;
  locationName: string;
  signalEngArea: string | null;
  capturedAt: string;
  isDaytime: boolean;
  width: number;
  height: number;
  meanLuma: number;
  vehicleCount: number | null;
  candidateCount: number;
  hitCount: number;
  rawUrl: string;
  candidates: FrameCandidateSummary[];
}

export interface TimelineBucket {
  bucketStartIso: string;
  bucketSec: number;
  frames: number;
  candidates: number;
  confirmed: number;
  review: number;
}

export interface SummaryPayload {
  frames: {
    total: number;
    daytime: number;
    night: number;
    distinctCameras: number;
    processedFrames: number;
    totalVehicles: number;
    minCapturedAt: string | null;
    maxCapturedAt: string | null;
    knownPlaceholders: number;
    monitoredCameras: number;
    catalogCameras: number;
  };
  candidates: {
    total: number;
    vlmScreened: number;
    embeddingScored: number;
    avgYolo: number;
    avgHeuristic: number;
    verdictCounts: Record<string, number>;
    humanLabelCounts: Record<string, number>;
    humanLabeledTotal: number;
  };
  confirmedStats: {
    confirmedCount: number;
    reviewCount: number;
    distinctCamerasWithHits: number;
    distinctFramesWithHits: number;
    avgVlmConf: number;
    avgHeuristic: number;
    avgYolo: number;
    clearCount: number;
    blurryCount: number;
    humanCybercabCount: number;
  };
  scoreAverages: Record<
    string,
    {
      count: number;
      avgYolo: number | null;
      avgHeuristic: number | null;
      avgVlm: number | null;
    }
  >;
  timeline: TimelineBucket[];
  topCameras: {
    cameraId: string;
    locationName: string;
    signalEngArea: string | null;
    hits: number;
    avgVlm: number;
    lastSeenAt: string;
  }[];
  sync: {
    bucket: string;
    dbGeneration: string | null;
    lastSyncAt: string | null;
    seedCount: number;
    modelCount: number;
    models: string[];
    latestCycle: {
      timestampUtc: string | null;
      maxCameras: number | null;
      framesSaved: number | null;
      verifyModel: string | null;
      verifyAttempted: number | null;
      verifyHits: number | null;
    } | null;
  };
  models: {
    detector: string;
    detectorImgSz: number;
    detectorConf: number;
    heuristic: string;
    embeddingModel: string;
    vlmModel: string;
    exemplarsUsed: number;
  };
  pipelineFlow: PipelineFlowSummary;
}

export interface PipelineFlowSummary {
  framesPolled: number;
  vehiclesDetected: number;
  stage1FilteredOut: number;
  candidatesSaved: number;
  belowVlmGate: number;
  queuedForVlm: number;
  stage2Filtered?: number;
  stage2MinScore?: number;
  vlmScreened: number;
  confirmedCybercab: number;
  needsHumanReview: number;
  unidentifiable: number;
  rejectedNotCybercab: number;
  otherVerdicts: number;
  humanAudit: {
    humanTruePositives: number;
    humanHardNegatives: number;
    humanUnidentifiable: number;
    confirmedAndHumanPos: number;
    confirmedUnreviewed: number;
  };
}

export interface MapCameraCluster {
  cameraId: string;
  locationName: string;
  signalEngArea: string | null;
  lat: number;
  lon: number;
  hitCount: number;
  confirmedCount: number;
  reviewCount: number;
  avgVlm: number;
  avgHeuristic: number;
  avgYolo: number;
  lastSeenAt: string;
  latestCandidateId: string;
  latestCropUrl: string | null;
}

export interface PolledCamera {
  cameraId: string;
  locationName: string;
  lat: number;
  lon: number;
  frameCount: number;
  hitCount: number;
}

export interface MapPoint extends CandidateRecord {
  lat: number;
  lon: number;
  observedCues: string[];
  confuserCheck: string | null;
  imageQuality: string | null;
}

export interface MapPayload {
  points: MapPoint[];
  cameras: MapCameraCluster[];
  polledCameras: PolledCamera[];
  bounds: {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
    centerLat: number;
    centerLon: number;
  };
}

export interface PagedResponse<T> {
  total: number;
  limit: number;
  offset: number;
  items: T[];
}

export interface AssetsPayload {
  bucket: string;
  seedCount?: number;
  seedPositives: {
    fileName: string;
    objectPath: string;
    sizeBytes: number;
    updated: string;
    url?: string;
  }[];
  models: {
    fileName: string;
    objectPath: string;
    sizeBytes: number;
    updated: string;
  }[];
  recentManifests: {
    name: string;
    fileName: string;
    size: number;
    updated: string;
  }[];
  latestManifest: Record<string, unknown> | null;
  humanLabelCount: number;
}

export type TimelineGranularity = 'hour' | 'day' | 'week';

export type BucketDataStatus = 'complete' | 'partial' | 'missing' | 'in_progress';

export interface CoverageGap {
  startSec: number;
  endSec: number;
  startIso: string;
  endIso: string;
  durationMin: number;
  label: string;
  category: string | null;
  reason: string | null;
}

export interface TimelineBarBucket {
  startSec: number;
  endSec: number;
  startIso: string;
  endIso: string;
  label: string;
  axisLabel: string;
  shortRangeLabel: string;
  truePositives: number;
  reviewCount: number;
  frames: number;
  expectedSlots?: number;
  observedSlots?: number;
  coveragePct?: number;
  missingMinutes?: number;
  dataStatus?: BucketDataStatus;
  ratePerObservedHour?: number | null;
  gapReason?: string | null;
}

export interface TimelinePayload {
  granularity: TimelineGranularity;
  minSec: number | null;
  maxSec: number | null;
  nowSec?: number;
  totalTruePositives: number;
  maxBucketCount: number;
  totalMissingMinutes?: number;
  gaps?: CoverageGap[];
  buckets: TimelineBarBucket[];
}

export type TimeRangeSelection = { startIdx: number; endIdx: number } | null;
