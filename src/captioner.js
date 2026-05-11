const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

/**
 * Generate short, punchy captions for a list of Reddit post titles.
 * Returns an array of strings (same length as titles).
 * Falls back to a cleaned version of the title if Gemini fails.
 */
export async function generateCaptions(titles, context = '') {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return titles.map(cleanFallback);

  const ctx = context ? `Channel context: ${context}\n\n` : '';
  const prompt = `${ctx}You are writing captions for a short video compilation on YouTube Shorts.
For each numbered Reddit post title below, write a single punchy caption of 3-7 words that describes what the viewer will see. Match the tone of the channel context if provided. No emojis. No quotes. No trailing punctuation.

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

/**
 * Parse JSON from Gemini's response, repairing the most common LLM
 * mistakes: markdown code fences, line/block comments, trailing commas,
 * and smart/curly quotes.
 */
function parseLooseJson(raw) {
  let text = String(raw || '').trim();
  // Strip markdown fences if Gemini wrapped its JSON in ```json ... ```
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try {
    return JSON.parse(text);
  } catch {
    // Repair pass — handles the most common LLM JSON sins.
    const cleaned = text
      .replace(/\/\/[^\n\r]*/g, '') // line comments
      .replace(/\/\*[\s\S]*?\*\//g, '') // block comments
      .replace(/,(\s*[}\]])/g, '$1') // trailing commas
      .replace(/[“”„]/g, '"') // smart double quotes
      .replace(/[‘’‚]/g, "'") // smart single quotes
      .replace(/[–—]/g, '-') // em/en dashes
      .replace(/ /g, ' '); // non-breaking spaces
    try {
      return JSON.parse(cleaned);
    } catch (err) {
      // Last-resort: extract the first balanced {...} or [...] block.
      const objMatch = cleaned.match(/[\{\[][\s\S]*[\}\]]/);
      if (objMatch) return JSON.parse(objMatch[0]);
      throw err;
    }
  }
}

/**
 * Turn a free-form story prompt into a structured 5-scene script. Returns
 * { style, character, scenes: [{ imagePrompt, narration, durationSec }, ...] }.
 * The style + character blocks are prepended to every scene's image prompt at
 * render time so the whole video shares one visual world.
 */
/**
 * Per-model prompt-style hint. Gemini gets told what image model it's
 * writing for so it can pick the right dialect (tags vs sentences, etc.).
 */
function modelHint(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('flux')) {
    return `TARGET IMAGE MODEL: ${modelName} (FLUX family). Prefer FLOWING NATURAL-LANGUAGE sentences over Danbooru-style tags. FLUX parses descriptive prose well.`;
  }
  if (m.includes('cartoon') || m.includes('toon')) {
    return `TARGET IMAGE MODEL: ${modelName} (SDXL cartoon/illustrated merge). Use comma-separated tag-style prompts. Prefer cartoon/illustrated style descriptors: "cartoon style", "illustrated", "2.5d", "stylized", "vibrant colors". AVOID photorealism tags: NO "photographic", "sharp focus", "dof", "bokeh", "8k", "ultra detailed", "RAW photo". The model has decent built-in anatomy so heavy anatomy guards are less critical.`;
  }
  if (
    m.includes('anime') || m.includes('animagine') || m.includes('pony') ||
    m.includes('niji') || m.includes('waifu') || m.includes('counterfeit')
  ) {
    return `TARGET IMAGE MODEL: ${modelName} (anime SDXL). Use strict Danbooru-style tags — short, comma-separated. Always prefix with: "masterpiece, best quality, ". Use "1girl"/"1boy" rather than longer descriptions. Common quality tags: "absurdres", "newest".`;
  }
  if (m.includes('xl') || m.includes('sdxl')) {
    return `TARGET IMAGE MODEL: ${modelName} (SDXL). Comma-separated tag-style prompts work best. Mix style descriptors with short descriptive phrases.`;
  }
  if (modelName) return `TARGET IMAGE MODEL: ${modelName}. Use comma-separated tag-style prompts.`;
  return '';
}

export async function generateStoryScript(userPrompt, sceneCount = 10, options = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing — cannot build story script');

  // Target ~55s total (YouTube Shorts caps at 60s). For 10 scenes that's
  // ~5-6s each; for 5 scenes ~10-11s each.
  const targetTotal = Math.min(55, sceneCount * 5.5);
  const perScene = Math.round(targetTotal / sceneCount);
  const hint = modelHint(options.modelName);

  const prompt = `${hint ? hint + '\n\n' : ''}You are scripting a ~${Math.round(targetTotal)}-second vertical YouTube Short that tells a story through ${sceneCount} still images with narration.

USER STORY PROMPT: """${userPrompt}"""

Return ONLY a valid JSON object (no comments, no trailing commas, no markdown fences) with these keys:
- "style": ONE sentence describing the visual style for every scene (art direction, palette, mood). Be specific so the same world appears across every image.
- "character": ONE sentence describing the main character with concrete physical details an image model can reproduce. Always specify quantity explicitly (e.g., "a single fox" not "a fox"). Include count of obvious features ("two eyes", "four paws") when the character is an animal.
- "scenes": an array of EXACTLY ${sceneCount} objects, each with:
    - "imagePrompt": what we SEE in a SINGLE frozen moment, written naturally for a human to read. ONE main subject doing ONE clear action, simple background, clear framing (wide / medium / close-up). State subject COUNT explicitly. Avoid: multi-subject crowds, complex action sequences, motion blur, fast movement.
    - "composedPrompt": a SINGLE optimized prompt for an SDXL image model. Comma-separated tag-style descriptors, weave the visual style, character details, action, composition, and setting into one coherent line. Order: style tags first, then subject (with count), then action/composition, then environment, then quality. Roughly 30-60 words. Do NOT repeat sentences — use short comma-separated phrases. Example: "storybook illustration, watercolor, soft brushwork, warm muted palette, 1girl, 7 years old, red hooded cloak, blue dress, brown braids, blue eyes, walking, narrow dirt path, dense forest, deep greens, wide shot, slightly ominous mood".
    - "narration": what the narrator SAYS. 1-2 sentences. Conversational and vivid. No stage directions.
    - "durationSec": a number between 3 and 8 (aim around ${perScene}).

Rules:
- Narration durations should sum to roughly ${Math.round(targetTotal - 5)}-${Math.round(targetTotal + 5)} seconds total (must stay under 60).
- Scene 1 establishes the world; scene ${sceneCount} pays off.
- Build a clear arc — setup, rising action, climax, resolution — proportional to the scene count.

CRITICAL IMAGE-MODEL RULES (these prevent the most common SDXL failures):

1. NEVER mention secondary characters even partially. Image models render any person or animal you reference as a FULL SUBJECT. Examples of what NOT to do:
   - "older woman's hand giving a basket" → model renders the entire woman → 2 people in frame
   - "wolf's tail visible in the distance" → model renders a full wolf
   - "people in the background" → crowd appears
   Instead: describe only what's directly in frame as a full subject. If the protagonist needs to be receiving something, just say "girl with a wicker basket" — skip the unseen giver.

2. ANIMAL POSES: ALWAYS prefer static, calm poses. AVOID dynamic action.
   - GOOD: sitting, standing still, lying down, looking at something, side profile, head turned, eating, drinking, sleeping
   - BAD (4-leg models produce extra legs in motion): running, jumping, leaping, hunting, fighting, mid-stride, dynamic action, fast movement
   - If the story needs animal action, describe it in the NARRATION but show a calm "moment-between" frame in the image.

3. SINGLE-SUBJECT BIAS: when in doubt, fewer subjects in the frame. Each additional subject roughly doubles anatomy-failure risk.
- Narration must contain ONLY standard ASCII letters, numbers, spaces, commas, periods, question marks, and apostrophes. No asterisks, brackets, ellipses, em-dashes, smart quotes, or emojis.

Image-prompt examples (study the framing):
- GOOD: "a single grey wolf sitting on a rocky ridge at dusk, side profile, calm expression, wide shot"
- BAD: "a wolf running with its pack chasing a deer through the forest" (too many subjects, too much action)
- GOOD: "close-up of one red fox, amber eyes looking up, paws on a tree stump"
- BAD: "a fox dancing under fireworks with friends" (vague, multi-subject, hard to render)`;

  // Strict JSON schema — eliminates ~95% of "invalid JSON" errors by making
  // Gemini emit only schema-conformant output instead of best-effort prose.
  const responseSchema = {
    type: 'OBJECT',
    properties: {
      style: { type: 'STRING' },
      character: { type: 'STRING' },
      scenes: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            imagePrompt: { type: 'STRING' },
            composedPrompt: { type: 'STRING' },
            narration: { type: 'STRING' },
            durationSec: { type: 'NUMBER' },
          },
          required: ['imagePrompt', 'composedPrompt', 'narration', 'durationSec'],
        },
      },
    },
    required: ['style', 'character', 'scenes'],
  };

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema,
          temperature: 0.85,
        },
      }),
    }
  );
  if (!res.ok) throw new Error(`gemini story ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = parseLooseJson(text);
  if (!parsed.scenes || !Array.isArray(parsed.scenes) || parsed.scenes.length !== sceneCount) {
    throw new Error(`Gemini returned ${parsed.scenes?.length ?? 0} scenes, expected ${sceneCount}`);
  }
  return {
    style: String(parsed.style || '').trim(),
    character: String(parsed.character || '').trim(),
    scenes: parsed.scenes.map((s) => ({
      imagePrompt: String(s.imagePrompt || '').trim(),
      composedPrompt: String(s.composedPrompt || '').trim(),
      narration: String(s.narration || '').trim(),
      durationSec: Math.max(2, Math.min(12, Number(s.durationSec) || 5)),
    })),
  };
}

