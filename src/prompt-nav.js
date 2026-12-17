// Sidecar Agent – jump to the last prompt of a Claude session (fullscreen view).
// Claude Code has no key for this. While scrolled up it shows the prompt above the view as a header in the
// first row, and a click on it jumps there. In a turn started by a slash command that header is missing, so
// the search then pages up until the prompt's own row shows. No Obsidian or xterm imports: testable alone.

const END = "\x1b[1;5F"; // Ctrl+End = scroll:bottom
const PAGE_UP = "\x1b[5~"; // half a screen
// Two clicks on the same cell in quick succession count as a double click (select a word): change the column
let clickCol = 8;
function clickHeader() {
  clickCol = clickCol === 8 ? 24 : 8;
  return `\x1b[<0;${clickCol};1M\x1b[<0;${clickCol};1m`;
}
const WHEEL_UP = "\x1b[<64;10;5M";
const WHEEL_DOWN = "\x1b[<65;10;5M";
const WHEEL_STEP = 4; // more wheel events at once are accelerated and overshoot
const MAX_PAGES = 600;

const textOf = (rows) => rows.slice(0, Math.ceil(rows.length / 2)).map((r) => r.text.trimEnd());
export const sameView = (a, b) => !!a && !!b && a.length === b.length && textOf(a).join("\n") === textOf(b).join("\n");

/** How many rows the conversation moved down between two views (after scrolling up). */
export function scrolledBy(before, after) {
  const probe = before.slice(1, Math.max(4, Math.floor(before.length / 4))).map((r) => r.text.trimEnd());
  if (probe.some(Boolean)) {
    for (let k = 1; k + 1 + probe.length <= after.length; k++) {
      if (probe.every((s, i) => s === after[k + 1 + i].text.trimEnd())) return k;
    }
  }
  return Math.floor(after.length / 2);
}

/** Lowest prompt row in [from, to), or -1. */
export function lowestPrompt(rows, from, to) {
  for (let y = Math.min(to, rows.length) - 1; y >= from; y--) if (rows[y].prompt) return y;
  return -1;
}

/**
 * io.rows(): visible rows as [{text, prompt}], io.send(data): keys for Claude Code,
 * io.sleep(ms), io.alive(): false stops the search.
 * `last` is the view this function returned before: when it still shows, go one prompt further back,
 * otherwise (or at the start of the conversation) go to the last prompt. Returns the new view.
 */
export async function jumpToPrompt(io, last) {
  /**
   * Send and wait until the view has changed and stands still (Claude Code spreads a scroll over several
   * frames). Returns the new view, or null if it stayed the same.
   */
  const act = async (data) => {
    const before = io.rows();
    io.send(data);
    let prev = before;
    let still = 0;
    for (let i = 0; i < 60 && io.alive(); i++) {
      await io.sleep(15);
      const now = io.rows();
      still = sameView(prev, now) ? still + 1 : 0;
      prev = now;
      const changed = !sameView(before, now);
      if (still >= (changed ? 3 : 20)) return changed ? now : null;
    }
    return sameView(before, prev) ? null : prev;
  };

  let step = WHEEL_UP.repeat(WHEEL_STEP); // moves the prompt we are at out of the first row
  if (!sameView(last, io.rows())) {
    const end = (await act(END)) || io.rows();
    if (lowestPrompt(end, 0, end.length) >= 0) {
      // Short answer: the last prompt is on screen. Stay one row above the end, so that Claude Code still
      // counts as scrolled up, the buttons stay and the next click can go further back.
      return (await act(WHEEL_UP)) || end;
    }
    step = WHEEL_UP; // brings up the header
  }
  for (let n = 0; n < MAX_PAGES && io.alive(); n++) {
    const before = io.rows();
    const view = await act(step);
    if (!view) {
      if (n === 0 && last) return jumpToPrompt(io, null); // already at the start: begin again at the last prompt
      break;
    }
    // Only rows that came in from above count; if no prompt was on screen before, every one is new
    const fresh = lowestPrompt(before, 0, before.length) < 0 ? view.length : scrolledBy(before, view);
    let y = lowestPrompt(view, 1, fresh);
    if (y > 0) {
      // Bring the row to the top; near the end of the conversation it stays further down.
      // Not into the very first row: Claude Code keeps that one for its header and may blank it.
      const text = view[y].text.trimEnd();
      for (let i = 0; y > 1 && i < 40; i++) {
        const next = await act(WHEEL_DOWN.repeat(y > WHEEL_STEP + 1 ? WHEEL_STEP : 1));
        if (!next) break;
        for (y--; y >= 0; y--) if (next[y].prompt && next[y].text.trimEnd() === text) break;
      }
      // Went past it: back up until it shows again
      for (let i = 0; y < 0 && i < 8; i++) {
        const next = await act(WHEEL_UP);
        if (!next || next.slice(0, 4).some((r) => r.prompt && r.text.trimEnd() === text)) break;
      }
      break;
    }
    if (view[0].prompt) {
      // Right after another click it may be taken as part of a multi click: try once more
      if (!(await act(clickHeader())) && io.alive()) {
        await io.sleep(250);
        await act(clickHeader());
      }
      break;
    }
    step = PAGE_UP.repeat(2);
  }
  return io.rows();
}
