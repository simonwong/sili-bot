import crypto from 'node:crypto';
import type { Sha256Hex } from './types.js';

interface DiffOp {
  type: ' ' | '-' | '+';
  line: string;
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * Verify that `input` is a valid lowercase 64-hex SHA-256 digest string.
 */
export function isSha256Hex(input: unknown): input is Sha256Hex {
  return typeof input === 'string' && SHA256_HEX_REGEX.test(input);
}

/**
 * Parse a JSON string at an external boundary as `unknown`.
 */
export function parseJsonUnknown(raw: string): unknown {
  return JSON.parse(raw);
}

/**
 * Normalize line endings to LF and ensure non-empty text ends with exactly one newline.
 */
export function normalizeText(str: string): string {
  const lf = String(str).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (lf.length === 0) {
    return '';
  }
  return lf.replace(/\n+$/, '') + '\n';
}

/**
 * Compute normalized SHA-256 hex digest of UTF-8 text.
 */
export function sha256Text(str: string): Sha256Hex {
  const hex = crypto.createHash('sha256').update(normalizeText(str), 'utf8').digest('hex');
  if (!isSha256Hex(hex)) {
    throw new Error(`Unexpected SHA-256 digest format: ${hex}`);
  }
  return hex;
}

const SEMVER_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

/**
 * Compare two semantic versions by precedence, or return `null` when either one cannot be parsed.
 */
export function compareVersions(a: string, b: string): number | null {
  const ma = SEMVER_REGEX.exec(a.trim());
  const mb = SEMVER_REGEX.exec(b.trim());
  if (!ma || !mb) return null;

  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return Math.sign(diff);
  }

  const preA = ma[4];
  const preB = mb[4];
  if (preA === preB) return 0;
  if (preA === undefined) return 1;
  if (preB === undefined) return -1;