/**
 * Re-derive composedPrompt for a list of scenes given the current
 * style/character/imagePrompt fields. Used when the user has edited the
 * components and wants the SDXL-optimized final prompts refreshed.
 */
export async function rebuildComposedPrompts({ style, character, scenes, modelName }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing');
  const hint = modelHint(modelName);
  const prompt = `${hint ? hint + '\n\n' : ''}You are converting story scene briefs into image-model-optimized prompts.

GLOBAL STYLE: ${style}
GLOBAL CHARACTER: ${character}

For each scene, write a single "composedPrompt": a comma-separated tag-style prompt that weaves the style, character, and scene action into one coherent line. ~30-60 words. Order: style tags, then subject (with count), then action/composition, then environment, then quality. NO sentences with periods inside — just commas. NO emojis, NO quotes.

CRITICAL RULES:
1. Never mention secondary characters even partially. "Mother's hand giving X" → model renders the mother. Just say "with X".
2. For animals: prefer static poses (sitting, standing, looking). Avoid running, jumping, action — produces extra limbs.
3. Single-subject bias. Fewer subjects = better anatomy.

Return ONLY a JSON array of strings, one composedPrompt per scene, in the same order.

Scenes:
${scenes.map((s, i) => `${i + 1}. ${s.imagePrompt}`).join('\n')}`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: { type: 'ARRAY', items: { type: 'STRING' } },
          temperature: 0.6,
        },
      }),
    }
  );
  if (!res.ok) throw new Error(`gemini rebuild ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = parseLooseJson(text);
  if (!Array.isArray(parsed)) throw new Error('rebuild: expected JSON array');
  return parsed.map((p) => String(p || '').trim());
}

/**
 * Convert a free-form workflow prompt into a short Pexels search query
 * (2-5 keywords) suitable for stock-video search. Falls back to a trimmed
 * version of the prompt if Gemini isn't available.
 */
export async function derivePexelsQuery(workflowPrompt) {
  const cleaned = String(workflowPrompt || '').trim();
  if (!cleaned) return '';
  const key = process.env.GEMINI_API_KEY;
  if (!key) return cleaned.split(/\s+/).slice(0, 4).join(' ');

  const prompt = `Convert the following video idea into a 2-5 word Pexels stock-video search query. Return ONLY the query as plain text — no quotes, no punctuation, no explanation, no JSON.

Video idea: ${cleaned}`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3 },
        }),
      }
    );
    if (!res.ok) throw new Error(`gemini ${res.status}`);
    const json = await res.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return text.replace(/[\n"'.,]/g, ' ').trim().split(/\s+/).slice(0, 6).join(' ') ||
      cleaned.split(/\s+/).slice(0, 4).join(' ');
  } catch (err) {
    console.warn('[derivePexelsQuery] fallback:', err.message);
    return cleaned.split(/\s+/).slice(0, 4).join(' ');
  }
}
