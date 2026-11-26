import { describe, expect, it } from 'vitest';
import { diffLines } from '@/shared/diff';

const text = (lines: string[]) => lines.join('\n');

describe('diffLines', () => {
  it('完全相同就是 unchanged', () => {
    const diff = diffLines('a\nb\nc', 'a\nb\nc');
    expect(diff.unchanged).toBe(true);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
  });

  it('中间改动只算增删行数，公共前后缀折成 gap', () => {
    const before = text(Array.from({ length: 20 }, (_, i) => `line ${i}`));
    const after = text([...Array.from({ length: 20 }, (_, i) => `line ${i}`), 'new tail']);
    const diff = diffLines(before, after);

    expect(diff.unchanged).toBe(false);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.lines.some((line) => line.kind === 'gap')).toBe(true);
    expect(diff.lines[diff.lines.length - 1]).toEqual({ kind: 'add', text: 'new tail' });
  });

  it('替换一行给出 del + add', () => {
    const diff = diffLines('a\nb\nc', 'a\nB\nc');
    const body = diff.lines.filter((line) => line.kind !== 'gap');
    expect(body).toContainEqual({ kind: 'del', text: 'b' });
    expect(body).toContainEqual({ kind: 'add', text: 'B' });
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
  });

  it('CRLF 与 LF 视为同一份内容', () => {
    expect(diffLines('a\r\nb', 'a\nb').unchanged).toBe(true);
  });

  it('空内容不炸', () => {
    expect(diffLines('', '').unchanged).toBe(true);
    expect(diffLines('', 'a').added).toBe(1);
    expect(diffLines('a', '').removed).toBe(1);
  });

  it('差异太大时退化成整段替换，并标记 truncated', () => {
    // 2000 × 2000 超过 MAX_CELLS(1e6)，走退化分支
    const before = text(Array.from({ length: 2000 }, (_, i) => `a${i}`));
    const after = text(Array.from({ length: 2000 }, (_, i) => `b${i}`));
    const diff = diffLines(before, after);
    expect(diff.truncated).toBe(true);
    expect(diff.added).toBe(2000);
    expect(diff.removed).toBe(2000);
  });

  it('相隔很远的改动都会保留', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const next = [...lines];
    next[5] = 'changed near top';
    next[90] = 'changed near bottom';
    const diff = diffLines(text(lines), text(next));
    const texts = diff.lines.flatMap((line) => (line.kind === 'gap' ? [] : [line.text]));
    expect(texts).toContain('changed near top');
    expect(texts).toContain('changed near bottom');
  });
});