  const idsA = preA.split('.');
  const idsB = preB.split('.');
  for (let i = 0; i < Math.max(idsA.length, idsB.length); i++) {
    const x = idsA[i];
    const y = idsB[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numX = /^\d+$/.test(x);
    const numY = /^\d+$/.test(y);
    if (numX && numY) return Math.sign(Number(x) - Number(y));
    if (numX !== numY) return numX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Return UTF-8 byte length of a string.
 */
export function utf8ByteLength(str: string): number {
  return Buffer.byteLength(String(str), 'utf8');
}

/**
 * Substitute `{{KEY}}` placeholders using either `KEY` or `{{KEY}}` keys in `replacements`.
 */
export function applyPlaceholders(text: string, replacements: Record<string, string | number | boolean | null | undefined> | null | undefined): string {
  let out = String(text);
  if (!replacements || typeof replacements !== 'object') {
    return out;
  }
  for (const [key, value] of Object.entries(replacements)) {
    const token = key.startsWith('{{') && key.endsWith('}}') ? key : `{{${key}}}`;
    out = out.split(token).join(String(value ?? ''));
  }
  return out;
}

/**
 * Normalize user-provided relative path inputs to trimmed POSIX paths without leading `./`.
 */
export function normalizeRelInput(p: unknown): string {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/**
 * Extract exported/declared UPPER_SNAKE_CASE environment variable names from `.env` template text.
 */
export function extractEnvKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of normalizeText(text).split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=/);
    if (match && match[1]) {
      keys.add(match[1]);
    }
  }
  return keys;
}

function splitLinesForDiff(text: string): string[] {
  const lf = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (lf.length === 0) {
    return [];
  }
  const stripped = lf.endsWith('\n') ? lf.slice(0, -1) : lf;
  return stripped.split('\n');
}

const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g;
const WORD_AND_CJK_REGEX = /[\u4e00-\u9fff]|[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*/g;

/**
 * Count logical lines in text without counting a single trailing newline as an extra line.
 */
export function countLines(text: string): number {
  return splitLinesForDiff(text).length;
}

/**
 * Count words (Latin alphanumeric tokens and individual CJK ideographs) outside HTML comments.
 */
export function countWords(text: string): number {
  const stripped = String(text ?? '').replace(HTML_COMMENT_REGEX, ' ');
  const matches = stripped.match(WORD_AND_CJK_REGEX);
  return matches ? matches.length : 0;
}

function computeLineOps(a: string[], b: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    const line = a[i];
    if (line !== undefined) {
      ops.push({ type: ' ', line });
    }
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const n = aMid.length;
  const m = bMid.length;

  if (n === 0 && m === 0) {
    // identical middle
  } else if (n * m > 2_000_000) {
    // Fall back to direct replace when LCS matrix would exceed ~8 MB.
    for (const line of aMid) ops.push({ type: '-', line });
    for (const line of bMid) ops.push({ type: '+', line });
  } else {
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = m - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      const aLine = aMid[i];
      const bLine = bMid[j];
      if (aLine === undefined || bLine === undefined) break;
      if (aLine === bLine) {
        ops.push({ type: ' ', line: aLine });
        i++;
        j++;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
        ops.push({ type: '-', line: aLine });
        i++;
      } else {
        ops.push({ type: '+', line: bLine });
        j++;
      }
    }
    while (i < n) {
      const aLine = aMid[i++];
      if (aLine !== undefined) ops.push({ type: '-', line: aLine });
    }
    while (j < m) {
      const bLine = bMid[j++];
      if (bLine !== undefined) ops.push({ type: '+', line: bLine });
    }
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    const line = a[i];
    if (line !== undefined) {
      ops.push({ type: ' ', line });
    }
  }

  return ops;
}

/**
 * Compute a unified diff with 3-line hunks between `oldText` and `newText` for `relPath`.
 */
export function createUnifiedDiff(relPath: string, oldText: string, newText: string): string {
  const oldLines = splitLinesForDiff(oldText);
  const newLines = splitLinesForDiff(newText);
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op && op.type !== ' ') {
      changeIndices.push(i);
    }
  }
  const firstChange = changeIndices[0];
  if (firstChange === undefined) {
    return '';
  }

  const context = 3;
  const hunks: Array<[number, number]> = [];
  let start = Math.max(0, firstChange - context);
  let end = Math.min(ops.length - 1, firstChange + context);

  for (let k = 1; k < changeIndices.length; k++) {
    const idx = changeIndices[k];
    if (idx === undefined) continue;
    const nextStart = Math.max(0, idx - context);
    const nextEnd = Math.min(ops.length - 1, idx + context);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  // Precompute 1-based line coordinates before each op
  const oldPos = new Int32Array(ops.length + 1);
  const newPos = new Int32Array(ops.length + 1);
  let oLine = 1;
  let nLine = 1;
  for (let i = 0; i < ops.length; i++) {
    oldPos[i] = oLine;
    newPos[i] = nLine;
    const op = ops[i];
    if (!op) continue;
    if (op.type === ' ') {
      oLine++;
      nLine++;
    } else if (op.type === '-') {
      oLine++;
    } else {
      nLine++;
    }
  }
  oldPos[ops.length] = oLine;
  newPos[ops.length] = nLine;

  const out = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const [hStart, hEnd] of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = hStart; i <= hEnd; i++) {
      const op = ops[i];
      if (!op) continue;
      if (op.type === ' ') {
        oldCount++;
        newCount++;
      } else if (op.type === '-') {
        oldCount++;
      } else {
        newCount++;
      }
      body.push(`${op.type}${op.line}`);
    }
    const baseOld = oldPos[hStart] ?? 1;
    const baseNew = newPos[hStart] ?? 1;
    const oldStart = oldCount === 0 ? Math.max(0, baseOld - 1) : baseOld;
    const newStart = newCount === 0 ? Math.max(0, baseNew - 1) : baseNew;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join('\n') + '\n';
}
