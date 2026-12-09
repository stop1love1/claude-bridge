/**
 * What a numeric settings field commits when it loses focus.
 *
 * - blank or not a number → nothing: the field snaps back to the saved value.
 *   (It used to coerce "" to the minimum, so clearing the confidence threshold
 *   to retype it silently saved 0 and switched the gate off.)
 * - otherwise floored and clamped to [min, max];
 * - and only when that differs from what is saved, so tabbing through a field
 *   does not write it again.
 *
 * Returns the value to save, or null when there is nothing to save.
 */
export function commitNumberDraft(
  draft: string,
  saved: number,
  min: number,
  max: number,
): number | null {
  const trimmed = draft.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  const v = Math.max(min, Math.min(max, Math.floor(n)));
  return v === saved ? null : v;
}
