import fs from 'node:fs';
import { Readable } from 'node:stream';

export const GCS_BUCKET = process.env.TESLA_OSINT_GCS_BUCKET || 'tesla-osint-cctv-us-east1';
export const GCP_PROJECT = process.env.TESLA_OSINT_GCP_PROJECT || 'tesla-osint';

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** @type {{ token: string; expiresAtMs: number; useUserProject: boolean } | null} */
let cachedAuth = null;

async function getAuth() {
  const now = Date.now();
  if (cachedAuth && now < cachedAuth.expiresAtMs - 60_000) {
    return cachedAuth;
  }

  // Local / injected token auth (never log token values)
  const envToken = process.env.CLOUDSDK_AUTH_ACCESS_TOKEN;
  if (envToken && envToken.trim()) {
    cachedAuth = {
      token: envToken.trim(),
      expiresAtMs: now + 5 * 60_000,
      useUserProject: true,
    };
    return cachedAuth;
  }

  const tokenFile = process.env.CLOUDSDK_AUTH_ACCESS_TOKEN_FILE;
  if (tokenFile && fs.existsSync(tokenFile)) {
    const fileToken = fs.readFileSync(tokenFile, 'utf8').trim();
    if (fileToken) {
      cachedAuth = {
        token: fileToken,
        expiresAtMs: now + 2 * 60_000,
        useUserProject: true,
      };
      return cachedAuth;
    }
  }

  // Cloud Run / GCE metadata server
  const res = await fetch(METADATA_TOKEN_URL, {
    headers: { 'Metadata-Flavor': 'Google' },
  });
  if (!res.ok) {
    throw new Error(`Metadata token request failed (${res.status})`);
  }
  const data = /** @type {{ access_token: string; expires_in?: number }} */ (await res.json());
  cachedAuth = {
    token: data.access_token,
    expiresAtMs: now + (data.expires_in || 300) * 1000,
    useUserProject: false,
  };
  return cachedAuth;
}

async function buildHeaders(extra = {}) {
  const auth = await getAuth();
  /** @type {Record<string, string>} */
  const headers = {
    Authorization: `Bearer ${auth.token}`,
    ...extra,
  };
  if (auth.useUserProject && GCP_PROJECT) {
    headers['X-Goog-User-Project'] = GCP_PROJECT;
  }
  return headers;
}

export function parseGsUri(gsUri) {
  if (!gsUri || typeof gsUri !== 'string') return null;
  const match = gsUri.match(/^gs:\/\/([^/]+)\/(.+)$/);
  if (!match) return null;
  return { bucket: match[1], objectPath: match[2] };
}

export async function getObjectMeta(objectPath, bucket = GCS_BUCKET) {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectPath)}`;
  const res = await fetch(url, { headers: await buildHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GCS metadata ${objectPath} failed (${res.status})`);
  }
  return res.json();
}

export async function downloadObjectBuffer(objectPath, bucket = GCS_BUCKET) {
  const url = `https://storage.googleapis.com/download/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectPath)}?alt=media`;
  const res = await fetch(url, { headers: await buildHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GCS download ${objectPath} failed (${res.status})`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function fetchObjectStream(objectPath, bucket = GCS_BUCKET) {
  const url = `https://storage.googleapis.com/download/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectPath)}?alt=media`;
  const res = await fetch(url, { headers: await buildHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GCS stream ${objectPath} failed (${res.status})`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const contentLength = res.headers.get('content-length');
  const stream = res.body ? Readable.fromWeb(res.body) : null;
  return { stream, contentType, contentLength };
}

export async function listObjects(prefix, { maxTotal = 2000, bucket = GCS_BUCKET } = {}) {
  const items = [];
  let pageToken = '';
  while (items.length < maxTotal) {
    const pageSize = Math.min(1000, maxTotal - items.length);
    const params = new URLSearchParams({
      prefix,
      maxResults: String(pageSize),
      fields: 'nextPageToken,items(name,size,updated,contentType,generation)',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?${params.toString()}`;
    const res = await fetch(url, { headers: await buildHeaders() });
    if (!res.ok) {
      throw new Error(`GCS list ${prefix} failed (${res.status})`);
    }
    const data = await res.json();
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item.name.endsWith('/')) items.push(item);
      }
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return items;
}
