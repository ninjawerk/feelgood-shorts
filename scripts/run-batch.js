#!/usr/bin/env node
/**
 * Overnight batch runner — creates N story workflows back-to-back and
 * either renders them end-to-end OR runs them through variants-mode so
 * the user can pick variants in the morning.
 *
 * Modes (controlled by FGS_MODE env var):
 *   FGS_MODE=variants  → for each story: create → wait script-ready →
 *                        start-variants-mode → wait variants-ready.
 *                        End state: all variants generated, waiting for
 *                        user picks. ~45 min per workflow.
 *   FGS_MODE=full      → (default) create → wait script-ready → start-prep
 *                        → wait ready → approve → wait done. End state:
 *                        fully rendered video. ~25 min per workflow.
 *
 * Failures are logged and skipped so one bad apple doesn't block the rest.
 *
 * Usage:
 *   node scripts/run-batch.js              # 10 stories, variants mode by default
 *   FGS_MODE=full node scripts/run-batch.js
 *   tail -f /tmp/batch.log
 */
import fs from 'node:fs';

const API = process.env.FGS_API || 'http://localhost:3100';
const PROFILE_ID = process.env.FGS_PROFILE_ID || '754b8381-3292-45a5-bd37-ab780dc7187d'; // Bloom
const LOG_PATH = process.env.FGS_BATCH_LOG || '/tmp/batch.log';
const POLL_MS = 5000;
const MODE = (process.env.FGS_MODE || 'variants').toLowerCase();
const VARIANT_COUNT = parseInt(process.env.FGS_VARIANT_COUNT || '10', 10);

