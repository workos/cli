import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkEnvironment } from './environment.js';
import { NEXTJS_PAGES_AUTHKIT_REACT_VARIANT } from './framework.js';
import type { FrameworkInfo } from '../types.js';

// checkEnvironment falls back to process.env; clear these so the runner's own
// environment can't satisfy a lookup the project's env files should.
const ENV_KEYS = [
  'WORKOS_API_KEY',
  'WORKOS_CLIENT_ID',
  'WORKOS_REDIRECT_URI',
  'NEXT_PUBLIC_WORKOS_CLIENT_ID',
  'NEXT_PUBLIC_WORKOS_REDIRECT_URI',
] as const;

const PAGES_FRAMEWORK: FrameworkInfo = {
  name: 'Next.js',
  version: '15.0.0',
  variant: NEXTJS_PAGES_AUTHKIT_REACT_VARIANT,
};
const APP_ROUTER_FRAMEWORK: FrameworkInfo = { name: 'Next.js', version: '15.0.0', variant: 'app-router' };

const PAGES_ENV = 'NEXT_PUBLIC_WORKOS_CLIENT_ID=client_test\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/\n';

describe('checkEnvironment', () => {
  let dir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doctor-env-'));
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('reads the NEXT_PUBLIC_ client ID and redirect URI for the Next.js Pages Router setup', () => {
    writeFileSync(join(dir, '.env.local'), PAGES_ENV);
    const { info, raw } = checkEnvironment({ installDir: dir }, PAGES_FRAMEWORK);
    expect(info.clientId).toBe('client_test');
    expect(raw.clientId).toBe('client_test');
    expect(info.redirectUri).toBe('http://localhost:3000/');
    expect(info.apiKeyConfigured).toBe(false);
  });

  it('keeps reading the WORKOS_ names for an App Router app', () => {
    writeFileSync(join(dir, '.env.local'), PAGES_ENV);
    const { info } = checkEnvironment({ installDir: dir }, APP_ROUTER_FRAMEWORK);
    expect(info.clientId).toBeNull();
    expect(info.redirectUri).toBeNull();

    writeFileSync(
      join(dir, '.env.local'),
      'WORKOS_CLIENT_ID=client_test\nWORKOS_REDIRECT_URI=http://localhost:3000/auth/callback\n',
    );
    const appRouter = checkEnvironment({ installDir: dir }, APP_ROUTER_FRAMEWORK).info;
    expect(appRouter.clientId).toBe('client_test');
    expect(appRouter.redirectUri).toBe('http://localhost:3000/auth/callback');
  });
});
