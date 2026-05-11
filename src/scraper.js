const SUBREDDITS = [
  'IllegallySmolCats',
  'Catswithjobs',
  'TuckedInKitties',
  'CatGifs',
  'catvideos',
  'AnimalsBeingDerps',
];

const UA = 'feelgood-shorts/0.1 (by /u/anonymous)';

async function fetchSub(sub) {
  const url = `https://www.reddit.com/r/${sub}/top.json?t=week&limit=50`;
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`reddit fetch ${sub}: ${res.status}`);
  const json = await res.json();
  return json?.data?.children?.map((c) => c.data) || [];
}

function isUsableVideo(post) {
  if (post.over_18) return false;
  if (!post.is_video) return false;
  const rv = post.media?.reddit_video;
  if (!rv?.fallback_url) return false;
  if (typeof rv.duration === 'number' && rv.duration > 60) return false;
  return true;
}

/**
 * Pick `count` distinct video posts from the configured subreddits.
 * Avoids any URL already used in prior workflows (passed as excludeUrls).
 */
export async function pickCandidates(count, excludeUrls = new Set()) {
  const all = [];
  for (const sub of SUBREDDITS) {
    try {
      const posts = await fetchSub(sub);
      for (const p of posts) {
        if (isUsableVideo(p) && !excludeUrls.has(`https://www.reddit.com${p.permalink}`)) {
          all.push({
            url: `https://www.reddit.com${p.permalink}`,
            title: p.title,
            score: p.score,
            duration: p.media.reddit_video.duration,
            subreddit: sub,
            author: p.author,
            thumbnail: p.thumbnail,
          });
        }
      }
    } catch (err) {
      console.warn(`[scraper] ${sub}: ${err.message}`);
    }
  }
  all.sort((a, b) => b.score - a.score);
  // Dedupe by URL (some posts cross-posted)
  const seen = new Set();
  const out = [];
  for (const p of all) {
    if (seen.has(p.url)) continue;
    seen.add(p.url);
    out.push(p);
    if (out.length === count) break;
  }
  if (out.length < count) throw new Error(`only ${out.length} usable posts found`);
  return out;
}