// Norse mythology backlog — 10 stories curated for visual viral potential on
// short-form video. Each picked for a strong, immediately recognisable image
// moment: a giant wolf, a sea serpent, a dragon, a fire giant, a god in
// a wedding dress, etc. Mix of tragedy / cosmic awe / comedy / horror so
// the whole batch doesn't feel one-note. All sanitised for general audiences.
const DEFAULT_STORIES = [
  { title: "Thor Fishes for the World Serpent", prompt: "Thor visits the hall of the giant Hymir, who reluctantly takes the thunder god out fishing in a small boat. Thor uses the head of Hymir's largest ox as bait and rows them far past the safe waters, out into the deepest blue ocean. He casts the line — and Jörmungandr, the Midgard Serpent, a creature so vast it encircles the entire world with its tail in its mouth, takes the bait. Thor strains, the boat groans, the sea boils. He pulls the monstrous head of the serpent above the waves and lifts Mjolnir to strike. Hymir, terrified, cuts the fishing line at the last moment. The World Serpent sinks back into the deep, and the thunder god vows that one day they will meet again. Norse mythology. Painterly storybook cartoon style. Epic, terrifying, magnificent. Moral: some enemies you cannot finish in a single fight — your true reckoning waits at the end." },

  { title: "Odin's Sacrifice for the Runes", prompt: "Odin, All-Father of the gods, hungers for the deepest wisdom of the universe — the magical runes hidden in the Well of Urd, at the foot of the World Tree Yggdrasil. He knows the price will be terrible. He climbs the great ash tree, ties a noose around his own neck from one of its branches, and pierces his side with his spear Gungnir. There he hangs, alone, for nine long days and nine long nights — wounded, sleepless, with no food and no drink, swaying between the worlds. On the ninth night the runes rise up from the dark waters of the well and reveal themselves to him in a blaze of meaning. He falls from the tree reborn, the keeper of all magic and knowledge. Norse mythology. Painterly storybook cartoon style. Cosmic, harrowing, transcendent. Moral: the deepest wisdom is bought only with what we are willing to suffer for it." },

  { title: "Thor Disguised as a Bride", prompt: "Thor wakes one morning to find his hammer Mjolnir stolen. Without it, Asgard is defenceless. Loki flies in Freyja's falcon-feather cloak to Jotunheim and discovers the giant Thrym has hidden Mjolnir eight miles beneath the earth — and demands the goddess Freyja as his bride in exchange. Freyja refuses with such fury that the halls of Asgard tremble. The gods are stumped — until Heimdall has an idea. Thor must dress as Freyja and go to the wedding himself. Red-bearded and furious, Thor is wrapped in a bridal gown and a long veil, with the necklace Brísingamen at his throat. At the feast he eats a whole ox and eight salmon and drinks three barrels of mead, while Loki whispers excuses to the suspicious giant. When Thrym, in joy, lays Mjolnir in his bride's lap — Thor seizes it and brings it down. Norse mythology. Painterly storybook cartoon style. Hilarious, rowdy, theatrical. Moral: even gods must sometimes swallow their pride to set things right." },

  { title: "Sigurd Slays the Dragon Fafnir", prompt: "The dwarf-prince Fafnir is so consumed by greed that he transforms into a monstrous dragon and curls atop his hoard of cursed gold. Years pass. The young hero Sigurd is given the shattered pieces of his father's sword Gram and reforges it himself — a blade so sharp it splits an anvil in two. Advised by the wily smith Regin, Sigurd digs a deep pit on the dragon's path to its drinking pool, climbs in, and waits. When Fafnir slithers overhead, blotting out the sky, Sigurd drives Gram up through his belly. The dragon's heart-blood pours over him. He roasts the heart on a spit, burns his thumb, presses it to his lips — and suddenly understands the speech of birds, who warn him that Regin plans to betray him. Sigurd takes the treasure and rides on. Norse mythology. Painterly storybook cartoon style. Heroic, ferocious, transformative. Moral: greed turns even princes into monsters; courage and clear eyes set us free." },

  { title: "Odin Steals the Mead of Poetry", prompt: "The gods crafted a being of pure wisdom named Kvasir, but he was murdered by two greedy dwarves who brewed his blood into a magical Mead of Poetry — one sip would make anyone a poet or scholar. The giant Suttung seized the mead and hid it deep inside a mountain, guarded by his daughter Gunnlod. Odin sets out in disguise to steal it. With a magic auger he bores a tiny hole through the mountain, transforms into a long thin serpent, and slips inside. He sits with Gunnlod for three days, and she lets him drink — three great gulps that empty all three vats. Then Odin transforms into an enormous eagle and bursts out of the mountain, flying back to Asgard with Suttung in eagle-form roaring close behind. He spits the mead into vessels prepared by the gods, and from that day all true poetry in the worlds flows from his gift. Norse mythology. Painterly storybook cartoon style. Sly, magical, exhilarating. Moral: wisdom often takes cunning to bring home — but once shared, it nourishes everyone." },

  { title: "The Eight-Legged Horse of Odin", prompt: "A mysterious giant arrives in Asgard offering to build a wall around the gods' realm so high and so strong no enemy could breach it — in a single winter. In exchange he asks for the sun, the moon, and the goddess Freyja. Loki, ever sly, persuades the gods to accept with a clever clause: only one winter, no help from any man, only his stallion Svadilfari. The giant accepts. To everyone's horror the gigantic horse hauls boulders night and day, and the wall is almost complete with three days to spare. The gods turn furious eyes on Loki. He must fix this. That night Loki transforms into a beautiful mare and lures Svadilfari away into the forest. The work stops. The giant rages and is killed. Months later Loki returns leading a foal with eight legs, swift as the wind. He gives the horse to Odin and names him Sleipnir — the All-Father's mount forever. Norse mythology. Painterly storybook cartoon style. Magical, mischievous, wondrous. Moral: trouble caused by trickery sometimes leaves the world a better wonder than before." },

  { title: "Loki Steals the Apples of Youth", prompt: "The goddess Idunn keeps a basket of golden apples that the gods of Asgard eat to stay forever young. Loki, captured by the giant Thiazi in eagle form, promises to deliver Idunn and her apples to escape. He lures her outside Asgard's walls with talk of finer apples in a nearby wood. Thiazi swoops down in eagle shape and carries them both away to his stone hall in Jotunheim. Without the apples the gods begin to wither — Odin's beard turns brittle, Thor's arms grow thin, Freyja's bright hair greys. They corner Loki and demand he fix it. He borrows Freyja's falcon-feather cloak, flies to Thiazi's hall while the giant is out, transforms Idunn into a small nut, and clutches her in his talons. Thiazi gives chase as a thundering eagle. The gods light a great fire on Asgard's walls; the falcon swoops over, the eagle plunges through, and Thiazi's feathers burn away. He falls. The gods are young again. Norse mythology. Painterly storybook cartoon style. Magical, urgent, vivid. Moral: even the troublemaker must answer for the trouble he sets loose." },

  { title: "Ragnarok — The Twilight of the Gods", prompt: "The end of the world begins with Fimbulwinter — three years of unending snow, frozen seas, the sun and moon swallowed by sky-wolves. The watchman Heimdall lifts the great horn Gjallarhorn and blows a blast that shakes every realm. The wolf Fenrir breaks his chain. Jörmungandr the World Serpent rises out of the boiling ocean. The fire giant Surt marches from Muspelheim with a flaming sword brighter than the sun. The dread ship Naglfar, made of the nails of the dead, sets sail with the giants aboard. On the plain of Vigrid the last battle erupts. Thor and Jörmungandr meet at last — the thunder god slays the serpent and walks nine steps before falling dead from its venom. Odin charges Fenrir and is swallowed; his son Vidar tears the wolf's jaws apart in vengeance. Surt's fire washes over the nine worlds and burns them all to ash. Then, from the still waters, a new green earth slowly rises. Baldr returns from Hel. A new sun. A new dawn. Norse mythology. Painterly storybook cartoon style. Apocalyptic, cosmic, awe-inspiring, ultimately hopeful. Moral: even the end of all things is the seed of what comes next." },

  // ───── 5 BONUS VIRAL-OPTIMISED STORIES from world myth + legend ─────
  // Each chosen for one unforgettable image (peach-baby with animal squad,
  // monkey king vs army of heaven, burning city tail, peasant girl in
  // armour, hero lashed to standing stone with raven on his shoulder).

  { title: "Momotaro and the Demon Island", prompt: "An old woodcutter and his wife find a giant peach floating down a river. They take it home, and when they cut it open a tiny laughing boy is curled inside — they name him Momotaro, the Peach Boy. He grows up strong and kind. When he learns of an island of terrible demons called Onigashima who raid villages and steal their treasure, he sets off to defeat them with only a sword and a sack of rice cakes. Along the road he meets three companions who each take a rice cake and swear loyalty: a clever talking dog, a brave monkey, and a sharp-eyed pheasant. Together they sail to the island, scale its iron gates, and battle the giant horned ogre king. The pheasant blinds the demons from the sky, the monkey climbs and strikes from above, the dog bites at their heels, and Momotaro pins the ogre king to the ground until he surrenders. They sail home with the stolen treasure to a great cheering welcome. Japanese folktale. Painterly storybook cartoon style. Adventurous, charming, triumphant. Moral: courage and good friends can defeat any monster." },

  { title: "The Monkey King Storms Heaven", prompt: "Sun Wukong, the Monkey King, is born from a magical stone on the Mountain of Flowers and Fruit. He masters the seventy-two transformations, learns to ride the clouds, and pulls a great iron staff from the bed of the Eastern Sea — a weapon that can grow to touch the sky. He breaks into the underworld and crosses his name out of the Book of the Dead. He sneaks into Heaven, steals the Peaches of Immortality, drinks the Jade Emperor's wine, and swallows pills of eternal life. Furious, the Jade Emperor sends a hundred thousand celestial soldiers to capture him. Sun Wukong stands alone on the steps of Heaven with his staff held high and laughs — he splits himself into a thousand monkey copies, each fighting an army. Finally the Buddha himself bets the Monkey King cannot leap out of his palm. Sun Wukong soars to the edge of the universe — only to find five great pillars (the Buddha's fingers). The Buddha closes his hand and pins him beneath a mountain for five hundred years. Chinese mythology. Painterly storybook cartoon style. Epic, mischievous, awe-inspiring. Moral: even the wildest power must one day meet something greater than itself." },

  { title: "Hanuman Burns the Golden City", prompt: "The demon king Ravana has kidnapped Princess Sita and locked her away in his vast golden city of Lanka. The mighty monkey-god Hanuman leaps across the ocean in a single bound to find her, growing tiny to slip past the city's giant guards. He finds Sita in a garden, gives her Rama's signet ring as proof of rescue, and promises she will be saved. Caught by demon soldiers, Hanuman lets himself be captured. They drag him before Ravana, mock him, and set fire to his long tail to humiliate him. Hanuman waits with a quiet smile — then bursts free, the burning tail now his weapon. He leaps from rooftop to rooftop across Lanka, lighting palace after palace ablaze with great sweeping flicks of flame. By dawn the entire city of gold is roaring fire, the demons in panic, and Hanuman soars back across the ocean to Rama, his tail still smouldering. Hindu mythology. Painterly storybook cartoon style. Heroic, fiery, awe-inspiring. Moral: even a small spark in the right hands can shake an empire." },

  { title: "Joan of Arc — The Peasant Girl Who Saved France", prompt: "In a small French village, a quiet farm girl named Joan kneels in a field and begins to see visions of saints. They speak with one voice: she must save France. France is losing a long, bloody war to the English, and the rightful king has not yet been crowned. The seventeen-year-old peasant girl walks past stunned guards into the royal court, kneels before the prince, and tells him plainly that God has sent her. They give her a suit of armour and a white banner and a horse. She rides at the head of the French army to the siege of Orléans. The soldiers cheer — a maiden in shining armour with her banner gleaming in the sun. They take back the city. She leads them to victory after victory. The prince is crowned king at Reims with Joan standing beside the altar. Later she is captured by enemies, tried, and burned at the stake at nineteen — but her name and her banner have already lit a fire all of France will follow. French history and legend. Painterly storybook cartoon style. Inspiring, holy, fearless. Moral: it doesn't matter how small you start — a true voice can change the fate of a nation." },

  { title: "Cú Chulainn's Last Stand", prompt: "The hero Cú Chulainn is the greatest warrior of ancient Ireland. He alone has held the borders of Ulster against a great invading army. Mortally wounded after days of fighting, he refuses to die lying down. He drags himself to a tall standing stone in a field of red poppies and lashes himself upright to it with his own belt and sword-strap, his great spear in one hand, his shield in the other. His enemies gather in a wide nervous circle around him but no one dares step closer — they cannot tell whether the hero is still alive. He stands for three days like that, glaring out from the stone, and the army holds back. Only when a single raven lands on his shoulder and begins to drink from his wound do they know the hero has finally fallen. They cut him down with full honours, his name passing into legend forever. Irish mythology. Painterly storybook cartoon style. Tragic, heroic, breathtaking. Moral: courage doesn't end when the body fails — it can hold the line long after the last breath." },
];

