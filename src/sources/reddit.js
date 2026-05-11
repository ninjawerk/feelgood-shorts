const UA = 'feelgood-shorts/0.1 (by /u/anonymous)';

function decodeHtml(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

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
 * Fetches video candidates from the configured subreddits.
 * Returns normalized candidate objects.
 */
export async function fetchRedditCandidates(config) {
  const subs = Array.isArray(config?.subreddits) ? config.subreddits : [];
  if (subs.length === 0) return [];
  const out = [];
  for (const sub of subs) {
    try {
      const posts = await fetchSub(sub);
      for (const p of posts) {
        if (!isUsableVideo(p)) continue;
        out.push({
          type: 'reddit',
          url: `https://www.reddit.com${p.permalink}`,
          downloadUrl: `https://www.reddit.com${p.permalink}`,
          title: p.title,
          score: p.score,
          duration: p.media.reddit_video.duration,
          subreddit: sub,
          author: p.author,
          previewUrl: decodeHtml(p.preview?.images?.[0]?.source?.url || p.thumbnail),
        });
      }
    } catch (err) {
      console.warn(`[reddit] ${sub}: ${err.message}`);
    }
  }
  return out;
}
