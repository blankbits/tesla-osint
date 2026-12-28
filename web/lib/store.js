import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import {
  GCS_BUCKET,
  downloadObjectBuffer,
  fetchObjectStream,
  getObjectMeta,
  listObjects,
  parseGsUri,
} from './gcs.js';
import { isPublicCybercabCandidate } from './privacy.js';
import {
  SLOT_SEC,
  annotateBucketsAndGaps,
  buildAustinBuckets,
  findBucketIndex,
  normalizeGranularity,
} from './timeBuckets.js';

const CACHE_DIR = process.env.TESLA_OSINT_WEB_CACHE || '/tmp/tesla-osint-web';
const DB_LOCAL_PATH = path.join(CACHE_DIR, 'state.db');
const SYNC_INTERVAL_MS = 60_000;
const DEFAULT_STAGE2_MIN_EMBEDDING = 0.35;
const DATA_FLOOR_TS = Number(process.env.TESLA_OSINT_DATA_FLOOR_TS || 1798178400);
const LEGACY_LABEL_REMAP = {
  tesla_other: 'hard_negative',
  waymo: 'hard_negative',
};

function normalizeHumanLabel(label) {
  const cleaned = String(label || '').trim();
  return LEGACY_LABEL_REMAP[cleaned] || cleaned;
}

function getStage2MinScore() {
  const v = Number(latestManifest?.stage2_min_score);
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : DEFAULT_STAGE2_MIN_EMBEDDING;
}

/** @type {DatabaseSync | null} */
let db = null;
/** @type {string | null} */
let dbGeneration = null;
/** @type {string | null} */
let catalogGeneration = null;
/** @type {Map<string, any>} */
let catalogMap = new Map();
/** @type {string | null} */
let gapAnnotationsGeneration = null;
/** @type {Array<{ id: string; startSec: number; endSec: number; category: string | null; reason: string | null }>} */
let gapAnnotations = [];
/** @type {Map<string, string>} */
let gcsHumanLabels = new Map();
/** @type {Array<{ name: string; fileName: string; size: number; updated: string }>} */
let seedImages = [];
/** @type {Array<{ name: string; fileName: string; size: number; updated: string }>} */
let modelArtifacts = [];
/** @type {Array<{ name: string; fileName: string; size: number; updated: string }>} */
let recentManifestMeta = [];
/** @type {any | null} */
let latestManifest = null;
/** @type {number} */
let lastCheckMs = 0;
/** @type {number} */
let lastSyncMs = 0;
/** @type {Promise<void> | null} */
let syncInFlight = null;

function safeJsonParse(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function normalizeBbox(bbox, frameWidth, frameHeight) {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !frameWidth || !frameHeight) {
    return null;
  }
  const [rawX1, rawY1, rawX2, rawY2] = bbox.map(Number);
  if ([rawX1, rawY1, rawX2, rawY2].some((v) => !Number.isFinite(v))) return null;
  const x1 = Math.max(0, Math.min(frameWidth, Math.min(rawX1, rawX2)));
  const y1 = Math.max(0, Math.min(frameHeight, Math.min(rawY1, rawY2)));
  const x2 = Math.max(0, Math.min(frameWidth, Math.max(rawX1, rawX2)));
  const y2 = Math.max(0, Math.min(frameHeight, Math.max(rawY1, rawY2)));
  const x = (x1 / frameWidth) * 100;
  const y = (y1 / frameHeight) * 100;
  const w = ((x2 - x1) / frameWidth) * 100;
  const h = ((y2 - y1) / frameHeight) * 100;
  if (w <= 0 || h <= 0) return null;
  return {
    x: Number(x.toFixed(3)),
    y: Number(y.toFixed(3)),
    w: Number(w.toFixed(3)),
    h: Number(h.toFixed(3)),
  };
}

function openReadOnlyDb(filePath) {
  if (db) {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    db = null;
  }
  db = new DatabaseSync(filePath, { readOnly: true });
  try {
    // Keep SQLite page cache bounded (~16 MiB) for memory-constrained containers.
    db.exec('PRAGMA cache_size = -16384;');
  } catch {
    // ignore if unsupported on read-only handles
  }
}

function cleanupStaleDbTempFiles() {
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (name.startsWith('state.db.tmp.')) {
        try {
          fs.unlinkSync(path.join(CACHE_DIR, name));
        } catch {
          // ignore cleanup errors
        }
      }
    }
  } catch {
    // CACHE_DIR may not exist yet
  }
}

