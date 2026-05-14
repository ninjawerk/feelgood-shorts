#!/usr/bin/env node
/**
 * One-off retry of just the Baldr story after the ±2 scene tolerance fix.
 * Same logic as run-batch.js but a single workflow.
 */
import fs from 'node:fs';

const API = 'http://localhost:3100';
const PROFILE_ID = '42de1b4a-a7cc-4f40-989d-6a65eaeb5ae3';
const LOG_PATH = '/tmp/batch.log';
const POLL_MS = 5000;

const STORY = {
  title: 'The Death of Baldr',
  prompt:
    "Baldr, the brightest and most beloved of the gods, begins having dreams of his own death. His mother Frigg travels the world and makes every plant, every animal, every stone, every metal swear an oath never to harm her son. But she overlooks one tiny plant: mistletoe. Loki, ever the trickster, crafts a dart from mistletoe and tricks Baldr's blind brother Hodr into throwing it. Baldr falls. The gods weep. The end of the world has begun. Norse mythology. Painterly cartoon style. Tragic and foreboding.",
};

const log = (m) => {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  fs.appendFileSync(LOG_PATH, line + '\n');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${API}${path}`, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${path} ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json();
}

async function getWorkflow(id) {
  const list = await api('GET', '/api/workflows');
  return list.find((w) => w.id === id);
}

async function waitForStatus(workflowId, targetStatuses, maxMinutes = 60) {
  const deadline = Date.now() + maxMinutes * 60 * 1000;
  let lastProgress = -1;
  let lastLabel = '';
  while (Date.now() < deadline) {
    const w = await getWorkflow(workflowId);
    if (!w) throw new Error(`workflow ${workflowId} disappeared`);
    if (w.status === 'failed') throw new Error(`workflow failed: ${w.error || 'unknown error'}`);
    if (targetStatuses.includes(w.status)) return w;
    const pct = w.progress?.percent ?? -1;
    const label = w.progress?.label ?? '';
    if (Math.abs(pct - lastProgress) >= 5 || label !== lastLabel) {
      log(`    ${w.status} · ${label} (${Math.round(pct)}%)`);
      lastProgress = pct;
      lastLabel = label;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`timed out after ${maxMinutes} min`);
}

async function main() {
  log(`\n=== RETRY [5/5] ${STORY.title} ===`);
  const created = await api('POST', '/api/workflows', {
    profileId: PROFILE_ID,
    prompt: STORY.prompt,
    sourceMode: 'story',
  });
  log(`  created: ${created.id}`);

  log(`  ⏳ writing script…`);
  await waitForStatus(created.id, ['script-ready'], 5);
  log(`  ✓ script ready`);

  log(`  ⏳ generating images + narration…`);
  await api('POST', `/api/workflows/${created.id}/start-prep`);
  await waitForStatus(created.id, ['ready'], 90);
  log(`  ✓ assets ready`);

  log(`  ⏳ rendering final mp4…`);
  await api('POST', `/api/workflows/${created.id}/approve`);
  const done = await waitForStatus(created.id, ['done'], 15);
  log(`  ✓ DONE: ${done.outputUrl || '(no url)'}`);
}

main().catch((err) => {
  log(`FATAL: ${err.message}`);
  process.exit(1);
});
