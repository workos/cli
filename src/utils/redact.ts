/**
 * Redact sensitive values from logs
 */

import { readFileSync, type Dirent } from 'fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'path';

/**
 * Exact secret values registered at runtime that have no recognizable prefix, such as
 * the cookie password and claim token in the project's env files. In memory only.
 *
 * Matching exact values, rather than guessing where a `NAME=value` ends, keeps the
 * whole value hidden whatever it contains and leaves the text around it readable.
 */
const registeredSecrets = new Set<string>();
/** The registered forms, longest first, so a value that contains another is replaced whole. */
let replacementOrder: string[] = [];

/** A shorter value is not a secret, and its replacement removes common words from the log. */
const MIN_SECRET_LENGTH = 8;

/** A value as it appears inside a JSON string, such as a stringified agent message. */
const jsonEscape = (value: string): string => JSON.stringify(value).slice(1, -1);

/**
 * Register a secret value so the redaction helpers strip it wherever it appears.
 * A value in matching outer quotes is recorded without them (it always appears inside
 * the quoted form), so the quotes stay in the log. Also records the JSON-escaped forms
 * the value takes when a log line embeds it in a stringified message once or twice.
 */
export function registerSecret(value: string | undefined, minLength = MIN_SECRET_LENGTH): void {
  const v = value && (/^(["'`])([\s\S]*)\1$/.exec(value)?.[2] ?? value);
  if (!v || v.length < minLength) return;
  const once = jsonEscape(v);
  for (const form of [v, once, jsonEscape(once)]) registeredSecrets.add(form);
  replacementOrder = [...registeredSecrets].sort((a, b) => b.length - a.length);
}

/** Test-only: forget every registered secret, so each test starts from a known state. */
export function resetRegisteredSecretsForTests(): void {
  registeredSecrets.clear();
  replacementOrder = [];
}

/** Replace every registered secret value in `text` with `[REDACTED]`. */
export function redactRegisteredSecrets(text: string): string {
  let redacted = text;
  for (const secret of replacementOrder) {
    redacted = redacted.replaceAll(secret, '[REDACTED]');
  }
  return redacted;
}

export function redactApiKey(apiKey: string): string {
  if (!apiKey || apiKey.length < 12) return '[REDACTED]';

  // Show format: sk_test_xxx...xxx (first 8 chars + last 3 chars)
  const prefix = apiKey.substring(0, 8);
  const suffix = apiKey.substring(apiKey.length - 3);

  return `${prefix}...${suffix}`;
}

export function redactCredentials(obj: any): any {
  if (typeof obj !== 'object' || obj === null) return obj;

  const redacted = Array.isArray(obj) ? [...obj] : { ...obj };

  for (const key in redacted) {
    const value = redacted[key];

    // Redact API keys
    if (typeof value === 'string' && value.startsWith('sk_')) {
      redacted[key] = redactApiKey(value);
    }
    // Recursively redact nested objects
    else if (typeof value === 'object' && value !== null) {
      redacted[key] = redactCredentials(value);
    }
  }

  return redacted;
}

/** Env vars whose values are secrets. WORKOS_CLIENT_ID is public and stays visible. */
const SECRET_ENV_NAMES = ['WORKOS_API_KEY', 'WORKOS_COOKIE_PASSWORD', 'WORKOS_CLAIM_TOKEN'];

/**
 * `NAME=value` with optional indentation and `export `. Group 1 name, group 2 value.
 * The value group accepts all characters, so an unusual line separator in a value does
 * not prevent the match.
 */
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=([\s\S]*)$/;

/** Template env files, such as `.env.example`. Their values are placeholders, usually short words. */
const ENV_TEMPLATE_NAME = /\.(?:example|sample|template|dist)$/i;
/** A real secret is longer than this. A placeholder such as `password` or `undefined` is not. */
const MIN_TEMPLATE_SECRET_LENGTH = 16;

/**
 * The value without its inline comment, which env loaders drop: `value # note` and
 * `"value" # note`. The end of a quoted value is not certain, so each quote that a
 * comment follows gives one candidate.
 */
function valuesWithoutComment(value: string): string[] {
  const quote = value[0];
  if (quote === '"' || quote === "'" || quote === '`') {
    const ends = [...value.matchAll(new RegExp(`${quote}\\s*#`, 'g'))];
    return ends.filter((end) => end.index > 0).map((end) => value.slice(1, end.index));
  }
  const comment = /\s#/.exec(value);
  return comment ? [value.slice(0, comment.index).trimEnd()] : [];
}

/**
 * Record the values of the secret env vars in env file text, such as a whole `.env.local`
 * or the text the agent writes into one. Every assignment is recorded, not only the last
 * one for a name, since the file and the log keep earlier lines too.
 *
 * `fileName` is the name of the env file, if known. A template file such as `.env.example`
 * holds placeholders, so the function records only its long values.
 */
export function registerSecretsFromEnv(content: string, fileName?: string): void {
  const minLength = fileName && ENV_TEMPLATE_NAME.test(fileName) ? MIN_TEMPLATE_SECRET_LENGTH : MIN_SECRET_LENGTH;
  // `\r` alone is a line end too, as it is for env loaders.
  for (const line of content.split(/\r\n?|\n/)) {
    const match = ENV_LINE.exec(line);
    if (!match || !SECRET_ENV_NAMES.includes(match[1])) continue;
    const value = match[2].trim();
    for (const candidate of [value, ...valuesWithoutComment(value)]) registerSecret(candidate, minLength);
  }
}

/** Record the secret env values in one env file. A missing or unreadable file is skipped. */
export function registerSecretsFromEnvFile(path: string): void {
  try {
    registerSecretsFromEnv(readFileSync(path, 'utf-8'), basename(path));
  } catch {
    // Nothing to record
  }
}

/** Dependency, VCS, build output and tool folders: not where a project keeps its env files. */
const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  'target',
  'dist',
  'build',
  'out',
  'coverage',
  '.claude',
  '.cache',
  '.yarn',
  '.pnpm-store',
  '.gradle',
  '.idea',
  '.tox',
  '.terraform',
]);

/** The scan stops after this number of directories, so a very large project does not delay the agent. */
const MAX_SCANNED_DIRS = 2000;
/** The number of directories that the scan reads at the same time. */
const SCAN_BATCH_SIZE = 32;

/**
 * Record the secret env values in every `.env*` file under `root`, such as an app's
 * `.env.local` in a monorepo. The agent can surface any of them, through Read or a
 * Grep result, so they're recorded before the agent starts. Symlinks aren't followed.
 *
 * The scan reads one directory level at a time, so the directories near `root` come
 * first. It stops after `maxDirs` directories. It does not block the event loop.
 * The scan skips a Python virtual environment, whatever its name.
 */
export async function registerSecretsFromEnvFiles(
  root: string,
  maxDepth = 6,
  maxDirs = MAX_SCANNED_DIRS,
): Promise<void> {
  let level = [root];
  let scanned = 0;
  for (let depth = 0; depth <= maxDepth && level.length > 0 && scanned < maxDirs; depth++) {
    const dirs = level.slice(0, maxDirs - scanned);
    scanned += dirs.length;
    level = [];
    for (let i = 0; i < dirs.length; i += SCAN_BATCH_SIZE) {
      const batch = dirs.slice(i, i + SCAN_BATCH_SIZE);
      const listings = await Promise.all(
        batch.map((dir) => readdir(dir, { withFileTypes: true }).catch((): Dirent[] => [])),
      );
      listings.forEach((entries, index) => {
        if (entries.some((entry) => entry.isFile() && entry.name === 'pyvenv.cfg')) return;
        for (const entry of entries) {
          const path = join(batch[index], entry.name);
          if (entry.isFile() && entry.name.startsWith('.env')) registerSecretsFromEnvFile(path);
          else if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) level.push(path);
        }
      });
    }
  }
}

// Start of text, a non-alphanumeric character, or a JSON escape such as `\n`, but not
// mid-word (`task_...`).
const API_KEY_PATTERN = /(?:(?<=\\[nrt])|(?<![A-Za-z0-9]))sk_[A-Za-z0-9][A-Za-z0-9_-]{7,}/g;

/**
 * Redact secrets from free text, such as a log line built from strings or from a
 * stringified agent message that contains env file contents. Replaces registered
 * values exactly, then masks any other API key by its `sk_` prefix.
 */
export function redactSecretsInText(text: string): string {
  return redactRegisteredSecrets(text).replace(API_KEY_PATTERN, (apiKey) => redactApiKey(apiKey));
}
