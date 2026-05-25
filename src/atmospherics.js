// Atmospheric video-loop assets (rain / snow / fog / fire / dust / etc.)
//
// These live OUTSIDE workflows because the same loop can be re-used by
// many videos. Storage: data/atmospherics/<id>.mp4. Each asset gets a
// sidecar JSON with metadata (source, attribution, duration, original
// pexels id) so we can show licensing info in the UI.
//
// Sourcing: Pexels Videos API. The existing src/sources/pexels.js
// already handles the search; this module handles persistence and
// the download flow.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { searchPexels } from './sources/pexels.js';
import { probe } from './downloader.js';

const ATM_DIR = path.resolve('data/atmospherics');
const LIBRARY_FILE = path.resolve('data/atmospherics-library.json');

let writeQueue = Promise.resolve();
function enqueue(fn) {
  const task = writeQueue.then(fn);
  writeQueue = task.catch(() => {});
  return task;
}

async function readAll() {
  try {
    return JSON.parse(await fs.readFile(LIBRARY_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAll(items) {
  await fs.mkdir(path.dirname(LIBRARY_FILE), { recursive: true });
  const tmp = `${LIBRARY_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(items, null, 2));
  await fs.rename(tmp, LIBRARY_FILE);
}

// Optional: an `effectType` tag ('rain' / 'snow' / 'fog' / etc.) keeps
// the picker focused on relevant assets per effect kind.
export async function listAtmospherics(effectType = null) {
  const all = await readAll();
  const sorted = all.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  return effectType ? sorted.filter((a) => a.effectType === effectType) : sorted;
}

export async function getAtmospheric(id) {
  const all = await readAll();
  return all.find((a) => a.id === id) || null;
}

export async function deleteAtmospheric(id) {
  return enqueue(async () => {
    const all = await readAll();
    const item = all.find((a) => a.id === id);
    const next = all.filter((a) => a.id !== id);
    await writeAll(next);
    if (item) await fs.rm(path.join(ATM_DIR, item.filename), { force: true }).catch(() => {});
  });
}

export function atmosphericFilePath(filename) {
  if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) return null;
  return path.join(ATM_DIR, filename);
}

// Search Pexels for atmospheric video loops. effectType biases the
// query (e.g. "rain overlay" rather than just "rain") to surface
// closer matches.
export async function searchAtmospherics(query, effectType = null) {
  const hintedQuery = effectType && !query.toLowerCase().includes(effectType)
    ? `${query} ${effectType}`.trim()
    : query;
  const results = await searchPexels(hintedQuery, { perPage: 24 });
  return results.map((r) => ({
    source: 'pexels',
    pexelsId: r.pexelsId,
    title: r.title,
    duration: r.duration,
    previewUrl: r.previewUrl,
    downloadUrl: r.downloadUrl,
    author: r.author,
    sourcePage: r.url,
  }));
}

// Download a Pexels video into the local atmospherics library. Returns
// the registered asset record. Stores attribution metadata + the
// effectType tag so the picker can filter.
export async function importFromPexels({ pexelsId, downloadUrl, title, duration, author, sourcePage, effectType }) {
  const id = randomUUID();
  const filename = `atm-${id}.mp4`;
  await fs.mkdir(ATM_DIR, { recursive: true });
  const outPath = path.join(ATM_DIR, filename);
  const dl = await fetch(downloadUrl);
  if (!dl.ok) throw new Error(`pexels download HTTP ${dl.status}`);
  await pipeline(Readable.fromWeb(dl.body), createWriteStream(outPath));
  // Probe for actual duration (Pexels reports a rounded duration).
  const info = await probe(outPath).catch(() => ({ duration: duration || 0 }));
  return enqueue(async () => {
    const all = await readAll();
    const record = {
      id,
      filename,
      effectType: effectType || 'rain',
      name: title || `Pexels ${pexelsId}`,
      source: 'pexels',
      sourceId: String(pexelsId || ''),
      sourcePage: sourcePage || '',
      author: author || 'Pexels',
      duration: info.duration || duration || 0,
      attribution: author ? `Video by ${author} (Pexels)` : 'Pexels',
      addedAt: new Date().toISOString(),
    };
    all.push(record);
    await writeAll(all);
    return record;
  });
}
