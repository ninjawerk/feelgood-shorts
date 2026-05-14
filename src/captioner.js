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
export function parseLooseJson(raw) {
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
export function modelHint(modelName) {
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
- "title": punchy YouTube Short title, 50-80 chars, hooky but accurate. No hashtags, no emojis.
- "tags": array of 8-15 lowercase YouTube tags relevant to genre/characters/themes (no '#' prefix).
- "style": ONE sentence. MUST START with the image-type label (e.g. "Painterly cartoon illustration", "Watercolor storybook painting"). Then brushwork/palette/lighting/mood. No conflicting styles.
- "cast": array of every named character. Each: {"id": kebab-case, "name": display name, "description": one sentence. RULES: do NOT prefix with "a single"/"one" — count is stated at scene level; do NOT include the name; ALWAYS START WITH A HEIGHT/SCALE ANCHOR relative to a standard human, even for human characters ("Standard human height, …", "Towering frost giant twice human height, …", "Tiny field mouse the size of a thumb, …"); for animals include limb/eye counts; for iconic props use a NEUTRAL POSITION ("hammer at his belt", "sword sheathed", "crown upon his head") — not "holding"; simplified English, concrete details, no pronouns.}
- "settings": array of every distinct location. Each: {"id": kebab-case, "name": display name, "description": one sentence with indoor/outdoor, architecture/materials, lighting + time of day + weather, foreground/background spatial cues.}
- "character": ONE sentence describing the main character (legacy single-protagonist field — kept for backward compat). If "cast" has entries, leave "character" empty.
- "scenes": an array of EXACTLY ${sceneCount} objects, each with:
    - "imagePrompt": what HAPPENS this moment. STRICT RULES: (1) START with framing + count: "Wide shot of Thor", "Two-shot of Thor and Hymir". (2) REFERENCE CAST BY NAME, never generic. (3) REFERENCE SETTING OBJECTS WITH "the". (4) USE SPATIAL CUES (foreground/background, left/right). (5) IF MULTIPLE CHARACTERS, INCLUDE A COMPARATIVE-HEIGHT PHRASE ("Hymir towering over Thor at twice his height", "the wolf cub barely taller than Tyr's boots") — without it foreground perspective makes characters appear wrong-sized. (6) ACTION + FRAMING + SPATIAL ONLY, no appearance/environment redescribe. (7) Simplified English, max ~30 words. (8) NEVER write "the main focus is", "particular attention to", "the camera captures".
    - "cast": array of refs to cast members visible in this scene. Each ref: {"id": "thor"} or {"id": "tyr", "state": "right arm now ends at a stump"} if the character has changed since their canonical description.
    - "setting": id (string) of the setting this scene takes place in.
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
      title: { type: 'STRING' },
      tags: { type: 'ARRAY', items: { type: 'STRING' } },
      style: { type: 'STRING' },
      character: { type: 'STRING' },
      cast: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            name: { type: 'STRING' },
            description: { type: 'STRING' },
          },
          required: ['id', 'name', 'description'],
        },
      },
      settings: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            name: { type: 'STRING' },
            description: { type: 'STRING' },
          },
          required: ['id', 'name', 'description'],
        },
      },
      scenes: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            imagePrompt: { type: 'STRING' },
            narration: { type: 'STRING' },
            durationSec: { type: 'NUMBER' },
            cast: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: { id: { type: 'STRING' }, state: { type: 'STRING' } },
                required: ['id'],
              },
            },
            setting: { type: 'STRING' },
          },
          required: ['imagePrompt', 'narration', 'durationSec'],
        },
      },
    },
    required: ['style', 'scenes'],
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
  // Accept ±2 scenes around the requested count — see captioner-claude.js
  // for the rationale.
  const got = parsed.scenes?.length ?? 0;
  if (!parsed.scenes || !Array.isArray(parsed.scenes) || Math.abs(got - sceneCount) > 2) {
    throw new Error(`Gemini returned ${got} scenes, expected ~${sceneCount}`);
  }
  return {
    title: String(parsed.title || '').trim().slice(0, 100),
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t || '').toLowerCase().trim()).filter(Boolean).slice(0, 20)
      : [],
    style: String(parsed.style || '').trim(),
    character: String(parsed.character || '').trim(),
    cast: Array.isArray(parsed.cast)
      ? parsed.cast
          .filter((c) => c && (c.id || c.name))
          .map((c) => ({
            id: String(c.id || c.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40),
            name: String(c.name || c.id).trim().slice(0, 60),
            description: String(c.description || '').trim().slice(0, 400),
          }))
      : [],
    settings: Array.isArray(parsed.settings)
      ? parsed.settings
          .filter((s) => s && (s.id || s.name))
          .map((s) => ({
            id: String(s.id || s.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40),
            name: String(s.name || s.id).trim().slice(0, 60),
            description: String(s.description || '').trim().slice(0, 400),
          }))
      : [],
    scenes: parsed.scenes.map((s) => ({
      imagePrompt: String(s.imagePrompt || '').trim(),
      composedPrompt: String(s.composedPrompt || '').trim(),
      narration: String(s.narration || '').trim(),
      durationSec: Math.max(2, Math.min(12, Number(s.durationSec) || 5)),
      cast: Array.isArray(s.cast)
        ? s.cast
            .filter((r) => r && (typeof r === 'string' || r.id))
            .map((r) =>
              typeof r === 'string'
                ? { id: r }
                : { id: String(r.id || '').trim(), state: r.state ? String(r.state).trim() : undefined }
            )
            .filter((r) => r.id)
        : [],
      setting: typeof s.setting === 'string' ? s.setting.trim() : (s.setting?.id || ''),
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
