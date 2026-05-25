// AI VFX suggester. Takes a workflow's scene narration + per-scene
// durations and asks Gemini to propose a handful of visual effects
// keyed to the dramatic beats — flashes on reveals, vignettes during
// quiet stretches, a screen shake on impact words, etc.
//
// Output is shaped exactly like workflow.visualEffects entries so the
// caller can merge straight into the array and PATCH the workflow.

import { parseLooseJson } from './captioner.js';
import { FREI0R_PLUGINS } from './frei0r-registry.js';

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

// Effect catalog handed to the model. We deliberately omit `lightEffect`
// here because it needs a brush mask the user has to draw — the AI can't
// guess that. Frei0r entries are inlined dynamically so we don't drift
// when the registry changes.
function buildEffectCatalog() {
  const native = [
    {
      type: 'vignette',
      describe: 'Darkens the frame edges. Use for intimacy, dread, a quiet moment, or to focus the eye.',
      params: 'radius (0.2 tight to 1.0 loose), darkness (0..1), pattern ("breathe" | "pulse" | "steady"), intensity (0..1.5)',
    },
    {
      type: 'colorFlash',
      describe: 'A single-color full-frame burst. Use for shocks, gunshots, lightning strikes, sudden reveals.',
      params: 'color (#hex), pattern ("lightning" | "pulse" | "steady"), intensity (0..1.5). Typical durationSec: 0.2–0.6.',
    },
    {
      type: 'screenShake',
      describe: 'Earthquake / impact shake. Use for collisions, explosions, slammed doors, sudden movement.',
      params: 'magnitude (0.005..0.1), frequency (2..40 Hz), intensity (0..1.5). Typical durationSec: 0.3–1.0.',
    },
    {
      type: 'colorTint',
      describe: 'Pushes the WHOLE frame toward a hue. Use for memory flashbacks, dream states, hostile palettes.',
      params: 'hue (-180..180 degrees), satBoost (-1..1), pattern, intensity. Typical durationSec: 2–8.',
    },
    {
      type: 'rain',
      describe: 'Rain particles overlay. Use for melancholy, storms, urban noir moments.',
      params: 'density (0..1), speed (0.2..3), intensity. Typical durationSec: 3–10.',
    },
    {
      type: 'snow',
      describe: 'Snowfall overlay. Use for winter, isolation, peace, dread (with vignette).',
      params: 'density, speed, intensity. Typical durationSec: 3–10.',
    },
    {
      type: 'fog',
      describe: 'Atmospheric haze. Use for mystery, dream, unease.',
      params: 'density, speed, intensity. Typical durationSec: 3–10.',
    },
  ];
  // Surface the frei0r registry so the model can choose them too. We
  // describe each with its category so the LLM picks sensibly.
  const frei0r = FREI0R_PLUGINS.map((p) => ({
    type: 'frei0r',
    plugin: p.id,
    name: p.name,
    category: p.category,
    params: p.params.map((pp) => `${pp.name} (${pp.min}..${pp.max}, default ${pp.default})`).join(', ') || '(no params)',
    note: p.compileOnly ? 'No live preview; takes effect at compile time.' : '',
  }));
  return { native, frei0r };
}

/**
 * Ask Gemini for VFX suggestions on this workflow.
 *
 * @param workflow - the full workflow object
 * @param opts.maxEffects - cap on suggestions (default 8)
 * @returns array of visualEffect entries ready to merge into workflow.visualEffects
 */
export async function suggestVfxForWorkflow(workflow, { maxEffects = 8 } = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing — cannot run AI VFX suggester');

  const scenes = workflow.storyScenes || [];
  if (scenes.length === 0) throw new Error('No scenes — generate the story first');

  // Build a scene timeline the model can reason about. Use the same
  // resolution order the timeline page does: compiledClipDurations
  // snapshot first, then narration probe is fine because we already have
  // those durations on each scene.
  const snapshot = Array.isArray(workflow.compiledClipDurations) ? workflow.compiledClipDurations : null;
  const sceneRows = [];
  let cursor = 0;
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    const dur = (snapshot && typeof snapshot[i] === 'number' && snapshot[i] > 0)
      ? snapshot[i]
      : (Number(s.audioDuration) || Number(s.duration) || 5);
    sceneRows.push({
      idx: i,
      startSec: +cursor.toFixed(2),
      endSec: +(cursor + dur).toFixed(2),
      narration: String(s.narration || '').slice(0, 600),
    });
    cursor += dur;
  }

  const catalog = buildEffectCatalog();
  const tone = workflow.contentTone || 'active';
  const mode = workflow.videoMode || 'short';

  // The prompt is deliberately strict about output shape so we don't
  // have to massage the result. We tell the model exactly which keys to
  // emit per effect type. "reason" is optional but we ask for it — it
  // shows up nicely in the status bar after add.
  const prompt = `You are a video editor for a ${mode}-form, ${tone}-tone YouTube video. Read the per-scene narration timeline below and propose ${maxEffects} or fewer visual effects keyed to the dramatic beats. Be tasteful — fewer, well-placed effects beat many trivial ones. Sleep-tone videos get subtle vignettes, soft tints, occasional snow/fog. Active-tone videos can use sharper effects: flashes on reveals, shakes on impacts, color tints for memory/flashback moments.

EFFECT CATALOG (pick from these only):
${JSON.stringify(catalog, null, 2)}

OUTPUT SHAPE — return a JSON array of effect objects. Each MUST have:
  type           — one of the catalog entries' "type" fields
  atSeconds      — float, where in the overall timeline the effect starts (must fall inside a scene window)
  durationSec    — float, total length in seconds
  pattern        — for native effects, one of: "steady" | "breathe" | "pulse" | "candle" | "crt" | "fluorescent-stutter" | "lightning"
  intensity      — float 0..1.5
  reason         — short string, why you placed it here (≤100 chars)

For native types, also include the type-specific params (radius/darkness for vignette, color for colorFlash, etc).
For type "frei0r", include "plugin" (one of the catalog frei0r ids) and "params" (object of the declared param names → numbers in their declared ranges).

Return ONLY the JSON array, no prose, no markdown fences.

SCENE TIMELINE:
${JSON.stringify(sceneRows, null, 2)}`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.8 },
      }),
    }
  );
  if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
  const parsed = parseLooseJson(text);
  if (!Array.isArray(parsed)) throw new Error('AI returned non-array');

  // Light-touch sanitiser. The workflow PATCH handler will fully clamp
  // each effect; we only filter obviously busted entries and assign
  // unique IDs so the timeline can track them.
  const cleaned = parsed
    .map((e, i) => {
      if (!e || !e.type) return null;
      const out = {
        ...e,
        id: 'ai-' + Date.now().toString(36) + '-' + i,
        atSeconds: Number(e.atSeconds) || 0,
        durationSec: Math.max(0.2, Number(e.durationSec) || 2),
        intensity: Math.max(0, Math.min(1.5, Number(e.intensity) ?? 1.0)),
      };
      // Trim the reason — it's metadata, not part of the effect schema
      // so we don't persist it long-term, but the API caller may want
      // to surface it.
      if (e.reason) out.reason = String(e.reason).slice(0, 120);
      return out;
    })
    .filter(Boolean)
    .slice(0, maxEffects);

  return cleaned;
}
