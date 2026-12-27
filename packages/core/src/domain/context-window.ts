/**
 * Fits a Work's history into the context limit (ADR 0020): a plain windowing rule, no model-written summaries.
 * The newest input is always whole; the original request and then the latest turns come next; older ones are
 * shortened or left out, and both the agent and the execution record are told which. Pure.
 */
export interface HistoryTurn {
  kind: "INPUT" | "RESULT";
  sequence: number;
  body: string;
}
export interface BuiltContext {
  text: string;
  /** What the prompt does not carry whole, for the execution record; null when it carries everything. */
  omitted: string | null;
}

const SEPARATOR = "\n\n";
/** Room kept for the notice; its length does not grow with the history. */
const NOTICE_CHARS = 500;
/** A shorter excerpt says too little to be worth its place. */
const MIN_EXCERPT_CHARS = 200;

const render = (turn: HistoryTurn, body = turn.body, mark = "") =>
  `${turn.kind} ${turn.sequence}${mark}\n${body}`;

/** The start and the end of a text in at most `max` characters: results tend to conclude at the end. */
function excerpt(text: string, max: number): string {
  const marker = `\n[... middle of ${text.length} characters left out ...]\n`;
  const keep = max - marker.length;
  // Never cut a surrogate pair in half.
  const head = text.slice(0, Math.ceil(keep / 2)).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(text.length - Math.floor(keep / 2)).replace(/^[\uDC00-\uDFFF]/, "");
  return head + marker + tail;
}

/** `INPUT 1-3, 7; RESULT 2` */
function ranges(turns: readonly HistoryTurn[]): string {
  return (["INPUT", "RESULT"] as const)
    .flatMap((kind) => {
      const spans: [number, number][] = [];
      for (const { sequence } of turns.filter((turn) => turn.kind === kind)) {
        const last = spans.at(-1);
        if (last && sequence <= last[1] + 1) last[1] = sequence;
        else spans.push([sequence, sequence]);
      }
      const text = spans.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
      return text.length ? [`${kind} ${text.join(", ")}`] : [];
    })
    .join("; ");
}

/** `turns` are in chronological order. */
export function windowHistory(
  header: string,
  turns: readonly HistoryTurn[],
  maxChars: number,
): BuiltContext {
  const whole = [header, ...turns.map((turn) => render(turn))].join(SEPARATOR);
  if (whole.length <= maxChars) return { text: whole, omitted: null };

  const newest = turns.map((turn) => turn.kind).lastIndexOf("INPUT");
  const kept = new Map<number, string>();
  const shortened: HistoryTurn[] = [];
  let room = maxChars - header.length - NOTICE_CHARS;
  const keep = (index: number, block: string) => {
    kept.set(index, block);
    room -= block.length + SEPARATOR.length;
  };
  if (newest >= 0) keep(newest, render(turns[newest]));

  const excerptCap = Math.floor(maxChars / 4);
  const original = turns.findIndex((turn) => turn.kind === "INPUT");
  const older = turns.map((_, index) => index).reverse();
  for (const index of [original, ...older]) {
    if (index < 0 || kept.has(index)) continue;
    const turn = turns[index];
    const full = render(turn);
    // The original request may not crowd out the latest turns.
    const limit = index === original ? Math.min(room, excerptCap) : room;
    if (full.length + SEPARATOR.length <= limit) {
      keep(index, full);
      continue;
    }
    const frame = render(turn, "", " (shortened)").length + SEPARATOR.length;
    const size = Math.min(room - frame, excerptCap);
    // The cap is about the body: the label must not be what pushes a turn out.
    if (turn.body.length <= size) keep(index, full);
    if (turn.body.length <= size || size < MIN_EXCERPT_CHARS) continue;
    keep(index, render(turn, excerpt(turn.body, size), " (shortened)"));
    shortened.push(turn);
  }

  const dropped = turns.filter((_, index) => !kept.has(index));
  shortened.sort((a, b) => turns.indexOf(a) - turns.indexOf(b));
  const affected = [...dropped, ...shortened].map((turn) => turn.sequence);
  const notice =
    `NOTE: this history is over the context limit of ${maxChars} characters, so it is incomplete. ` +
    `Entries left out: ${dropped.length}. Entries cut down and marked "(shortened)": ${shortened.length}. ` +
    `All of them are within turns ${Math.min(...affected)}-${Math.max(...affected)}. The latest input is complete. ` +
    "Do not guess what is missing: check the workspace, or ask.";
  const text = [
    header,
    ...(affected.length ? [notice] : []),
    ...turns.flatMap((_, index) => kept.get(index) ?? []),
  ].join(SEPARATOR);
  const omitted = [
    ...(dropped.length ? [`left out ${ranges(dropped)}`] : []),
    ...(shortened.length ? [`shortened ${ranges(shortened)}`] : []),
  ].join("; ");
  return { text, omitted: omitted || null };
}
