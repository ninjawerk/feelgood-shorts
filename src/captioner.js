const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

/**
 * Generate short, punchy captions for a list of Reddit post titles.
 * Returns an array of strings (same length as titles).
 * Falls back to a cleaned version of the title if Gemini fails.
 */
export async function generateCaptions(titles) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return titles.map(cleanFallback);

  const prompt = `You are writing captions for a feel-good cat video compilation on YouTube Shorts.
For each numbered Reddit post title below, write a single punchy caption of 3-7 words that describes what the viewer will see. Keep it warm and playful. No emojis. No quotes. No trailing punctuation.

Return ONLY a JSON array of strings, one per input, in the same order.

Titles:
${titles.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.7 },
        }),
      }
    );
    if (!res.ok) throw new Error(`gemini ${res.status}: ${await res.text()}`);
    const json = await res.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.length !== titles.length) throw new Error('bad shape');
    return parsed.map((s) => String(s).trim());
  } catch (err) {
    console.warn(`[captioner] falling back: ${err.message}`);
    return titles.map(cleanFallback);
  }
}

function cleanFallback(title) {
  return title.replace(/\s+/g, ' ').replace(/[\[\(].*?[\]\)]/g, '').trim().slice(0, 60);
}
