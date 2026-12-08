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
// When unsure, this masks too much rather than too little.
//
// Groups: 1 name, 2 separator (both kept), 3 opening quote's escaping backslashes, 4 quote.
// - A quoted value runs to its matching closing quote, which may carry any number of
//   escaping backslashes (`"`, `\"`, `\\\"`), so spaces and punctuation inside it are covered.
//   The closing quote must have exactly as many backslashes as the opening one: a quote
//   escaped inside the value (`"a\" b"`) has more, so it does not end the value.
// - An unquoted value runs to the end of the line, like the CLI's env parser, which keeps
//   internal spaces and quotes. In JSON-escaped text the line ends at an escaped newline
//   (`\n`, `\\n`), but only one followed by what looks like the next line (an assignment,
//   the end of the JSON string or of the text). Otherwise `\n` or `\r` may be a literal
//   backslash in the value, so it stays masked. Trailing spaces before the next assignment
//   are left in place.
// - Either kind stops early only before another secret *assignment* (a name followed by
//   `=` or `:`), which then gets its own match. A name that is merely part of a value, as in
//   `"WORKOS_API_KEY_0123"`, does not stop it.
// - A quoted value must end at its closing quote (followed by whitespace, punctuation or the
//   end of the text). `"abc"def` or an unterminated quote falls back to the unquoted form.
const SECRET_NAME = `(?:${SECRET_ENV_NAMES.join('|')})`;
const SEPARATOR = `\\\\*["']?[ \\t]*[=:]`;
const NOT_AN_ASSIGNMENT = `(?!${SECRET_NAME}${SEPARATOR})`;
// The start of an env line: an optional Read-tool line number (`12\t`), optional `export`,
// then a variable name and `=` or `:`.
const NEXT_LINE = `[ \\t]*(?:\\d+\\\\+t)?(?:export[ \\t]+)?[A-Za-z_][A-Za-z0-9_]*${SEPARATOR}`;
const ESCAPED_LINE_END = `\\\\+[nr](?=(?:\\\\+[nr])*(?:${NEXT_LINE}|\\\\*"|$))`;
const LINE_END = `(?:[\\r\\n]|${ESCAPED_LINE_END}|$)`;
const SECRET_ENV_ASSIGNMENT = new RegExp(
  `(${SECRET_NAME})` +
    `(${SEPARATOR}[ \\t]*)` +
    `(?:` +
    `(\\\\*)(["'])(?:${NOT_AN_ASSIGNMENT}[^\\r\\n])*?(?<!\\\\)\\3\\4(?=[\\s"'\\\\,;}\\]]|$)` +
    `|` +
    `(?:${NOT_AN_ASSIGNMENT}[^\\r\\n])+?(?=[ \\t]*(?:${SECRET_NAME}${SEPARATOR}|${LINE_END}))` +
    `)`,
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
    .replace(SECRET_ENV_ASSIGNMENT, (_match, name: string, separator: string, slashes?: string, quote?: string) =>
      quote ? `${name}${separator}${slashes}${quote}[REDACTED]${slashes}${quote}` : `${name}${separator}[REDACTED]`,
    )
    .replace(API_KEY_PATTERN, (apiKey) => redactApiKey(apiKey));
}
