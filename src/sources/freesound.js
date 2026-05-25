import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE = 'https://freesound.org/apiv2';

function authHeaders() {
  const key = process.env.FREESOUND_API_KEY;
  if (!key) throw new Error('FREESOUND_API_KEY missing in .env');
  return { Authorization: `Token ${key}` };
}

/**
 * Search Freesound. `maxDurationSec` caps result duration — pick the
 * right ceiling for the use case:
 *   ≤8   = transient SFX (door slam, phone ring, vault clank)
 *   ≤30  = medium hits + short stingers + ambience swells (default)
 *   ≤120 = long ambience beds, music loops, field recordings
 *   0    = no cap, return everything Freesound returns
 */
export async function searchFreesound(query, { page = 1, pageSize = 20, maxDurationSec = 30 } = {}) {
  const params = new URLSearchParams({
    query,
    sort: 'rating_desc',
    page: String(page),
    page_size: String(pageSize),
    fields: 'id,name,license,duration,previews,username,tags,description',
  });
  if (maxDurationSec && maxDurationSec > 0) {
    params.set('filter', `duration:[0 TO ${maxDurationSec}]`);
  }
  const res = await fetch(`${BASE}/search/text/?${params}`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`Freesound search ${res.status}: ${await res.text()}`);
  const json = await res.json();
  return (json.results || []).map((r) => ({
    id: r.id,
    name: r.name,
    license: r.license,
    duration: r.duration,
    username: r.username,
    tags: r.tags || [],
    description: r.description?.slice(0, 200),
    previewUrl: r.previews?.['preview-hq-mp3'] || r.previews?.['preview-lq-mp3'],
  }));
}

/**
 * Download a Freesound preview-quality mp3 to disk. Previews are licensed
 * the same way as the original sound and are freely downloadable with the
 * API token (no OAuth needed).
 */
export async function downloadFreesoundPreview(id, outPath) {
  const res = await fetch(`${BASE}/sounds/${id}/?fields=previews,name,license,duration,username`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(`Freesound sound ${id}: ${res.status}`);
  const meta = await res.json();
  const url = meta.previews?.['preview-hq-mp3'] || meta.previews?.['preview-lq-mp3'];
  if (!url) throw new Error(`No preview URL for Freesound ${id}`);
  const dl = await fetch(url);
  if (!dl.ok) throw new Error(`preview download ${dl.status}`);
  await pipeline(Readable.fromWeb(dl.body), createWriteStream(outPath));
  return {
    name: meta.name,
    license: meta.license,
    duration: meta.duration,
    username: meta.username,
  };
}
