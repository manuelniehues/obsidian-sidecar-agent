// Scan button (src/scan-logic.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isHalted, scanNotes } from "../src/scan-logic.js";

test("notes of the scan command: order and sheets, no progress lines", () => {
  assert.equal(scanNotes("SEITE 1\nFOLGE rückwärts, Seiten umsortiert\nTEXT\nPROTOKOLL 9 Blätter\n"), "rückwärts, Seiten umsortiert; 9 Blätter");
  assert.equal(scanNotes(""), "");
});

test("halted scan: only when sheets are safe or an attempt to continue failed", () => {
  assert.equal(isHalted(5, "SEITE 1\nBLATT 4\nScan angehalten"), true);
  assert.equal(isHalted(5, "BLATT 0\nScan angehalten"), false);
  assert.equal(isHalted(5, "scan failed"), false); // a command without this feature is never asked
  assert.equal(isHalted(8, ""), true);
  assert.equal(isHalted(6, "Kein Papier im Einzug", ["--weiter"]), true);
  assert.equal(isHalted(6, "Kein Papier im Einzug"), false);
  assert.equal(isHalted(0, "BLATT 4", ["--weiter"]), false);
});
