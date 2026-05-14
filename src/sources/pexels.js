const PEXELS_URL = 'https://api.pexels.com/videos/search';

function pickBestFile(video) {
  // Prefer portrait orientation around 1080x1920; fall back to anything with mp4.
  const mp4s = (video.video_files || []).filter((f) => /mp4/i.test(f.file_type || ''));
  if (mp4s.length === 0) return null;
  const portrait = mp4s.filter((f) => f.height >= f.width);
  const pool = portrait.length ? portrait : mp4s;
  pool.sort((a, b) => {
    const aScore = Math.abs((a.height || 0) - 1920);
    const bScore = Math.abs((b.height || 0) - 1920);
    return aScore - bScore;
  });
  return pool[0];
}

/**
 * Raw Pexels search — returns up to 40 results regardless of any per-channel
 * "enabled" flag. Used by the browser UI for manual curation.
 */
export async function searchPexels(query, { perPage = 40 } = {}) {
  return fetchPexelsCandidates({ enabled: true, query }, { perPage });
}

export async function fetchPexelsCandidates(config, opts = {}) {
  if (!config?.query?.trim()) return [];
  const key = process.env.PEXELS_API_KEY;
  if (!key) {
    console.warn('[pexels] PEXELS_API_KEY missing — skipping');
    return [];
  }
  // Portrait orientation is preferred but not enforced — landscape clips get
  // letterboxed by the render. Pexels returns very few results when we filter
  // strictly to portrait, which makes Pexels-only workflows starve.
  const params = new URLSearchParams({
    query: config.query.trim(),
    per_page: String(opts.perPage || 30),
    size: 'medium',
  });
  const res = await fetch(`${PEXELS_URL}?${params}`, {
    headers: { Authorization: key },
  });
  if (!res.ok) {
    console.warn(`[pexels] HTTP ${res.status}`);
    return [];
  }
  const json = await res.json();
  const out = [];
  for (const v of json.videos || []) {
    if (!v.duration || v.duration > 60) continue;
    const best = pickBestFile(v);
    if (!best) continue;
    out.push({
      type: 'pexels',
      url: v.url,
      downloadUrl: best.link,
      title: (v.user?.name ? `${v.user.name}` : 'Pexels video') + ` — ${v.duration}s`,
      score: null, // Pexels has no engagement metric exposed
      duration: v.duration,
      subreddit: null,
      author: v.user?.name || 'pexels',
      previewUrl: v.image,
      pexelsId: v.id,
    });
  }
  return out;
}
