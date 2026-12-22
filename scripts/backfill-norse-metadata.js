#!/usr/bin/env node
/**
 * One-off: set proper YouTube title/description/tags on the 5 Norse
 * workflows. Bypasses generatedDefaults (which emits the clip-compilation
 * boilerplate) by writing to `overrides` directly.
 */
const API = 'http://localhost:3100';

const COMMON_DESCRIPTION_FOOTER = `
✨ Save this one for later.
👍 Like + subscribe for more Norse mythology tales every week.

#shorts #norsemythology #mythology #norse #vikings #thor #loki #odin #folklore #storytime #shortstory #ancientgods #ragnarok #asgard`;

const COMMON_TAGS = [
  'shorts', 'norsemythology', 'mythology', 'norse', 'vikings',
  'thor', 'loki', 'odin', 'folklore', 'storytime', 'shortstory',
  'ancientgods', 'ragnarok', 'asgard',
];

const WORKFLOWS = [
  {
    id: '24527bcb-e01c-450b-8518-d7a6ec45f3a6',
    title: "Mjolnir's Theft — Norse Mythology #shorts",
    hook: 'When Thor wakes to find Mjolnir stolen, only a daring disguise can win it back.',
  },
  {
    id: '797deecc-9180-47ae-be79-f5c82ff29b62',
    title: 'The Binding of Fenrir — Norse Mythology #shorts',
    hook: 'The wolf Fenrir grew so vast the gods could no longer contain him. One sacrifice would change everything.',
  },
  {
    id: '0fa59d2c-94a3-49e2-adce-21fd16008cf7',
    title: "Sif's Golden Hair — Norse Mythology #shorts",
    hook: "Loki's cruel prank cost Sif her golden hair — and led to the forging of six legendary treasures.",
  },
  {
    id: 'fc56036e-b115-433d-908a-75ea8104686f',
    title: "Odin's Eye — The Price of Wisdom #shorts",
    hook: 'What would you give for all the knowledge of the cosmos? Odin gave an eye.',
  },
  {
    id: 'dba500aa-a424-4d40-b764-5f2c569455da',
    title: 'The Death of Baldr — Norse Mythology #shorts',
    hook: 'The brightest of the gods foresaw his own death. His mother thought she had saved him. She missed one tiny plant.',
  },
];

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${API}${path}`, opts);
  if (!res.ok) {
    throw new Error(`${method} ${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.status === 204 ? null : res.json();
}

async function main() {
  for (const wf of WORKFLOWS) {
    const description = `${wf.hook}\n${COMMON_DESCRIPTION_FOOTER}`;
    await api('PATCH', `/api/workflows/${wf.id}`, {
      overrides: {
        title: wf.title,
        description,
        tags: COMMON_TAGS,
      },
    });
    console.log(`✓ ${wf.title}`);
  }
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  process.exit(1);
});
