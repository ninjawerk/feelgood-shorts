/**
 * Compose the final SDXL prompt for a single story scene from the
 * workflow's shared registries (cast, settings, style, qualityHints) plus
 * the scene-specific moment. The point is to keep the same characters and
 * locations recognisable across every scene of the story — instead of
 * Claude re-inventing them ad-hoc each time.
 *
 *   storyContext: {
 *     style: 'painterly cartoon…',
 *     character: '…',          // legacy single-protagonist field (still used as fallback)
 *     qualityHints: '…',
 *     cast: [{id,name,description}, …],         // optional new registry
 *     settings: [{id,name,description}, …],     // optional new registry
 *   }
 *   scene: {
 *     imagePrompt: '…',
 *     cast: [{id, state?}, …]   // refs into context.cast
 *     setting: 'asgard-hall'    // ref into context.settings
 *   }
 *
 * Backward-compat: if scene.cast is missing or context.cast is empty, we
 * fall back to the legacy "style + character + imagePrompt" formula so
 * existing workflows keep working without migration.
 */

function clean(s) {
  return String(s || '').trim().replace(/[.!?]+$/, '');
}

function lookupCast(context, ref) {
  if (!ref) return null;
  const id = typeof ref === 'string' ? ref : ref.id;
  const state = typeof ref === 'object' ? clean(ref.state) : '';
  const found = (context?.cast || []).find((c) => c.id === id);
  if (!found) return null;
  const desc = clean(found.description) || clean(found.name);
  if (!desc) return null;
  // Prefix the canonical NAME so SDXL can bind references later in the
  // prompt (e.g. "Thor pushing the boat") to this description block via
  // positional proximity. Skip if the description already starts with the
  // name to avoid duplication.
  const name = clean(found.name);
  const startsWithName =
    name && desc.toLowerCase().startsWith(name.toLowerCase());
  const withName = startsWithName ? desc : name ? `${name}, ${desc}` : desc;
  return state ? `${withName} (${state})` : withName;
}

function lookupSetting(context, ref) {
  if (!ref) return null;
  const id = typeof ref === 'string' ? ref : ref.id;
  const found = (context?.settings || []).find((s) => s.id === id);
  if (!found) return null;
  return clean(found.description) || clean(found.name) || null;
}

export function buildComposedPrompt({ storyContext, scene }) {
  const ctx = storyContext || {};
  const style = clean(ctx.style);
  const qualityHints = clean(ctx.qualityHints);
  const hasCastRegistry = Array.isArray(ctx.cast) && ctx.cast.length > 0;
  const hasSettingRegistry = Array.isArray(ctx.settings) && ctx.settings.length > 0;
  const sceneCast = Array.isArray(scene?.cast) ? scene.cast : null;
  const sceneSetting = scene?.setting || null;
  const moment = clean(scene?.imagePrompt);

  // We tried BREAK separators (the A1111/ComfyUI convention) but Draw
  // Things' SDXL backend tokenises "BREAK" as a regular word — it doesn't
  // reset CLIP attention. So we use the standard comma-join + SDXL prompt
  // weight syntax to boost the action's attention budget.
  //
  // Order: style → (action:1.3) → cast → setting → quality.
  const parts = [];
  if (style) parts.push(style);
  // Wrap the action in weight syntax so it competes with cast description
  // tokens for the model's attention. 1.3 is a moderate boost — strong
  // enough to keep the composition obeyed, gentle enough not to overrun
  // the rest of the prompt.
  if (moment) parts.push(`(${moment.replace(/[()]/g, '')}:1.3)`);

  if (hasCastRegistry && sceneCast && sceneCast.length > 0) {
    for (const ref of sceneCast) {
      const desc = lookupCast(ctx, ref);
      if (desc) parts.push(desc);
    }
  } else if (clean(ctx.character)) {
    parts.push(clean(ctx.character));
  }

  if (hasSettingRegistry && sceneSetting) {
    const desc = lookupSetting(ctx, sceneSetting);
    if (desc) parts.push(`in ${desc}`);
  }

  if (qualityHints) parts.push(qualityHints);

  return parts.filter(Boolean).join(', ') + '.';
}

export function buildAllComposedPrompts(workflow) {
  const ctx = workflow.storyContext || {};
  return (workflow.storyScenes || []).map((s) =>
    buildComposedPrompt({ storyContext: ctx, scene: s })
  );
}
