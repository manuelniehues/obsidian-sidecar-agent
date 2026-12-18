// Sidecar Agent – line and word differences for "Show changes" (no dependencies)

const MAX_EDITS = 1500; // beyond that the rest counts as replaced; keeps huge rewrites fast

/** Myers diff of two arrays: [{op: "same"|"del"|"add", items: [...]}], deletions before additions. */
export function diffArrays(a, b, maxEdits = MAX_EDITS) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops = [];
  const push = (op, item) => {
    const last = ops[ops.length - 1];
    if (last?.op === op) last.items.push(item);
    else ops.push({ op, items: [item] });
  };
  for (let i = 0; i < start; i++) push("same", a[i]);
  for (const [op, item] of middle(a.slice(start, endA), b.slice(start, endB), maxEdits)) push(op, item);
  for (let i = endA; i < a.length; i++) push("same", a[i]);
  return tidy(ops);
}

function middle(a, b, maxEdits) {
  const n = a.length;
  const m = b.length;
  const replaced = () => [...a.map((x) => ["del", x]), ...b.map((x) => ["add", x])];
  if (!n || !m) return replaced();
  const max = Math.min(n + m, maxEdits);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // only the diagonals this round can read
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace, d);
    }
  }
  return replaced();
}

function backtrack(a, b, trace, dEnd) {
  const out = [];
  let x = a.length;
  let y = b.length;
  for (let d = dEnd; d >= 0; d--) {
    const row = trace[d];
    const at = (k) => row[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push(["same", a[x - 1]]);
      x--;
      y--;
    }
    if (d === 0) break;
    if (x === prevX) out.push(["add", b[y - 1]]);
    else out.push(["del", a[x - 1]]);
    x = prevX;
    y = prevY;
  }
  return out.reverse();
}

/** Within a run of changes, all deletions come first. */
function tidy(ops) {
  const out = [];
  let del = [];
  let add = [];
  const flush = () => {
    if (del.length) out.push({ op: "del", items: del });
    if (add.length) out.push({ op: "add", items: add });
    del = [];
    add = [];
  };
  for (const o of ops) {
    if (o.op === "same") {
      flush();
      out.push(o);
    } else if (o.op === "del") del = del.concat(o.items);
    else add = add.concat(o.items);
  }
  flush();
  return out;
}

const splitLines = (s) => {
  if (!s) return [];
  const l = s.replace(/\r\n/g, "\n").split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
};
const words = (s) => s.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) || [];

/**
 * One changed line as segments [{op, text}], or null when the two lines have too little in common
 * (then they are shown as one deleted and one added line).
 */
export function wordDiff(a, b) {
  const ops = diffArrays(words(a), words(b), 400).map((o) => ({ op: o.op, text: o.items.join("") }));
  const same = ops.reduce((n, o) => n + (o.op === "same" ? o.text.trim().length : 0), 0);
  return same * 2 >= Math.min(a.trim().length, b.trim().length) && same > 0 ? ops : null;
}

/** Shortens long unchanged text inside a changed line: a paragraph is a single line in Markdown. */
function elide(segs, keep = 70) {
  return segs.map((s, i) => {
    if (s.op !== "same" || s.text.length <= keep * 2 + 20) return s;
    const head = i > 0 ? s.text.slice(0, keep) : "";
    const tail = i < segs.length - 1 ? s.text.slice(-keep) : "";
    return { op: "same", text: `${head} … ${tail}` };
  });
}

function rowsOf(ops, context) {
  const rows = [];
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (o.op === "same") {
      const head = i > 0 ? context : 0;
      const tail = i < ops.length - 1 ? context : 0;
      if (o.items.length <= head + tail) for (const text of o.items) rows.push({ op: "same", text });
      else {
        for (const text of o.items.slice(0, head)) rows.push({ op: "same", text });
        if (head && tail) rows.push({ op: "gap" });
        for (const text of tail ? o.items.slice(-tail) : []) rows.push({ op: "same", text });
      }
      continue;
    }
    const next = ops[i + 1];
    if (o.op === "del" && next?.op === "add") {
      const pairs = Math.min(o.items.length, next.items.length);
      for (let j = 0; j < pairs; j++) {
        const segs = wordDiff(o.items[j], next.items[j]);
        if (segs) rows.push({ op: "change", segs: elide(segs) });
        else rows.push({ op: "del", text: o.items[j] }, { op: "add", text: next.items[j] });
      }
      for (const text of o.items.slice(pairs)) rows.push({ op: "del", text });
      for (const text of next.items.slice(pairs)) rows.push({ op: "add", text });
      i++;
      continue;
    }
    for (const text of o.items) rows.push({ op: o.op, text });
  }
  return rows;
}

const countOps = (ops) => ({
  added: ops.reduce((n, o) => n + (o.op === "add" ? o.items.length : 0), 0),
  removed: ops.reduce((n, o) => n + (o.op === "del" ? o.items.length : 0), 0),
});

/** Differences between two texts: {added, removed, rows}; rows: same/del/add {text}, change {segs}, gap. */
export function textDiff(before, after, context = 1) {
  const ops = diffArrays(splitLines(before), splitLines(after));
  const changed = ops.some((o) => o.op !== "same");
  return { ...countOps(ops), rows: changed ? rowsOf(ops, context) : [] };
}

/** The same for the hunks Claude Code stores with its Edit and Write results (structuredPatch). */
export function patchDiff(hunks, context = 1) {
  const out = { added: 0, removed: 0, rows: [] };
  for (const h of hunks) {
    const ops = [];
    for (const l of h.lines || []) {
      const op = l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === " " ? "same" : null;
      if (!op) continue; // "\ No newline at end of file"
      const last = ops[ops.length - 1];
      if (last?.op === op) last.items.push(l.slice(1));
      else ops.push({ op, items: [l.slice(1)] });
    }
    const t = tidy(ops);
    const c = countOps(t);
    if (!c.added && !c.removed) continue;
    if (out.rows.length) out.rows.push({ op: "gap" });
    out.added += c.added;
    out.removed += c.removed;
    out.rows.push(...rowsOf(t, context));
  }
  return out;
}
