import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  redactSecretsInText,
  registerSecret,
  registerSecretsFromEnv,
  registerSecretsFromEnvFile,
  registerSecretsFromEnvFiles,
  resetRegisteredSecretsForTests,
} from './redact.js';

const API_KEY = 'sk_test_abcdefghijklmnop';
const COOKIE_PASSWORD = '0123456789abcdef0123456789abcdef';
const CLAIM_TOKEN = 'claim_tok_abcdefghijklmnop';
const PASSWORD_PART = 'secretpart0123456789';

/** The text as it appears raw, and inside a stringified agent message once and twice. */
function serializations(text: string): string[] {
  const once = JSON.stringify({ content: text });
  return [text, once, JSON.stringify({ content: once })];
}

describe('redactSecretsInText', () => {
  beforeEach(() => resetRegisteredSecretsForTests());

  it('masks a bare API key in a string', () => {
    const out = redactSecretsInText(`Using key ${API_KEY} for setup`);
    expect(out).not.toContain(API_KEY);
    expect(out).toContain('sk_test_...nop');
  });

  it('masks a bare API key that follows a JSON escape', () => {
    const out = redactSecretsInText(JSON.stringify(`first line\n${API_KEY}`));
    expect(out).not.toContain(API_KEY);
  });

  it('leaves text without secrets unchanged', () => {
    const text = 'Allowing bash command: npm install @workos-inc/authkit-nextjs';
    expect(redactSecretsInText(text)).toBe(text);
  });

  it('redacts recorded env values and keeps the public client ID', () => {
    const env = [
      `WORKOS_API_KEY=${API_KEY}`,
      'WORKOS_CLIENT_ID=client_123',
      `WORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}"`,
      `export WORKOS_CLAIM_TOKEN='${CLAIM_TOKEN}'`,
    ].join('\n');
    registerSecretsFromEnv(env);

    for (const text of serializations(env)) {
      const out = redactSecretsInText(text);
      expect(out).not.toContain(API_KEY);
      expect(out).not.toContain(COOKIE_PASSWORD);
      expect(out).not.toContain(CLAIM_TOKEN);
      expect(out).toContain('WORKOS_CLIENT_ID=client_123');
    }
    expect(redactSecretsInText(env)).toContain('WORKOS_COOKIE_PASSWORD="[REDACTED]"');
  });

  it('redacts a recorded value wherever it appears, not only after its name', () => {
    registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}`);
    expect(redactSecretsInText(`password is ${COOKIE_PASSWORD}.`)).toBe('password is [REDACTED].');
  });

  describe('values that a pattern cannot delimit', () => {
    // Each value is recorded from the env file, then looked for in the file raw and in
    // stringified agent messages. Several come from review: a pattern had to guess where
    // these values end.
    const cases = [
      ['with an escaped quote and a space', `"first\\" ${PASSWORD_PART}"`],
      ['with an escaped single quote', `'first\\' ${PASSWORD_PART}'`],
      ['with an unescaped inner quote and a space', `"abc" ${PASSWORD_PART}"`],
      ['with an inner quote and a comma', `"abc",${PASSWORD_PART}"`],
      ['with an inner quote and a semicolon', `'abc';${PASSWORD_PART}'`],
      ['with an inner quote and a brace', `"abc"}${PASSWORD_PART}"`],
      ['starting with a literal \\n', `\\n${PASSWORD_PART}`],
      ['with a literal \\r inside', `abc\\r${PASSWORD_PART}`],
      ['with a literal \\n before an assignment', `abc\\nFOO=${PASSWORD_PART}`],
      ['with a literal \\n before a quote', `first\\n"${PASSWORD_PART}`],
      ['with spaces', `first second ${PASSWORD_PART}`],
      ['containing a secret name', `WORKOS_API_KEY=${PASSWORD_PART}`],
    ] as const;

    it.each(cases)('redacts a value %s', (_label, value) => {
      const file = `WORKOS_COOKIE_PASSWORD=${value}\nWORKOS_CLIENT_ID=client_123\n`;
      registerSecretsFromEnv(file);

      for (const text of serializations(file)) {
        const out = redactSecretsInText(text);
        expect(out).not.toContain(PASSWORD_PART);
        expect(out).toContain('WORKOS_CLIENT_ID=client_123');
      }
    });
  });

  describe('text around a secret stays readable', () => {
    it('keeps an error message that names a secret', () => {
      const text = 'Error: WORKOS_API_KEY: invalid key. Request id req_01ABC, status 401, path /user_management/users';
      expect(redactSecretsInText(text)).toBe(text);
    });

    it('keeps the rest of a command after a recorded key', () => {
      registerSecretsFromEnv(`WORKOS_API_KEY=${API_KEY}`);
      expect(redactSecretsInText(`Allowing bash command: WORKOS_API_KEY=${API_KEY} npx next build --debug`)).toBe(
        'Allowing bash command: WORKOS_API_KEY=[REDACTED] npx next build --debug',
      );
    });

    it('keeps the rest of a command after an unrecorded key', () => {
      expect(redactSecretsInText(`WORKOS_API_KEY=${API_KEY} npx next build --debug`)).toBe(
        'WORKOS_API_KEY=sk_test_...nop npx next build --debug',
      );
    });
  });

  describe('registering', () => {
    it('replaces the longest value first, so one that contains another is hidden whole', () => {
      registerSecret('abcdefgh');
      registerSecret('abcdefgh12345678');
      expect(redactSecretsInText('x abcdefgh12345678 y')).toBe('x [REDACTED] y');
    });

    it('ignores values shorter than 8 characters', () => {
      registerSecret('short');
      expect(redactSecretsInText('a short note')).toBe('a short note');
    });

    it('records only the secret env vars', () => {
      registerSecretsFromEnv('WORKOS_CLIENT_ID=client_0123456789\nOTHER_VALUE=not_a_secret_value');
      expect(redactSecretsInText('client_0123456789 not_a_secret_value')).toBe('client_0123456789 not_a_secret_value');
    });

    it('records a value without its inline comment', () => {
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD} # rotate yearly`);
      expect(redactSecretsInText(`using ${COOKIE_PASSWORD}`)).toBe('using [REDACTED]');
    });

    it('records every assignment when a name repeats, not only the last', () => {
      const first = 'first_password_0123456789abcdef';
      const second = 'second_password_0123456789abcdef';
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${first}\nWORKOS_COOKIE_PASSWORD=${second}`);
      expect(redactSecretsInText(`${first} ${second}`)).toBe('[REDACTED] [REDACTED]');
    });

    it('records indented and spaced assignments', () => {
      registerSecretsFromEnv(`  export WORKOS_COOKIE_PASSWORD = ${COOKIE_PASSWORD}`);
      expect(redactSecretsInText(COOKIE_PASSWORD)).toBe('[REDACTED]');
    });

    it.each([
      ['CR CR LF', '\r\r\n'],
      ['CR only', '\r'],
    ])('records values from a file with %s line ends', (_label, eol) => {
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}${eol}WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}${eol}`);
      expect(redactSecretsInText(`${COOKIE_PASSWORD} ${CLAIM_TOKEN}`)).toBe('[REDACTED] [REDACTED]');
    });

    it('records a value that contains a Unicode line separator', () => {
      const value = `first ${PASSWORD_PART}`;
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${value}\n`);
      for (const text of serializations(value)) expect(redactSecretsInText(text)).not.toContain(PASSWORD_PART);
    });

    it.each([
      ['double quotes', `"${COOKIE_PASSWORD}" # rotate yearly`],
      ['single quotes', `'${COOKIE_PASSWORD}' # rotate yearly`],
      ['no space before the comment', `"${COOKIE_PASSWORD}"# rotate yearly`],
      ['a quote in the comment', `"${COOKIE_PASSWORD}" # was "old" # until May`],
    ])('records a quoted value without its inline comment: %s', (_label, value) => {
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${value}`);
      expect(redactSecretsInText(`using ${COOKIE_PASSWORD}`)).toBe('using [REDACTED]');
    });

    it('does not record short placeholders from a template env file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'workos-redact-'));
      try {
        writeFileSync(
          join(dir, '.env.example'),
          `WORKOS_API_KEY=undefined\nWORKOS_COOKIE_PASSWORD=password\nWORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}\n`,
        );
        registerSecretsFromEnvFile(join(dir, '.env.example'));

        const text = 'TypeError: cannot read properties of undefined. Set a cookie password.';
        expect(redactSecretsInText(text)).toBe(text);
        // A long value in a template file can be a real secret.
        expect(redactSecretsInText(CLAIM_TOKEN)).toBe('[REDACTED]');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('records a short value from an env file that is not a template', () => {
      registerSecretsFromEnv('WORKOS_COOKIE_PASSWORD=hunter2!', '.env.local');
      expect(redactSecretsInText('hunter2!')).toBe('[REDACTED]');
    });

    it('records nested .env files, so a Grep result that shows one is redacted', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'workos-redact-'));
      try {
        mkdirSync(join(dir, 'apps', 'web'), { recursive: true });
        mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
        writeFileSync(join(dir, 'apps', 'web', '.env.local'), `WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}\n`);
        writeFileSync(join(dir, 'node_modules', 'pkg', '.env'), `WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}\n`);
        await registerSecretsFromEnvFiles(dir);

        const grepResult = `apps/web/.env.local:1:WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}`;
        for (const text of serializations(grepResult)) expect(redactSecretsInText(text)).not.toContain(COOKIE_PASSWORD);
        // Dependency folders are skipped.
        expect(redactSecretsInText(CLAIM_TOKEN)).toBe(CLAIM_TOKEN);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('records the values in every .env file in a directory', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'workos-redact-'));
      try {
        writeFileSync(join(dir, '.env'), `WORKOS_API_KEY=${API_KEY}\n`);
        writeFileSync(join(dir, '.env.local'), `WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}\n`);
        writeFileSync(join(dir, 'notes.txt'), `WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}\n`);
        await registerSecretsFromEnvFiles(dir);

        const out = redactSecretsInText(`${API_KEY} ${COOKIE_PASSWORD} ${CLAIM_TOKEN}`);
        expect(out).toBe(`[REDACTED] [REDACTED] ${CLAIM_TOKEN}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('skips tool folders and Python virtual environments, whatever their name', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'workos-redact-'));
      try {
        // A virtual environment with the name of an env file, and one with a usual name.
        for (const venv of ['.env', 'env']) {
          mkdirSync(join(dir, venv, 'lib', 'pkg'), { recursive: true });
          writeFileSync(join(dir, venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
          writeFileSync(join(dir, venv, 'lib', 'pkg', '.env'), `WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}\n`);
        }
        mkdirSync(join(dir, '.claude', 'worktrees', 'copy'), { recursive: true });
        writeFileSync(join(dir, '.claude', 'worktrees', 'copy', '.env'), `WORKOS_API_KEY=${API_KEY}\n`);
        writeFileSync(join(dir, '.env.local'), `WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}\n`);
        await registerSecretsFromEnvFiles(dir);

        expect(redactSecretsInText(COOKIE_PASSWORD)).toBe('[REDACTED]');
        expect(redactSecretsInText(CLAIM_TOKEN)).toBe(CLAIM_TOKEN);
        // The key pattern still masks an API key that the scan did not record.
        expect(redactSecretsInText(API_KEY)).toBe('sk_test_...nop');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reads the directories near the root first and stops at the directory limit', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'workos-redact-'));
      try {
        mkdirSync(join(dir, 'apps', 'web'), { recursive: true });
        writeFileSync(join(dir, 'apps', '.env'), `WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}\n`);
        writeFileSync(join(dir, 'apps', 'web', '.env'), `WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}\n`);
        // The limit of two directories covers the root and `apps`, not `apps/web`.
        await registerSecretsFromEnvFiles(dir, 6, 2);

        expect(redactSecretsInText(`${COOKIE_PASSWORD} ${CLAIM_TOKEN}`)).toBe(`[REDACTED] ${CLAIM_TOKEN}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('speed', () => {
    // Plain replacement takes time in proportion to the length, whatever the text holds.
    it.each([
      ['64,000 spaces', `WORKOS_API_KEY=abc${' '.repeat(64_000)}x`],
      ['16,000 escaped blank lines', `WORKOS_API_KEY=abc${'\\n'.repeat(16_000)}# trailing comment`],
    ])('handles %s quickly', (_label, text) => {
      registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}`);
      const start = performance.now();
      for (const t of serializations(text)) redactSecretsInText(t);
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('records a value that has 64,000 spaces before a comment quickly', () => {
      const start = performance.now();
      registerSecretsFromEnv(`WORKOS_API_KEY=a${' '.repeat(64_000)}b #c`);
      expect(performance.now() - start).toBeLessThan(100);
    });
  });
});
