import fs from 'node:fs';
import path from 'node:path';
import { SilibotError, TEMPLATES_DIR } from './constants.js';
import { normalizeText, sha256Text } from './text.js';
import type { Sha256Hex } from './types.js';
import { assertSafeInsideRoot, existsPath, isSymlinkPath } from './workspace.js';

/**
 * Safely read and normalize a managed template file inside `TEMPLATES_DIR`.
 */
export function readManagedTemplate(templateRelPath: string): { content: string; sha256: Sha256Hex } {
  if (typeof templateRelPath !== 'string' || templateRelPath.trim().length === 0) {
    throw new SilibotError('MISSING_TEMPLATE', 'Invalid template path.');
  }
  const safePath = assertSafeInsideRoot(TEMPLATES_DIR, templateRelPath);
  if (isSymlinkPath(safePath) || !existsPath(safePath)) {
    throw new SilibotError(
      'MISSING_TEMPLATE',
      `Missing upstream template '${templateRelPath}'.`,
    );
  }
  const st = fs.statSync(safePath);
  if (!st.isFile()) {
    throw new SilibotError(
      'MISSING_TEMPLATE',
      `Template '${templateRelPath}' is not a regular file.`,
    );
  }
  const content = normalizeText(fs.readFileSync(safePath, 'utf8'));
  return {
    content,
    sha256: sha256Text(content),
  };
}

/**
 * Read the managed `.gitignore` block body template.
 */
export function readGitignoreBlock(): string {
  return readManagedTemplate('managed/gitignore.block').content;
}

/**
 * Return the resolved path to the blank bot scaffold directory inside `TEMPLATES_DIR`.
 */
export function getBlankBotDir(): string {
  return assertSafeInsideRoot(TEMPLATES_DIR, path.join('scaffold', 'bot-blank'));
}
