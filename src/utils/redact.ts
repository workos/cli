/**
 * Redact sensitive values from logs
 */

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

// `NAME=value`, `NAME: value` and `"NAME": "value"`, including the escaped quotes and
// `\n` separators that appear when env file contents are embedded in a JSON string.
// No leading word boundary: in JSON-escaped text a name follows `\n` or `\t`, so the
// escape's letter sits right before it. A longer name ending in one of these is also a secret.
//
// Groups: 1 name, 2 separator (both kept), 3 opening quote. A quoted value runs to the
// matching closing quote, so commas and spaces inside it are covered; the quote may carry
// any number of escaping backslashes (`"`, `\"`, `\\\"`). An unquoted value runs to
// whitespace, a quote or a backslash (the start of an escape like `\n`), so punctuation is
// covered but `KEY=a OTHER="b"` stays two assignments. An unterminated quoted value falls
// back to the unquoted form. No value may run into another secret's name, so a later
// assignment on the same line is always matched on its own.
const SECRET_NAME = `(?:${SECRET_ENV_NAMES.join('|')})`;
const NOT_A_SECRET_NAME = `(?!${SECRET_NAME})`;
const SECRET_ENV_ASSIGNMENT = new RegExp(
  `(${SECRET_NAME})` +
    `(\\\\*["']?[ \\t]*[=:][ \\t]*)` +
    `(?:(\\\\*["'])(?:${NOT_A_SECRET_NAME}[^\\r\\n])*?\\3|\\\\*["']?(?:${NOT_A_SECRET_NAME}[^\\s"\\\\])+)`,
  'g',
);

// Start of text, a non-alphanumeric character, or a JSON escape such as `\n`, but not
// mid-word (`task_...`).
const API_KEY_PATTERN = /(?:(?<=\\[nrt])|(?<![A-Za-z0-9]))sk_[A-Za-z0-9][A-Za-z0-9_-]{7,}/g;

/**
 * Redact secrets from free text, such as a log line built from strings or from a
 * stringified agent message that contains env file contents.
 */
export function redactSecretsInText(text: string): string {
  return text
    .replace(SECRET_ENV_ASSIGNMENT, (_match, name: string, separator: string, quote?: string) =>
      quote ? `${name}${separator}${quote}[REDACTED]${quote}` : `${name}${separator}[REDACTED]`,
    )
    .replace(API_KEY_PATTERN, (apiKey) => redactApiKey(apiKey));
}
