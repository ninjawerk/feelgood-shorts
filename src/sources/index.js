import { fetchPexelsCandidates } from './pexels.js';

/**
 * Gather candidate videos for a profile. Pexels is the only source: stock
 * clips with a clear licence. Returns up to `count` candidates, best first.
 */
export async function gatherCandidates({ sources = {}, excludeUrls = new Set(), count = 15 }) {
  let all = [];
  try {
    all = await fetchPexelsCandidates(sources.pexels);
  } catch (err) {
    console.warn('[sources]', err?.message || err);
  }

  const seen = new Set();
  const usable = [];
  for (const c of all) {
    if (excludeUrls.has(c.url)) continue;
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    usable.push(c);
  }
  usable.sort((a, b) => (b.score || 0) - (a.score || 0));

  if (usable.length < 5) {
    throw new Error(
      `Only ${usable.length} usable videos found. Try a broader Pexels query in Settings.`
    );
  }
  return usable.slice(0, count);
}
