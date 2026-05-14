/**
 * Dispatches script generation to either Gemini or Claude based on the
 * SCRIPT_PROVIDER env var. Default = 'gemini' for backward compatibility.
 *
 *   SCRIPT_PROVIDER=claude  → uses the local `claude -p` CLI (Max sub)
 *   SCRIPT_PROVIDER=gemini  → uses generativelanguage.googleapis.com
 */
import * as gemini from './captioner.js';
import * as claude from './captioner-claude.js';

function pickProvider() {
  const v = String(process.env.SCRIPT_PROVIDER || 'gemini').toLowerCase().trim();
  if (v === 'claude') return claude;
  return gemini;
}

export async function generateStoryScript(...args) {
  return pickProvider().generateStoryScript(...args);
}

export async function rebuildComposedPrompts(...args) {
  return pickProvider().rebuildComposedPrompts(...args);
}

export async function rewriteImagePrompts(...args) {
  const p = pickProvider();
  if (typeof p.rewriteImagePrompts !== 'function') {
    throw new Error(
      'rewriteImagePrompts not implemented for current SCRIPT_PROVIDER — use Claude (set SCRIPT_PROVIDER=claude in .env).'
    );
  }
  return p.rewriteImagePrompts(...args);
}

export async function optimizeSDXLPrompts(...args) {
  const p = pickProvider();
  if (typeof p.optimizeSDXLPrompts !== 'function') {
    throw new Error(
      'optimizeSDXLPrompts not implemented for current SCRIPT_PROVIDER — use Claude.'
    );
  }
  return p.optimizeSDXLPrompts(...args);
}

export async function variateSDXLPrompt(...args) {
  const p = pickProvider();
  if (typeof p.variateSDXLPrompt !== 'function') {
    throw new Error('variateSDXLPrompt not implemented for current SCRIPT_PROVIDER — use Claude.');
  }
  return p.variateSDXLPrompt(...args);
}
