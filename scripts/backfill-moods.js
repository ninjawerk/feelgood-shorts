#!/usr/bin/env node
/**
 * One-off: classify every scene's narration into a mood tag and write
 * ONLY scene.mood back to data/workflows.json. Nothing else is touched.
 *
 * Run:  node scripts/backfill-moods.js
 *       node scripts/backfill-moods.js --dry-run     # print, don't save
 *       node scripts/backfill-moods.js --only=ac1aa  # one workflow prefix
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const STORE = path.resolve('data/workflows.json');
const DRY = process.argv.includes('--dry-run');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);

const MOODS = [
  'neutral',
  'tender',
  'sad',
  'tense',
  'awe',
  'excited',
  'triumphant',
  'hopeful',
];
const MOOD_SET = new Set(MOODS);

function buildPrompt(narrations) {
  const numbered = narrations
    .map((n, i) => `  ${i + 1}. ${n.replace(/\s+/g, ' ').trim() || '(empty)'}`)
    .join('\n');
  return `You are tagging the emotional register of each line of a narrated short story.

For each numbered narration line below, pick ONE mood from this exact list:
  ${MOODS.join(', ')}

What each tag means:
  - neutral     straightforward exposition, no strong feeling
  - tender      soft, intimate, gentle moments (kindness, melancholy beauty, quiet devotion)
  - sad         grief, loss, loneliness, tragedy
  - tense       building suspense, fear, uncertainty, dread, danger
  - awe         cosmic / supernatural / vast / mythic moments (a god speaks, the universe trembles)
  - excited     fast action, chase, attack, breakthrough, mid-arc triumph
  - triumphant  victory, climax payoff, the moment everything lands
  - hopeful     final lessons, morals, uplift after hardship, "and so they lived"

Lines:
${numbered}

Output ONLY a valid JSON array of exactly ${narrations.length} lowercase strings, in the same order. No prose, no markdown fences, no comments.
Example: ["awe","tense","excited","sad","hopeful"]`;
}

async function callClaude(prompt) {
  const cli = process.env.CLAUDE_CLI_PATH || 'claude';
  const model = process.env.CLAUDE_SCRIPT_MODEL || 'sonnet';
  return new Promise((resolve, reject) => {
    const p = spawn(cli, ['-p', prompt, '--model', model], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`claude exit ${code}: ${err.slice(-200)}`));
      resolve(out.trim());
    });
  });
}

function extractJsonArray(text) {
  // Tolerate fenced or surrounded output.
  const stripped = text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const start = stripped.indexOf('[');
  const end = stripped.lastIndexOf(']');
  if (start < 0 || end < 0) throw new Error(`no JSON array in output: ${text.slice(0, 200)}`);
  return JSON.parse(stripped.slice(start, end + 1));
}

async function classifyWorkflow(w) {
  const scenes = w.storyScenes || [];
  if (!scenes.length) return [];
  const narrations = scenes.map((s) => s.narration || '');
  const prompt = buildPrompt(narrations);
  const raw = await callClaude(prompt);
  const arr = extractJsonArray(raw);
  if (!Array.isArray(arr) || arr.length !== narrations.length) {
    throw new Error(`expected ${narrations.length} moods, got ${arr.length}`);
  }
  return arr.map((m) => {
    const v = String(m || '').toLowerCase().trim();
    return MOOD_SET.has(v) ? v : 'neutral';
  });
}

async function main() {
  const raw = fs.readFileSync(STORE, 'utf8');
  const workflows = JSON.parse(raw);
  console.log(`Loaded ${workflows.length} workflows`);

  let touched = 0;
  for (const w of workflows) {
    if (w.sourceMode !== 'story') continue;
    if (ONLY && !w.id.startsWith(ONLY)) continue;
    const scenes = w.storyScenes || [];
    if (!scenes.length) continue;

    process.stdout.write(`\n[${w.id.slice(0, 8)}] ${scenes.length} scenes  classifying… `);
    let moods;
    try {
      moods = await classifyWorkflow(w);
    } catch (err) {
      console.log(`FAILED — ${err.message}`);
      continue;
    }
    console.log('done');
    // Mutate ONLY mood, in place. Everything else is untouched.
    for (let i = 0; i < scenes.length; i++) {
      scenes[i].mood = moods[i];
      console.log(`    scene ${i + 1}: ${moods[i].padEnd(11)} | ${(scenes[i].narration || '').slice(0, 90)}`);
    }
    touched++;
  }

  console.log(`\nTouched ${touched} workflow(s)`);
  if (DRY) {
    console.log('--dry-run set — nothing written.');
    return;
  }
  // Write back, preserving the original 2-space indentation that store.js uses.
  fs.writeFileSync(STORE, JSON.stringify(workflows, null, 2));
  console.log(`Wrote ${STORE}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
