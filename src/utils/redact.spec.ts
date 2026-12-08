import { describe, it, expect } from 'vitest';
import { redactSecretsInText } from './redact.js';

const API_KEY = 'sk_test_abcdefghijklmnop';
const COOKIE_PASSWORD = '0123456789abcdef0123456789abcdef';
const CLAIM_TOKEN = 'claim_tok_abcdefghijklmnop';

describe('redactSecretsInText', () => {
  it('masks a bare API key in a string', () => {
    const out = redactSecretsInText(`Using key ${API_KEY} for setup`);
    expect(out).not.toContain(API_KEY);
    expect(out).toContain('sk_test_...nop');
  });

  it('redacts secret assignments from env file contents', () => {
    const env = [
      `WORKOS_API_KEY=${API_KEY}`,
      'WORKOS_CLIENT_ID=client_123',
      `WORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}"`,
      `export WORKOS_CLAIM_TOKEN='${CLAIM_TOKEN}'`,
    ].join('\n');

    const out = redactSecretsInText(env);

    expect(out).not.toContain(API_KEY);
    expect(out).not.toContain(COOKIE_PASSWORD);
    expect(out).not.toContain(CLAIM_TOKEN);
    expect(out).toContain('WORKOS_API_KEY=[REDACTED]');
    expect(out).toContain('WORKOS_COOKIE_PASSWORD="[REDACTED]"');
    // The client ID is public and stays readable for debugging.
    expect(out).toContain('WORKOS_CLIENT_ID=client_123');
  });

  it('redacts env file contents embedded in a stringified agent message', () => {
    const message = {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            content: `1\tWORKOS_API_KEY=${API_KEY}\n2\tWORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}"\n3\tWORKOS_CLIENT_ID=client_123\n`,
          },
        ],
      },
    };

    const out = redactSecretsInText(JSON.stringify(message, null, 2));

    expect(out).not.toContain(API_KEY);
    expect(out).not.toContain(COOKIE_PASSWORD);
    expect(out).toContain('WORKOS_CLIENT_ID=client_123');
  });

  it('redacts JSON and YAML style key-value pairs', () => {
    const out = redactSecretsInText(
      `{"WORKOS_COOKIE_PASSWORD": "${COOKIE_PASSWORD}"} WORKOS_CLAIM_TOKEN: ${CLAIM_TOKEN}`,
    );
    expect(out).not.toContain(COOKIE_PASSWORD);
    expect(out).not.toContain(CLAIM_TOKEN);
  });

  describe('values with punctuation and spaces', () => {
    const PASSWORD_PART = 'secretpart0123456789';
    const cases = [
      ['double-quoted with a comma', `WORKOS_COOKIE_PASSWORD="first,${PASSWORD_PART}"`],
      ['double-quoted with a leading comma', `WORKOS_COOKIE_PASSWORD=",${PASSWORD_PART}"`],
      ['double-quoted with spaces', `WORKOS_COOKIE_PASSWORD="first second ${PASSWORD_PART}"`],
      ['single-quoted with spaces and a comma', `WORKOS_COOKIE_PASSWORD='a b, ${PASSWORD_PART}'`],
      ['unquoted with a leading comma', `WORKOS_COOKIE_PASSWORD=,${PASSWORD_PART}`],
      ['unquoted with commas and braces', `WORKOS_COOKIE_PASSWORD=a,}b${PASSWORD_PART}`],
      ['unquoted with an apostrophe', `WORKOS_COOKIE_PASSWORD=it's${PASSWORD_PART}`],
      ['JSON pair with spaces', `{"WORKOS_COOKIE_PASSWORD": "a b,${PASSWORD_PART}"}`],
      ['unterminated quote', `WORKOS_COOKIE_PASSWORD="a${PASSWORD_PART}`],
      ['unquoted with internal spaces', `WORKOS_COOKIE_PASSWORD=first ${PASSWORD_PART}`],
      ['unquoted with several spaces', `WORKOS_COOKIE_PASSWORD=a b c ${PASSWORD_PART}`],
      ['unquoted with a mid-value quote', `WORKOS_COOKIE_PASSWORD=ab"c ${PASSWORD_PART}`],
      ['text after a closing quote', `WORKOS_COOKIE_PASSWORD="abc"${PASSWORD_PART}`],
      ['quoted, starting with a secret name', `WORKOS_COOKIE_PASSWORD="WORKOS_API_KEY_${PASSWORD_PART}"`],
      ['unquoted, starting with a secret name', `WORKOS_COOKIE_PASSWORD=WORKOS_API_KEY_${PASSWORD_PART}`],
      ['quoted, with a secret name after a space', `WORKOS_COOKIE_PASSWORD="a WORKOS_CLAIM_TOKEN ${PASSWORD_PART}"`],
      ['containing a full assignment', `WORKOS_COOKIE_PASSWORD="a WORKOS_API_KEY=${PASSWORD_PART}"`],
      // Escaped quotes inside a quoted value (`\"`, `\'`) do not close it.
      ['with an escaped quote and a space', `WORKOS_COOKIE_PASSWORD="first\\" ${PASSWORD_PART}"`],
      ['with an escaped quote and a comma', `WORKOS_COOKIE_PASSWORD="first\\",${PASSWORD_PART}"`],
      ['with an escaped single quote and a space', `WORKOS_COOKIE_PASSWORD='first\\' ${PASSWORD_PART}'`],
      // A literal backslash followed by `n` or `r` is part of the value, not a line break.
      ['starting with a literal \\n', `WORKOS_COOKIE_PASSWORD=\\n${PASSWORD_PART}`],
      ['starting with a literal \\r', `WORKOS_COOKIE_PASSWORD=\\r${PASSWORD_PART}`],
      ['with a literal \\n in the middle', `WORKOS_COOKIE_PASSWORD=first\\n${PASSWORD_PART}`],
      ['with a literal \\r in the middle', `WORKOS_COOKIE_PASSWORD=abc\\r${PASSWORD_PART}`],
      ['quoted, with a literal \\n inside', `WORKOS_COOKIE_PASSWORD="first\\n${PASSWORD_PART}"`],
    ] as const;

    it.each(cases)('redacts a value %s', (_label, line) => {
      expect(redactSecretsInText(line)).not.toContain(PASSWORD_PART);
    });

    it.each(cases)('redacts a value %s inside a stringified agent message', (_label, line) => {
      const file = `${line}\nWORKOS_CLIENT_ID=client_123\n`;
      const once = JSON.stringify({ content: file });
      const twice = JSON.stringify({ content: once });

      for (const text of [once, twice]) {
        const out = redactSecretsInText(text);
        expect(out).not.toContain(PASSWORD_PART);
        // Redaction stops at the end of the value, so the next line stays readable.
        expect(out).toContain('WORKOS_CLIENT_ID=client_123');
      }
    });

    describe('several assignments on one line', () => {
      const shared = [
        [
          'an unquoted key followed by a quoted password',
          `WORKOS_API_KEY=${API_KEY} WORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}" npm run dev`,
        ],
        [
          'a quoted password followed by an unquoted key',
          `WORKOS_COOKIE_PASSWORD="a, ${COOKIE_PASSWORD}" WORKOS_API_KEY=${API_KEY} npm run dev`,
        ],
        [
          'an unterminated quote followed by a quoted password',
          `WORKOS_CLAIM_TOKEN="${CLAIM_TOKEN} WORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}"`,
        ],
        [
          'unquoted values with no space between them',
          `WORKOS_CLAIM_TOKEN=${CLAIM_TOKEN}WORKOS_COOKIE_PASSWORD=${COOKIE_PASSWORD}`,
        ],
      ] as const;

      it.each(shared)('redacts %s', (_label, line) => {
        const bashInput = JSON.stringify({ toolName: 'Bash', input: { command: line } });
        for (const text of [line, bashInput]) {
          const out = redactSecretsInText(text);
          expect(out).not.toContain(API_KEY);
          expect(out).not.toContain(COOKIE_PASSWORD);
          expect(out).not.toContain(CLAIM_TOKEN);
        }
      });

      it('leaves the rest of the command readable', () => {
        expect(
          redactSecretsInText(`WORKOS_API_KEY=${API_KEY} WORKOS_COOKIE_PASSWORD="${COOKIE_PASSWORD}" npm run dev`),
        ).toBe('WORKOS_API_KEY=[REDACTED] WORKOS_COOKIE_PASSWORD="[REDACTED]" npm run dev');
      });
    });

    it('redacts the whole unquoted value, internal spaces included', () => {
      expect(redactSecretsInText(`WORKOS_COOKIE_PASSWORD=first ${PASSWORD_PART}`)).toBe(
        'WORKOS_COOKIE_PASSWORD=[REDACTED]',
      );
    });

    it('keeps the quotes around a redacted value', () => {
      expect(redactSecretsInText(`WORKOS_COOKIE_PASSWORD="a, b"`)).toBe('WORKOS_COOKIE_PASSWORD="[REDACTED]"');
      expect(redactSecretsInText(JSON.stringify(`WORKOS_COOKIE_PASSWORD="a, b"`))).toBe(
        JSON.stringify('WORKOS_COOKIE_PASSWORD="[REDACTED]"'),
      );
    });
  });

  it('masks a bare API key that follows a JSON escape', () => {
    const out = redactSecretsInText(JSON.stringify(`first line\n${API_KEY}`));
    expect(out).not.toContain(API_KEY);
  });

  it('leaves text without secrets unchanged', () => {
    const text = 'Allowing bash command: npm install @workos-inc/authkit-nextjs';
    expect(redactSecretsInText(text)).toBe(text);
  });
});
