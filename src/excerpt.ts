import { escapeRegExp } from "./regex.js";
import { safeSlice, trimText } from "./shape.js";

// Lines that are page furniture rather than content: copy buttons, anchors, standalone rules, TOC labels.
const FURNITURE_LINE = /^(?:copy|copied|#|¶|edit|编辑|編輯|目录|目錄|table of contents|skip to (?:main )?content|on this page|[\s|:*#=_\-–—]+)$/i;
const TABLE_SEPARATOR_LINE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;
const TABLE_ROW_LINE = /^\s*\|?[^|\n]*\|[^|\n]*\|?\s*$/;
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/;

// Supports one level of balanced parentheses inside Markdown URLs (e.g. Wikipedia links).
const MARKDOWN_IMAGE = /!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g;
const MARKDOWN_EMPTY_LINK = /\[[ \t]*\]\((?:[^()]|\([^()]*\))*\)/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\((?:https?:|\/|#)(?:[^()]|\([^()]*\))*\)/g;

const STOPWORDS = new Set([
  // 2-char English stopwords (kept out so 2-char technical terms like go/ai/ts/js/db/ip/v2/c# stay).
  "is", "in", "on", "at", "to", "of", "or", "as", "by", "be", "do", "an", "if", "it",
  "no", "so", "up", "we", "he", "me", "my", "us", "am", "vs", "re", "ll", "ve",
  // Common 3+ char stopwords.
  "the", "and", "for", "how", "what", "why", "does", "with", "from", "this", "that", "are", "was", "were",
  "you", "your", "can", "use", "using", "about", "into", "when", "which", "who", "best", "via",
]);

// High-frequency Chinese function words stripped before bigram generation so core technical terms win.
const CJK_STOPWORD_PHRASES = [
  "为什么", "為什麼", "是不是", "有没有", "有沒有", "怎么样", "怎麼樣", "怎么用", "怎麼用",
  "如何", "怎么", "怎麼", "怎样", "怎樣", "可以", "能够", "能夠", "使用", "进行", "進行",
  "什么", "什麼", "哪些", "哪个", "哪個", "关于", "關於", "是否", "请问", "請問",
  "以及", "或者", "但是", "因为", "因為", "所以", "如果", "这个", "這個", "那个", "那個",
  "这些", "這些", "那些", "一些", "一下", "一个", "一個", "不是", "没有", "沒有",
  "就是", "还是", "還是", "已经", "已經", "应该", "應該", "可能",
];
const CJK_STOPWORD_SET = new Set(CJK_STOPWORD_PHRASES);
const CJK_STOPWORD_REGEX = new RegExp(CJK_STOPWORD_PHRASES.map(escapeRegExp).join("|"), "g");

const SEARCH_OPERATOR = /(?<=^|\s)-?(?:site|inurl|intitle|filetype|ext|after|before|lang|language):(?:"[^"]*"|\S+)/g;
const LATIN_TERM = /[a-z0-9][a-z0-9._+#-]*[a-z0-9+#]/g;
const CJK_RUN = /[㐀-鿿]+/g;
const IS_CJK_TERM = /[㐀-鿿]/;

const ABBREVIATIONS = new Set([
  "e.g", "i.e", "etc", "vs", "dr", "mr", "mrs", "ms", "prof", "sr", "jr",
  "inc", "ltd", "corp", "st", "fig", "no", "vol", "eq", "ref", "sec", "ch",
  "pp", "cf", "al", "approx", "u.s", "u.k", "u.n", "a.m", "p.m",
]);
const WINDOW_BOUNDARY_CHAR = /[，。！？；：、\s]/;
const SENTENCE_END_CJK = /[。！？]/;

interface StructuralBlock {
  kind: "code" | "table" | "text";
  lines: string[];
  startLine: number;
}

function isTableContentRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("|")) return false;
  if (TABLE_SEPARATOR_LINE.test(trimmed)) return false;
  if (FURNITURE_LINE.test(trimmed)) return false;
  return TABLE_ROW_LINE.test(trimmed);
}

/** Partition Markdown text into fenced code blocks, Markdown table blocks, and prose lines. */
function parseStructuralBlocks(rawLines: readonly string[]): StructuralBlock[] {
  const blocks: StructuralBlock[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i] ?? "";
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch?.[2]) {
      const marker = fenceMatch[2];
      const fenceChar = marker[0]!;
      const fenceLen = marker.length;
      const startLine = i;
      const codeLines = [line];
      i += 1;
      while (i < rawLines.length) {
        const nextLine = rawLines[i] ?? "";
        codeLines.push(nextLine);
        i += 1;
        const trimmed = nextLine.trim();
        if (trimmed.length >= fenceLen && trimmed.startsWith(fenceChar.repeat(fenceLen))
          && new RegExp(`^\\${fenceChar}{${fenceLen},}$`).test(trimmed)) {
          break;
        }
      }
      blocks.push({ kind: "code", lines: codeLines, startLine });
      continue;
    }

    // Real Markdown table: header row followed by a `| --- |` separator row and 0+ body rows.
    if (
      i + 1 < rawLines.length
      && isTableContentRow(line)
      && TABLE_SEPARATOR_LINE.test(rawLines[i + 1] ?? "")
    ) {
      const startLine = i;
      const tableLines = [line, rawLines[i + 1]!];
      i += 2;
      while (i < rawLines.length && (isTableContentRow(rawLines[i] ?? "") || TABLE_SEPARATOR_LINE.test(rawLines[i] ?? ""))) {
        tableLines.push(rawLines[i]!);
        i += 1;
      }
      blocks.push({ kind: "table", lines: tableLines, startLine });
      continue;
    }

    blocks.push({ kind: "text", lines: [line], startLine: i });
    i += 1;
  }
  return blocks;
}

