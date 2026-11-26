/**
 * 行级 diff：只给「同步默认配置」的预览用，不追求 git 那种精细度。
 *
 * 做法：先剥掉公共前后缀（配置基本都是几百行、改动集中在中间），中间段用 LCS。
 * 中段太大时（两份完全不同的 YAML）退化成「整段替换」，避免 O(n·m) 把浏览器拖死。
 */

export type DiffLine =
  | { kind: 'add' | 'del' | 'context'; text: string }
  | { kind: 'gap'; count: number };

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  unchanged: boolean;
  /** 差异太大，中段按整段替换展示 */
  truncated: boolean;
}

/** LCS 表的上限（单元格数）。超过就退化，1e6 大约 4MB 的 Int32Array。 */
const MAX_CELLS = 1_000_000;
const DEFAULT_CONTEXT = 3;

export function diffLines(before: string, after: string, context = DEFAULT_CONTEXT): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;

  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA -= 1;
    tailB -= 1;
  }

  const midA = a.slice(head, tailA);
  const midB = b.slice(head, tailB);

  let truncated = false;
  let mid: DiffLine[];
  if (midA.length === 0 || midB.length === 0) {
    mid = [...delAll(midA), ...addAll(midB)];
  } else if (midA.length * midB.length > MAX_CELLS) {
    truncated = true;
    mid = [...delAll(midA), ...addAll(midB)];
  } else {
    mid = lcsOps(midA, midB);
  }

  const added = mid.filter((line) => line.kind === 'add').length;
  const removed = mid.filter((line) => line.kind === 'del').length;

  const all: DiffLine[] = [
    ...(head > 0 ? toContext(a.slice(0, head)) : []),
    ...mid,
    ...(tailA < a.length ? toContext(a.slice(tailA)) : []),
  ];

  return {
    lines: collapse(all, context),
    added,
    removed,
    unchanged: added === 0 && removed === 0,
    truncated,
  };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function toContext(lines: string[]): DiffLine[] {
  return lines.map((text) => ({ kind: 'context', text }));
}

function delAll(lines: string[]): DiffLine[] {
  return lines.map((text) => ({ kind: 'del', text }));
}

function addAll(lines: string[]): DiffLine[] {
  return lines.map((text) => ({ kind: 'add', text }));
}

function lcsOps(a: string[], b: string[]): DiffLine[] {
  const width = b.length + 1;
  const dp = new Int32Array((a.length + 1) * width);

  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = a[i] as string;
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        row === b[j]
          ? (dp[(i + 1) * width + j + 1] as number) + 1
          : Math.max(dp[(i + 1) * width + j] as number, dp[i * width + j + 1] as number);
    }
  }

  const ops: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i] as string;
    const right = b[j] as string;
    if (left === right) {
      ops.push({ kind: 'context', text: left });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * width + j] as number) >= (dp[i * width + j + 1] as number)) {
      ops.push({ kind: 'del', text: left });
      i += 1;
    } else {
      ops.push({ kind: 'add', text: right });
      j += 1;
    }
  }
  while (i < a.length) {
    ops.push({ kind: 'del', text: a[i] as string });
    i += 1;
  }
  while (j < b.length) {
    ops.push({ kind: 'add', text: b[j] as string });
    j += 1;
  }
  return ops;
}

/** 只留改动附近几行，远处的相同内容折成一条 gap。 */
function collapse(lines: DiffLine[], context: number): DiffLine[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, index) => {
    if (line.kind !== 'add' && line.kind !== 'del') return;
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length - 1, index + context);
    for (let k = from; k <= to; k += 1) keep[k] = 1;
  });

  const out: DiffLine[] = [];
  let hidden = 0;
  lines.forEach((line, index) => {
    if (keep[index] === 1) {
      if (hidden > 0) {
        out.push({ kind: 'gap', count: hidden });
        hidden = 0;
      }
      out.push(line);
    } else {
      hidden += 1;
    }
  });
  if (hidden > 0) out.push({ kind: 'gap', count: hidden });
  return out;
}
