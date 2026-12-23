import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchObjectStream } from './lib/gcs.js';
import {
  ensureFresh,
  getAssets,
  getCandidateById,
  getFrameGcsLocation,
  getHealth,
  getMapData,
  getSummary,
  queryCandidates,
  queryFrames,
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
const SAFE_FILE_RE = /^[a-zA-Z0-9._-]{1,120}$/;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function streamGcsMedia(res, objectPath, { bucket, cacheSeconds = 86400 } = {}) {
  try {
    const result = bucket
      ? await fetchObjectStream(objectPath, bucket)
      : await fetchObjectStream(objectPath);
    if (!result || !result.stream) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Image not found');
      return;
    }
    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': result.contentType,
      'Cache-Control': `public, max-age=${cacheSeconds}, immutable`,
    };
    if (result.contentLength) {
      headers['Content-Length'] = result.contentLength;
    }
    res.writeHead(200, headers);
    result.stream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    result.stream.pipe(res);
  } catch (err) {
    console.error(`Media error for ${objectPath}:`, err?.message || err);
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

    // Media streaming endpoints
    if (pathname.startsWith('/api/media/crop/')) {
      const id = decodeURIComponent(pathname.slice('/api/media/crop/'.length));
      if (!SAFE_ID_RE.test(id)) {
        res.writeHead(400);
        res.end('Invalid candidate ID');
        return;
      }
      await streamGcsMedia(res, `crops/${id}.jpg`);
      return;
    }

    if (pathname.startsWith('/api/media/context/')) {
      const id = decodeURIComponent(pathname.slice('/api/media/context/'.length));
      if (!SAFE_ID_RE.test(id)) {
        res.writeHead(400);
        res.end('Invalid candidate ID');
        return;
      }
      await streamGcsMedia(res, `context/${id}.jpg`);
      return;
    }

    if (pathname.startsWith('/api/media/seed/')) {
      const filename = decodeURIComponent(pathname.slice('/api/media/seed/'.length));
      if (!SAFE_FILE_RE.test(filename) || filename.includes('..')) {
        res.writeHead(400);
        res.end('Invalid filename');
        return;
      }
      await streamGcsMedia(res, `seed_positives/night/${filename}`);
      return;
    }

    if (pathname.startsWith('/api/media/raw/')) {
      const frameId = decodeURIComponent(pathname.slice('/api/media/raw/'.length));
      if (!SAFE_ID_RE.test(frameId)) {
        res.writeHead(400);
        res.end('Invalid frame ID');
        return;
      }
      await ensureFresh(false);
      const loc = getFrameGcsLocation(frameId);
      if (!loc) {
        res.writeHead(404);
        res.end('Frame not found');
        return;
      }
      await streamGcsMedia(res, loc.objectPath, { bucket: loc.bucket });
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

    if (pathname === '/api/candidates') {
      await ensureFresh(false);
      const data = queryCandidates({
        q: url.searchParams.get('q') || '',
        camera: url.searchParams.get('camera') || '',
        verdict: url.searchParams.get('verdict') || 'all',
        humanLabel: url.searchParams.get('humanLabel') || 'all',
        minHeuristic: Number.parseFloat(url.searchParams.get('minHeuristic') || '0'),
        sort: url.searchParams.get('sort') || 'newest',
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
      await ensureFresh(false);
      const data = queryFrames({
        q: url.searchParams.get('q') || '',
        camera: url.searchParams.get('camera') || '',
        onlyWithHits: url.searchParams.get('onlyWithHits') === 'true',
        hasCandidates: url.searchParams.get('hasCandidates') === 'true',
        limit: Number.parseInt(url.searchParams.get('limit') || '24', 10),
        offset: Number.parseInt(url.searchParams.get('offset') || '0', 10),
      });
      sendJson(res, 200, data);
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
