// Detects a dead terminal connection: a key was typed and nothing at all came back.
// Claude Code redraws its prompt line on every typed character, so silence means that the attached
// client or the background session behind it hangs.

export const STALL_MS = 8000;
const RETRY_MS = 10 * 60 * 1000;

/** Only typed text counts. Enter, Esc, arrows, mouse and focus reports may rightly stay without output. */
export function expectsEcho(data) {
  return typeof data === "string" && data.length > 0 && data.charCodeAt(0) >= 0x20 && data.charCodeAt(0) !== 0x7f;
}

/**
 * Output with visible text. While the background session hangs, `claude attach` still answers a key
 * with terminal mode sequences only, which must not pass as a sign of life.
 */
export function hasVisibleText(chunk) {
  const text = String(chunk)
    // eslint-disable-next-line no-control-regex -- terminal output is made of control characters
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g, "")
    // eslint-disable-next-line no-control-regex -- terminal output is made of control characters
    .replace(/[\x00-\x20\x7f]/g, "");
  return text.length > 0;
}

/** What to do about a stall: reconnect first; if that did not help shortly before, ask for a restart. */
export function stallAction(now, lastReconnect, lastAsked) {
  if (!lastReconnect || now - lastReconnect > RETRY_MS) return "reconnect";
  if (!lastAsked || now - lastAsked > RETRY_MS) return "ask";
  return "none";
}
