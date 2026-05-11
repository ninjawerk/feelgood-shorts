import { fetchRedditCandidates } from './reddit.js';
import { fetchPexelsCandidates } from './pexels.js';

/**
 * Gather candidate videos from all enabled sources for a profile.
 * Returns up to `count` candidates, ordered by source priority then score.
 * Reddit takes priority because we have real engagement signals; Pexels fills
 * out variety.
 */
export async function gatherCandidates({ sources = {}, excludeUrls = new Set(), count = 15 }) {
  const fetchers = [
    fetchRedditCandidates(sources.reddit),
    fetchPexelsCandidates(sources.pexels),
  ];
  const results = await Promise.allSettled(fetchers);
  const all = [];
  for (const r of results) {
    if (r.status === 'fulfilled') all.push(...r.value);
    else console.warn('[sources]', r.reason?.message || r.reason);
  }

  const seen = new Set();
  const usable = [];
  for (const c of all) {
    if (excludeUrls.has(c.url)) continue;
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    usable.push(c);
  }

  // Sort: Reddit first (priority 0), then Pexels; within each, by score desc.
  const priority = (type) => (type === 'reddit' ? 0 : 1);
  usable.sort((a, b) => {
    const pa = priority(a.type);
    const pb = priority(b.type);
    if (pa !== pb) return pa - pb;
    return (b.score || 0) - (a.score || 0);
  });

  if (usable.length < 5) {
    throw new Error(
      `Only ${usable.length} usable videos found across all sources. Add more subreddits or enable Pexels in Settings.`
    );
  }
  return usable.slice(0, count);
}
