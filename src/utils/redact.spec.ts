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

  it('masks a bare API key that follows a JSON escape', () => {
    const out = redactSecretsInText(JSON.stringify(`first line\n${API_KEY}`));
    expect(out).not.toContain(API_KEY);
  });

  it('leaves text without secrets unchanged', () => {
    const text = 'Allowing bash command: npm install @workos-inc/authkit-nextjs';
    expect(redactSecretsInText(text)).toBe(text);
  });
});
