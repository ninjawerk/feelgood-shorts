#!/usr/bin/env node
/**
 * Re-narrates audio for the 5 Norse mythology workflows from last night's
 * batch run. Picks up new pronunciations from data/pronunciations.json.
 * Images are NOT regenerated — only the audio + scene mp4s + final concat.
 */
import fs from 'node:fs';

const API = 'http://localhost:3100';
const LOG_PATH = '/tmp/batch.log';
const POLL_MS = 5000;

const WORKFLOWS = [
  { id: '24527bcb-e01c-450b-8518-d7a6ec45f3a6', title: "Mjolnir's Theft" },
  { id: '797deecc-9180-47ae-be79-f5c82ff29b62', title: 'The Binding of Fenrir' },
  { id: '0fa59d2c-94a3-49e2-adce-21fd16008cf7', title: "Sif's Golden Hair" },
  { id: 'fc56036e-b115-433d-908a-75ea8104686f', title: "Odin's Sacrifice at Mimir's Well" },
  { id: 'dba500aa-a424-4d40-b764-5f2c569455da', title: 'The Death of Baldr' },
];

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

async function waitForStatus(id, targetStatuses, maxMinutes = 30) {
  const deadline = Date.now() + maxMinutes * 60 * 1000;
  let lastLabel = '';
  while (Date.now() < deadline) {
    const w = await getWorkflow(id);
    if (!w) throw new Error('workflow disappeared');
    if (w.status === 'failed') throw new Error(w.error || 'workflow failed');
    if (targetStatuses.includes(w.status)) return w;
    const label = w.progress?.label || '';
    if (label && label !== lastLabel) {
      log(`    ${w.status} · ${label} (${Math.round(w.progress?.percent || 0)}%)`);
      lastLabel = label;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`timed out after ${maxMinutes} min`);
}

async function runOne(wf, i, n) {
  log(`\n=== [${i + 1}/${n}] re-narrate: ${wf.title} (${wf.id}) ===`);
  await api('POST', `/api/workflows/${wf.id}/rerender-audio`);
  const done = await waitForStatus(wf.id, ['done'], 20);
  log(`  ✓ DONE: ${done.outputUrl || done.outputPath || ''}`);
}

async function main() {
  log(`Re-narrate runner — ${WORKFLOWS.length} workflows`);
  const results = [];
  for (let i = 0; i < WORKFLOWS.length; i++) {
    try {
      await runOne(WORKFLOWS[i], i, WORKFLOWS.length);
      results.push({ ...WORKFLOWS[i], status: 'done' });
    } catch (err) {
      log(`  ✗ FAILED: ${err.message}`);
      results.push({ ...WORKFLOWS[i], status: 'failed', error: err.message });
    }
  }
  log(`\n=== SUMMARY ===`);
  for (const r of results) {
    log(`  ${r.status === 'done' ? '✓' : '✗'} ${r.title}`);
  }
}

main().catch((err) => {
  log(`FATAL: ${err.message}`);
  process.exit(1);
});
