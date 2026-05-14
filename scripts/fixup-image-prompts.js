#!/usr/bin/env node
/**
 * One-off: ask Claude to rewrite every scene's `imagePrompt` in a workflow
 * so it references cast by NAME and setting objects with "the" (instead of
 * re-describing them). Saves the new prompts via patchWorkflow — the
 * server's auto-rebuild handles regenerating composedPrompt + marking
 * affected images as stale.
 *
 * Usage:  node scripts/fixup-image-prompts.js <workflow-id>
 */
import { spawn } from 'node:child_process';

const API = 'http://localhost:3100';
const wfId = process.argv[2];
if (!wfId) {
  console.error('Usage: node scripts/fixup-image-prompts.js <workflow-id>');
  process.exit(1);
}

function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    const p = spawn('claude', [
      '-p',
      prompt,
      '--model',
      'sonnet',
      '--output-format',
      'text',
    ]);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`claude ${code}: ${err.slice(-400)}`));
    });
  });
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${API}${path}`, opts);
  if (!res.ok) throw new Error(`${method} ${path} ${res.status}: ${await res.text()}`);
  return res.json();
}

function parseLooseJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\[[\s\S]*\]/);
  if (m) return JSON.parse(m[0]);
  throw new Error('could not parse JSON');
}

async function main() {
  const all = await api('GET', '/api/workflows');
  const w = all.find((x) => x.id === wfId);
  if (!w) throw new Error(`workflow ${wfId} not found`);

  const ctx = w.storyContext || {};
  const scenes = w.storyScenes || [];
  const castList = (ctx.cast || []).map((c, i) => `  ${i + 1}. id="${c.id}" name="${c.name}" — ${c.description}`).join('\n');
  const settingList = (ctx.settings || []).map((s, i) => `  ${i + 1}. id="${s.id}" name="${s.name}" — ${s.description}`).join('\n');
  const sceneList = scenes
    .map((s, i) => {
      const castIds = (s.cast || []).map((r) => (typeof r === 'string' ? r : r.id)).join(',') || '-';
      return `  Scene ${i + 1} [cast=${castIds}, setting=${s.setting || '-'}]\n     CURRENT: "${s.imagePrompt}"`;
    })
    .join('\n');

  const prompt = `You will rewrite the imagePrompt for every scene of this story so it follows three strict rules.

CAST (each referenced by name):
${castList}

SETTINGS (each contains canonical descriptions of objects/locations):
${settingList}

RULES (every rewritten imagePrompt MUST follow):
  1. REFERENCE CAST BY NAME — never generic terms like "warrior", "two figures", "the giant". WRONG: "muscular warrior standing on boat deck". RIGHT: "Thor standing on the boat deck".
  2. REFERENCE SETTING OBJECTS WITH "the" — never redescribe. WRONG: "wooden fishing boat pushed onto rocky shore". RIGHT: "pushing the boat onto the shore".
  3. ACTION + FRAMING ONLY — no appearance/environment re-description. Keep camera framing words (wide / medium / close-up / detail / over-the-shoulder).
  Keep them roughly the same length. Preserve the original intent of each shot.

SCENES TO REWRITE:
${sceneList}

Return ONLY a JSON array of ${scenes.length} strings (no markdown fences, no preamble). Each string is the rewritten imagePrompt for the matching scene, in order. Example output: ["Wide shot, Thor and Hymir leaning against the hull as they push the boat into the waves.", "Close-up of Hymir's face, brow furrowed."]`;

  console.error(`[fixup] asking Claude to rewrite ${scenes.length} imagePrompts for "${ctx.title}"…`);
  const raw = await runClaude(prompt);
  const newPrompts = parseLooseJson(raw);
  if (!Array.isArray(newPrompts) || newPrompts.length !== scenes.length) {
    throw new Error(`Claude returned ${Array.isArray(newPrompts) ? newPrompts.length : 0} prompts, expected ${scenes.length}`);
  }

  console.error('[fixup] applying patch…');
  const updatedScenes = scenes.map((s, i) => ({
    ...s,
    imagePrompt: String(newPrompts[i] || '').trim(),
  }));
  const updated = await api('PATCH', `/api/workflows/${wfId}`, {
    storyScenes: updatedScenes,
  });

  console.error('[fixup] done. Sample of changes:');
  for (let i = 0; i < Math.min(scenes.length, 3); i++) {
    console.error(`\nScene ${i + 1}:`);
    console.error(`  was: ${scenes[i].imagePrompt}`);
    console.error(`  now: ${updatedScenes[i].imagePrompt}`);
  }
  console.error(`\n${scenes.length} scenes updated on workflow ${wfId}.`);
  console.error('Images are now marked stale where references changed — re-roll on the ImagesStage when ready.');
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
