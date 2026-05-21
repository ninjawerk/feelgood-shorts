/**
 * Claude variant of captioner.js — shells out to the locally-installed
 * Claude Code CLI (`claude -p`) which uses the user's existing Max
 * subscription. No separate ANTHROPIC_API_KEY needed.
 *
 * The CLI is one-shot non-interactive when invoked with `-p`: prompt in,
 * model response on stdout, exit. Claude reliably emits clean JSON when
 * asked, so we re-use captioner.js's parseLooseJson for safety.
 */
import { spawn } from 'node:child_process';
import { parseLooseJson, modelHint } from './captioner.js';

const MODEL = () => process.env.CLAUDE_SCRIPT_MODEL || 'sonnet';
// Claude CLI binary path. Default to whatever's on PATH; allow override
// for non-standard installs.
const CLI = () => process.env.CLAUDE_CLI_PATH || 'claude';
// Hard timeout for one CLI invocation. Sonnet typically responds in <60s
// for a story-script prompt; 5 min gives headroom.
const TIMEOUT_MS = () =>
  parseInt(process.env.CLAUDE_SCRIPT_TIMEOUT_SEC || '300', 10) * 1000;

/**
 * Allowed mood tags. Anything else falls back to 'neutral'. Kept in sync
 * with the prompt's enum + the speed table in story.js's sceneTtsSpeed.
 */
const MOODS = new Set([
  'neutral',
  'tender',
  'sad',
  'tense',
  'awe',
  'excited',
  'triumphant',
  'hopeful',
]);
function normaliseMood(m) {
  const v = String(m || '').toLowerCase().trim();
  return MOODS.has(v) ? v : 'neutral';
}

/**
 * Run `claude -p` with the given prompt as a positional arg. Returns
 * stdout as a string. Throws if the CLI exits non-zero or times out.
 */
function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      prompt,
      '--model',
      MODEL(),
      '--output-format',
      'text',
    ];
    const p = spawn(CLI(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d.toString()));
    p.stderr.on('data', (d) => (stderr += d.toString()));

    const t = setTimeout(() => {
      p.kill('SIGTERM');
      reject(new Error(`claude CLI timed out after ${TIMEOUT_MS() / 1000}s`));
    }, TIMEOUT_MS());

    p.on('error', (err) => {
      clearTimeout(t);
      reject(new Error(`claude CLI spawn failed: ${err.message}`));
    });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0) {
        reject(
          new Error(
            `claude CLI exit ${code}: ${stderr.slice(-400) || stdout.slice(-400)}`
          )
        );
      } else {
        resolve(stdout);
      }
    });
  });
}

