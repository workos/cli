/**
 * Redact sensitive values from logs
 */

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parseEnvFile } from './env-parser.js';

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

/** A value as it appears inside a JSON string, such as a stringified agent message. */
const jsonEscape = (value: string): string => JSON.stringify(value).slice(1, -1);

/**
 * Register a secret value so the redaction helpers strip it wherever it appears.
 * A value in matching outer quotes is recorded without them (it always appears inside
 * the quoted form), so the quotes stay in the log. Also records the JSON-escaped forms
 * the value takes when a log line embeds it in a stringified message once or twice.
 */
export function registerSecret(value: string | undefined): void {
  const v = value && (/^(["'`])([\s\S]*)\1$/.exec(value)?.[2] ?? value);
  if (!v || v.length < 8) return;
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
 * Record the values of the secret env vars in env file text, such as a whole `.env.local`
 * or the text the agent writes into one. Accepts `export NAME=value` lines too.
 */
export function registerSecretsFromEnv(content: string): void {
  for (const [rawName, rawValue] of Object.entries(parseEnvFile(content))) {
    const name = rawName.replace(/^export\s+/, '').trim();
    if (!SECRET_ENV_NAMES.includes(name)) continue;
    const value = rawValue.trim();
    registerSecret(value);
    // An unquoted value with an inline comment (`value # note`): env loaders drop the comment.
    registerSecret(/^[^"'`].*?\s#/.test(value) ? value.replace(/\s+#.*$/, '') : undefined);
  }
}

/** Record the secret env values in one env file. A missing or unreadable file is skipped. */
export function registerSecretsFromEnvFile(path: string): void {
  try {
    registerSecretsFromEnv(readFileSync(path, 'utf-8'));
  } catch {
    // Nothing to record
  }
}

/** Record the secret env values in every `.env*` file directly inside `dir`. */
export function registerSecretsFromEnvFiles(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.startsWith('.env'));
  } catch {
    return;
  }
  for (const name of entries) registerSecretsFromEnvFile(join(dir, name));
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
