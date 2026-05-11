import fs from 'node:fs/promises';
import path from 'node:path';

const STORE_PATH = path.resolve('data/workflows.json');

async function readAll() {
  try {
    const raw = await fs.readFile(STORE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAll(workflows) {
  await fs.mkdir(path.dirname(STORE_PATH), { recursive: true });
  await fs.writeFile(STORE_PATH, JSON.stringify(workflows, null, 2));
}

let writeQueue = Promise.resolve();
function enqueue(fn) {
  const task = writeQueue.then(fn);
  writeQueue = task.catch(() => {});
  return task;
}

export async function listWorkflows() {
  const all = await readAll();
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getWorkflow(id) {
  const all = await readAll();
  return all.find((w) => w.id === id) || null;
}

export function saveWorkflow(workflow) {
  return enqueue(async () => {
    const all = await readAll();
    const i = all.findIndex((w) => w.id === workflow.id);
    if (i >= 0) all[i] = workflow;
    else all.push(workflow);
    await writeAll(all);
    return workflow;
  });
}

export function updateWorkflow(id, mutator) {
  return enqueue(async () => {
    const all = await readAll();
    const i = all.findIndex((w) => w.id === id);
    if (i < 0) throw new Error('workflow not found');
    const updated = (await mutator(all[i])) || all[i];
    all[i] = updated;
    await writeAll(all);
    return updated;
  });
}

export function deleteWorkflow(id) {
  return enqueue(async () => {
    const all = await readAll();
    const next = all.filter((w) => w.id !== id);
    await writeAll(next);
  });
}
