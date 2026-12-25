import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadObjectBuffer } from './lib/gcs.js';
import {
  blurContextJpeg,
  blurCropJpeg,
  extractPlateRedactionInfo,
  getOrBlurCached,
  isPublicCybercabCandidate,
} from './lib/privacy.js';
import {
  ensureFresh,
  getAssets,
  getCandidateById,
  getFrameOtherNormBboxes,
  getHealth,
  getMapData,
  getPipelineFlow,
  getSummary,
  getTimeline,
  queryCandidates,
  querySightings,
} from './lib/store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const DIST_DIR = path.join(__dirname, 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function sendBlurredJpeg(
  res,
  cacheKey,
  objectPaths,
  redactionHeader,
  transformFn,
  { cacheSeconds = 86400, immutable = true } = {}
) {
  const paths = Array.isArray(objectPaths) ? objectPaths : [objectPaths];
  try {
    const outBuf = await getOrBlurCached(cacheKey, async () => {
      let rawBuf = null;
      for (const objectPath of paths) {
        rawBuf = await downloadObjectBuffer(objectPath);
        if (rawBuf) break;
      }
      if (!rawBuf) return null;
      return transformFn(rawBuf);
    });
    if (!outBuf) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Image not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(outBuf.length),
      'Cache-Control': `public, max-age=${cacheSeconds}${immutable ? ', immutable' : ''}`,
      'X-Privacy-Redaction': redactionHeader,
    });
    res.end(outBuf);
  } catch (err) {
    console.error(`Blurred media error for ${paths.join(',')}:`, err?.message || err);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Upstream media error');
  }
}

