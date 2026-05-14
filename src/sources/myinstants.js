import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const UA = 'Mozilla/5.0 (compatible; feelgood-shorts/0.1)';
const BASE = 'https://www.myinstants.com';

/**
 * Parse a myinstants page and return [{ url, name, slug }, ...].
 * Each "instant" button looks like:
 *   <button class="small-button"
 *     onclick="play('/media/sounds/X.mp3', 'loader-N', 'slug-id')"
 *     title="Play NAME sound" ...>
 */
export async function scrapeMyinstantsPage(pageUrl) {
  const res = await fetch(pageUrl, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`myinstants fetch ${res.status}`);
  const html = await res.text();

  const pattern =
    /onclick="play\('([^']+\.mp3)',\s*'[^']*',\s*'([^']+)'\)"\s+title="Play ([^"]+) sound"/g;
  const items = [];
  const seen = new Set();
  let m;
  while ((m = pattern.exec(html))) {
    const url = m[1].startsWith('http') ? m[1] : `${BASE}${m[1]}`;
    const slug = m[2];
    const name = m[3].replace(/\s+/g, ' ').trim() || slug;
    if (seen.has(slug)) continue;
    seen.add(slug);
    items.push({ url, slug, name });
  }
  return items;
}

export async function downloadMyinstantsSound(url, outPath) {
  const res = await fetch(url, { headers: { 'user-agent': UA, referer: BASE } });
  if (!res.ok) throw new Error(`myinstants download ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(outPath));
}
