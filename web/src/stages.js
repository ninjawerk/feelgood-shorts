/**
 * Shared stage-derivation helpers for the workflow wizard. The "current"
 * stage is computed from the workflow's data state — no separate state
 * machine, no separate timestamps. This keeps the source of truth single
 * and means stages auto-advance when prereqs become true.
 */

export const STAGES = [
  { key: 'script', label: 'Script', emoji: '📝' },
  { key: 'images', label: 'Images', emoji: '🖼' },
  { key: 'review', label: 'Review', emoji: '🔎' },
  { key: 'narration', label: 'Narration', emoji: '🎙' },
  { key: 'compile', label: 'Compile', emoji: '🎬' },
  { key: 'music', label: 'Music', emoji: '🎵' },
  { key: 'polishing', label: 'Polishing', emoji: '🎚' },
  { key: 'upload', label: 'Upload', emoji: '📺' },
];

/** Has the script been generated (Claude/Gemini returned scenes)? */
export function isScriptDone(w) {
  return Array.isArray(w?.storyScenes) && w.storyScenes.length > 0;
}

/** Has every scene got a chosen image? (picked variant OR re-rolled image) */
export function isImagesDone(w) {
  if (!isScriptDone(w)) return false;
  return w.storyScenes.every(
    (s) => typeof s.pickedVariantIdx === 'number' || !!s.pickedAt || !!s.imageBuiltFromPrompt
  );
}

/** Has every picked scene image been regenerated at full quality? */
export function isReviewDone(w) {
  if (!isImagesDone(w)) return false;
  return (w.storyScenes || []).every((s) => {
    // Re-rolled scenes are always 'full' quality. Picked-from-variant
    // scenes need imageQuality !== 'preview' (i.e. they got upgraded).
    const hasPick = typeof s.pickedVariantIdx === 'number';
    if (!hasPick) return !!s.imageBuiltFromPrompt;
    return s.imageQuality === 'full';
  });
}

/** Are all scenes' narrations TTS'd? */
export function isNarrationDone(w) {
  if (!isImagesDone(w)) return false;
  if (w.narrationUpdatedAt) return true;
  const total = w.storyScenes.length;
  return ['ready', 'rendering', 'done'].includes(w.status) || w.clips?.length >= total;
}

/** Is the final video compiled? */
export function isCompileDone(w) {
  return !!w?.outputUrl || !!w?.outputPath;
}

/** Is it uploaded to YouTube? */
export function isUploadDone(w) {
  return w?.youtube?.status === 'uploaded';
}

/** Music stage is "done" when the compile included the chosen music
 * AND the music was applied at the last compile (compiledAt >= bgmUpdatedAt).
 * Music is optional — if no track is picked, the stage is considered done.
 */
export function isMusicDone(w) {
  if (!isCompileDone(w)) return false;
  const bgm = w?.backgroundMusic;
  if (!bgm?.path) return true;
  if (!w?.bgmUpdatedAt || !w?.compiledAt) return true;
  return t(w.compiledAt) >= t(w.bgmUpdatedAt);
}

/**
 * Polishing is the timeline-editor stage: drag SFX, edit music curve,
 * fine-tune volumes against the playing video. Always "done" once the
 * compile has run — there's no required deliverable (SFX + curve are
 * optional). It exists in the sequence to surface the editor at a
 * predictable spot, not because the user must perform any specific
 * action there. Reachability is gated on compile so the video element
 * has something to load.
 */
export function isPolishingDone(w) {
  return isCompileDone(w);
}

/** Returns the highest stage key the workflow has completed (or null). */
export function highestCompletedStage(w) {
  if (isUploadDone(w)) return 'upload';
  if (isPolishingDone(w) && isMusicDone(w)) return 'polishing';
  if (isMusicDone(w)) return 'music';
  if (isCompileDone(w)) return 'compile';
  if (isNarrationDone(w)) return 'narration';
  if (isReviewDone(w)) return 'review';
  if (isImagesDone(w)) return 'images';
  if (isScriptDone(w)) return 'script';
  return null;
}

/** Returns the next stage the user should work on. */
export function nextStage(w) {
  if (!isScriptDone(w)) return 'script';
  if (!isImagesDone(w)) return 'images';
  if (!isReviewDone(w)) return 'review';
  if (!isNarrationDone(w)) return 'narration';
  if (!isCompileDone(w)) return 'compile';
  if (!isMusicDone(w)) return 'music';
  // Polishing is optional but worth flagging once music is done so the
  // user has a chance to add SFX / tweak curves before upload.
  if (!isUploadDone(w)) return 'polishing';
  return 'upload';
}

/** Returns true if a stage is reachable (its prereq is complete). */
export function isStageReachable(w, stage) {
  switch (stage) {
    case 'script':
      return true;
    case 'images':
      return isScriptDone(w);
    case 'review':
      return isImagesDone(w);
    case 'narration':
      // Review is optional — narration is reachable whenever images are done.
      return isImagesDone(w);
    case 'compile':
      return isNarrationDone(w);
    case 'music':
      return isCompileDone(w);
    case 'polishing':
      return isCompileDone(w);
    case 'upload':
      return isCompileDone(w);
    default:
      return false;
  }
}

// ─── Stale-state helpers ───────────────────────────────────────────────
// A downstream stage is "stale" if an upstream stage was updated more
// recently than this stage last produced its deliverable.

function t(iso) {
  return iso ? new Date(iso).getTime() : 0;
}

/** Has the narration last-pass been invalidated by a more recent image change? */
export function isNarrationStale(w) {
  if (!w?.narrationUpdatedAt) return false;
  return t(w.imagesUpdatedAt) > t(w.narrationUpdatedAt);
}

/** Was the final video compiled before the latest images or narration? */
export function isCompileStale(w) {
  if (!w?.compiledAt) return false;
  return (
    t(w.imagesUpdatedAt) > t(w.compiledAt) ||
    t(w.narrationUpdatedAt) > t(w.compiledAt)
  );
}

/** Returns the set of stages currently flagged stale. */
export function staleStages(w) {
  const s = new Set();
  if (isNarrationStale(w)) s.add('narration');
  if (isCompileStale(w)) s.add('compile');
  return s;
}

/** Returns true if a stage is "complete" (its own deliverable exists). */
export function isStageDone(w, stage) {
  switch (stage) {
    case 'script':
      return isScriptDone(w);
    case 'images':
      return isImagesDone(w);
    case 'review':
      return isReviewDone(w);
    case 'narration':
      return isNarrationDone(w);
    case 'compile':
      return isCompileDone(w);
    case 'music':
      return isMusicDone(w);
    case 'polishing':
      return isPolishingDone(w);
    case 'upload':
      return isUploadDone(w);
    default:
      return false;
  }
}