const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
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

async function waitForStatus(workflowId, targetStatuses, maxMinutes = 90) {
  const deadline = Date.now() + maxMinutes * 60 * 1000;
  let lastProgress = -1;
  let lastLabel = '';
  while (Date.now() < deadline) {
    const w = await getWorkflow(workflowId);
    if (!w) throw new Error(`workflow ${workflowId} disappeared`);
    if (w.status === 'failed') {
      throw new Error(`workflow failed: ${w.error || 'unknown error'}`);
    }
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
  throw new Error(`timed out after ${maxMinutes} min waiting for ${targetStatuses.join('|')}`);
}

async function runOne(story, index, total) {
  log(`\n=== [${index + 1}/${total}] ${story.title} ===`);

  const created = await api('POST', '/api/workflows', {
    profileId: PROFILE_ID,
    prompt: story.prompt,
    sourceMode: 'story',
  });
  log(`  created: ${created.id}`);

  log(`  ⏳ writing script…`);
  await waitForStatus(created.id, ['script-ready'], 5);
  log(`  ✓ script ready`);

  if (MODE === 'variants') {
    log(`  ⏳ generating ${VARIANT_COUNT} variants for every scene + TTS…`);
    await api('POST', `/api/workflows/${created.id}/start-variants-mode`, {
      count: VARIANT_COUNT,
    });
    const done = await waitForStatus(created.id, ['variants-ready'], 90);
    log(`  ✓ variants ready — ${done.storyScenes.length} scenes await picking`);
    return { id: created.id, title: story.title, status: 'variants-ready' };
  }

  // FULL mode (legacy): single-image gen + full pipeline
  log(`  ⏳ generating images + narration…`);
  await api('POST', `/api/workflows/${created.id}/start-prep`);
  await waitForStatus(created.id, ['ready'], 90);
  log(`  ✓ assets ready`);
  log(`  ⏳ rendering final mp4…`);
  await api('POST', `/api/workflows/${created.id}/approve`);
  const done = await waitForStatus(created.id, ['done'], 15);
  log(`  ✓ DONE: ${done.outputUrl || done.outputPath || '(no url)'}`);
  return { id: created.id, title: story.title, status: 'done' };
}

async function main() {
  fs.writeFileSync(LOG_PATH, ''); // clear log
  const stories = DEFAULT_STORIES;
  log(`Batch runner — mode=${MODE} stories=${stories.length} variants=${VARIANT_COUNT}`);
  log(`API: ${API}`);
  log(`Profile: ${PROFILE_ID}`);
  log(`Log: ${LOG_PATH}`);

  const results = [];
  for (let i = 0; i < stories.length; i++) {
    try {
      const r = await runOne(stories[i], i, stories.length);
      results.push(r);
    } catch (err) {
      log(`  ✗ FAILED: ${err.message}`);
      results.push({ title: stories[i].title, status: 'failed', error: err.message });
    }
  }

  log(`\n=== SUMMARY ===`);
  for (const r of results) {
    log(`  ${r.status === 'failed' ? '✗' : '✓'} [${r.status}] ${r.title}${r.id ? ' (' + r.id + ')' : ''}`);
  }
  log(
    `${results.filter((r) => r.status !== 'failed').length}/${results.length} succeeded`
  );
  if (MODE === 'variants') {
    log(`\nAll workflows are at 'variants-ready'. Open each in the app to pick a variant per scene, then click Compile.`);
  }
}

main().catch((err) => {
  log(`FATAL: ${err.message}`);
  process.exit(1);
});
