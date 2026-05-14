/**
 * Mirror of src/prompt-builder.js for the frontend. Keep the two in sync —
 * the server uses this same logic to compose SDXL prompts at image-gen
 * time; the client uses it to live-preview and to pre-fill scenes when the
 * user edits cast/settings.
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

  // Comma-join with SDXL weight syntax around the action so it doesn't
  // get drowned out by long cast descriptions.
  const parts = [];
  if (style) parts.push(style);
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
