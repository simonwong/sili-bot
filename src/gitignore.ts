import {
  GITIGNORE_END,
  GITIGNORE_START,
} from './constants.js';
import { normalizeText } from './text.js';
import type { GitignoreApplyResult, GitignoreBlockState } from './types.js';

/**
 * Inspect whether `.gitignore` content has a missing, valid, or corrupt sili-bot managed block.
 */
export function inspectManagedBlock(content: string): GitignoreBlockState {
  const lf = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = lf.split('\n');
  const startIndices: number[] = [];
  const endIndices: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (trimmed === GITIGNORE_START) {
      startIndices.push(i);
    } else if (trimmed === GITIGNORE_END) {
      endIndices.push(i);
    }
  }

  if (startIndices.length === 0 && endIndices.length === 0) {
    return { kind: 'missing' };
  }

  const startIdx = startIndices[0];
  const endIdx = endIndices[0];
  if (
    startIndices.length === 1 &&
    endIndices.length === 1 &&
    startIdx !== undefined &&
    endIdx !== undefined &&
    startIdx < endIdx
  ) {
    return {
      kind: 'valid',
      startIdx,
      endIdx,
    };
  }

  if (startIndices.length > 0 && endIndices.length === 0) {
    return {
      kind: 'corrupt',
      error: `Found "${GITIGNORE_START}" without matching "${GITIGNORE_END}".`,
    };
  }
  if (startIndices.length === 0 && endIndices.length > 0) {
    return {
      kind: 'corrupt',
      error: `Found "${GITIGNORE_END}" without matching "${GITIGNORE_START}".`,
    };
  }
  if (startIndices.length > 1 || endIndices.length > 1) {
    return {
      kind: 'corrupt',
      error: `Found duplicate sili-bot managed .gitignore markers (start=${startIndices.length}, end=${endIndices.length}).`,
    };
  }
  return {
    kind: 'corrupt',
    error: `Managed .gitignore markers are out of order ("${GITIGNORE_END}" appears before "${GITIGNORE_START}").`,
  };
}

/**
 * Purely compute the updated `.gitignore` contents preserving user rules outside managed markers.
 */
export function applyManagedGitignore(existingContent: string, blockBody: string): GitignoreApplyResult {
  const existingStr = String(existingContent ?? '');
  const check = inspectManagedBlock(existingStr);

  if (check.kind === 'corrupt') {
    return { kind: 'corrupt', error: check.error };
  }

  const bodyClean = String(blockBody ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');
  const bodyLines = bodyClean.length > 0 ? bodyClean.split('\n') : [];
  const managedLines = [GITIGNORE_START, ...bodyLines, GITIGNORE_END];

  const existingLf = existingStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let newContent: string;

  switch (check.kind) {
    case 'missing': {
      if (existingLf.trim().length === 0) {
        newContent = managedLines.join('\n') + '\n';
      } else {
        const trimmedEnd = existingLf.replace(/\n+$/, '');
        newContent = `${trimmedEnd}\n\n${managedLines.join('\n')}\n`;
      }
      break;
    }
    case 'valid': {
      const stripped = existingLf.endsWith('\n') ? existingLf.slice(0, -1) : existingLf;
      const lines = stripped.split('\n');
      const nextLines = [
        ...lines.slice(0, check.startIdx),
        ...managedLines,
        ...lines.slice(check.endIdx + 1),
      ];
      newContent = nextLines.join('\n') + '\n';
      break;
    }
    default: {
      const _exhaustive: never = check;
      return _exhaustive;
    }
  }

  const changed = normalizeText(existingStr) !== normalizeText(newContent);
  return {
    kind: 'ok',
    content: newContent,
    changed,
  };
}