function serveStaticFile(reqPath, res) {
  const decodedPath = (() => {
    try {
      return decodeURIComponent(reqPath);
    } catch {
      return reqPath;
    }
  })();

  const cleanPath = path.normalize(decodedPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, cleanPath === '/' ? 'index.html' : cleanPath);

  if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (cleanPath.startsWith('/assets/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    filePath = path.join(DIST_DIR, 'index.html');
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Build assets not found. Run build first.');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    ext === '.html' ? 'no-cache' : cleanPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/api/refresh' && req.method === 'POST') {
      await ensureFresh(true);
      sendJson(res, 200, { ok: true, summary: getSummary() });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    // Privacy-hardened media endpoints: only confirmed Cybercab sightings with plate/bystander blur
    if (pathname.startsWith('/api/media/crop/')) {
      const id = decodeURIComponent(pathname.slice('/api/media/crop/'.length));
      if (!SAFE_ID_RE.test(id)) {
        sendJson(res, 400, { ok: false, error: 'Invalid candidate ID' });
        return;
      }
      await ensureFresh(false);
      const cand = getCandidateById(id);
      if (!cand) {
        sendJson(res, 404, { ok: false, error: 'Candidate not found' });
        return;
      }
      if (!isPublicCybercabCandidate(cand)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Public media is restricted to confirmed Cybercab sightings.',
        });
        return;
      }
      const { checked, boxes } = extractPlateRedactionInfo(cand.vlm);
      const boxTag = checked ? JSON.stringify(boxes) : 'fb';
      const redactHeader =
        boxes.length > 0 ? 'plate-box-blur' : checked ? 'no-plate-visible' : 'plate-fallback-blur';
      await sendBlurredJpeg(
        res,
        `crop:v2:${id}:${boxTag}`,
        [`hits/crops/${id}.jpg`, `crops/${id}.jpg`],
        redactHeader,
        (rawBuf) => blurCropJpeg(rawBuf, { plateBoxes: boxes, plateChecked: checked }),
        { cacheSeconds: checked ? 86400 : 300, immutable: checked }
      );
      return;
    }

    if (pathname.startsWith('/api/media/context/')) {
      const id = decodeURIComponent(pathname.slice('/api/media/context/'.length));
      if (!SAFE_ID_RE.test(id)) {
        sendJson(res, 400, { ok: false, error: 'Invalid candidate ID' });
        return;
      }
      await ensureFresh(false);
      const cand = getCandidateById(id);
      if (!cand) {
        sendJson(res, 404, { ok: false, error: 'Candidate not found' });
        return;
      }
      if (!isPublicCybercabCandidate(cand)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Public media is restricted to confirmed Cybercab sightings.',
        });
        return;
      }
      const { checked, boxes } = extractPlateRedactionInfo(cand.vlm);
      const boxTag = checked ? JSON.stringify(boxes) : 'fb';
      const otherBoxes = getFrameOtherNormBboxes(cand.frameId, cand.candidateId);
      const redactHeader =
        boxes.length > 0
          ? 'spotlight-and-plate-box-blur'
          : checked
            ? 'spotlight-no-plate-visible'
            : 'spotlight-and-plate-fallback-blur';
      await sendBlurredJpeg(
        res,
        `ctx:v2:${id}:${boxTag}`,
        [`hits/context/${id}.jpg`, `context/${id}.jpg`],
        redactHeader,
        (rawBuf) =>
          blurContextJpeg(rawBuf, cand.normBbox, otherBoxes, {
            plateBoxes: boxes,
            plateChecked: checked,
            targetBboxPx: cand.bbox,
            frameWidth: cand.frameWidth,
            frameHeight: cand.frameHeight,
          }),
        { cacheSeconds: checked ? 86400 : 300, immutable: checked }
      );
      return;
    }

    if (pathname.startsWith('/api/media/seed/')) {
      sendJson(res, 403, {
        ok: false,
        error: 'Public training seed image access is disabled for privacy compliance.',
      });
      return;
    }

    if (pathname.startsWith('/api/media/raw/')) {
      sendJson(res, 403, {
        ok: false,
        error: 'Public raw CCTV frame access is disabled for privacy compliance.',
      });
      return;
    }

    // JSON API endpoints
    if (pathname === '/api/health') {
      await ensureFresh(false);
      sendJson(res, 200, getHealth());
      return;
    }

    if (pathname === '/api/summary') {
      await ensureFresh(false);
      sendJson(res, 200, getSummary());
      return;
    }

    if (pathname === '/api/map') {
      await ensureFresh(false);
      const data = getMapData({
        includeReview: url.searchParams.get('includeReview') === 'true',
        humanOnly: url.searchParams.get('humanOnly') === 'true',
        hours: Number.parseFloat(url.searchParams.get('hours') || '0'),
      });
      sendJson(res, 200, data);
      return;
    }

    if (pathname === '/api/sightings') {
      await ensureFresh(false);
      const data = querySightings({
        q: url.searchParams.get('q') || '',
        camera: url.searchParams.get('camera') || '',
        verdict: url.searchParams.get('verdict') || 'hits',
        minConf: Number.parseFloat(url.searchParams.get('minConf') || '0'),
        quality: url.searchParams.get('quality') || 'all',
        humanOnly: url.searchParams.get('humanOnly') === 'true',
        limit: Number.parseInt(url.searchParams.get('limit') || '50', 10),
        offset: Number.parseInt(url.searchParams.get('offset') || '0', 10),
      });
      sendJson(res, 200, data);
      return;
    }

    if (pathname === '/api/timeline') {
      await ensureFresh(false);
      const data = getTimeline(url.searchParams.get('granularity') || 'hour');
      sendJson(res, 200, data);
      return;
    }

    if (pathname === '/api/pipeline-flow') {
      await ensureFresh(false);
      const rawStart = url.searchParams.get('startTs');
      const rawEnd = url.searchParams.get('endTs');
      const startTs = rawStart != null && rawStart !== '' ? Number.parseFloat(rawStart) : null;
      const endTs = rawEnd != null && rawEnd !== '' ? Number.parseFloat(rawEnd) : null;
      const pipelineFlow = getPipelineFlow({ startTs, endTs });
      sendJson(res, 200, {
        startTs: Number.isFinite(startTs) && startTs > 0 ? startTs : null,
        endTs: Number.isFinite(endTs) && endTs > 0 ? endTs : null,
        pipelineFlow,
      });
      return;
    }

    if (pathname === '/api/candidates') {
      await ensureFresh(false);
      const rawStart = url.searchParams.get('startTs');
      const rawEnd = url.searchParams.get('endTs');
      const startTs = rawStart != null && rawStart !== '' ? Number.parseFloat(rawStart) : null;
      const endTs = rawEnd != null && rawEnd !== '' ? Number.parseFloat(rawEnd) : null;
      const data = queryCandidates({
        q: url.searchParams.get('q') || '',
        camera: url.searchParams.get('camera') || '',
        verdict: url.searchParams.get('verdict') || 'all',
        humanLabel: url.searchParams.get('humanLabel') || 'all',
        minHeuristic: Number.parseFloat(url.searchParams.get('minHeuristic') || '0'),
        sort: url.searchParams.get('sort') || 'newest',
        startTs,
        endTs,
        limit: Number.parseInt(url.searchParams.get('limit') || '50', 10),
        offset: Number.parseInt(url.searchParams.get('offset') || '0', 10),
      });
      sendJson(res, 200, data);
      return;
    }

    if (pathname.startsWith('/api/candidates/')) {
      const id = decodeURIComponent(pathname.slice('/api/candidates/'.length));
      if (!SAFE_ID_RE.test(id)) {
        sendJson(res, 400, { ok: false, error: 'Invalid candidate ID' });
        return;
      }
      await ensureFresh(false);
      const item = getCandidateById(id);
      if (!item) {
        sendJson(res, 404, { ok: false, error: 'Candidate not found' });
        return;
      }
      sendJson(res, 200, item);
      return;
    }

    if (pathname === '/api/frames') {
      sendJson(res, 403, {
        ok: false,
        error: 'Public raw frame listing is disabled for privacy compliance.',
      });
      return;
    }

    if (pathname === '/api/assets') {
      await ensureFresh(false);
      sendJson(res, 200, getAssets());
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'Unknown API endpoint' });
      return;
    }

    serveStaticFile(pathname, res);
  } catch (err) {
    console.error(`Request failed (${pathname}):`, err?.message || err);
    if (!res.headersSent) {
      sendJson(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    } else {
      res.end();
    }
  }
});

// Warm cache on startup without blocking listen
ensureFresh(false).catch((err) => {
  console.warn('Initial GCS warm-up failed (will retry on first request):', err?.message || err);
});

server.listen(PORT, HOST, () => {
  console.log(`Tesla OSINT listening at http://localhost:${PORT}`);
});