function cleanProseLine(line: string): string {
  return line
    .replace(MARKDOWN_IMAGE, "")
    .replace(MARKDOWN_EMPTY_LINK, "")
    .replace(MARKDOWN_LINK, "$1")
    .replace(/\s+(?:#|¶)\s*$/, "")
    .replace(/[ \t\u00a0]{2,}/g, " ")
    .trim();
}

function cleanTableRow(line: string): string {
  if (TABLE_SEPARATOR_LINE.test(line)) return line.trim();
  return line
    .replace(MARKDOWN_IMAGE, "")
    .replace(MARKDOWN_EMPTY_LINK, "")
    .replace(MARKDOWN_LINK, "$1")
    .trim();
}

/**
 * Remove page furniture from a search excerpt while preserving fenced code block
 * indentation, Markdown table structure/separators, and parenthesized URLs.
 */
export function cleanExcerpt(text: string): string {
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks = parseStructuralBlocks(rawLines);
  const out: string[] = [];

  for (const block of blocks) {
    if (block.kind === "code") {
      // Preserve exact indentation and content inside fenced code blocks.
      out.push(...block.lines.map((line) => line.replace(/[ \t]+$/, "")));
      continue;
    }
    if (block.kind === "table") {
      for (const row of block.lines) {
        const cleaned = cleanTableRow(row);
        if (cleaned) out.push(cleaned);
      }
      continue;
    }
    const cleaned = cleanProseLine(block.lines[0] ?? "");
    if (cleaned && !FURNITURE_LINE.test(cleaned)) {
      out.push(cleaned);
    }
  }
  return out.join("\n");
}

function sampleEvenly(items: string[], maxCount: number): string[] {
  if (items.length <= maxCount) return items;
  if (maxCount <= 1) return items.slice(0, maxCount);
  const picked: string[] = [];
  const step = (items.length - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i += 1) {
    const candidate = items[Math.round(i * step)];
    if (candidate && !picked.includes(candidate)) picked.push(candidate);
  }
  return picked;
}

function extractCjkBigrams(runs: readonly string[], filterStopwords: boolean): string[] {
  const effectiveRuns: string[] = [];
  for (const run of runs) {
    if (!filterStopwords) {
      effectiveRuns.push(run);
      continue;
    }
    const stripped = run.replace(CJK_STOPWORD_REGEX, " ").trim();
    for (const part of stripped.split(/\s+/)) {
      if (part) effectiveRuns.push(part);
    }
  }
  const all = new Set<string>();
  for (const run of effectiveRuns) {
    if (run.length === 1) {
      if (!filterStopwords || effectiveRuns.length === 1) all.add(run);
      continue;
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      const gram = run.slice(index, index + 2);
      if (filterStopwords && CJK_STOPWORD_SET.has(gram)) continue;
      all.add(gram);
    }
  }
  return Array.from(all);
}

/**
 * Words worth matching: Latin/technical terms of 2+ characters (excluding
 * stopwords and search operators) and CJK character pairs (excluding high-frequency
 * Chinese function words). In bilingual queries, CJK bigram count is bounded so
 * English terms are not drowned out.
 */
export function queryTerms(query: string): string[] {
  const plain = query
    .toLowerCase()
    .replace(SEARCH_OPERATOR, " ")
    .replace(/["“”'()「」『』]/g, " ");

  const latinTerms = new Set<string>();
  for (const word of plain.match(LATIN_TERM) ?? []) {
    if (!STOPWORDS.has(word)) latinTerms.add(word);
  }

  const runs = plain.match(CJK_RUN) ?? [];
  let cjkTerms = extractCjkBigrams(runs, true);
  // Fallback when the entire query consists solely of Chinese function words.
  if (cjkTerms.length === 0 && latinTerms.size === 0 && runs.length > 0) {
    cjkTerms = extractCjkBigrams(runs, false);
  }

  if (latinTerms.size > 0 && cjkTerms.length > 0) {
    const maxCjk = Math.max(6, latinTerms.size * 3);
    if (cjkTerms.length > maxCjk) {
      const cleanedRuns = runs
        .flatMap((run) => run.replace(CJK_STOPWORD_REGEX, " ").split(/\s+/))
        .filter(Boolean);
      const sourceRuns = cleanedRuns.length ? cleanedRuns : runs;
      const runBuckets = sourceRuns.map((run) => {
        if (run.length === 1) return [run];
        const pairs: string[] = [];
        for (let i = 0; i + 1 < run.length; i += 2) {
          pairs.push(run.slice(i, i + 2));
        }
        if (run.length % 2 === 1 && run.length >= 3) {
          const tail = run.slice(run.length - 2);
          if (!pairs.includes(tail)) pairs.push(tail);
        }
        return pairs;
      });
      const balanced: string[] = [];
      const seen = new Set<string>();
      const maxLen = Math.max(0, ...runBuckets.map((bucket) => bucket.length));
      for (let i = 0; i < maxLen; i += 1) {
        for (const bucket of runBuckets) {
          const gram = bucket[i];
          if (gram && !seen.has(gram)) {
            seen.add(gram);
            balanced.push(gram);
          }
        }
      }
      cjkTerms = sampleEvenly(balanced, maxCjk);
    }
  }

  return [...latinTerms, ...cjkTerms];
}

export interface TermMatcher {
  readonly id: number;
  readonly term: string;
  readonly weight: number;
  readonly regex: RegExp;
}

export interface CompiledQueryMatcher {
  readonly query: string;
  readonly terms: readonly string[];
  readonly matchers: readonly TermMatcher[];
}

function buildTermMatchers(terms: readonly string[]): TermMatcher[] {
  const latinCount = terms.filter((term) => !IS_CJK_TERM.test(term)).length;
  const cjkCount = terms.length - latinCount;
  // In bilingual queries, cap total CJK bigram weight below the Latin term total
  // (0.75 per Latin term, up to 1.0 per CJK term) so English technical terms are not drowned out.
  const cjkWeight = latinCount > 0 && cjkCount > 0
    ? Math.min(1, (latinCount * 0.75) / cjkCount)
    : 1;

  return terms.map((term, id) => {
    const isCjk = IS_CJK_TERM.test(term);
    const escaped = escapeRegExp(term);
    let pattern: string;
    if (isCjk) {
      pattern = escaped;
    } else {
      const endsWithSymbol = /[+#]$/.test(term);
      const rightBoundary = endsWithSymbol ? "(?![a-z+#])" : "(?![a-z0-9])";
      pattern = `(?<![a-z0-9])${escaped}${rightBoundary}`;
    }
    return {
      id,
      term,
      weight: isCjk ? cjkWeight : 1,
      regex: new RegExp(pattern, "gi"),
    };
  });
}

/** Compile query terms and regex matchers once so renderItems can reuse them across all results. */
export function compileQueryMatcher(query: string | undefined): CompiledQueryMatcher | undefined {
  if (!query || !query.trim()) return undefined;
  const terms = queryTerms(query);
  if (!terms.length) return undefined;
  return {
    query,
    terms,
    matchers: buildTermMatchers(terms),
  };
}

function matchScoreForText(text: string, matchers: readonly TermMatcher[]): number {
  let total = 0;
  for (const matcher of matchers) {
    matcher.regex.lastIndex = 0;
    if (matcher.regex.test(text)) {
      total += matcher.weight;
    }
  }
  return total;
}

interface Segment {
  text: string;
  line: number;
  index: number;
  atomic?: boolean;
}

function trimExcerpt(text: string, max: number): string {
  return max <= 2 ? safeSlice(text.trim(), 0, max) : trimText(text, max - 2);
}

function isAbbreviationBeforePeriod(line: string, dotIndex: number): boolean {
  const before = line.slice(0, dotIndex);
  // Ordered list marker at start of line (e.g. "1. First item")
  if (/^\s*\d+$/.test(before)) return true;
  // Common abbreviations like "e.g.", "i.e.", "Dr.", "etc.", "v1."
  const tokenMatch = before.match(/(?:^|[\s([{"'“‘])([A-Za-z](?:\.[A-Za-z])+|[A-Za-z]{1,6})$/);
  if (!tokenMatch?.[1]) return false;
  const token = tokenMatch[1].toLowerCase();
  if (ABBREVIATIONS.has(token)) return true;
  // Single capital initial (e.g. "J. Smith")
  if (/^[A-Z]$/.test(tokenMatch[1])) return true;
  return false;
}

/**
 * Split one prose line into sentences while skipping abbreviations (e.g., i.e., Dr., etc.),
 * version numbers/domains (v1.2, api-docs.deepseek.com), ordered list numbers (1. ...),
 * and unspaced ASCII semicolons.
 */
function splitProseSentences(line: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  const len = line.length;
  for (let i = 0; i < len; i += 1) {
    const ch = line[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      let end = i + 1;
      while (end < len && /[”’"'」）\]）】]/.test(line[end]!)) end += 1;
      const piece = line.slice(start, end).trim();
      if (piece) pieces.push(piece);
      start = end;
      i = end - 1;
      continue;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      let end = i + 1;
      while (end < len && /[”’"'）\]]/.test(line[end]!)) end += 1;
      const next = line[end];
      // Period/exclamation/question splits only at end-of-line or before whitespace (keeps v1.2 & URLs intact).
      if (next !== undefined && !/\s/.test(next)) continue;
      if (ch === "." && isAbbreviationBeforePeriod(line, i)) continue;
      const piece = line.slice(start, end).trim();
      if (piece) pieces.push(piece);
      start = end;
      while (start < len && /\s/.test(line[start]!)) start += 1;
      i = start - 1;
    }
  }
  const tail = line.slice(start).trim();
  if (tail) pieces.push(tail);
  return pieces;
}

function segmentExcerpt(text: string): Segment[] {
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks = parseStructuralBlocks(rawLines);
  const segments: Segment[] = [];
  for (const block of blocks) {
    if (block.kind === "code" || block.kind === "table") {
      const joined = block.lines.join("\n").trim();
      if (joined) {
        segments.push({ text: joined, line: block.startLine, index: segments.length, atomic: true });
      }
      continue;
    }
    const line = block.lines[0] ?? "";
    for (const piece of splitProseSentences(line)) {
      segments.push({ text: piece, line: block.startLine, index: segments.length });
    }
  }
  return segments;
}

function assembleSegments(picked: readonly Segment[], totalSegments: number): string {
  const sorted = [...picked].sort((a, b) => a.index - b.index);
  let output = "";
  sorted.forEach((segment, position) => {
    const previous = sorted[position - 1];
    if (!previous) {
      output = segment.index > 0 ? `… ${segment.text}` : segment.text;
    } else if (segment.index === previous.index + 1) {
      output += segment.line === previous.line && !segment.atomic && !previous.atomic
        ? ` ${segment.text}`
        : `\n${segment.text}`;
    } else {
      output += ` … ${segment.text}`;
    }
  });
  const last = sorted[sorted.length - 1];
  if (last && last.index < totalSegments - 1) output = `${output} …`;
  return output;
}

/**
 * Fit an excerpt into `max` characters. When it is too long, keep the sentences
 * (or intact code/table blocks) that mention the query, plus the immediately preceding
 * sentence when budget permits (preserving negative qualifiers), and the opening
 * sentence, in their original order.
 */
export function focusExcerpt(
  text: string,
  queryOrMatcher: string | CompiledQueryMatcher | undefined,
  max: number,
): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= 4) return trimExcerpt(text, max);
  const compiled = typeof queryOrMatcher === "string"
    ? compileQueryMatcher(queryOrMatcher)
    : queryOrMatcher;
  if (!compiled || !compiled.matchers.length) return trimExcerpt(text, max);
  const { matchers } = compiled;

  const segments = segmentExcerpt(text);
  const scored = segments.map((segment) => ({
    segment,
    matchScore: matchScoreForText(segment.text, matchers),
  }));
  if (!scored.some((entry) => entry.matchScore > 0)) return trimExcerpt(text, max);

  const ranked = [...scored].sort((a, b) => {
    const aHas = a.matchScore > 0 ? 1 : 0;
    const bHas = b.matchScore > 0 ? 1 : 0;
    if (bHas !== aHas) return bHas - aHas;
    const aRank = a.matchScore + (a.segment.index === 0 ? 0.1 : 0);
    const bRank = b.matchScore + (b.segment.index === 0 ? 0.1 : 0);
    if (Math.abs(bRank - aRank) > 1e-9) return bRank - aRank;
    return a.segment.index - b.segment.index;
  });

  const picked: Segment[] = [];
  const pickedIndices = new Set<number>();
  // Reserve 2 chars for outer ellipses (`… ` / ` …`) and 3 chars separator per segment.
  let used = 2;
  let pickedMatches = 0;

  const tryPick = (segment: Segment): boolean => {
    if (pickedIndices.has(segment.index)) return false;
    const cost = segment.text.length + 3;
    if (used + cost > max) return false;
    const candidate = [...picked, segment];
    if (assembleSegments(candidate, segments.length).length > max) return false;
    picked.push(segment);
    pickedIndices.add(segment.index);
    used += cost;
    return true;
  };

  // First pass: pick matching segments by relevance.
  const matchedPicked: Segment[] = [];
  for (const entry of ranked) {
    if (entry.matchScore <= 0) break;
    if (tryPick(entry.segment)) {
      pickedMatches += 1;
      matchedPicked.push(entry.segment);
    }
  }

  // Second pass: preserve the immediately preceding sentence of matched segments when budget allows
  // (e.g. "Do NOT enable this in production." right before a matching benchmark sentence).
  for (const matchSeg of matchedPicked) {
    if (matchSeg.index > 0) {
      const prev = segments[matchSeg.index - 1];
      if (prev && !prev.atomic && !pickedIndices.has(prev.index)) {
        tryPick(prev);
      }
    }
  }

  // Third pass: keep the opening segment if at least one real query match fit and budget remains.
  if (pickedMatches > 0 && segments[0] && !pickedIndices.has(0)) {
    tryPick(segments[0]);
  }

  const best = ranked.find((entry) => entry.matchScore > 0);
  const pickedScore = pickedMatches > 0
    ? matchScoreForText(picked.map((segment) => segment.text).join("\n"), matchers)
    : 0;
  if (pickedMatches === 0 || (best && best.matchScore > pickedScore + 1e-9)) {
    if (best) return windowAroundMatch(best.segment.text, matchers, max);
    return trimExcerpt(text, max);
  }
  const output = assembleSegments(picked, segments.length);
  return output.length <= max ? output : trimExcerpt(output, max);
}

interface Occurrence {
  pos: number;
  end: number;
  termId: number;
  weight: number;
}

function windowAroundMatch(segment: string, matchers: readonly TermMatcher[], max: number): string {
  const occurrences: Occurrence[] = [];
  for (const matcher of matchers) {
    matcher.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = matcher.regex.exec(segment)) !== null) {
      if (match[0].length === 0) {
        matcher.regex.lastIndex += 1;
        continue;
      }
      occurrences.push({
        pos: match.index,
        end: match.index + match[0].length,
        termId: matcher.id,
        weight: matcher.weight,
      });
    }
  }
  if (!occurrences.length) return trimExcerpt(segment, max);
  occurrences.sort((a, b) => a.pos - b.pos || a.end - b.end);

  const budget = Math.max(1, max - 4);
  const termCounts = new Map<number, number>();
  let distinctWeight = 0;
  let totalWeight = 0;

  let bestStart = occurrences[0]!.pos;
  let bestEnd = occurrences[0]!.end;
  let bestDistinct = -1;
  let bestTotal = -1;
  let bestSpan = Number.POSITIVE_INFINITY;

  let left = 0;
  for (let right = 0; right < occurrences.length; right += 1) {
    const rightOcc = occurrences[right]!;
    const prevCount = termCounts.get(rightOcc.termId) ?? 0;
    if (prevCount === 0) distinctWeight += rightOcc.weight;
    termCounts.set(rightOcc.termId, prevCount + 1);
    totalWeight += rightOcc.weight;

    while (left < right && rightOcc.end - occurrences[left]!.pos > budget) {
      const leftOcc = occurrences[left]!;
      const count = (termCounts.get(leftOcc.termId) ?? 1) - 1;
      if (count <= 0) {
        termCounts.delete(leftOcc.termId);
        distinctWeight -= leftOcc.weight;
      } else {
        termCounts.set(leftOcc.termId, count);
      }
      totalWeight -= leftOcc.weight;
      left += 1;
    }

    const clusterStart = occurrences[left]!.pos;
    const clusterEnd = rightOcc.end;
    const span = clusterEnd - clusterStart;
    const betterDistinct = distinctWeight > bestDistinct + 1e-9;
    const tiedDistinct = Math.abs(distinctWeight - bestDistinct) <= 1e-9;
    const betterTotal = tiedDistinct && totalWeight > bestTotal + 1e-9;
    const tiedTotal = tiedDistinct && Math.abs(totalWeight - bestTotal) <= 1e-9;
    const tighterSpan = tiedTotal && span < bestSpan;

    if (betterDistinct || betterTotal || tighterSpan) {
      bestDistinct = distinctWeight;
      bestTotal = totalWeight;
      bestSpan = span;
      bestStart = clusterStart;
      bestEnd = clusterEnd;
    }
  }

  const clusterLen = bestEnd - bestStart;
  let start = clusterLen < budget
    ? Math.max(0, bestStart - Math.floor((budget - clusterLen) / 2))
    : bestStart;
  if (start + budget > segment.length) start = Math.max(0, segment.length - budget);
  if (start > bestStart) start = bestStart;

  if (start > 0) {
    // Advance past a partial word or CJK clause fragment to the next whitespace or Chinese punctuation boundary.
    const searchLimit = Math.min(bestStart, start + 20);
    for (let idx = start; idx < searchLimit; idx += 1) {
      if (WINDOW_BOUNDARY_CHAR.test(segment[idx]!)) {
        if (idx + 1 <= bestStart) start = idx + 1;
        break;
      }
    }
  }

  let end = Math.min(segment.length, start + budget);
  if (end < segment.length) {
    // Pull back to the nearest whitespace or Chinese punctuation boundary without dropping the matched cluster.
    const floor = Math.max(bestEnd, Math.floor(start + budget * 0.55));
    for (let idx = end - 1; idx >= floor; idx -= 1) {
      const ch = segment[idx]!;
      if (WINDOW_BOUNDARY_CHAR.test(ch)) {
        const candidateEnd = SENTENCE_END_CJK.test(ch) ? idx + 1 : idx;
        if (candidateEnd >= bestEnd && candidateEnd <= start + budget) {
          end = candidateEnd;
          break;
        }
      }
    }
  }

  const core = safeSlice(segment, start, end).trim();
  const out = `${start > 0 ? "… " : ""}${core}${end < segment.length ? " …" : ""}`;
  return out.length <= max ? out : safeSlice(out, 0, max);
}