export async function generateStoryScript(userPrompt, sceneCount = 10, options = {}) {
  // Two pacing modes:
  //   - short (default): ~55s total, 2-6s per scene, 1-2 sentences per narration
  //   - long: 10+ minutes total, ~60-90s per scene, 4-6 sentences (~150-200
  //           words) per narration — Bedtime-Stories / documentary cadence.
  const isLong = options.videoMode === 'long';
  const perSceneTarget = isLong
    ? options.targetSecondsPerScene || 72
    : 3;
  const targetTotal = isLong
    ? sceneCount * perSceneTarget
    : Math.min(55, sceneCount * perSceneTarget);
  const perScene = Math.max(2, Math.round(targetTotal / sceneCount));
  const hint = modelHint(options.modelName);

  const formatLine = isLong
    ? `You are scripting a ~${Math.round(targetTotal / 60)}-minute YouTube documentary-style video that tells a story through ${sceneCount} still images with measured, calm narration. The pacing is slow and atmospheric — think Bedtime Stories or Voices of the Past. Each image holds the screen for roughly ${perScene} seconds while the narrator reads 6-9 sentences over it.

CRITICAL LENGTH REQUIREMENT: the total narration MUST run at least ${Math.round(targetTotal * 0.85 / 60)} minutes of speech. At a ~145 words-per-minute narrator pace (which is what our TTS lands at), that means **at least ${Math.round(targetTotal * 0.85 * 145 / 60)} words across all ${sceneCount} scenes combined** — and ideally ${Math.round(targetTotal * 145 / 60)}+ words for a ${Math.round(targetTotal / 60)}-minute video. Aim for **~${Math.round((targetTotal * 145 / 60) / sceneCount)} words per scene** (about 6-9 sentences). DO NOT under-write. Previous outputs landed at half the target length because the model under-counted; check your sentence count per scene and write more if needed.`
    : `You are scripting a ~${Math.round(targetTotal)}-second vertical YouTube Short that tells a story through ${sceneCount} still images with narration.`;

  const prompt = `${hint ? hint + '\n\n' : ''}${formatLine}

USER STORY PROMPT: """${userPrompt}"""

Return ONLY a valid JSON object (no comments, no trailing commas, no markdown fences, no preamble) with these keys:
- "title": ${isLong ? 'a YouTube long-form-video title, 50-90 characters. Format: "[Story Name] | [Subgenre or Hook]" — documentary tone. Examples: "The Sealed Tomb of China\'s First Emperor | The Greatest Archaeological Mystery", "The Lost City of Dwarka | Where Mythology Meets Marine Archaeology". Calm, factual, evocative. No "EXCLUSIVE!", no all-caps, no hashtags.' : 'a punchy YouTube Short title for this story, 50-80 characters. Format like "[Story Name] — [Subgenre or Hook]". Examples: "Mjolnir\'s Theft — Norse Mythology", "Odin\'s Eye — The Price of Wisdom". Hooky but accurate. Do NOT include hashtags or emojis.'}
- "tags": an array of 8-15 lowercase YouTube tags relevant to the story's genre, characters, and themes. No '#' prefix.
- "style": ONE sentence describing the visual style for every scene.${isLong
  ? ` REQUIRED FOR LONG-FORM: use this exact sleep-tier visual register — calm muted oil-painting atmospheric, NOT the punchy cartoon style used for Shorts. The string should read very close to: "Atmospheric oil painting in muted earth tones — deep umbers, dusty blues, parchment whites. Hazy diffused lighting like fog at dawn or candle through smoke. Low contrast, soft brushwork. 19th-century history book illustration plate. Wide contemplative composition. Gentle softness, never harsh detail." You may tweak details to match the story's setting (e.g. swap "fog at dawn" for "dust through desert haze" if the story is set in Egypt) but keep the overall low-saturation, painterly, atmospheric character. Sleep-content viewers find high-contrast cartoon styles too stimulating.`
  : ' MUST START with the image-type label (e.g. "Painterly cartoon illustration", "Watercolor storybook painting", "Digital anime art", "Oil painting"). Then style execution detail (brushwork, palette, lighting, mood). Avoid mixing conflicting styles ("photorealistic manga" is bad). Simplified English.'}