async function syncStateDb() {
  const meta = await getObjectMeta('state/state.db');
  if (!meta) {
    throw new Error(`state/state.db not found in gs://${GCS_BUCKET}`);
  }
  const remoteGen = String(meta.generation || '');
  if (db && dbGeneration === remoteGen) {
    return false;
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  cleanupStaleDbTempFiles();

  const dl = await fetchObjectStream('state/state.db');
  if (!dl || !dl.stream) {
    throw new Error('Failed to stream state/state.db');
  }
  const tmpPath = path.join(CACHE_DIR, `state.db.tmp.${process.pid}.${Date.now()}`);
  try {
    await pipeline(dl.stream, fs.createWriteStream(tmpPath));
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  // Close existing DB handle before replacing file cleanly
  if (db) {
    try {
      db.close();
    } catch {
      // ignore
    }
    db = null;
  }
  fs.renameSync(tmpPath, DB_LOCAL_PATH);
  openReadOnlyDb(DB_LOCAL_PATH);
  dbGeneration = remoteGen;
  return true;
}

async function syncCatalog() {
  const meta = await getObjectMeta('state/catalog.json');
  if (!meta) return;
  const remoteGen = String(meta.generation || '');
  if (catalogMap.size > 0 && catalogGeneration === remoteGen) return;
  const buf = await downloadObjectBuffer('state/catalog.json');
  if (!buf) return;
  const parsed = safeJsonParse(buf.toString('utf8'));
  const next = new Map();
  const list = Array.isArray(parsed) ? parsed : parsed?.cameras || [];
  for (const cam of list) {
    if (cam && cam.camera_id != null) {
      next.set(String(cam.camera_id), {
        cameraId: String(cam.camera_id),
        locationName: cam.location_name || `Camera ${cam.camera_id}`,
        signalEngArea: cam.signal_eng_area || null,
        councilDistrict: cam.council_district || null,
        cameraMfg: cam.camera_mfg || null,
        cameraStatus: cam.camera_status || null,
        lat: typeof cam.lat === 'number' ? cam.lat : null,
        lon: typeof cam.lon === 'number' ? cam.lon : null,
      });
    }
  }
  catalogMap = next;
  catalogGeneration = remoteGen;
}

async function syncGapAnnotations() {
  try {
    const meta = await getObjectMeta('state/gap_annotations.json');
    if (!meta) {
      gapAnnotations = [];
      gapAnnotationsGeneration = null;
      return;
    }
    const remoteGen = String(meta.generation || '');
    if (gapAnnotationsGeneration === remoteGen) return;
    const buf = await downloadObjectBuffer('state/gap_annotations.json');
    if (!buf) return;
    const parsed = safeJsonParse(buf.toString('utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed?.annotations || [];
    const next = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const startMs = Date.parse(String(item.startIso || ''));
      const endMs = Date.parse(String(item.endIso || ''));
      const startSec = Number.isFinite(startMs)
        ? Math.floor(startMs / 1000)
        : Number(item.startSec);
      const endSec = Number.isFinite(endMs)
        ? Math.floor(endMs / 1000)
        : Number(item.endSec);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
        continue;
      }
      next.push({
        id: String(item.id || `${startSec}_${endSec}`),
        startSec,
        endSec,
        category: item.category ? String(item.category) : null,
        reason: item.reason ? String(item.reason) : null,
      });
    }
    gapAnnotations = next;
    gapAnnotationsGeneration = remoteGen;
  } catch (err) {
    console.error('gap_annotations sync warning:', err?.message || err);
  }
}

async function syncAuxiliaryAssets() {
  const [labelObjs, seedObjs, modelObjs, manifestObjs] = await Promise.all([
    listObjects('labels/', { maxTotal: 200 }),
    listObjects('seed_positives/night/', { maxTotal: 200 }),
    listObjects('models/', { maxTotal: 100 }),
    listObjects('manifests/', { maxTotal: 1000 }),
  ]);

  // Merge all labels/*.json into map (later filenames override earlier ones)
  const sortedLabels = labelObjs
    .filter((o) => o.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));
  const merged = new Map();
  for (const obj of sortedLabels) {
    try {
      const buf = await downloadObjectBuffer(obj.name);
      if (!buf) continue;
      const doc = safeJsonParse(buf.toString('utf8'));
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
        for (const [k, v] of Object.entries(doc)) {
          if (typeof v === 'string' && v.trim()) {
            merged.set(k.trim(), normalizeHumanLabel(v));
          }
        }
      }
    } catch {
      // skip unreadable label file
    }
  }
  gcsHumanLabels = merged;

  seedImages = seedObjs
    .filter((o) => /\.(png|jpe?g|webp)$/i.test(o.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((o) => ({
      name: o.name,
      fileName: path.basename(o.name),
      size: Number(o.size || 0),
      updated: o.updated || '',
    }));

  modelArtifacts = modelObjs
    .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
    .map((o) => ({
      name: o.name,
      fileName: path.basename(o.name),
      size: Number(o.size || 0),
      updated: o.updated || '',
    }));

  const sortedManifests = manifestObjs
    .filter((o) => {
      if (!o.name.endsWith('.json')) return false;
      const m = path.basename(o.name).match(/^cycle_(\d+)\.json$/);
      if (m && Number(m[1]) < DATA_FLOOR_TS) return false;
      return true;
    })
    .sort((a, b) => b.name.localeCompare(a.name));
  recentManifestMeta = sortedManifests.slice(0, 12).map((o) => ({
    name: o.name,
    fileName: path.basename(o.name),
    size: Number(o.size || 0),
    updated: o.updated || '',
  }));

  if (sortedManifests.length > 0) {
    try {
      const buf = await downloadObjectBuffer(sortedManifests[0].name);
      if (buf) {
        latestManifest = safeJsonParse(buf.toString('utf8'));
      }
    } catch {
      // keep previous latestManifest
    }
  }
}

export async function ensureFresh(force = false) {
  const now = Date.now();
  if (!force && db && now - lastCheckMs < SYNC_INTERVAL_MS) {
    return;
  }
  if (syncInFlight) {
    return syncInFlight;
  }
  syncInFlight = (async () => {
    try {
      lastCheckMs = Date.now();
      const dbChanged = await syncStateDb();
      await Promise.all([
        syncCatalog(),
        syncGapAnnotations(),
        dbChanged || force || gcsHumanLabels.size === 0 ? syncAuxiliaryAssets() : Promise.resolve(),
      ]);
      lastSyncMs = Date.now();
    } catch (err) {
      // Keep serving cached DB if already loaded
      if (!db) throw err;
      console.error('GCS refresh warning:', err?.message || err);
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

function getDb() {
  if (!db) {
    throw new Error('Database not initialized');
  }
  return db;
}

function resolveCamera(cameraId) {
  const cid = String(cameraId);
  return (
    catalogMap.get(cid) || {
      cameraId: cid,
      locationName: `Camera ${cid}`,
      signalEngArea: null,
      councilDistrict: null,
      cameraMfg: null,
      cameraStatus: null,
      lat: null,
      lon: null,
    }
  );
}

function resolveHumanLabel(candidateId, dbLabel) {
  if (dbLabel && String(dbLabel).trim()) return normalizeHumanLabel(dbLabel);
  const gcsLbl = gcsHumanLabels.get(String(candidateId));
  return gcsLbl ? normalizeHumanLabel(gcsLbl) : null;
}

function formatCandidateRow(row) {
  const bbox = safeJsonParse(row.bbox_json);
  const heuristic = safeJsonParse(row.heuristic_json);
  const vlm = safeJsonParse(row.vlm_json);
  const cam = resolveCamera(row.camera_id);
  const humanLabel = resolveHumanLabel(row.candidate_id, row.human_label);
  const publicMediaAllowed = isPublicCybercabCandidate({
    vlmVerdict: row.vlm_verdict,
    humanLabel,
  });
  const encodedId = encodeURIComponent(String(row.candidate_id));

  return {
    candidateId: String(row.candidate_id),
    frameId: String(row.frame_id),
    cameraId: String(row.camera_id),
    locationName: cam.locationName,
    signalEngArea: cam.signalEngArea,
    lat: cam.lat,
    lon: cam.lon,
    capturedAt: new Date(Number(row.captured_at) * 1000).toISOString(),
    capturedAtEpoch: Number(row.captured_at),
    isDaytime: Boolean(row.is_daytime),
    frameWidth: Number(row.width),
    frameHeight: Number(row.height),
    meanLuma: Number(row.mean_luma ?? 0),
    vehicleCount: row.vehicle_count != null ? Number(row.vehicle_count) : null,
    bbox: Array.isArray(bbox) ? bbox : null,
    normBbox: normalizeBbox(bbox, Number(row.width), Number(row.height)),
    cropWidth: Number(row.crop_width),
    cropHeight: Number(row.crop_height),
    yoloConf: Number(row.yolo_conf),
    heuristicScore: Number(row.heuristic_score),
    heuristic: heuristic || null,
    embeddingScore: row.embedding_score != null ? Number(row.embedding_score) : null,
    vlmVerdict: row.vlm_verdict || null,
    vlmConfidence: row.vlm_confidence != null ? Number(row.vlm_confidence) : null,
    vlm: vlm || null,
    humanLabel,
    hasContext: Boolean(row.context_path),
    publicMediaAllowed,
    cropUrl: publicMediaAllowed ? `/api/media/crop/${encodedId}` : null,
    contextUrl: publicMediaAllowed ? `/api/media/context/${encodedId}` : null,
    rawUrl: null,
    frameGcsUri: row.frame_gcs_uri || null,
  };
}

function findMatchingCameraIds(q) {
  const needle = q.toLowerCase();
  const matched = [];
  for (const [id, cam] of catalogMap.entries()) {
    if (
      id.toLowerCase().includes(needle) ||
      (cam.locationName && cam.locationName.toLowerCase().includes(needle)) ||
      (cam.signalEngArea && cam.signalEngArea.toLowerCase().includes(needle))
    ) {
      matched.push(id);
    }
  }
  return matched;
}

function buildHumanLabelMapCounts(conn) {
  /** @type {Record<string, number>} */
  const counts = {};
  const rows = conn
    .prepare('SELECT candidate_id, human_label FROM candidates WHERE human_label IS NOT NULL')
    .all();
  const seen = new Set();
  for (const r of rows) {
    const lbl = normalizeHumanLabel(r.human_label);
    if (!lbl) continue;
    seen.add(String(r.candidate_id));
    counts[lbl] = (counts[lbl] || 0) + 1;
  }
  const missingIds = [];
  for (const cid of gcsHumanLabels.keys()) {
    if (!seen.has(cid)) missingIds.push(cid);
  }
  const chunkSize = 400;
  for (let i = 0; i < missingIds.length; i += chunkSize) {
    const chunk = missingIds.slice(i, i + chunkSize);
    const existingRows = conn
      .prepare(
        `SELECT candidate_id FROM candidates WHERE candidate_id IN (${chunk.map(() => '?').join(',')})`
      )
      .all(...chunk);
    for (const r of existingRows) {
      const cid = String(r.candidate_id);
      const lbl = normalizeHumanLabel(gcsHumanLabels.get(cid));
      if (!lbl) continue;
      counts[lbl] = (counts[lbl] || 0) + 1;
    }
  }
  return counts;
}

function buildTimeline(conn, minTs, maxTs) {
  if (!minTs || !maxTs || maxTs <= minTs) return [];
  const spanSec = maxTs - minTs;
  // Auto-select clean bucket granularity based on real data span
  let bucketSec = 900; // 15m
  if (spanSec > 72 * 3600) bucketSec = 86400; // 1d
  else if (spanSec > 6 * 3600) bucketSec = 3600; // 1h

  const startBucket = Math.floor(minTs / bucketSec) * bucketSec;
  const endBucket = Math.floor(maxTs / bucketSec) * bucketSec;

  const map = new Map();
  for (let t = startBucket; t <= endBucket; t += bucketSec) {
    map.set(t, {
      bucketStartIso: new Date(t * 1000).toISOString(),
      bucketSec,
      frames: 0,
      candidates: 0,
      confirmed: 0,
      review: 0,
    });
  }

  const frameRows = conn
    .prepare(
      'SELECT CAST(captured_at / ? AS INTEGER) * ? AS b, COUNT(*) AS n FROM frames GROUP BY b ORDER BY b ASC'
    )
    .all(bucketSec, bucketSec);
  for (const r of frameRows) {
    const entry = map.get(Number(r.b));
    if (entry) entry.frames = Number(r.n);
  }

  const candRows = conn
    .prepare(`
      SELECT
        CAST(f.captured_at / ? AS INTEGER) * ? AS b,
        COUNT(*) AS total,
        SUM(CASE WHEN c.vlm_verdict = 'confirmed_cybercab' THEN 1 ELSE 0 END) AS confirmed,
        SUM(CASE WHEN c.vlm_verdict = 'possible_needs_review' THEN 1 ELSE 0 END) AS review
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      GROUP BY b
      ORDER BY b ASC
    `)
    .all(bucketSec, bucketSec);
  for (const r of candRows) {
    const entry = map.get(Number(r.b));
    if (entry) {
      entry.candidates = Number(r.total);
      entry.confirmed = Number(r.confirmed || 0);
      entry.review = Number(r.review || 0);
    }
  }

  return [...map.values()];
}

function normalizeEpochBound(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Compute pipeline flow counts for the Sankey diagram, optionally scoped to [startTs, endTs).
 * @param {{ startTs?: number | null; endTs?: number | null }} [opts]
 */
export function getPipelineFlow(opts = {}) {
  const conn = getDb();
  const startTs = normalizeEpochBound(opts.startTs);
  const endTs = normalizeEpochBound(opts.endTs);
  const isScoped = startTs != null || endTs != null;

  const frameClauses = [];
  const frameParams = [];
  if (startTs != null) {
    frameClauses.push('captured_at >= ?');
    frameParams.push(startTs);
  }
  if (endTs != null) {
    frameClauses.push('captured_at < ?');
    frameParams.push(endTs);
  }
  const frameWhere = frameClauses.length > 0 ? `WHERE ${frameClauses.join(' AND ')}` : '';

  const joinClauses = [];
  const joinParams = [];
  if (startTs != null) {
    joinClauses.push('f.captured_at >= ?');
    joinParams.push(startTs);
  }
  if (endTs != null) {
    joinClauses.push('f.captured_at < ?');
    joinParams.push(endTs);
  }
  const joinWhere = joinClauses.length > 0 ? `WHERE ${joinClauses.join(' AND ')}` : '';
  const joinAnd = joinClauses.length > 0 ? `AND ${joinClauses.join(' AND ')}` : '';

  const frameRow = conn
    .prepare(`SELECT COUNT(*) AS total, SUM(COALESCE(vehicle_count, 0)) AS total_vehicles FROM frames ${frameWhere}`)
    .get(...frameParams);

  const stage2MinScore = getStage2MinScore();
  const minCropDim = 56;
  const candRow = conn
    .prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN c.vlm_verdict IS NOT NULL THEN 1 ELSE 0 END) AS vlm_screened,
        SUM(CASE WHEN c.vlm_verdict = 'confirmed_cybercab' THEN 1 ELSE 0 END) AS confirmed_cybercab,
        SUM(CASE WHEN c.vlm_verdict = 'possible_needs_review' THEN 1 ELSE 0 END) AS needs_review,
        SUM(CASE WHEN c.vlm_verdict = 'unidentifiable' THEN 1 ELSE 0 END) AS unidentifiable,
        SUM(CASE WHEN c.vlm_verdict = 'not_cybercab' THEN 1 ELSE 0 END) AS not_cybercab,
        SUM(CASE WHEN c.vlm_verdict IS NULL AND (c.heuristic_score < 0.32 OR MIN(c.crop_width, c.crop_height) < ? OR (c.embedding_score IS NOT NULL AND c.embedding_score < ?)) THEN 1 ELSE 0 END) AS below_gate,
        SUM(CASE WHEN c.vlm_verdict IS NULL AND c.heuristic_score >= 0.32 AND MIN(c.crop_width, c.crop_height) >= ? AND (c.embedding_score IS NULL OR c.embedding_score >= ?) THEN 1 ELSE 0 END) AS queued_vlm,
        SUM(CASE WHEN c.vlm_verdict IS NULL AND c.heuristic_score >= 0.32 AND MIN(c.crop_width, c.crop_height) >= ? AND c.embedding_score IS NOT NULL AND c.embedding_score < ? THEN 1 ELSE 0 END) AS stage2_filtered
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      ${joinWhere}
    `)
    .get(
      minCropDim,
      stage2MinScore,
      minCropDim,
      stage2MinScore,
      minCropDim,
      stage2MinScore,
      ...joinParams
    );

  const labeledIds = new Set(gcsHumanLabels.keys());
  const dbLabeledRows = conn
    .prepare(`
      SELECT c.candidate_id, c.vlm_verdict, c.human_label
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      WHERE c.human_label IS NOT NULL ${joinAnd}
    `)
    .all(...joinParams);
  /** @type {Map<string, { verdict: string | null; label: string }>} */
  const humanMerged = new Map();
  for (const r of dbLabeledRows) {
    humanMerged.set(String(r.candidate_id), {
      verdict: r.vlm_verdict ? String(r.vlm_verdict) : null,
      label: normalizeHumanLabel(r.human_label),
    });
  }
  const missingIds = [...labeledIds].filter((id) => !humanMerged.has(id));
  if (missingIds.length > 0) {
    const chunkSize = 400;
    for (let i = 0; i < missingIds.length; i += chunkSize) {
      const chunk = missingIds.slice(i, i + chunkSize);
      const rows = conn
        .prepare(`
          SELECT c.candidate_id, c.vlm_verdict
          FROM candidates c
          JOIN frames f ON f.frame_id = c.frame_id
          WHERE c.candidate_id IN (${chunk.map(() => '?').join(',')}) ${joinAnd}
        `)
        .all(...chunk, ...joinParams);
      for (const r of rows) {
        const cid = String(r.candidate_id);
        const lbl = gcsHumanLabels.get(cid);
        if (lbl) {
          humanMerged.set(cid, {
            verdict: r.vlm_verdict ? String(r.vlm_verdict) : null,
            label: normalizeHumanLabel(lbl),
          });
        }
      }
    }
  }

  let confirmedAndHumanPos = 0;
  let scopedTruePos = 0;
  let scopedHardNeg = 0;
  let scopedUnident = 0;
  for (const entry of humanMerged.values()) {
    if (entry.label === 'tesla_cybercab') scopedTruePos += 1;
    else if (entry.label === 'hard_negative') scopedHardNeg += 1;
    else if (entry.label === 'unidentifiable') scopedUnident += 1;
    if (entry.verdict === 'confirmed_cybercab' && entry.label === 'tesla_cybercab') {
      confirmedAndHumanPos += 1;
    }
  }

  const humanLabelCounts = isScoped ? null : buildHumanLabelMapCounts(conn);
  const framesTotal = Number(frameRow.total || 0);
  const vehiclesDetected = Number(frameRow.total_vehicles || 0);
  const candidatesSaved = Number(candRow.total || 0);
  const vlmScreened = Number(candRow.vlm_screened || 0);
  const confirmedCybercab = Number(candRow.confirmed_cybercab || 0);
  const needsHumanReview = Number(candRow.needs_review || 0);
  const unidentifiableCount = Number(candRow.unidentifiable || 0);
  const rejectedNotCybercab = Number(candRow.not_cybercab || 0);
  const otherVerdicts = Math.max(
    0,
    vlmScreened - (confirmedCybercab + needsHumanReview + unidentifiableCount + rejectedNotCybercab)
  );

  return {
    framesPolled: framesTotal,
    vehiclesDetected,
    stage1FilteredOut: Math.max(0, vehiclesDetected - candidatesSaved),
    candidatesSaved,
    belowVlmGate: Number(candRow.below_gate || 0),
    queuedForVlm: Number(candRow.queued_vlm || 0),
    stage2Filtered: Number(candRow.stage2_filtered || 0),
    stage2MinScore,
    vlmScreened,
    confirmedCybercab,
    needsHumanReview,
    unidentifiable: unidentifiableCount,
    rejectedNotCybercab,
    otherVerdicts,
    humanAudit: {
      humanTruePositives: humanLabelCounts ? Number(humanLabelCounts.tesla_cybercab || 0) : scopedTruePos,
      humanHardNegatives: humanLabelCounts ? Number(humanLabelCounts.hard_negative || 0) : scopedHardNeg,
      humanUnidentifiable: humanLabelCounts ? Number(humanLabelCounts.unidentifiable || 0) : scopedUnident,
      confirmedAndHumanPos,
      confirmedUnreviewed: Math.max(0, confirmedCybercab - confirmedAndHumanPos),
    },
  };
}

/**
 * Return continuous Austin CT buckets of true positive counts for 1h, 1d, or 1w aggregates.
 * @param {string} [granularityInput]
 */
export function getTimeline(granularityInput = 'hour') {
  const conn = getDb();
  const granularity = normalizeGranularity(granularityInput);
  const nowSec = Math.floor(Date.now() / 1000);
  const bounds = conn
    .prepare('SELECT MIN(captured_at) AS min_ts, MAX(captured_at) AS max_ts FROM frames')
    .get();
  const minSec = bounds?.min_ts != null ? Number(bounds.min_ts) : null;
  const maxSec = bounds?.max_ts != null ? Number(bounds.max_ts) : null;
  const effectiveMaxSec =
    minSec != null && maxSec != null && nowSec - maxSec > 900 ? nowSec : maxSec;
  const buckets = buildAustinBuckets(minSec, effectiveMaxSec, granularity);

  let totalTruePositives = 0;
  let maxBucketCount = 0;
  let gaps = [];
  let totalMissingMinutes = 0;

  if (buckets.length > 0) {
    const hitRows = conn
      .prepare(`
        SELECT f.captured_at, c.vlm_verdict
        FROM candidates c
        JOIN frames f ON f.frame_id = c.frame_id
        WHERE c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
      `)
      .all();

    for (const r of hitRows) {
      const ts = Number(r.captured_at);
      if (!Number.isFinite(ts)) continue;
      const idx = findBucketIndex(buckets, ts);
      if (idx < 0) continue;
      if (r.vlm_verdict === 'confirmed_cybercab') {
        buckets[idx].truePositives += 1;
        totalTruePositives += 1;
      } else if (r.vlm_verdict === 'possible_needs_review') {
        buckets[idx].reviewCount += 1;
      }
    }

    const slotCounts = new Map();
    const frameRows = conn
      .prepare(
        `SELECT CAST(captured_at / ${SLOT_SEC} AS INTEGER) * ${SLOT_SEC} AS s, COUNT(*) AS n FROM frames GROUP BY s`
      )
      .all();
    for (const r of frameRows) {
      const slotSec = Number(r.s);
      const count = Number(r.n || 0);
      slotCounts.set(slotSec, count);
      const idx = findBucketIndex(buckets, slotSec);
      if (idx >= 0) buckets[idx].frames += count;
    }

    const annotated = annotateBucketsAndGaps(
      buckets,
      slotCounts,
      minSec,
      nowSec,
      granularity,
      gapAnnotations
    );
    gaps = annotated.gaps;
    totalMissingMinutes = annotated.totalMissingMinutes;

    for (const b of buckets) {
      if (b.truePositives > maxBucketCount) maxBucketCount = b.truePositives;
    }
  }

  return {
    granularity,
    minSec,
    maxSec,
    nowSec,
    totalTruePositives,
    maxBucketCount,
    totalMissingMinutes,
    gaps,
    buckets,
  };
}

export function getHealth() {
  const conn = getDb();
  const frames = Number(conn.prepare('SELECT COUNT(*) AS n FROM frames').get().n || 0);
  const candidates = Number(conn.prepare('SELECT COUNT(*) AS n FROM candidates').get().n || 0);
  const confirmedSightings = Number(
    conn
      .prepare(
        "SELECT COUNT(*) AS n FROM candidates WHERE vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')"
      )
      .get().n || 0
  );
  return {
    ok: true,
    bucket: GCS_BUCKET,
    dbGeneration,
    lastSyncAt: lastSyncMs ? new Date(lastSyncMs).toISOString() : null,
    frames,
    candidates,
    confirmedSightings,
  };
}

export function getSummary() {
  const conn = getDb();
  const frameRow = conn
    .prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN is_daytime = 1 THEN 1 ELSE 0 END) AS daytime,
        SUM(CASE WHEN is_daytime = 0 THEN 1 ELSE 0 END) AS night,
        COUNT(DISTINCT camera_id) AS distinct_cameras,
        SUM(CASE WHEN vehicle_count IS NOT NULL THEN 1 ELSE 0 END) AS processed_frames,
        SUM(COALESCE(vehicle_count, 0)) AS total_vehicles,
        MIN(captured_at) AS min_ts,
        MAX(captured_at) AS max_ts
      FROM frames
    `)
    .get();

  const monitoredCameras = Number(
    conn.prepare('SELECT COUNT(*) AS n FROM camera_state').get().n || 0
  );
  const knownPlaceholders = Number(
    conn.prepare('SELECT COUNT(*) AS n FROM known_placeholders').get().n || 0
  );

  const candAgg = conn
    .prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN vlm_verdict IS NOT NULL THEN 1 ELSE 0 END) AS vlm_screened,
        SUM(CASE WHEN embedding_score IS NOT NULL THEN 1 ELSE 0 END) AS embedding_scored,
        AVG(yolo_conf) AS avg_yolo,
        AVG(heuristic_score) AS avg_heuristic
      FROM candidates
    `)
    .get();

  const verdictRows = conn
    .prepare(`
      SELECT
        COALESCE(vlm_verdict, 'unverified') AS verdict,
        COUNT(*) AS n,
        AVG(yolo_conf) AS avg_yolo,
        AVG(heuristic_score) AS avg_heuristic,
        AVG(vlm_confidence) AS avg_vlm
      FROM candidates
      GROUP BY verdict
    `)
    .all();

  /** @type {Record<string, number>} */
  const verdictCounts = {};
  /** @type {Record<string, { count: number; avgYolo: number | null; avgHeuristic: number | null; avgVlm: number | null }>} */
  const scoreAverages = {};
  for (const r of verdictRows) {
    const k = String(r.verdict);
    verdictCounts[k] = Number(r.n);
    scoreAverages[k] = {
      count: Number(r.n),
      avgYolo: r.avg_yolo != null ? Number(Number(r.avg_yolo).toFixed(4)) : null,
      avgHeuristic: r.avg_heuristic != null ? Number(Number(r.avg_heuristic).toFixed(4)) : null,
      avgVlm: r.avg_vlm != null ? Number(Number(r.avg_vlm).toFixed(4)) : null,
    };
  }

  const confirmedRow = conn
    .prepare(`
      SELECT
        SUM(CASE WHEN vlm_verdict = 'confirmed_cybercab' THEN 1 ELSE 0 END) AS confirmed_count,
        SUM(CASE WHEN vlm_verdict = 'possible_needs_review' THEN 1 ELSE 0 END) AS review_count,
        COUNT(DISTINCT CASE WHEN vlm_verdict = 'confirmed_cybercab' THEN camera_id END) AS distinct_cameras,
        COUNT(DISTINCT frame_id) AS distinct_frames,
        AVG(CASE WHEN vlm_verdict = 'confirmed_cybercab' THEN vlm_confidence END) AS avg_vlm,
        AVG(CASE WHEN vlm_verdict = 'confirmed_cybercab' THEN heuristic_score END) AS avg_heuristic,
        AVG(CASE WHEN vlm_verdict = 'confirmed_cybercab' THEN yolo_conf END) AS avg_yolo,
        SUM(CASE WHEN vlm_verdict = 'confirmed_cybercab' AND json_extract(vlm_json, '$.image_quality') = 'clear' THEN 1 ELSE 0 END) AS clear_count,
        SUM(CASE WHEN vlm_verdict = 'confirmed_cybercab' AND json_extract(vlm_json, '$.image_quality') = 'blurry' THEN 1 ELSE 0 END) AS blurry_count
      FROM candidates
      WHERE vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
    `)
    .get();

  const topCamRows = conn
    .prepare(`
      SELECT
        c.camera_id,
        COUNT(*) AS hits,
        AVG(c.vlm_confidence) AS avg_vlm,
        MAX(f.captured_at) AS last_seen
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      WHERE c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
      GROUP BY c.camera_id
      ORDER BY hits DESC, last_seen DESC
      LIMIT 8
    `)
    .all();

  const humanLabelCounts = buildHumanLabelMapCounts(conn);
  const humanTotal = Object.values(humanLabelCounts).reduce((a, b) => a + b, 0);
  const pipelineFlow = getPipelineFlow();

  const framesTotal = Number(frameRow.total || 0);
  const vehiclesDetected = Number(frameRow.total_vehicles || 0);
  const candidatesSaved = Number(candAgg.total || 0);
  const vlmScreened = Number(candAgg.vlm_screened || 0);

  const minTs = frameRow.min_ts != null ? Number(frameRow.min_ts) : null;
  const maxTs = frameRow.max_ts != null ? Number(frameRow.max_ts) : null;

  return {
    frames: {
      total: framesTotal,
      daytime: Number(frameRow.daytime || 0),
      night: Number(frameRow.night || 0),
      distinctCameras: Number(frameRow.distinct_cameras || 0),
      processedFrames: Number(frameRow.processed_frames || 0),
      totalVehicles: vehiclesDetected,
      minCapturedAt: minTs != null ? new Date(minTs * 1000).toISOString() : null,
      maxCapturedAt: maxTs != null ? new Date(maxTs * 1000).toISOString() : null,
      knownPlaceholders,
      monitoredCameras,
      catalogCameras: catalogMap.size,
    },
    candidates: {
      total: candidatesSaved,
      vlmScreened,
      embeddingScored: Number(candAgg.embedding_scored || 0),
      avgYolo: candAgg.avg_yolo != null ? Number(Number(candAgg.avg_yolo).toFixed(4)) : 0,
      avgHeuristic:
        candAgg.avg_heuristic != null ? Number(Number(candAgg.avg_heuristic).toFixed(4)) : 0,
      verdictCounts,
      humanLabelCounts,
      humanLabeledTotal: humanTotal,
    },
    pipelineFlow,
    confirmedStats: {
      confirmedCount: Number(confirmedRow.confirmed_count || 0),
      reviewCount: Number(confirmedRow.review_count || 0),
      distinctCamerasWithHits: Number(confirmedRow.distinct_cameras || 0),
      distinctFramesWithHits: Number(confirmedRow.distinct_frames || 0),
      avgVlmConf:
        confirmedRow.avg_vlm != null ? Number(Number(confirmedRow.avg_vlm).toFixed(4)) : 0,
      avgHeuristic:
        confirmedRow.avg_heuristic != null
          ? Number(Number(confirmedRow.avg_heuristic).toFixed(4))
          : 0,
      avgYolo:
        confirmedRow.avg_yolo != null ? Number(Number(confirmedRow.avg_yolo).toFixed(4)) : 0,
      clearCount: Number(confirmedRow.clear_count || 0),
      blurryCount: Number(confirmedRow.blurry_count || 0),
      humanCybercabCount: Number(humanLabelCounts.tesla_cybercab || 0),
    },
    scoreAverages,
    timeline: buildTimeline(conn, minTs, maxTs),
    topCameras: topCamRows.map((r) => {
      const cam = resolveCamera(r.camera_id);
      return {
        cameraId: String(r.camera_id),
        locationName: cam.locationName,
        signalEngArea: cam.signalEngArea,
        hits: Number(r.hits),
        avgVlm: r.avg_vlm != null ? Number(Number(r.avg_vlm).toFixed(4)) : 0,
        lastSeenAt: new Date(Number(r.last_seen) * 1000).toISOString(),
      };
    }),
    sync: {
      bucket: GCS_BUCKET,
      dbGeneration,
      lastSyncAt: lastSyncMs ? new Date(lastSyncMs).toISOString() : null,
      seedCount: seedImages.length,
      modelCount: modelArtifacts.length,
      models: modelArtifacts.map((m) => m.fileName),
      latestCycle: latestManifest
        ? {
            timestampUtc: latestManifest.timestamp_utc || null,
            maxCameras: latestManifest.max_cameras ?? null,
            framesSaved: latestManifest.poll?.saved ?? null,
            verifyModel: latestManifest.verify?.model || null,
            verifyAttempted: latestManifest.verify?.attempted ?? null,
            verifyHits: latestManifest.verify?.hits ?? null,
          }
        : null,
    },
    models: {
      detector: 'yolo11n.pt',
      detectorImgSz: 960,
      detectorConf: 0.25,
      heuristic: 'hsv-lab-gold-v1',
      embeddingModel: modelArtifacts[0]?.fileName || 'stage2_dinov2_v1.joblib',
      vlmModel: latestManifest?.verify?.model || 'gemini-3.5-flash-lite',
      exemplarsUsed: latestManifest?.verify?.exemplars_used ?? 7,
    },
  };
}

function buildCandidateWhereClause(opts) {
  const clauses = [];
  const params = [];

  if (opts.verdict === 'hits') {
    clauses.push("c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')");
  } else if (opts.verdict === 'verified') {
    clauses.push('c.vlm_verdict IS NOT NULL');
  } else if (opts.verdict === 'unverified') {
    clauses.push('c.vlm_verdict IS NULL');
  } else if (opts.verdict === 'queued') {
    const s2Min = getStage2MinScore();
    clauses.push('c.vlm_verdict IS NULL AND c.heuristic_score >= 0.32 AND MIN(c.crop_width, c.crop_height) >= 56 AND (c.embedding_score IS NULL OR c.embedding_score >= ?)');
    params.push(s2Min);
  } else if (opts.verdict === 'below_gate') {
    const s2Min = getStage2MinScore();
    clauses.push('c.vlm_verdict IS NULL AND (c.heuristic_score < 0.32 OR MIN(c.crop_width, c.crop_height) < 56 OR (c.embedding_score IS NOT NULL AND c.embedding_score < ?))');
    params.push(s2Min);
  } else if (opts.verdict && opts.verdict !== 'all') {
    clauses.push('c.vlm_verdict = ?');
    params.push(opts.verdict);
  }

  if (opts.camera && opts.camera.trim()) {
    clauses.push('c.camera_id = ?');
    params.push(opts.camera.trim());
  }

  if (Number.isFinite(opts.minConf) && opts.minConf > 0) {
    clauses.push('c.vlm_confidence >= ?');
    params.push(opts.minConf);
  }

  if (Number.isFinite(opts.minHeuristic) && opts.minHeuristic > 0) {
    clauses.push('c.heuristic_score >= ?');
    params.push(opts.minHeuristic);
  }

  if (opts.quality && opts.quality !== 'all') {
    clauses.push("json_extract(c.vlm_json, '$.image_quality') = ?");
    params.push(opts.quality);
  }

  if (opts.humanLabel && opts.humanLabel !== 'all') {
    if (opts.humanLabel === 'any') {
      const ids = [...gcsHumanLabels.keys()];
      if (ids.length > 0) {
        clauses.push(`(c.human_label IS NOT NULL OR c.candidate_id IN (${ids.map(() => '?').join(',')}))`);
        params.push(...ids);
      } else {
        clauses.push('c.human_label IS NOT NULL');
      }
    } else {
      const ids = [];
      for (const [cid, lbl] of gcsHumanLabels.entries()) {
        if (lbl === opts.humanLabel) ids.push(cid);
      }
      if (ids.length > 0) {
        clauses.push(`(c.human_label = ? OR c.candidate_id IN (${ids.map(() => '?').join(',')}))`);
        params.push(opts.humanLabel, ...ids);
      } else {
        clauses.push('c.human_label = ?');
        params.push(opts.humanLabel);
      }
    }
  }

  if (opts.q && opts.q.trim()) {
    const q = opts.q.trim();
    const like = `%${q}%`;
    const camMatches = findMatchingCameraIds(q);
    if (camMatches.length > 0 && camMatches.length <= 200) {
      clauses.push(
        `(c.candidate_id LIKE ? OR c.camera_id LIKE ? OR COALESCE(c.vlm_json, '') LIKE ? OR c.camera_id IN (${camMatches.map(() => '?').join(',')}))`
      );
      params.push(like, like, like, ...camMatches);
    } else {
      clauses.push(
        "(c.candidate_id LIKE ? OR c.camera_id LIKE ? OR COALESCE(c.vlm_json, '') LIKE ?)"
      );
      params.push(like, like, like);
    }
  }

  const startTs = normalizeEpochBound(opts.startTs);
  if (startTs != null) {
    clauses.push('f.captured_at >= ?');
    params.push(startTs);
  }

  const endTs = normalizeEpochBound(opts.endTs);
  if (endTs != null) {
    clauses.push('f.captured_at < ?');
    params.push(endTs);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

export function querySightings(opts) {
  const conn = getDb();
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const verdictMode = opts.humanOnly
    ? 'all'
    : opts.verdict && opts.verdict !== 'all'
      ? opts.verdict
      : 'hits';

  const { whereSql, params } = buildCandidateWhereClause({
    verdict: verdictMode,
    camera: opts.camera,
    minConf: opts.minConf,
    quality: opts.quality,
    humanLabel: opts.humanOnly ? 'tesla_cybercab' : undefined,
    q: opts.q,
  });

  const total = Number(
    conn
      .prepare(`SELECT COUNT(*) AS n FROM candidates c JOIN frames f ON f.frame_id = c.frame_id ${whereSql}`)
      .get(...params).n || 0
  );

  const rows = conn
    .prepare(`
      SELECT c.*, f.captured_at, f.is_daytime, f.width, f.height, f.mean_luma, f.gcs_uri AS frame_gcs_uri, f.vehicle_count
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      ${whereSql}
      ORDER BY f.captured_at DESC, c.candidate_id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return {
    total,
    limit,
    offset,
    items: rows.map(formatCandidateRow),
  };
}

export function queryCandidates(opts) {
  const conn = getDb();
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
  const offset = Math.max(0, Number(opts.offset) || 0);

  const { whereSql, params } = buildCandidateWhereClause({
    verdict: opts.verdict || 'all',
    camera: opts.camera,
    minHeuristic: opts.minHeuristic,
    humanLabel: opts.humanLabel,
    q: opts.q,
    startTs: opts.startTs,
    endTs: opts.endTs,
  });

  let orderBy = 'f.captured_at DESC, c.candidate_id DESC';
  switch (opts.sort) {
    case 'embedding_desc':
      orderBy = 'COALESCE(c.embedding_score, -1) DESC, c.heuristic_score DESC, f.captured_at DESC';
      break;
    case 'heuristic_desc':
      orderBy = 'c.heuristic_score DESC, f.captured_at DESC';
      break;
    case 'vlm_desc':
      orderBy = 'COALESCE(c.vlm_confidence, -1) DESC, c.heuristic_score DESC, f.captured_at DESC';
      break;
    case 'yolo_desc':
      orderBy = 'c.yolo_conf DESC, f.captured_at DESC';
      break;
    default:
      orderBy = 'f.captured_at DESC, c.candidate_id DESC';
  }

  const total = Number(
    conn
      .prepare(`SELECT COUNT(*) AS n FROM candidates c JOIN frames f ON f.frame_id = c.frame_id ${whereSql}`)
      .get(...params).n || 0
  );

  const rows = conn
    .prepare(`
      SELECT c.*, f.captured_at, f.is_daytime, f.width, f.height, f.mean_luma, f.gcs_uri AS frame_gcs_uri, f.vehicle_count
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      ${whereSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return {
    total,
    limit,
    offset,
    items: rows.map(formatCandidateRow),
  };
}

export function getCandidateById(candidateId) {
  const conn = getDb();
  const row = conn
    .prepare(`
      SELECT c.*, f.captured_at, f.is_daytime, f.width, f.height, f.mean_luma, f.gcs_uri AS frame_gcs_uri, f.vehicle_count
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      WHERE c.candidate_id = ?
    `)
    .get(candidateId);
  return row ? formatCandidateRow(row) : null;
}

export function queryFrames(opts) {
  const conn = getDb();
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 24));
  const offset = Math.max(0, Number(opts.offset) || 0);

  const clauses = [];
  const params = [];

  if (opts.camera && opts.camera.trim()) {
    clauses.push('f.camera_id = ?');
    params.push(opts.camera.trim());
  }

  if (opts.onlyWithHits) {
    clauses.push(
      "f.frame_id IN (SELECT DISTINCT frame_id FROM candidates WHERE vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review'))"
    );
  } else if (opts.hasCandidates) {
    clauses.push('f.frame_id IN (SELECT DISTINCT frame_id FROM candidates)');
  }

  if (opts.q && opts.q.trim()) {
    const q = opts.q.trim();
    const like = `%${q}%`;
    const camMatches = findMatchingCameraIds(q);
    if (camMatches.length > 0 && camMatches.length <= 200) {
      clauses.push(
        `(f.frame_id LIKE ? OR f.camera_id LIKE ? OR f.camera_id IN (${camMatches.map(() => '?').join(',')}))`
      );
      params.push(like, like, ...camMatches);
    } else {
      clauses.push('(f.frame_id LIKE ? OR f.camera_id LIKE ?)');
      params.push(like, like);
    }
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = Number(
    conn.prepare(`SELECT COUNT(*) AS n FROM frames f ${whereSql}`).get(...params).n || 0
  );

  const frameRows = conn
    .prepare(`
      SELECT f.*
      FROM frames f
      ${whereSql}
      ORDER BY f.captured_at DESC, f.frame_id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  const frameIds = frameRows.map((r) => String(r.frame_id));
  /** @type {Map<string, any[]>} */
  const candsByFrame = new Map();
  if (frameIds.length > 0) {
    const candRows = conn
      .prepare(`
        SELECT c.*, f.width, f.height
        FROM candidates c
        JOIN frames f ON f.frame_id = c.frame_id
        WHERE c.frame_id IN (${frameIds.map(() => '?').join(',')})
        ORDER BY c.heuristic_score DESC
      `)
      .all(...frameIds);
    for (const r of candRows) {
      const fid = String(r.frame_id);
      const arr = candsByFrame.get(fid) || [];
      const bbox = safeJsonParse(r.bbox_json);
      arr.push({
        candidateId: String(r.candidate_id),
        normBbox: normalizeBbox(bbox, Number(r.width), Number(r.height)),
        yoloConf: Number(r.yolo_conf),
        heuristicScore: Number(r.heuristic_score),
        vlmVerdict: r.vlm_verdict || null,
        vlmConfidence: r.vlm_confidence != null ? Number(r.vlm_confidence) : null,
        humanLabel: resolveHumanLabel(r.candidate_id, r.human_label),
      });
      candsByFrame.set(fid, arr);
    }
  }

  return {
    total,
    limit,
    offset,
    items: frameRows.map((r) => {
      const cam = resolveCamera(r.camera_id);
      const fid = String(r.frame_id);
      const cands = candsByFrame.get(fid) || [];
      const hitCount = cands.filter(
        (c) => c.vlmVerdict === 'confirmed_cybercab' || c.vlmVerdict === 'possible_needs_review'
      ).length;
      return {
        frameId: fid,
        cameraId: String(r.camera_id),
        locationName: cam.locationName,
        signalEngArea: cam.signalEngArea,
        capturedAt: new Date(Number(r.captured_at) * 1000).toISOString(),
        isDaytime: Boolean(r.is_daytime),
        width: Number(r.width),
        height: Number(r.height),
        meanLuma: Number(r.mean_luma ?? 0),
        vehicleCount: r.vehicle_count != null ? Number(r.vehicle_count) : null,
        candidateCount: cands.length,
        hitCount,
        rawUrl: `/api/media/raw/${encodeURIComponent(fid)}`,
        candidates: cands,
      };
    }),
  };
}

export function getFrameGcsLocation(frameId) {
  const conn = getDb();
  const row = conn.prepare('SELECT gcs_uri FROM frames WHERE frame_id = ?').get(frameId);
  if (!row || !row.gcs_uri) return null;
  return parseGsUri(String(row.gcs_uri));
}

export function getFrameOtherNormBboxes(frameId, excludeCandidateId) {
  const conn = getDb();
  const rows = conn
    .prepare(`
      SELECT c.bbox_json, f.width, f.height
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      WHERE c.frame_id = ? AND c.candidate_id != ?
    `)
    .all(String(frameId), String(excludeCandidateId));
  const out = [];
  for (const r of rows) {
    const bbox = safeJsonParse(r.bbox_json);
    const norm = normalizeBbox(bbox, Number(r.width), Number(r.height));
    if (norm) out.push(norm);
  }
  return out;
}

export function getMapData({ includeReview = false, humanOnly = false, hours = 0 } = {}) {
  const conn = getDb();
  const maxRow = conn.prepare('SELECT MAX(captured_at) AS max_ts FROM frames').get();
  const maxTs = maxRow?.max_ts != null ? Number(maxRow.max_ts) : 0;
  const cutoffTs = Number.isFinite(hours) && hours > 0 && maxTs > 0 ? maxTs - hours * 3600 : 0;

  const clauses = [];
  const params = [];

  if (humanOnly) {
    const ids = [];
    for (const [cid, lbl] of gcsHumanLabels.entries()) {
      if (lbl === 'tesla_cybercab') ids.push(cid);
    }
    if (ids.length > 0) {
      clauses.push(
        `(c.human_label = 'tesla_cybercab' OR c.candidate_id IN (${ids.map(() => '?').join(',')}))`
      );
      params.push(...ids);
    } else {
      clauses.push("c.human_label = 'tesla_cybercab'");
    }
  } else if (includeReview) {
    clauses.push("c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')");
  } else {
    clauses.push("c.vlm_verdict = 'confirmed_cybercab'");
  }

  if (cutoffTs > 0) {
    clauses.push('f.captured_at >= ?');
    params.push(cutoffTs);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = conn
    .prepare(`
      SELECT c.*, f.captured_at, f.is_daytime, f.width, f.height, f.mean_luma, f.gcs_uri AS frame_gcs_uri, f.vehicle_count
      FROM candidates c
      JOIN frames f ON f.frame_id = c.frame_id
      ${whereSql}
      ORDER BY f.captured_at DESC, c.candidate_id DESC
    `)
    .all(...params);

  const points = [];
  const camAgg = new Map();
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const r of rows) {
    const cam = resolveCamera(r.camera_id);
    if (typeof cam.lat !== 'number' || typeof cam.lon !== 'number') continue;
    if (!Number.isFinite(cam.lat) || !Number.isFinite(cam.lon)) continue;

    const vlm = safeJsonParse(r.vlm_json);
    const heuristic = safeJsonParse(r.heuristic_json);
    const bbox = safeJsonParse(r.bbox_json);
    const humanLabel = resolveHumanLabel(r.candidate_id, r.human_label);
    const publicMediaAllowed = isPublicCybercabCandidate({
      vlmVerdict: r.vlm_verdict,
      humanLabel,
    });
    const capturedAt = new Date(Number(r.captured_at) * 1000).toISOString();
    const cid = String(r.candidate_id);
    const encodedCid = encodeURIComponent(cid);
    const fid = String(r.frame_id);
    const camId = String(r.camera_id);

    const pt = {
      candidateId: cid,
      frameId: fid,
      cameraId: camId,
      locationName: cam.locationName,
      signalEngArea: cam.signalEngArea,
      lat: cam.lat,
      lon: cam.lon,
      capturedAt,
      capturedAtEpoch: Number(r.captured_at),
      isDaytime: Boolean(r.is_daytime),
      frameWidth: Number(r.width),
      frameHeight: Number(r.height),
      meanLuma: Number(r.mean_luma ?? 0),
      vehicleCount: r.vehicle_count != null ? Number(r.vehicle_count) : null,
      bbox: Array.isArray(bbox) ? bbox : null,
      normBbox: normalizeBbox(bbox, Number(r.width), Number(r.height)),
      cropWidth: Number(r.crop_width),
      cropHeight: Number(r.crop_height),
      yoloConf: Number(r.yolo_conf),
      heuristicScore: Number(r.heuristic_score),
      heuristic: heuristic || null,
      embeddingScore: r.embedding_score != null ? Number(r.embedding_score) : null,
      vlmVerdict: r.vlm_verdict || null,
      vlmConfidence: r.vlm_confidence != null ? Number(r.vlm_confidence) : null,
      vlm: vlm || null,
      observedCues: Array.isArray(vlm?.observed_cues) ? vlm.observed_cues : [],
      confuserCheck: vlm?.confuser_check || null,
      imageQuality: vlm?.image_quality || null,
      humanLabel,
      hasContext: Boolean(r.context_path),
      publicMediaAllowed,
      cropUrl: publicMediaAllowed ? `/api/media/crop/${encodedCid}` : null,
      contextUrl: publicMediaAllowed ? `/api/media/context/${encodedCid}` : null,
      rawUrl: null,
      frameGcsUri: r.frame_gcs_uri || null,
    };
    points.push(pt);

    if (cam.lat < minLat) minLat = cam.lat;
    if (cam.lat > maxLat) maxLat = cam.lat;
    if (cam.lon < minLon) minLon = cam.lon;
    if (cam.lon > maxLon) maxLon = cam.lon;

    const existing = camAgg.get(camId) || {
      cameraId: camId,
      locationName: cam.locationName,
      signalEngArea: cam.signalEngArea,
      lat: cam.lat,
      lon: cam.lon,
      hitCount: 0,
      confirmedCount: 0,
      reviewCount: 0,
      vlmSum: 0,
      vlmN: 0,
      heurSum: 0,
      yoloSum: 0,
      lastSeenAt: capturedAt,
      latestCandidateId: cid,
      latestCropUrl: pt.cropUrl,
    };
    if (!existing.latestCropUrl && pt.cropUrl) {
      existing.latestCropUrl = pt.cropUrl;
    }
    existing.hitCount += 1;
    if (r.vlm_verdict === 'confirmed_cybercab') existing.confirmedCount += 1;
    if (r.vlm_verdict === 'possible_needs_review') existing.reviewCount += 1;
    if (r.vlm_confidence != null) {
      existing.vlmSum += Number(r.vlm_confidence);
      existing.vlmN += 1;
    }
    existing.heurSum += Number(r.heuristic_score);
    existing.yoloSum += Number(r.yolo_conf);
    camAgg.set(camId, existing);
  }

  const cameras = [...camAgg.values()]
    .map((c) => ({
      cameraId: c.cameraId,
      locationName: c.locationName,
      signalEngArea: c.signalEngArea,
      lat: c.lat,
      lon: c.lon,
      hitCount: c.hitCount,
      confirmedCount: c.confirmedCount,
      reviewCount: c.reviewCount,
      avgVlm: c.vlmN > 0 ? Number((c.vlmSum / c.vlmN).toFixed(4)) : 0,
      avgHeuristic: Number((c.heurSum / c.hitCount).toFixed(4)),
      avgYolo: Number((c.yoloSum / c.hitCount).toFixed(4)),
      lastSeenAt: c.lastSeenAt,
      latestCandidateId: c.latestCandidateId,
      latestCropUrl: c.latestCropUrl,
    }))
    .sort((a, b) => b.hitCount - a.hitCount || b.lastSeenAt.localeCompare(a.lastSeenAt));

  const polledRows = conn
    .prepare('SELECT camera_id, COUNT(*) AS frame_count FROM frames GROUP BY camera_id')
    .all();
  const polledCameras = [];
  for (const r of polledRows) {
    const camId = String(r.camera_id);
    const cam = resolveCamera(camId);
    if (typeof cam.lat !== 'number' || typeof cam.lon !== 'number') continue;
    const hitEntry = camAgg.get(camId);
    polledCameras.push({
      cameraId: camId,
      locationName: cam.locationName,
      lat: cam.lat,
      lon: cam.lon,
      frameCount: Number(r.frame_count),
      hitCount: hitEntry ? hitEntry.hitCount : 0,
    });
  }

  const bounds =
    points.length > 0
      ? {
          minLat,
          maxLat,
          minLon,
          maxLon,
          centerLat: Number(((minLat + maxLat) / 2).toFixed(6)),
          centerLon: Number(((minLon + maxLon) / 2).toFixed(6)),
        }
      : {
          minLat: 30.245,
          maxLat: 30.295,
          minLon: -97.775,
          maxLon: -97.715,
          centerLat: 30.268,
          centerLon: -97.743,
        };

  return {
    points,
    cameras,
    polledCameras,
    bounds,
  };
}

export function getAssets() {
  return {
    bucket: GCS_BUCKET,
    seedCount: seedImages.length,
    seedPositives: [],
    models: modelArtifacts.map((m) => ({
      fileName: m.fileName,
      objectPath: m.name,
      sizeBytes: m.size,
      updated: m.updated,
    })),
    recentManifests: recentManifestMeta,
    latestManifest,
    humanLabelCount: db
      ? Object.values(buildHumanLabelMapCounts(db)).reduce((a, b) => a + b, 0)
      : 0,
  };
}
