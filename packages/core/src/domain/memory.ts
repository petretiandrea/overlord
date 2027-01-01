/**
 * Memory notes are untrusted hints learned by agents or written by the owner (ADR 0020). Selection decides
 * which ones reach a prompt: not expired, not obsolete, about the repositories the Work touches, newest first,
 * within a size cap. Pure.
 */
export interface MemoryNote {
  id: string;
  /** owner/name (lower-case); null applies to every Work. */
  repository: string | null;
  text: string;
  source: "admin" | "agent";
  createdAt: string;
  /** After this instant the note is no longer injected. */
  expiresAt?: string;
  /** The owner marked it as no longer true; kept for the console, never injected. */
  obsolete?: boolean;
}

/** Share of `contextMaxChars` that notes may use in a prompt. */
export const NOTES_SHARE = 0.15;

export function notesBudget(contextMaxChars: number): number {
  return Math.max(0, Math.floor(contextMaxChars * NOTES_SHARE));
}

function active(note: MemoryNote, now: number): boolean {
  if (note.obsolete) return false;
  return !note.expiresAt || Date.parse(note.expiresAt) > now;
}

/**
 * Notes for a prompt. Repository notes apply when one of the Work's repository hints contains the repository;
 * global notes always apply when the owner wrote them, never when an agent did. Newest first, then cut at `maxChars` (a note that does not fit is skipped, older
 * smaller ones may still fit). Returns the selected notes and how many were left out.
 */
export function selectNotes<T extends MemoryNote>(
  notes: readonly T[],
  options: { repositories: readonly string[]; now: number; maxChars: number },
): { selected: T[]; dropped: number } {
  const hints = options.repositories.map((hint) => hint.toLowerCase());
  const candidates = notes
    .filter(
      (note) =>
        active(note, options.now) &&
        (note.repository
          ? hints.some((hint) => hint.includes(note.repository!))
          : note.source === "admin"),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const selected: T[] = [];
  let used = 0;
  for (const note of candidates) {
    if (used + note.text.length > options.maxChars) continue;
    selected.push(note);
    used += note.text.length;
  }
  return { selected, dropped: candidates.length - selected.length };
}
