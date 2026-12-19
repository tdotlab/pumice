/**
 * Fuzzy scorer & match highlighter for Quick Switcher and Command Palette.
 * Zero dependencies, deterministic scoring, Unicode-safe index tracking.
 */

export interface FuzzyMatch {
  score: number;
  indices: number[];
}

export interface RankedItem<T> {
  item: T;
  score: number;
  indices: number[];
  matchedKey: string;
}

const WORD_BOUNDARY = /[\s/\\._\-:()]/;

/**
 * Score `query` against `candidate` using case-insensitive subsequence match
 * with bonuses for exact, prefix, word-boundary, and consecutive hits.
 * Returns null when `query` is not a subsequence of `candidate`.
 */
export function fuzzyScore(query: string, candidate: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (q === '') return { score: 0, indices: [] };
  const c = candidate.toLowerCase();
  if (c === '') return null;

  if (c === q) {
    return {
      score: 1000 + Math.max(0, 80 - candidate.length),
      indices: Array.from({ length: candidate.length }, (_, i) => i),
    };
  }

  // Fast exact substring bonus path (still picks best boundary occurrence).
  const directIdx = c.indexOf(q);
  if (directIdx !== -1) {
    const atStart = directIdx === 0;
    const atBoundary = atStart || WORD_BOUNDARY.test(candidate[directIdx - 1]);
    const indices = Array.from({ length: q.length }, (_, i) => directIdx + i);
    const score =
      (atStart ? 520 : atBoundary ? 420 : 280) +
      q.length * 10 -
      Math.min(directIdx, 60) -
      Math.min(candidate.length - q.length, 80) * 0.5;
    return { score, indices };
  }

  // General subsequence matching with greedy look-ahead to prefer word starts.
  const indices: number[] = [];
  let score = 0;
  let ci = 0;
  let lastMatch = -2;

  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    let found = -1;
    let firstFound = -1;

    for (let k = ci; k < c.length; k++) {
      if (c[k] !== ch) continue;
      if (firstFound === -1) firstFound = k;
      const isBoundary = k === 0 || WORD_BOUNDARY.test(candidate[k - 1]);
      const isConsecutive = k === lastMatch + 1;
      if (isConsecutive || isBoundary) {
        found = k;
        break;
      }
    }

    if (found === -1) found = firstFound;
    if (found === -1) return null;

    indices.push(found);
    if (found === 0) {
      score += 36;
    } else if (found === lastMatch + 1) {
      score += 24;
    } else if (WORD_BOUNDARY.test(candidate[found - 1])) {
      score += 28;
    } else if (isCamelBoundary(candidate, found)) {
      score += 20;
    } else {
      score += 8;
      if (lastMatch >= 0) score -= Math.min(found - lastMatch - 1, 15);
    }
    lastMatch = found;
    ci = found + 1;
  }

  // Favor shorter, tighter targets.
  score -= Math.min(candidate.length - q.length, 80) * 0.25;
  return { score, indices };
}

function isCamelBoundary(text: string, index: number): boolean {
  if (index <= 0) return false;
  const prev = text[index - 1];
  const curr = text[index];
  return prev === prev.toLowerCase() && prev !== prev.toUpperCase() && curr === curr.toUpperCase() && curr !== curr.toLowerCase();
}

/**
 * Rank items against one or more searchable text keys per item.
 * Keys earlier in the array receive a subtle tie-breaker boost.
 */
export function fuzzyRank<T>(
  query: string,
  items: T[],
  getKeys: (item: T) => string[],
  limit = 60,
): RankedItem<T>[] {
  const trimmed = query.trim();
  if (trimmed === '') {
    return items.slice(0, limit).map(item => ({
      item,
      score: 0,
      indices: [],
      matchedKey: getKeys(item)[0] ?? '',
    }));
  }

  const ranked: RankedItem<T>[] = [];
  for (const item of items) {
    const keys = getKeys(item);
    let best: RankedItem<T> | null = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!key) continue;
      const hit = fuzzyScore(trimmed, key);
      if (!hit) continue;
      const adjusted = hit.score + Math.max(0, 18 - i * 6);
      if (!best || adjusted > best.score) {
        best = { item, score: adjusted, indices: hit.indices, matchedKey: key };
      }
    }
    if (best) ranked.push(best);
  }

  ranked.sort((a, b) => b.score - a.score || a.matchedKey.localeCompare(b.matchedKey));
  return ranked.slice(0, limit);
}

/**
 * Split text into plain and highlighted segments based on sorted match indices.
 * Safe for building DOM nodes without innerHTML.
 */
export function splitMatchSegments(
  text: string,
  indices: number[],
): Array<{ text: string; match: boolean }> {
  if (!indices || indices.length === 0) return [{ text, match: false }];
  const set = new Set(indices);
  const segments: Array<{ text: string; match: boolean }> = [];
  let start = 0;
  let currentMatch = set.has(0);

  for (let i = 1; i <= text.length; i++) {
    const nextMatch = i < text.length ? set.has(i) : !currentMatch;
    if (i === text.length || nextMatch !== currentMatch) {
      segments.push({ text: text.slice(start, i), match: currentMatch });
      start = i;
      currentMatch = nextMatch;
    }
  }
  return segments;
}

/**
 * Render fuzzy-highlighted text safely into a parent element.
 */
export function appendHighlightedText(
  doc: Document,
  parent: HTMLElement,
  text: string,
  indices: number[],
): void {
  for (const seg of splitMatchSegments(text, indices)) {
    if (seg.match) {
      const mark = doc.createElement('mark');
      mark.className = 'fuzzy-mark';
      mark.textContent = seg.text;
      parent.append(mark);
    } else {
      parent.append(doc.createTextNode(seg.text));
    }
  }
}
