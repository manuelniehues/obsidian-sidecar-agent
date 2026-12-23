// File button (src/attach-logic.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { ageParts, attachText, convertedPath, isImage, needsConversion, recentFiles, shortDir } from "../src/attach-logic.js";
import { tmpDir } from "./helpers.mjs";

test("newest files from several folders, no hidden, partial or subfolder entries", async () => {
  const a = tmpDir();
  const b = tmpDir();
  const put = (dir, name, ageMin) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, "x");
    const t = new Date(Date.now() - ageMin * 60000);
    fs.utimesSync(p, t, t);
    return p;
  };
  put(a, "old.pdf", 600);
  put(b, "Bildschirmfoto 1.png", 1);
  put(a, "mid.jpg", 30);
  put(a, ".DS_Store", 0);
  put(b, "half.crdownload", 0);
  put(a, "Panorama.af~lock~", 0);
  fs.mkdirSync(path.join(a, "folder"));
  const got = await recentFiles([a, b, path.join(a, "missing")], 8);
  // creation time is "now" for all of them, so sort by name of the later time is not testable; check membership
  assert.deepEqual(got.map((f) => f.name).sort(), ["Bildschirmfoto 1.png", "mid.jpg", "old.pdf"]);
  assert.equal((await recentFiles([a, b], 2)).length, 2);
});

test("prompt text, images, ages, short folders", () => {
  assert.equal(attachText(["/Users/x/Desktop/a.png", "/Users/x/Downloads/b c.pdf"]), '@/Users/x/Desktop/a.png @"/Users/x/Downloads/b c.pdf" ');
  assert.ok(isImage("A.JPG") && isImage("x.heic") && !isImage("x.pdf"));
  const now = 1_000_000_000_000;
  assert.deepEqual(ageParts(now - 10000, now), { unit: "now", n: 0 });
  assert.deepEqual(ageParts(now - 5 * 60000, now), { unit: "min", n: 5 });
  assert.deepEqual(ageParts(now - 3 * 3600000, now), { unit: "hours", n: 3 });
  assert.deepEqual(ageParts(now - 2 * 86400000, now), { unit: "days", n: 2 });
  assert.equal(ageParts(now - 30 * 86400000, now).unit, "date");
  assert.equal(shortDir("/Users/x/Desktop", "/Users/x"), "~/Desktop");
  assert.equal(shortDir("/Volumes/y", "/Users/x"), "/Volumes/y");
});

test("HEIC and TIFF are converted, to a path per file and time", () => {
  assert.ok(needsConversion("IMG_0062.HEIC") && needsConversion("a.tif") && !needsConversion("a.png"));
  assert.equal(convertedPath("/x/IMG_0062.HEIC", 36, "/tmp/c"), "/tmp/c/IMG_0062-10.jpg");
  assert.equal(convertedPath("/x/a b.heic", 36, "/tmp/c", "thumb-"), "/tmp/c/thumb-a b-10.jpg");
  assert.equal(convertedPath("/x/Brief.pdf", 36, "/tmp/c", "ql-", ".png"), "/tmp/c/ql-Brief-10.png");
});
