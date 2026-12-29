// Sidecar Agent – what the scan command reports (no Obsidian, tested in tests/scan.test.mjs).

/** What the scan command noticed about the page order: stderr lines "FOLGE …" or "NOTE …" (sorted), "HINWEIS …" or "WARNING …" and "PROTOKOLL …" or "SUMMARY …" (sheets). */
export function scanNotes(stderr) {
  return String(stderr || "")
    .split(/\r?\n/)
    .map((l) => /^(?:FOLGE|NOTE|HINWEIS|WARNING|PROTOKOLL|SUMMARY)\s+(.+)$/.exec(l.trim())?.[1])
    .filter(Boolean)
    .join("; ");
}

/** Does the scan command hold a halted scan? Only then may it be asked: other commands would take "--sitzung" for a file name. */
export function isHalted(code, stderr, args = []) {
  return code !== 0 && (code === 8 || args.length > 0 || /^BLATT [1-9]/m.test(String(stderr || "")));
}