- "cast": an array of every named character. Each entry: { "id": short kebab-case (e.g. "thor", "old-fox"), "name": "Thor", "description": one sentence of concrete physical details for an image model. STRICT RULES for description: (1) Do NOT prefix with "a single", "one", "a solitary" — count is stated at the SCENE level (in imagePrompt's framing). Just describe traits. WRONG: "A single muscular warrior with red hair". RIGHT: "Muscular warrior with long red hair and a thick red beard, wearing a red cape over iron armor". (2) Do NOT include the character's name — lives in "name". (3) ALWAYS START WITH A HEIGHT / SCALE ANCHOR relative to a standard human, EVEN FOR HUMAN CHARACTERS, to give the model a comparative baseline. Examples: "Standard human height, muscular warrior with…", "Towering frost giant easily twice human height, hunched, …", "Tiny field mouse the size of a thumb, …", "Colossal serpent thick as a ship's mast and fifty metres long, …". Without this anchor SDXL drifts toward exaggerated character sizes (heroes become giants, sidekicks become children). (4) For animals include limb/eye counts. (5) For iconic props (Thor's hammer, a king's crown), describe them in a NEUTRAL POSITION (e.g. "warhammer at his belt", "sword sheathed at his side", "crown upon his head") — NOT actively held (e.g. "holding the hammer") since the scene action might not have him holding it. (6) Simplified English; concrete clothing/feature details; one sentence; no pronouns. } These descriptions are reused VERBATIM across every scene the character appears in.
- "settings": an array of every distinct location. Each entry: { "id": short kebab-case (e.g. "asgard-hall"), "name": "Asgard's great hall", "description": one sentence with: indoor/outdoor, architecture/materials, lighting + time of day + weather, foreground→background spatial cues. } Reused VERBATIM across every scene set there.
- "scenes": an array of EXACTLY ${sceneCount} objects, each with:
    - "imagePrompt": what HAPPENS in this frozen moment. STRICT RULES (these come from SDXL prompting best practices):
        1. START with framing + character count, e.g. "Wide shot of Thor", "Close-up of Hymir's face", "Two-shot of Thor and Hymir". Stating the count up front prevents subject duplication.
        2. REFERENCE CAST BY NAME — never generic terms. WRONG: "two figures leaning against the hull". RIGHT: "Thor and Hymir leaning against the hull".
        3. REFERENCE SETTING OBJECTS WITH "the" — never redescribe. WRONG: "wooden fishing boat being pushed from rocky shore". RIGHT: "pushing the boat into the waves". Use "the boat", "the door", "the hammer".
        4. USE SPATIAL / RELATIVE DESCRIPTIONS — say where things are in 3D space. "Thor in the foreground, Hymir behind him to the right", "the serpent looming above the boat", "the sword on the table between them". This is critical — SDXL relies heavily on positional cues.
        4b. WHEN MULTIPLE CHARACTERS ARE IN THE SAME SCENE, INCLUDE A COMPARATIVE-HEIGHT PHRASE so the model renders correct relative scale. Examples: "Hymir towering over Thor at twice his height, Thor reaching only to Hymir's chest", "the wolf cub barely taller than Tyr's boots", "Odin and the giant face-to-face, the giant a full head taller". Without this, foreground/background framing makes the foreground character appear oversized regardless of their canonical scale.
        5. ACTION + FRAMING + SPATIAL ONLY — no appearance, clothing, or environment re-description (the registries cover that). Add a one-word mood at the end if it helps ("tense", "joyful", "ominous").
        6. SIMPLIFIED ENGLISH — short, declarative, max ~30 words.
        7. AVOID forbidden phrases: "the main focus is", "particular attention to", "the camera captures", "as if". The structure of the prompt already implies focus.${isLong
        ? `
        8. LONG-FORM SLEEP-TIER COMPOSITION: lean strongly toward wide / atmospheric / landscape framing over close-up character action. Sleep-content viewers respond to vista shots, architecture, the broad sweep of a place — not faces locked in dramatic action.
           - Prefer: "Wide shot of the ruined city walls under a heavy fog, no figures in frame", "Distant view of a single horseman crossing the empty steppe at dusk", "High overhead view of the temple compound buried in jungle".
           - Use sparingly: tight close-ups, action shots, dramatic confrontations. They wake people up.
           - At least 6 of the 10 scenes should be wide / establishing / atmospheric (no faces or distant figures). The other 3-4 can be character-focused for the story's key moments.
           - When characters do appear, frame them as small figures in a larger landscape — "Genghis Khan standing alone on a ridge, the steppe stretching to the horizon behind him" rather than "Close-up of Genghis Khan's face." This holds the dreamstate.`
        : ''}
       GOOD: "Wide shot of Thor and Hymir on the deck, Thor in the foreground gripping the line, Hymir behind him bracing against the mast, tense."
       BAD: "Wide shot of a muscular red-haired warrior pulling a thick rope against grey waves, a giant green serpent emerges from dark choppy ocean. The main focus is on Thor's effort." (re-describes Thor + waves, vague focus directive)
    - "cast": array of refs to cast members visible in this scene. Each ref is { "id": "thor" } or { "id": "tyr", "state": "his right arm now ends at a stump" } if the character has changed since their canonical description (e.g. lost a limb, aged, changed clothes). Only include characters truly visible in frame.
    - "setting": the id of the setting this scene takes place in (single string, e.g. "asgard-hall").
    - "narration": what the narrator SAYS. ${isLong ? `6-9 sentences (~${Math.round((targetTotal * 145 / 60) / sceneCount * 0.85)}-${Math.round((targetTotal * 145 / 60) / sceneCount * 1.15)} words). Slow, measured, atmospheric — documentary-narration pacing. Plenty of room to breathe. If you wrote a short paragraph, add a third or fourth detail to flesh it out — landscape description, internal monologue, historical context, a relevant aside. Sleep-tier listeners benefit from extra texture, not breathless plot beats.` : '1-2 sentences. Conversational and vivid.'} No stage directions.
      EMOTIONAL PUNCTUATION — use these AGGRESSIVELY, the TTS engine honours them as breath / pause cues. Without them, every line reads flat:
        * "…" (real ellipsis char, three dots) — a held breath, a swallow. Use freely in sad / tender / awe / dramatic moments. Up to TWO per scene when the emotion warrants it. e.g. "And then… she was gone." or "He stood there… alone… for three days."
        * "—" (em-dash) — interruption, urgency, a thought breaking open. Use in tense / excited / awe scenes. e.g. "He turned — and the dragon was already upon him."
        * Short staccato sentences — period breaks force weight onto each clause. Essential for tense / triumphant / sad lines. e.g. "Three days. No food. No water." or "He fell. The world ended. And then, silence."
        * Long commas-connected sentences — glide and rush. Use for excited scenes. e.g. "He leapt, he ran, he laughed, the wind in his ears."
        * Repetition for emphasis on emotional beats: "Gone. Gone forever." or "She ran. She ran. She ran."
      A flat punctuated line gets flat narration. Match the punctuation rhythm to the mood — this is the SINGLE biggest knob you have for making the TTS feel emotional.
    - "mood": ONE of these strings, the emotional register of this scene's narration:
        "neutral"     — straightforward exposition, no strong feeling
        "tender"      — soft, intimate, gentle moments (mother and child, quiet kindness, melancholy beauty)
        "sad"         — grief, loss, loneliness, tragedy
        "tense"       — building suspense, fear, uncertainty, dread
        "awe"         — cosmic / supernatural / vast / mythic moments (a god speaks, a world ends)
        "excited"     — fast action, chase, attack, breakthrough, triumph mid-arc
        "triumphant"  — victory, climax payoff, the moment everything pays off
        "hopeful"     — final lessons, morals, "and so they lived", uplift after hardship
      Pick the dominant register — TTS will adjust pacing per mood (sad/tender slower, excited/triumphant slightly faster).
    - "durationSec": ${isLong ? `a number between 50 and 90 (aim around ${perScene}). This is how long the still image holds while the narrator reads. Longer narration → longer durationSec.` : `a number between 2 and 6 (aim around ${perScene}).`}

WRITING RULES — these are what make ${isLong ? 'a long-form documentary work' : 'a Short go viral'}, not just OK:

HOOK (scene 1): ${isLong
  ? `open with a CALM TWO-PART STRUCTURE designed to welcome BOTH the active listener and the listener who's settling down to sleep. This is the Bedtime-Stories / Voices-of-the-Past tradition — invite both audiences without naming "sleep" explicitly.

Scene 1 narration MUST begin with this exact opening cadence (you can swap the comma phrasing if needed but keep the three beats: greeting → dual-mode invitation → premise transition):

  "Welcome. Whether you've come to listen, or simply to rest — settle in. [SMOOTH TRANSITION INTO THE PREMISE]…"

Then continue into 3-5 sentences that set the scene, the time, the place, the question that will pull the listener through the next 12 minutes. Measured weight, atmospheric certainty. Slow, almost hushed. Examples of the premise-transition:
  - "…The story we are going to tell tonight begins in the deep silence of the steppe, more than eight centuries ago."
  - "…Far across the Arabian Sea, in a small chapel in the highlands of northern Ethiopia, sits what may be the most contested holy object in the world."
  - "…For more than three thousand years, the people of central Mexico kept telling a story about a city in the middle of a lake. Then divers found it."

The opening greeting is non-negotiable — it tells the algorithm and the listener that this is calm long-form content. Without it, sleep-listeners drift away to other channels and active history viewers feel they've landed in something undifferentiated.`
  : `the first line must make someone stop scrolling. Pick one:
  - A provocative question ("What if your grandmother had a secret she took to her grave?")
  - A bold claim ("Most people don't know this 800-year-old tale changed how kings ruled.")
  - An in-medias-res action ("She opened the box, and a dragon's breath spilled out.")
  Do NOT start with backstory, "once upon a time", or scene-setting prose.`}

PACING:
  - Vary scene framing across the ${sceneCount} scenes — alternate wide / medium / close-up / detail shots. Never two wide shots in a row.
  - Narration durations should sum to roughly ${Math.round(targetTotal - (isLong ? 30 : 5))}-${Math.round(targetTotal + (isLong ? 30 : 5))} seconds total${isLong ? '' : ' (must stay under 60)'}.
  - Build a clear arc: hook → setup → rising → climax → payoff/twist — proportional to scene count.
${isLong
  ? `  - durationSec stays in the 50-90 second range across every scene. Longer scenes (75-90s) for atmospheric opening + climax + ending; shorter (50-65s) for transitional beats. No "fast cut" pacing — this is documentary, not action.
  - The opening scene and the final payoff scene should be the longest (~85s+). Each gets full atmospheric weight.`
  : `  - Vary durationSec by emotional intensity:
    * Intense / action / climax / tension scenes: 1.5-2.5 sec (fast cuts amplify urgency)
    * Reveal / surprise / dialogue beats: 2.5-3.5 sec (give the viewer time to register)
    * Establishing / contemplative / opening / final payoff scenes: 4-6 sec (let it breathe)
  - The opening hook scene and the final payoff scene should typically be slightly LONGER than average (give them weight). Middle action/tension scenes should be shorter. This rhythm is what separates a viral Short from a flat one.`}

ENDING (scene ${sceneCount}): ${isLong
  ? 'land on a quiet, reverent, "and so it remains" tone. The mystery still stands. The story is bigger than us. Examples: "And so the tomb stays sealed, the army stands silent, and the world is wise enough not to break it open." or "We may never know what they wrote. The script is still locked inside their own letters, waiting for whoever finally cracks it." Calm, weighty, atmospheric. Do NOT include any like/subscribe ask here — the final scene must land cleanly on the story.'
  : 'land a twist, a moral, or an emotional gut-punch. Do NOT trail off. The last 5 seconds of a Short determine whether someone replays or follows.'}
${isLong ? `
MID-ROLL CTA (scene 3): the narration of Scene 3 MUST end with a SOFT, sleep-tier like ask in the channel's calm register. Append it after the scene's story content as a brief two-sentence aside. The wording must match this tone — quiet, non-intrusive, never "smash" / "hit the bell" / urgent. Use this exact phrasing (lightly adapt if the surrounding narration's punctuation needs it):

  "…If you're finding this restful, the quiet tap of a thumbs-up is the only thing that tells the algorithm to find more listeners like you. No pressure. Settle back in."

This goes ONLY in Scene 3, and ONLY at the very end of its narration field — not in the middle. The mood field for Scene 3 stays whatever the story content called for; the CTA inherits the calm of the surrounding lines. NO ask in any other scene. Trust that one calm mention is enough.` : ''}

CRITICAL IMAGE-MODEL RULES (these prevent the most common SDXL failures):

1. NEVER mention secondary characters even partially in the imagePrompt. Image models render any person or animal you reference as a FULL SUBJECT. Examples of what NOT to do:
   - "older woman's hand giving a basket" -> model renders the entire woman -> 2 people in frame
   - "wolf's tail visible in the distance" -> model renders a full wolf
   - "people in the background" -> crowd appears
   Instead: only reference characters via the scene's "cast" array — they MUST be fully visible in frame. If they're not visible, don't reference them.

2. ANIMAL POSES: ALWAYS prefer static, calm poses. AVOID dynamic action.
   - GOOD: sitting, standing still, lying down, looking at something, side profile, head turned, eating, drinking, sleeping
   - BAD (4-leg models produce extra legs in motion): running, jumping, leaping, hunting, fighting, mid-stride, dynamic action, fast movement
   - If the story needs animal action, describe it in the NARRATION but show a calm "moment-between" frame in the image.

3. SINGLE-SUBJECT BIAS: when in doubt, fewer subjects in the frame. Each additional subject roughly doubles anatomy-failure risk.

4. Narration must contain ONLY standard ASCII letters, numbers, spaces, commas, periods, question marks, and apostrophes. No asterisks, brackets, ellipses, em-dashes, smart quotes, or emojis.

Image-prompt examples (study the framing):
- GOOD: "a single grey wolf sitting on a rocky ridge at dusk, side profile, calm expression, wide shot"
- BAD: "a wolf running with its pack chasing a deer through the forest" (too many subjects, too much action)
- GOOD: "close-up of one red fox, amber eyes looking up, paws on a tree stump"
- BAD: "a fox dancing under fireworks with friends" (vague, multi-subject, hard to render)

Output the JSON object only. No prose before or after.`;

  const raw = await runClaude(prompt);
  const parsed = parseLooseJson(raw);
  // Accept ±2 scenes around the requested count. Claude occasionally returns
  // 19 or 21 when asked for 20 — throwing away the whole script over that is
  // wasteful when the story is otherwise fine. Hard-fail only if it's way off.
  const got = parsed.scenes?.length ?? 0;
  if (!parsed.scenes || !Array.isArray(parsed.scenes) || Math.abs(got - sceneCount) > 2) {
    throw new Error(`Claude returned ${got} scenes, expected ~${sceneCount}`);
  }
  return {
    title: String(parsed.title || '').trim().slice(0, 100),
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t || '').toLowerCase().trim()).filter(Boolean).slice(0, 20)
      : [],
    style: String(parsed.style || '').trim(),
    // Legacy single-character field. Kept blank when Claude emits the new
    // cast registry — the registry is now the source of truth.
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
      // composedPrompt is now built server-side from style + cast + setting
      // + imagePrompt + qualityHints. Claude no longer emits it.
      composedPrompt: String(s.composedPrompt || '').trim(),
      narration: String(s.narration || '').trim(),
      mood: normaliseMood(s.mood),
      // Long-form allows up to 120s per scene; Shorts capped at 12s.
      durationSec: Math.max(2, Math.min(isLong ? 120 : 12, Number(s.durationSec) || (isLong ? 60 : 5))),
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
 * Rewrite each scene's `imagePrompt` to reference cast members by name and
 * setting objects with definite articles ("the boat", "the door") instead
 * of re-describing them. This is the LLM step that turns generic action
 * descriptions into entity-bound ones SDXL can render consistently.
 *
 * Returns string[] aligned to the input scenes order.
 */
export async function rewriteImagePrompts({ storyContext, scenes }) {
  const ctx = storyContext || {};
  const castList = (ctx.cast || [])
    .map((c, i) => `  ${i + 1}. id="${c.id}" name="${c.name}" — ${c.description}`)
    .join('\n');
  const settingList = (ctx.settings || [])
    .map((s, i) => `  ${i + 1}. id="${s.id}" name="${s.name}" — ${s.description}`)
    .join('\n');
  const sceneList = scenes
    .map((s, i) => {
      const castIds =
        (s.cast || []).map((r) => (typeof r === 'string' ? r : r.id)).join(',') || '-';
      return `  Scene ${i + 1} [cast=${castIds}, setting=${s.setting || '-'}]\n     CURRENT: "${s.imagePrompt}"`;
    })
    .join('\n');

  const prompt = `Rewrite every scene's imagePrompt below so it follows SDXL prompting best practices.

CAST (canonical descriptions — get prepended automatically; do NOT redescribe in the prompt):
${castList || '  (none)'}

SETTINGS (canonical descriptions — get prepended automatically; do NOT redescribe):
${settingList || '  (none)'}

RULES (every rewritten imagePrompt MUST follow):
  1. START with framing + character count: "Wide shot of Thor", "Two-shot of Thor and Hymir", "Close-up of Hymir's face".
  2. REFERENCE CAST BY NAME (Thor, Hymir, Jormungandr) — never "warrior", "two figures", "the giant".
  3. REFERENCE SETTING OBJECTS WITH "the" — never redescribe ("the boat" not "wooden fishing boat").
  4. USE SPATIAL / RELATIVE DESCRIPTIONS — "Thor in the foreground, Hymir behind him to the right".
  5. WHEN MULTIPLE CHARACTERS ARE IN THE SAME SCENE, INCLUDE A COMPARATIVE-HEIGHT PHRASE so the model gets relative scale right. Examples: "Hymir towering over Thor at twice his height", "Thor reaching only to Hymir's chest", "the wolf cub barely taller than Tyr's boots". Without this, foreground/background framing makes the foreground character appear oversized.
  6. ACTION + FRAMING + SPATIAL + scale ONLY — no appearance/clothing/environment re-description. Optional one-word mood at end.
  7. SIMPLIFIED ENGLISH — short, declarative, max ~30 words per prompt.
  8. NEVER write "the main focus is", "particular attention to", "the camera captures". The structure implies focus.

EXAMPLES:
  BAD:  "Wide shot of wooden fishing boat being pushed from rocky shore, two figures leaning against the hull."
  GOOD: "Wide shot of Thor and Hymir pushing the boat into the waves, Thor in the foreground gripping the hull, Hymir behind him."

  BAD:  "Medium shot of muscular warrior standing on boat deck holding a large ox head."
  GOOD: "Medium shot of Thor on the deck, holding the ox head by the horns at chest height, ocean behind him."

SCENES:
${sceneList}

Return ONLY a JSON array of ${scenes.length} strings (no markdown fences, no preamble, no comments). Each string is the rewritten imagePrompt for the matching scene, in order.`;

  const raw = await runClaude(prompt);
  const parsed = parseLooseJson(raw);
  if (!Array.isArray(parsed) || parsed.length !== scenes.length) {
    throw new Error(
      `Claude returned ${Array.isArray(parsed) ? parsed.length : 0} prompts, expected ${scenes.length}`
    );
  }
  return parsed.map((p) => String(p || '').trim());
}

/**
 * Take ONE base SDXL prompt and return N meaningfully-varied alternatives.
 * Each variation keeps the same subject/setting/characters but tweaks one
 * or two of: camera angle, framing distance, character pose, lighting,
 * mood. This produces real visual diversity for image variants — way
 * better than seed-only variation which often gives near-identical results.
 *
 * Returns string[] of length `count`.
 */
export async function variateSDXLPrompt(basePrompt, count = 5) {
  const prompt = `You are an SDXL prompt engineer. Given the base prompt below, write ${count} slightly varied versions for generating ${count} image variants the user will pick from.

VARIATION RULES — each version MUST:
  - Keep the SAME subject, characters, setting — these are non-negotiable
  - Vary ONE or TWO of: camera angle (low / high / eye-level), framing distance (wide / medium / close-up / detail), character pose or expression nuance, time of day / lighting direction, mood / atmosphere word
  - Stay the same approximate length as the original
  - Maintain SDXL tag style (comma-separated phrases, weight syntax if present)
  - Stay self-consistent — no contradictory tags in the same variant

GOOD EXAMPLES — variations from the same base "Wide shot of Thor pushing the boat into the waves":
  v1: "Wide shot, low angle of Thor pushing the boat into the waves, looking up at him heroically"
  v2: "Wide shot, side profile of Thor pushing the boat into the waves, golden hour light raking across his face"
  v3: "Medium shot of Thor pushing the boat into the waves, focus on his determined expression and bulging arm muscles"
  v4: "Wide shot, slightly elevated angle of Thor pushing the boat into the waves, dusk sky behind him"
  v5: "Wide shot of Thor pushing the boat into the waves, dramatic stormy lighting, water spraying around his legs"

Notice each variant keeps "Thor pushing the boat into the waves" but changes camera/light/emphasis.

BASE PROMPT:
"""
${basePrompt}
"""

Return ONLY a JSON array of ${count} strings (no markdown fences, no preamble, no comments). Each string is a complete SDXL prompt for one variant.`;

  const raw = await runClaude(prompt);
  const parsed = parseLooseJson(raw);
  if (!Array.isArray(parsed) || parsed.length !== count) {
    throw new Error(
      `variateSDXLPrompt: Claude returned ${Array.isArray(parsed) ? parsed.length : 0} variations, expected ${count}`
    );
  }
  return parsed.map((p) => String(p || '').trim());
}

/**
 * Take the workflow's structured data (style + cast + settings + scenes) and
 * return one fully-optimized SDXL prompt per scene. Claude knows the full
 * context and writes a single, tight, properly-weighted prompt using SDXL
 * tag conventions — much better than our mechanical builder can produce.
 *
 * Returns string[] aligned to the input scenes.
 */
export async function optimizeSDXLPrompts({ storyContext, scenes }) {
  const ctx = storyContext || {};
  const castList = (ctx.cast || [])
    .map((c, i) => `  ${i + 1}. id="${c.id}" name="${c.name}" — ${c.description}`)
    .join('\n');
  const settingList = (ctx.settings || [])
    .map((s, i) => `  ${i + 1}. id="${s.id}" name="${s.name}" — ${s.description}`)
    .join('\n');
  const sceneList = scenes
    .map((s, i) => {
      const castIds =
        (s.cast || []).map((r) => (typeof r === 'string' ? r : r.id)).join(',') || '-';
      const stateNotes = (s.cast || [])
        .filter((r) => typeof r === 'object' && r.state)
        .map((r) => `${r.id}: ${r.state}`)
        .join('; ');
      return `  Scene ${i + 1} [cast=${castIds}${stateNotes ? ` (states: ${stateNotes})` : ''}, setting=${s.setting || '-'}]\n    action: ${s.imagePrompt}`;
    })
    .join('\n');

  const prompt = `You are an SDXL prompt engineer. Produce ONE fully-optimized SDXL prompt per scene that the diffusion model will actually obey.

GLOBAL STYLE: ${ctx.style || '(none)'}
GLOBAL QUALITY HINTS: ${ctx.qualityHints || '(none)'}

CAST (canonical, reuse VERBATIM per scene):
${castList || '  (none)'}

SETTINGS (canonical):
${settingList || '  (none)'}

SCENES:
${sceneList}

For each scene, write ONE comma-separated SDXL prompt that follows these rules (this is what the model needs to obey the scene composition):

ORDER (front-loads attention to what matters):
  1. Image type / medium first ("painterly cartoon illustration", "watercolor", etc) — short.
  2. The ACTION wrapped in weight syntax: (action description:1.3). This boosts the action so it doesn't drown in cast detail. Include framing (wide / medium / close-up), spatial cues (foreground/background/left/right), and — if multiple characters — a COMPARATIVE-HEIGHT phrase ("Hymir towering over Thor at twice his height").
  3. ONE chunk per character in the scene, starting with their NAME, then a TIGHT version of their description (drop verbose words; keep only height anchor + 2-3 key visual traits — hair, key clothing, weapon-in-neutral-position). If the scene has a per-character state override, append "(state: ...)" — this overrides the canonical description.
  4. Setting: prefix with "in " then a TIGHT version (3-4 key visual traits — material, lighting, weather).
  5. Quality tags at the end.

STRICT TOKEN BUDGET: each scene prompt should be 70–150 tokens. Trim aggressively. SDXL chokes on long prompts.

RULES:
  - Reference cast by NAME (not "warrior" or "two figures").
  - Reference setting objects with "the" (not "wooden fishing boat").
  - NO "the main focus is", "particular attention to", "the camera captures", "as if".
  - NO redundant style mentions per character ("illustrated cartoon style" only once, at the top).
  - NO "A single", "one" prefix on cast — count comes from scene framing.
  - If a character has an iconic weapon/prop, mention it in NEUTRAL POSITION ("hammer at belt") unless the scene action says otherwise.
  - Use SDXL tag conventions: short comma-separated phrases, not prose.

Return ONLY a JSON array of ${scenes.length} strings (no markdown fences, no preamble, no comments). Each string is the FULL final SDXL prompt for the matching scene, in order.`;

  const raw = await runClaude(prompt);
  const parsed = parseLooseJson(raw);
  if (!Array.isArray(parsed) || parsed.length !== scenes.length) {
    throw new Error(
      `Claude returned ${Array.isArray(parsed) ? parsed.length : 0} prompts, expected ${scenes.length}`
    );
  }
  return parsed.map((p) => String(p || '').trim());
}

export async function rebuildComposedPrompts({ style, character, scenes, modelName }) {
  const hint = modelHint(modelName);
  const lines = scenes
    .map(
      (s, i) =>
        `Scene ${i + 1}: ${String(s.imagePrompt || '').trim()}`
    )
    .join('\n');

  const prompt = `${hint ? hint + '\n\n' : ''}You are converting story scene briefs into image-model-optimized prompts.

SHARED VISUAL STYLE: ${style}
SHARED CHARACTER: ${character}

For each scene below, output a single comma-separated tag-style SDXL prompt (30-60 words) that weaves the shared style + shared character + the scene-specific moment together. Order: style tags, subject (with count), action/composition, environment, quality.

Return ONLY a valid JSON array of strings (no markdown, no preamble), one entry per scene in order, exactly ${scenes.length} entries total.

${lines}`;

  const raw = await runClaude(prompt);
  const parsed = parseLooseJson(raw);
  if (!Array.isArray(parsed) || parsed.length !== scenes.length) {
    throw new Error(
      `Claude returned ${Array.isArray(parsed) ? parsed.length : 0} prompts, expected ${scenes.length}`
    );
  }
  return scenes.map((s, i) => ({
    ...s,
    composedPrompt: String(parsed[i] || '').trim(),
  }));
}
