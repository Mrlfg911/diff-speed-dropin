// A faster drop-in for makefun-diff 1.0.0.
//
// The answer is the baseline's, byte for byte: the same longest common prefix then suffix, the same
// greedy Myers scan from the first lines, the same candidate rule (a deletion past the furthest
// (d-1) point on diagonal k-1, an insertion past the furthest (d-1) point on k+1, whichever lies
// further into the old text, the deletion when both reach one point), the same refusal to prune an
// edge diagonal, the same snakes, and the same hunks, headers and "%" markers.
//
// What differs is the bookkeeping, which is where the baseline spends its time. Lines are interned
// to small integers once, so the scan compares integers instead of strings. The frontier of every
// step is kept in one flat Int32Array of "old position + 2", where 0 means "no path reached this
// diagonal", so a step needs no per-cell liveness array. Rows are laid out triangularly and each
// cell is written exactly once, so nothing is pre-cleared. The two edge diagonals of a row are
// handled outside the inner loop, which lets the inner loop read both parents without a bounds
// check. The path is then read back from those integers instead of being carried through the
// search as a linked history of objects.

export const FORMAT = 'makefun-diff/1';
export const CONTEXT = 3;

const KEEP = 1;
const DELETE = 2;
const INSERT = 3;

const OP = ['', '=', '-', '+'];

export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

// ---------------------------------------------------------------- the frontier

// The frontier of step d is row d of this buffer, its diagonals k = -d..d at [d*d + k + d]. A cell
// holds the old position its furthest path reached, plus 2; 0 means no path reached it. Rows are
// disjoint and adjacent, so growing the buffer only moves it, never the indices within a row.
let cap = 0;
let buf = new Int32Array(0);

function growBuffer(rows) {
  if (rows <= cap) return;
  let next = cap === 0 ? 2048 : cap;
  while (next < rows) next *= 2;
  const fresh = new Int32Array(next * next);
  if (cap > 0) fresh.set(buf.subarray(0, cap * cap));
  buf = fresh;
  cap = next;
}

// ---------------------------------------------------------------- the search

// The edit runs of the middle part, in order: [{ kind, count }].
function search(oldTokens, newTokens) {
  const oldLen = oldTokens.length;
  const newLen = newTokens.length;

  // Lines to small integers: equality stays exact (the same code units, "\n" included) while the
  // scan only ever compares integers.
  const ids = new Map();
  const oldIds = new Int32Array(oldLen);
  for (let i = 0; i < oldLen; i++) {
    const line = oldTokens[i];
    const id = ids.get(line);
    if (id === undefined) {
      oldIds[i] = ids.size + 1;
      ids.set(line, ids.size + 1);
    } else oldIds[i] = id;
  }
  const newIds = new Int32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const line = newTokens[i];
    const id = ids.get(line);
    if (id === undefined) {
      newIds[i] = ids.size + 1;
      ids.set(line, ids.size + 1);
    } else newIds[i] = id;
  }

  // d = 0: the common prefix only, walked from the empty path at (0, 0).
  let oldPos = -1;
  let newPos = -1;
  let common = 0;
  while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldIds[oldPos + 1] === newIds[newPos + 1]) {
    newPos++;
    oldPos++;
    common++;
  }
  if (oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
    return common > 0 ? [{ kind: KEEP, count: common }] : [];
  }

  growBuffer(64);
  let pos = buf;
  pos[0] = oldPos + 2;

  const maxEdit = oldLen + newLen;
  let endD = -1;
  let endK = 0;

  for (let d = 1; d <= maxEdit; d++) {
    if (d + 1 > cap) {
      growBuffer(d + 1);
      pos = buf;
    }
    const row = d * d;
    const prev = (d - 1) * (d - 1);
    const inc = d - 1;
    let k = -d;

    while (k <= d) {
      // Both parents are read before this row is written, and a row is disjoint from the last.
      // The two edge diagonals have one parent each, so they are taken outside the fast loop.
      const remCell = prev + k - 1 + inc;
      const addCell = prev + k + 1 + inc;
      const remRaw = remCell >= prev ? pos[remCell] : 0;
      const addRaw = addCell <= prev + 2 * inc ? pos[addCell] : 0;

      const canRemove = remRaw !== 0 && remRaw - 2 + 1 < oldLen;
      const canAdd = addRaw !== 0 && addRaw - 2 - k < newLen;

      if (!canRemove && !canAdd) {
        pos[row + k + d] = 0;
        k += 2;
        continue;
      }

      // The tie-break: further into the old text wins, and the deletion wins a tie.
      const byDeletion = canRemove ? remRaw - 1 : -2;
      const byInsertion = canAdd ? addRaw - 2 : -2;
      oldPos = byDeletion >= byInsertion ? remRaw - 1 : addRaw - 2;

      newPos = oldPos - k;
      while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldIds[oldPos + 1] === newIds[newPos + 1]) {
        newPos++;
        oldPos++;
      }

      pos[row + k + d] = oldPos + 2;

      if (oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
        endD = d;
        endK = k;
        break;
      }
      k += 2;
    }
    if (endD >= 0) break;
  }

  if (endD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // ------------------------------------------------------------ read the path back
  //
  // From the last step the path is: a snake, the edit that opened it, the path it extends. Walking
  // that backwards rebuilds the run list with the same candidate rule, so the runs come out in the
  // order the baseline records them.
  const runs = [];
  let d = endD;
  let k = endK;
  let x = pos[endD * endD + endK + endD] - 2;

  while (d > 0) {
    const prev = (d - 1) * (d - 1);
    const inc = d - 1;
    const remCell = prev + k - 1 + inc;
    const addCell = prev + k + 1 + inc;
    const remRaw = remCell >= prev ? pos[remCell] : 0;
    const addRaw = addCell <= prev + 2 * inc ? pos[addCell] : 0;

    const canRemove = remRaw !== 0 && remRaw - 2 + 1 < oldLen;
    const canAdd = addRaw !== 0 && addRaw - 2 - k < newLen;
    const deleted = (canRemove ? remRaw - 1 : -2) >= (canAdd ? addRaw - 2 : -2);

    const afterEdit = deleted ? remRaw - 1 : addRaw - 2;
    const snake = x - afterEdit;
    if (snake > 0) runs.push({ kind: KEEP, count: snake });
    runs.push({ kind: deleted ? DELETE : INSERT, count: 1 });

    k = deleted ? k - 1 : k + 1;
    // A deletion consumed one old line, so the step before ended one line earlier; an insertion
    // consumed none and left the position where it was.
    x = deleted ? afterEdit - 1 : afterEdit;
    d--;
  }
  if (x + 1 > 0) runs.push({ kind: KEEP, count: x + 1 });

  runs.reverse();

  // Neighbouring edits of one kind are one run, as the baseline's own history keeps them.
  const merged = [];
  for (const r of runs) {
    const lastRun = merged[merged.length - 1];
    if (lastRun !== undefined && lastRun.kind === r.kind) lastRun.count += r.count;
    else merged.push({ kind: r.kind, count: r.count });
  }
  return merged;
}

// ---------------------------------------------------------------- the patch

function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const middle = prefix === 0 && suffix === 0
    ? search(a, b)
    : search(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix));
  for (const r of middle) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prevRun = h !== undefined ? h[h.length - 1] : undefined;
    if (prevRun !== undefined && c.o - (prevRun.o + prevRun.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(OP[KEEP], a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(OP[DELETE], a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(OP[INSERT], b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(OP[KEEP], a[at]));
  }
  return out.join('');
}

/** The entry point the harness calls: one answer per input. */
export function run(input) {
  return diffPatch(input);
}

export default run;
