import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateFiles, validateInstallation, validatePackages } from './validator.js';
import type { FileRule, PackageRule } from './types.js';
import tanstackRules from './rules/tanstack-start.json' with { type: 'json' };

describe('validateInstallation', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'validator-test-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('unknown framework', () => {
    it('returns empty result for unknown framework', async () => {
      const result = await validateInstallation('unknown-framework', testDir);

      expect(result.passed).toBe(true);
      expect(result.framework).toBe('unknown-framework');
      expect(result.issues).toHaveLength(0);
    });
  });

  describe('package validation', () => {
    it('detects missing package', async () => {
      // Create package.json without required package
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: {},
        }),
      );
      // Create .env.local with required vars to isolate package test
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir);

      const pkgIssue = result.issues.find((i) => i.type === 'package');
      expect(pkgIssue).toBeDefined();
      expect(pkgIssue?.message).toContain('@workos-inc/authkit-nextjs');
      expect(pkgIssue?.severity).toBe('error');
    });

    it('passes when package is present in dependencies', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            '@workos-inc/authkit-nextjs': '^1.0.0',
          },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Create required files to isolate package test
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), "import { authkitMiddleware } from '@workos-inc/authkit-nextjs';");
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir);

      const pkgIssue = result.issues.find((i) => i.type === 'package');
      expect(pkgIssue).toBeUndefined();
    });

    it('handles malformed package.json gracefully', async () => {
      writeFileSync(join(testDir, 'package.json'), '{ invalid json }');
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir);

      // Should not crash, just skip package validation
      expect(result).toBeDefined();
      // Should still have file issues since no files exist
      expect(result.issues.some((i) => i.type === 'file')).toBe(true);
    });
  });

  describe('env var validation', () => {
    it('detects missing .env.local', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );

      const result = await validateInstallation('nextjs', testDir);

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('.env.local'));
      expect(envIssue).toBeDefined();
      expect(envIssue?.severity).toBe('error');
    });

    it('detects missing environment variable', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      // Missing WORKOS_COOKIE_PASSWORD
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\n',
      );

      const result = await validateInstallation('nextjs', testDir);

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('WORKOS_COOKIE_PASSWORD'));
      expect(envIssue).toBeDefined();
      expect(envIssue?.hint).toContain('.env.local');
    });

    it('passes when all env vars present', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), "import { authkitMiddleware } from '@workos-inc/authkit-nextjs';");
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const envIssues = result.issues.filter((i) => i.type === 'env');
      expect(envIssues).toHaveLength(0);
    });
  });

  describe('file validation', () => {
    it.each(['app', 'src/app'])('accepts route groups for both sign-in and callback under %s', async (app) => {
      const files = {
        'package.json': JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^2.0.0' } }),
        '.env.local': `WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=${'x'.repeat(32)}\n`,
        [`${app}/layout.tsx`]: 'export default function Layout() { return <AuthKitProvider />; }',
        [`${app.startsWith('src/') ? 'src/' : ''}middleware.ts`]: 'export const authkitMiddleware = () => {};',
        [`${app}/(auth)/callback/route.ts`]:
          "import { handleAuth } from '@workos-inc/authkit-nextjs'; export const GET = handleAuth();",
        [`${app}/(auth)/(public)/sign-in/route.ts`]:
          "import { getSignInUrl } from '@workos-inc/authkit-nextjs'; import { redirect } from 'next/navigation'; export async function GET() { return redirect(await getSignInUrl()); }",
      };
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(testDir, file, '..'), { recursive: true });
        writeFileSync(join(testDir, file), content);
      }
      const result = await validateInstallation('nextjs', testDir, { runBuild: false });
      expect(result.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
      expect(result.passed).toBe(true);
    });

    it('does not mistake /account/sign-in for /sign-in', async () => {
      mkdirSync(join(testDir, 'app/account/sign-in'), { recursive: true });
      writeFileSync(
        join(testDir, 'app/account/sign-in/route.ts'),
        "import { getSignInUrl } from '@workos-inc/authkit-nextjs'; export async function GET() { return redirect(await getSignInUrl()); }",
      );
      const result = await validateInstallation('nextjs', testDir, { runBuild: false });
      expect(result.issues.some((issue) => issue.type === 'file' && issue.message.includes('sign-in'))).toBe(true);
    });

    it('requires an initiate-login route distinct from the callback', async () => {
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs'; export const GET = handleAuth();",
      );
      const result = await validateInstallation('nextjs', testDir, { runBuild: false });
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'file', severity: 'error', message: expect.stringContaining('sign-in') }),
        ]),
      );
    });

    it('rejects a callback handler masquerading as the sign-in route', async () => {
      mkdirSync(join(testDir, 'app', 'sign-in'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'sign-in', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs'; export const GET = handleAuth();",
      );
      const result = await validateInstallation('nextjs', testDir, { runBuild: false });
      expect(result.issues.some((issue) => issue.message.includes('getSignInUrl') && issue.severity === 'error')).toBe(
        true,
      );
    });

    it.each(['app', 'src/app'])('accepts the SDK-backed sign-in route under %s', async (appDir) => {
      mkdirSync(join(testDir, appDir, 'sign-in'), { recursive: true });
      writeFileSync(
        join(testDir, appDir, 'sign-in', 'route.ts'),
        `
        import { getSignInUrl } from '@workos-inc/authkit-nextjs';
        import { redirect } from 'next/navigation';
        export async function GET() { return redirect(await getSignInUrl()); }
      `,
      );
      const result = await validateInstallation('nextjs', testDir, { runBuild: false });
      expect(result.issues.filter((issue) => issue.message.includes('sign-in'))).toEqual([]);
    });

    it('detects missing callback route file', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // No callback route file created

      const result = await validateInstallation('nextjs', testDir);

      const fileIssue = result.issues.find((i) => i.type === 'file' && i.message.includes('callback'));
      expect(fileIssue).toBeDefined();
      expect(fileIssue?.severity).toBe('error');
    });

    it('detects missing middleware file', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      mkdirSync(join(testDir, 'app'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');
      // No middleware.ts or proxy.ts

      const result = await validateInstallation('nextjs', testDir);

      const fileIssue = result.issues.find((i) => i.type === 'file' && i.message.includes('middleware'));
      expect(fileIssue).toBeDefined();
    });
  });

  describe('pattern validation', () => {
    it.each(['a', 'z'])('checks all TanStack source and callback matches (valid file: %s)', async (valid) => {
      mkdirSync(join(testDir, 'src/routes'), { recursive: true });
      for (const name of ['a', 'z']) {
        writeFileSync(join(testDir, `src/${name}.ts`), name === valid ? 'authkitMiddleware()' : 'export {};');
        writeFileSync(
          join(testDir, `src/routes/${name}.callback.tsx`),
          name === valid ? 'handleCallbackRoute()' : 'export {};',
        );
      }
      expect(await validateFiles(tanstackRules, testDir)).toEqual([]);
    });

    it.each(['a', 'z'])('accepts a later file satisfying both pattern constraints (valid file: %s)', async (valid) => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      for (const name of ['a', 'z'])
        writeFileSync(join(testDir, `src/${name}.ts`), name === valid ? 'getSignInUrl redirect GET' : 'export {};');
      const files: FileRule[] = [
        {
          path: 'src/*.ts',
          mustContain: ['getSignInUrl', 'redirect'],
          mustContainAny: ['GET', 'POST'],
        },
      ];
      expect(await validateFiles({ framework: 'test', packages: [], envVars: [], files }, testDir)).toEqual([]);
    });

    it('does not combine incomplete files into one valid handler', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src/a.ts'), 'getSignInUrl redirect');
      writeFileSync(join(testDir, 'src/z.ts'), 'GET');
      const files: FileRule[] = [
        {
          path: 'src/*.ts',
          mustContain: ['getSignInUrl', 'redirect'],
          mustContainAny: ['GET', 'POST'],
          severity: 'error',
        },
      ];
      const issues = await validateFiles({ framework: 'test', packages: [], envVars: [], files }, testDir);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every((issue) => issue.type === 'pattern' && issue.severity === 'error')).toBe(true);
    });

    it('still warns when no TanStack match contains the expected calls', async () => {
      mkdirSync(join(testDir, 'src/routes'), { recursive: true });
      writeFileSync(join(testDir, 'src/a.ts'), 'export {};');
      writeFileSync(join(testDir, 'src/routes/a.callback.tsx'), 'export {};');
      writeFileSync(join(testDir, 'src/routes/z.callback.tsx'), 'export {};');
      const issues = await validateFiles(tanstackRules, testDir);
      expect(issues).toHaveLength(2);
      expect(issues.every((issue) => issue.type === 'pattern' && issue.severity === 'warning')).toBe(true);
    });

    it('detects missing pattern in file', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      // Missing required patterns
      writeFileSync(join(testDir, 'app', 'callback', 'route.ts'), 'export function GET() {}');
      writeFileSync(join(testDir, 'middleware.ts'), 'export default function middleware() {}');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<div>Layout</div>');

      const result = await validateInstallation('nextjs', testDir);

      const patternIssues = result.issues.filter((i) => i.type === 'pattern');
      expect(patternIssues.length).toBeGreaterThan(0);
      expect(patternIssues[0].severity).toBe('warning');
    });

    it('passes when mustContainAny has at least one match', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      // Has 'authkit' which satisfies mustContainAny
      writeFileSync(join(testDir, 'middleware.ts'), "import { authkit } from 'some-package';");
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir);

      const middlewarePatternIssue = result.issues.find(
        (i) => i.type === 'pattern' && i.message.includes('middleware'),
      );
      expect(middlewarePatternIssue).toBeUndefined();
    });
  });

  describe('overall result', () => {
    it('passed is false when there are error-level issues', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: {} }));
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://test\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir);

      expect(result.passed).toBe(false);
      expect(result.issues.some((i) => i.severity === 'error')).toBe(true);
    });

    it('passed is true when only warning-level issues', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
        }),
      );
      // Redirect URI path must match the callback route location
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      // File exists but missing some patterns (warning level)
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      mkdirSync(join(testDir, 'app', 'sign-in'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'sign-in', 'route.ts'),
        `
        import { getSignInUrl } from '@workos-inc/authkit-nextjs';
        import { redirect } from 'next/navigation';
        export async function GET() { return redirect(await getSignInUrl()); }
      `,
      );
      const result = await validateInstallation('nextjs', testDir);

      // All required files exist with required patterns, should pass
      expect(result.passed).toBe(true);
    });

    it('includes duration in result', async () => {
      const result = await validateInstallation('unknown', testDir);

      expect(typeof result.durationMs).toBe('number');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('redirect URI validation (Next.js)', () => {
    it('detects redirect URI path mismatch with callback route', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      // Redirect URI says /auth/callback but route is at /api/auth/callback
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Route exists at DIFFERENT path
      mkdirSync(join(testDir, 'app', 'api', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'api', 'auth', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      expect(result.passed).toBe(false);
      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeDefined();
      expect(mismatchIssue?.hint).toContain('/api/auth/callback');
    });

    it('passes when redirect URI matches callback route path', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/api/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'api', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'api', 'auth', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeUndefined();
    });

    it('detects invalid redirect URI format', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: {} }));
      writeFileSync(join(testDir, '.env.local'), 'NEXT_PUBLIC_WORKOS_REDIRECT_URI=not-a-valid-url\n');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const invalidIssue = result.issues.find((i) => i.message.includes('Invalid redirect URI'));
      expect(invalidIssue).toBeDefined();
    });
  });

  describe('redirect URI validation (React Router)', () => {
    it('detects redirect URI path mismatch with callback route', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-router': '^7.0.0' } }));
      // Redirect URI says /auth/callback but route is at /callback
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:5173/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Route exists at DIFFERENT path (dot notation)
      mkdirSync(join(testDir, 'app', 'routes'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'routes', 'callback.tsx'), 'export default function Callback() {}');

      const result = await validateInstallation('react-router', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeDefined();
      expect(mismatchIssue?.hint).toContain('callback');
    });

    it('passes when redirect URI matches callback route (dot notation)', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-router': '^7.0.0' } }));
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:5173/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Route at correct path using dot notation: auth.callback.tsx
      mkdirSync(join(testDir, 'app', 'routes'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'routes', 'auth.callback.tsx'), 'export default function Callback() {}');

      const result = await validateInstallation('react-router', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeUndefined();
    });
  });

  describe('TanStack validation regressions', () => {
    function fixture(root: string, route: string, extension: string) {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            '@workos/authkit-tanstack-react-start': '^1.0.0',
            '@tanstack/react-start': '^1.0.0',
          },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        `WORKOS_API_KEY=sk_test\nWORKOS_CLIENT_ID=client_test\nWORKOS_REDIRECT_URI=https://example.com/api/auth/callback\nWORKOS_COOKIE_PASSWORD=${'x'.repeat(32)}\n`,
      );
      mkdirSync(join(testDir, root, 'routes', route, '..'), { recursive: true });
      writeFileSync(join(testDir, root, 'routes', `${route}.${extension}`), 'handleCallback(); getAuth();');
      writeFileSync(join(testDir, root, `start.${extension}`), 'authkitMiddleware();');
    }

    const layouts = [
      'api/auth/callback',
      'api.auth.callback',
      'api/auth/callback/index',
      'api/auth/callback/route',
      'api.auth.callback.index',
    ];
    const cases = ['app', 'src'].flatMap((root) =>
      layouts.flatMap((route) => ['ts', 'tsx', 'js', 'jsx'].map((ext) => [root, route, ext])),
    );
    it.each(cases)('accepts %s/routes/%s.%s', async (root, route, ext) => {
      fixture(root, route, ext);
      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });
      expect(result.issues).toEqual([]);
      expect(result.passed).toBe(true);
    });

    it.each(['app', 'src'].flatMap((root) => layouts.map((route) => [root, route])))(
      'gives a useful mismatch hint for %s/routes/%s',
      async (root, route) => {
        fixture(root, route, 'tsx');
        writeFileSync(join(testDir, '.env.local'), 'WORKOS_REDIRECT_URI=https://example.com/wrong/callback\n');
        const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });
        const issue = result.issues.find((i) => i.message.includes('no matching route file'));
        expect(issue?.severity).toBe('error');
        expect(issue?.hint).toContain(`${root}/routes/${route}.tsx`);
        expect(issue?.hint).toContain('https://example.com/api/auth/callback');
      },
    );

    it('still rejects genuinely missing packages and callback files', async () => {
      fixture('src', 'api/auth/callback', 'tsx');
      rmSync(join(testDir, 'src/routes'), { recursive: true });
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: {} }));
      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });
      expect(result.passed).toBe(false);
      expect(result.issues.filter((i) => i.type === 'package')).toHaveLength(2);
      expect(result.issues.some((i) => i.message.startsWith('Missing file:') && i.message.includes('callback'))).toBe(
        true,
      );
      expect(result.issues.some((i) => i.message.includes('no matching route file'))).toBe(true);
    });
  });

  describe('generic package alternates', () => {
    const locations = [undefined, 'any', 'dependencies', 'devDependencies'] as const;
    it.each(
      locations.flatMap((location) =>
        ['dependencies', 'devDependencies'].flatMap((installedIn) =>
          ['primary', 'alternate'].map((name) => ({ location, installedIn, name })),
        ),
      ),
    )('respects $location for $name in $installedIn', async ({ location, installedIn, name }) => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ [installedIn]: { [name]: '1.0.0' } }));
      const rule = { name: 'primary', alternates: ['alternate'], location };
      const issues = await validatePackages({ framework: 'test', packages: [rule], files: [], envVars: [] }, testDir);
      expect(issues).toHaveLength(!location || location === 'any' || location === installedIn ? 0 : 1);
    });

    it('reports a missing package with alternate installation guidance', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}');
      const rule: PackageRule = { name: 'primary', alternates: ['alternate'], location: 'devDependencies' };
      const issues = await validatePackages({ framework: 'test', packages: [rule], files: [], envVars: [] }, testDir);
      expect(issues[0]).toMatchObject({ type: 'package', severity: 'error', message: 'Missing package: primary' });
      expect(issues[0].hint).toContain('alternate');
      expect(issues[0].hint).toContain('--save-dev');
    });
  });

  describe('redirect URI validation (TanStack Start)', () => {
    it('detects redirect URI path mismatch with callback route', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:3000/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Route at wrong path
      mkdirSync(join(testDir, 'app', 'routes', 'api', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'routes', 'api', 'callback', 'index.tsx'),
        'export default function Callback() {}',
      );

      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeDefined();
    });

    it('passes when redirect URI matches callback route', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:3000/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'routes', 'auth', 'callback', 'index.tsx'),
        'export default function Callback() {}',
      );

      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeUndefined();
    });
  });

  describe('cookie password length validation', () => {
    it('detects cookie password shorter than 32 characters', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=tooshort\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const pwIssue = result.issues.find((i) => i.message.includes('at least 32 characters'));
      expect(pwIssue).toBeDefined();
      expect(pwIssue?.severity).toBe('error');
      expect(pwIssue?.hint).toContain('openssl');
    });

    it('passes when cookie password is 32+ characters', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const pwIssue = result.issues.find((i) => i.message.includes('at least 32 characters'));
      expect(pwIssue).toBeUndefined();
    });
  });

  describe('credential format validation', () => {
    it('detects invalid API key format', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=invalid_key_format\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const keyIssue = result.issues.find((i) => i.message.includes('Invalid API key format'));
      expect(keyIssue).toBeDefined();
      expect(keyIssue?.hint).toContain('sk_');
    });

    it('detects invalid Client ID format', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=invalid_client_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const clientIssue = result.issues.find((i) => i.message.includes('Invalid Client ID format'));
      expect(clientIssue).toBeDefined();
      expect(clientIssue?.hint).toContain('client_');
    });

    it('passes when credentials have correct format', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const formatIssues = result.issues.filter(
        (i) => i.message.includes('Invalid API key') || i.message.includes('Invalid Client ID'),
      );
      expect(formatIssues).toHaveLength(0);
    });
  });

  describe('middleware placement validation', () => {
    it('detects middleware in wrong location', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // Middleware in wrong location (nested in app/)
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'app', 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const middlewareIssue = result.issues.find((i) => i.message.includes('wrong location'));
      expect(middlewareIssue).toBeDefined();
      expect(middlewareIssue?.hint).toContain('alongside app/ directory');
    });

    it('passes when middleware is at project root', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const middlewareIssue = result.issues.find((i) => i.message.includes('wrong location'));
      expect(middlewareIssue).toBeUndefined();
    });

    it('passes when middleware is in src/ folder', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'src', 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'src', 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const middlewareIssue = result.issues.find((i) => i.message.includes('wrong location'));
      expect(middlewareIssue).toBeUndefined();
    });
  });

  describe('provider wrapping validation (React SPA)', () => {
    it('detects missing AuthKitProvider in React SPA', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      writeFileSync(join(testDir, '.env.local'), 'WORKOS_CLIENT_ID=client_test_id\n');
      // No AuthKitProvider in entry files
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'main.tsx'), 'ReactDOM.render(<App />, document.getElementById("root"));');

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const providerIssue = result.issues.find((i) => i.message.includes('AuthKitProvider'));
      expect(providerIssue).toBeDefined();
      expect(providerIssue?.severity).toBe('warning');
    });

    it('passes when AuthKitProvider is present in main.tsx', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      writeFileSync(join(testDir, '.env.local'), 'WORKOS_CLIENT_ID=client_test_id\n');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const providerIssue = result.issues.find((i) => i.message.includes('AuthKitProvider'));
      expect(providerIssue).toBeUndefined();
    });
  });

  describe('client-only configuration checks', () => {
    const signInIssue = (issues: { message: string }[]) => issues.find((i) => i.message.includes('/login route'));
    const redirectIssue = (issues: { message: string }[]) => issues.find((i) => i.message.includes('redirectUri'));
    const envReadIssue = (issues: { message: string }[]) =>
      issues.find((i) => i.message.startsWith('The client reads'));

    it('requests browser verification rather than declaring a React route missing', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'App.tsx'), 'const { signIn } = useAuth();');

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
      expect(signInIssue(result.issues)?.message).toContain('requires browser verification');
    });

    it('does not claim to verify a React route from source patterns', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'App.tsx'), '<Route path="/login" element={<Login />} />');
      writeFileSync(
        join(testDir, 'src', 'Login.tsx'),
        "function Login() { useEffect(() => { if (window.location.pathname === '/login') signIn(); }, []); }",
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
    });

    it('requests browser verification even for a static sign-in page', async () => {
      mkdirSync(join(testDir, 'login'), { recursive: true });
      writeFileSync(join(testDir, 'login', 'index.html'), '<script>authkit.signIn()</script>');

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
    });

    it('ignores /login mentions inside node_modules', async () => {
      mkdirSync(join(testDir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(testDir, 'node_modules', 'pkg', 'index.js'), "location.assign('/login')");

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(signInIssue(result.issues)).toBeDefined();
    });

    it.each([
      "const path = window.location.pathname;\nif (path === '/login') signIn();",
      "if ('/login' === location.pathname) signIn();",
    ])('leaves pathname behavior to browser verification: %s', async (code) => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'main.tsx'), code);

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
    });

    it('does not treat a link to /login as the route', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'App.tsx'), '<a href="/login">Sign in</a>');

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
    });

    it('reads AuthKit setup from a config file inside src/', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6.0.0' } }));
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'auth.config.ts'),
        "export const routes = [{ path: '/login', component: Login }];\nfunction Login() { useEffect(() => { if (window.location.pathname === '/login') signIn(); }, []); }\nexport const redirectUri = import.meta.env.VITE_WORKOS_REDIRECT_URI;",
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)?.severity).toBe('warning');
      expect(redirectIssue(result.issues)).toBeUndefined();
    });

    it.each(['src/server/auth.ts', 'src/server.ts', 'server.js', 'api/auth.ts', 'functions/login.ts'])(
      'lets Vite server code in %s read the unprefixed redirect URI, wherever it lives',
      async (file) => {
        writeFileSync(join(testDir, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6.0.0' } }));
        mkdirSync(join(testDir, file, '..'), { recursive: true });
        mkdirSync(join(testDir, 'src'), { recursive: true });
        writeFileSync(join(testDir, file), 'const callback = process.env.WORKOS_REDIRECT_URI;');
        writeFileSync(
          join(testDir, 'src', 'main.ts'),
          'createClient(clientId, { redirectUri: import.meta.env.VITE_WORKOS_REDIRECT_URI });',
        );

        const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

        expect(envReadIssue(result.issues)).toBeUndefined();
      },
    );

    it('lets a Create React App server outside src/ read the unprefixed redirect URI', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-scripts': '5.0.1' } }));
      writeFileSync(join(testDir, 'server.js'), 'const callback = process.env.WORKOS_REDIRECT_URI;');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'index.tsx'),
        '<AuthKitProvider redirectUri={process.env.REACT_APP_WORKOS_REDIRECT_URI}><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(envReadIssue(result.issues)).toBeUndefined();
    });

    it('ignores a /login route declared only in a test file', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'App.test.tsx'), '<Route path="/login" element={<Login />} />');

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(signInIssue(result.issues)).toBeDefined();
    });

    it('does not accept a /login page that never starts sign-in', async () => {
      mkdirSync(join(testDir, 'login'), { recursive: true });
      writeFileSync(join(testDir, 'login', 'index.html'), '<h1>Log in</h1>');

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(signInIssue(result.issues)).toBeDefined();
    });

    it('lets vite.config.ts read the unprefixed redirect URI', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6.0.0' } }));
      writeFileSync(join(testDir, 'vite.config.ts'), 'const callback = process.env.WORKOS_REDIRECT_URI;');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.ts'),
        'createClient(clientId, { redirectUri: import.meta.env.VITE_WORKOS_REDIRECT_URI });',
      );

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(envReadIssue(result.issues)).toBeUndefined();
    });

    it.each([
      'import.meta.env.WORKOS_REDIRECT_URI',
      'import.meta.env.REACT_APP_WORKOS_REDIRECT_URI',
      'process.env.VITE_WORKOS_REDIRECT_URI',
    ])('flags Vite browser code that reads %s', async (read) => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6.0.0' } }));
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(join(testDir, 'src', 'main.ts'), `createClient(clientId, { redirectUri: ${read} });`);

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(result.issues).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          message: `The client reads ${read}, but the installer exposes import.meta.env.VITE_WORKOS_REDIRECT_URI`,
        }),
      );
    });

    it('flags a Create React App client that reads the unprefixed redirect URI', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-scripts': '5.0.1' } }));
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'index.tsx'),
        '<AuthKitProvider redirectUri={process.env.WORKOS_REDIRECT_URI}><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(result.issues).toContainEqual(
        expect.objectContaining({
          message:
            'The client reads process.env.WORKOS_REDIRECT_URI, but the installer exposes process.env.REACT_APP_WORKOS_REDIRECT_URI',
        }),
      );
    });

    it('fails a client app that leaves redirectUri at the SDK default', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      expect(redirectIssue(result.issues)?.severity).toBe('error');
    });

    it('accepts a client app that passes redirectUri', async () => {
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.ts'),
        'createClient(clientId, { redirectUri: import.meta.env.VITE_WORKOS_REDIRECT_URI });',
      );
      writeFileSync(join(testDir, '.env.local'), 'VITE_WORKOS_REDIRECT_URI=http://localhost:5173/callback\n');

      const result = await validateInstallation('vanilla-js', testDir, { runBuild: false });

      expect(redirectIssue(result.issues)).toBeUndefined();
    });
  });

  describe('duplicate env var detection', () => {
    it('detects conflicting values between .env and .env.local', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      // Different values for WORKOS_API_KEY
      writeFileSync(join(testDir, '.env'), 'WORKOS_API_KEY=sk_old_key\n');
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_new_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const dupIssue = result.issues.find((i) => i.message.includes('different values'));
      expect(dupIssue).toBeDefined();
      expect(dupIssue?.severity).toBe('warning');
      expect(dupIssue?.hint).toContain('precedence');
    });

    it('passes when env vars are consistent', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      // Same values in both files
      writeFileSync(join(testDir, '.env'), 'WORKOS_API_KEY=sk_test_key\n');
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const dupIssue = result.issues.find((i) => i.message.includes('different values'));
      expect(dupIssue).toBeUndefined();
    });

    it('ignores when only .env.local exists (no conflict possible)', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' } }),
      );
      // Only .env.local, no .env
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_key\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const dupIssue = result.issues.find((i) => i.message.includes('different values'));
      expect(dupIssue).toBeUndefined();
    });
  });

  describe('env var alternates validation', () => {
    it('passes when alternate env var (VITE_) is present instead of primary', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      // Using VITE_ prefix instead of WORKOS_CLIENT_ID
      writeFileSync(join(testDir, '.env.local'), 'VITE_WORKOS_CLIENT_ID=client_test_id\n');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('WORKOS_CLIENT_ID'));
      expect(envIssue).toBeUndefined();
    });

    it('passes when alternate env var (REACT_APP_) is present instead of primary', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      // Using REACT_APP_ prefix instead of WORKOS_CLIENT_ID
      writeFileSync(join(testDir, '.env.local'), 'REACT_APP_WORKOS_CLIENT_ID=client_test_id\n');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('WORKOS_CLIENT_ID'));
      expect(envIssue).toBeUndefined();
    });

    it('fails when neither primary nor alternates are present', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      // No WORKOS_CLIENT_ID or any alternate
      writeFileSync(join(testDir, '.env.local'), 'SOME_OTHER_VAR=value\n');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('WORKOS_CLIENT_ID'));
      expect(envIssue).toBeDefined();
      expect(envIssue?.severity).toBe('error');
    });

    it('includes alternates in hint message when missing', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@workos-inc/authkit-react': '^1.0.0' } }),
      );
      writeFileSync(join(testDir, '.env.local'), 'SOME_OTHER_VAR=value\n');
      mkdirSync(join(testDir, 'src'), { recursive: true });
      writeFileSync(
        join(testDir, 'src', 'main.tsx'),
        '<AuthKitProvider clientId="client_test"><App /></AuthKitProvider>',
      );

      const result = await validateInstallation('react', testDir, { runBuild: false });

      const envIssue = result.issues.find((i) => i.type === 'env' && i.message.includes('WORKOS_CLIENT_ID'));
      expect(envIssue?.hint).toContain('REACT_APP_WORKOS_CLIENT_ID');
      expect(envIssue?.hint).toContain('VITE_WORKOS_CLIENT_ID');
    });
  });

  describe('redirect URI port validation', () => {
    const portError = (result: { issues: { severity: string; message: string }[] }) =>
      result.issues.find((i) => i.severity === 'error' && /port/i.test(i.message));

    it('flags TanStack redirect URI port that mismatches the vite.config port (friction scenario)', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '^1.0.0' } }),
      );
      // dev server runs on 8080 (Vite), but the redirect URI points at :3000
      writeFileSync(join(testDir, 'vite.config.ts'), 'export default { server: { host: "::", port: 8080 } }\n');
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:3000/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'routes', 'auth', 'callback', 'index.tsx'),
        'export default function Callback() {}',
      );

      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });

      expect(result.passed).toBe(false);
      expect(portError(result)).toBeDefined();
    });

    it('does not flag a port issue when TanStack redirect URI port matches the vite.config port', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '^1.0.0' } }),
      );
      writeFileSync(join(testDir, 'vite.config.ts'), 'export default { server: { host: "::", port: 8080 } }\n');
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:8080/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'routes', 'auth', 'callback', 'index.tsx'),
        'export default function Callback() {}',
      );

      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });

      expect(portError(result)).toBeUndefined();
      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeUndefined();
    });

    it('flags React Router redirect URI port against the default 5173 (helper in isolation)', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-router': '^7.0.0' } }));
      // No vite.config → detected port is the RR default 5173; env points at :3000
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'routes', 'callback.tsx'), 'export default function Callback() {}');

      const result = await validateInstallation('react-router', testDir, { runBuild: false });

      expect(result.passed).toBe(false);
      expect(portError(result)).toBeDefined();
    });

    it('flags Next.js redirect URI port against a -p dev-script port', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
          scripts: { dev: 'next dev -p 4000' },
        }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/api/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'api', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'api', 'auth', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      expect(portError(result)).toBeDefined();
    });

    it('skips the port check for non-local (production) hosts', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '^1.0.0' } }),
      );
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=https://app.example.com/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'routes', 'auth', 'callback', 'index.tsx'),
        'export default function Callback() {}',
      );

      const result = await validateInstallation('tanstack-start', testDir, { runBuild: false });

      expect(portError(result)).toBeUndefined();
    });

    it('normalizes a missing port to the protocol default (80) before comparing', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-router': '^7.0.0' } }));
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://localhost/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'routes', 'callback.tsx'), 'export default function Callback() {}');

      const result = await validateInstallation('react-router', testDir, { runBuild: false });

      expect(portError(result)).toBeDefined();
    });

    it('recognizes the IPv6 localhost form [::1]', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ dependencies: { 'react-router': '^7.0.0' } }));
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nWORKOS_REDIRECT_URI=http://[::1]:3000/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      mkdirSync(join(testDir, 'app', 'routes'), { recursive: true });
      writeFileSync(join(testDir, 'app', 'routes', 'callback.tsx'), 'export default function Callback() {}');

      const result = await validateInstallation('react-router', testDir, { runBuild: false });

      expect(portError(result)).toBeDefined();
    });

    it('route-mismatch hint uses the redirect URI real origin, not a hardcoded localhost:3000', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          dependencies: { '@workos-inc/authkit-nextjs': '^1.0.0' },
          scripts: { dev: 'next dev -p 8080' },
        }),
      );
      // detected port (8080) matches the env port so no port-mismatch noise
      writeFileSync(
        join(testDir, '.env.local'),
        'WORKOS_API_KEY=sk_test_1234567890123456789012345\nWORKOS_CLIENT_ID=client_test_id\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:8080/auth/callback\nWORKOS_COOKIE_PASSWORD=supersecretpasswordthatis32chars!\n',
      );
      // route lives at a DIFFERENT path → triggers the mismatch hint
      mkdirSync(join(testDir, 'app', 'api', 'auth', 'callback'), { recursive: true });
      writeFileSync(
        join(testDir, 'app', 'api', 'auth', 'callback', 'route.ts'),
        "import { handleAuth } from '@workos-inc/authkit-nextjs';",
      );
      writeFileSync(join(testDir, 'middleware.ts'), 'export const authkitMiddleware = () => {};');
      writeFileSync(join(testDir, 'app', 'layout.tsx'), '<AuthKitProvider>');

      const result = await validateInstallation('nextjs', testDir, { runBuild: false });

      const mismatchIssue = result.issues.find((i) => i.message.includes('no matching route file'));
      expect(mismatchIssue).toBeDefined();
      expect(mismatchIssue?.hint).toContain('http://localhost:8080');
      expect(mismatchIssue?.hint).not.toContain('localhost:3000');
    });
  });

  describe('Next.js Pages Router (nextjs-pages)', () => {
    const provider =
      '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI}>';
    const app = (inner = provider) =>
      `import { AuthKitProvider } from '@workos-inc/authkit-react';\nexport default function App({ Component, pageProps }) {\n  return (\n    ${inner}\n      <Component {...pageProps} />\n    </AuthKitProvider>\n  );\n}\n`;
    const write = (path: string, content: string) => {
      mkdirSync(join(testDir, path, '..'), { recursive: true });
      writeFileSync(join(testDir, path), content);
    };
    const fixture = ({
      dependencies = { next: '15.0.0', react: '19.0.0', '@workos-inc/authkit-react': '^0.11.0' } as Record<
        string,
        string
      >,
      devDependencies = {} as Record<string, string>,
      env = 'NEXT_PUBLIC_WORKOS_CLIENT_ID=client_test\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/\n',
      appPath = 'pages/_app.tsx',
      appSource = app(),
      indexPage = true,
    } = {}) => {
      write('package.json', JSON.stringify({ dependencies, devDependencies }));
      write('.env.local', env);
      write(appPath, appSource);
      if (indexPage) write(join(dirname(appPath), 'index.tsx'), 'export default function Home() { return null; }');
    };
    const errors = (issues: { severity: string }[]) => issues.filter((issue) => issue.severity === 'error');
    const INCOMPLETE = 'Client source checks were incomplete; callback configuration could not be fully checked';
    // A parse failure skips the provider check, so a clean pass must also have read every file.
    const expectClean = (issues: { severity: string; message: string }[]) => {
      expect(errors(issues)).toEqual([]);
      expect(issues.some((issue) => issue.message === INCOMPLETE)).toBe(false);
    };
    const validate = () => validateInstallation('nextjs-pages', testDir, { runBuild: false });

    it.each(['pages/_app.tsx', 'src/pages/_app.tsx', 'pages/_app.jsx'])(
      'passes a complete authkit-react setup in %s',
      async (appPath) => {
        fixture({ appPath });
        const result = await validate();
        expectClean(result.issues);
        expect(result.passed).toBe(true);
      },
    );

    it('does not ask for a client-side /login route', async () => {
      fixture();
      const result = await validate();
      expect(result.issues.some((issue) => issue.message.includes('/login'))).toBe(false);
    });

    it('fails when @workos-inc/authkit-react is not installed', async () => {
      fixture({ dependencies: { next: '15.0.0', react: '19.0.0' } });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'Missing package: @workos-inc/authkit-react' }),
      );
    });

    it('fails when @workos-inc/authkit-react is only a devDependency', async () => {
      fixture({
        dependencies: { next: '15.0.0', react: '19.0.0' },
        devDependencies: { '@workos-inc/authkit-react': '^0.11.0' },
      });
      const result = await validate();
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'Missing package: @workos-inc/authkit-react' }),
      );
    });

    it.each([
      ['NEXT_PUBLIC_WORKOS_CLIENT_ID', 'NEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/\n'],
      ['NEXT_PUBLIC_WORKOS_REDIRECT_URI', 'NEXT_PUBLIC_WORKOS_CLIENT_ID=client_test\n'],
    ])('fails when %s is missing from .env.local', async (missing, env) => {
      fixture({ env });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: `Missing environment variable: ${missing}` }),
      );
    });

    it('does not accept unprefixed server vars in place of the NEXT_PUBLIC_ vars', async () => {
      fixture({ env: 'WORKOS_CLIENT_ID=client_test\nWORKOS_REDIRECT_URI=http://localhost:3000/\n' });
      const result = await validate();
      expect(errors(result.issues).map((issue) => (issue as { message: string }).message)).toEqual([
        'Missing environment variable: NEXT_PUBLIC_WORKOS_CLIENT_ID',
        'Missing environment variable: NEXT_PUBLIC_WORKOS_REDIRECT_URI',
      ]);
    });

    it.each(['pages/index.tsx', 'src/pages/index.jsx', 'pages/index.mdx'])(
      'accepts %s as the page at the root redirect URI',
      async (indexPath) => {
        fixture({ appPath: indexPath.startsWith('src/') ? 'src/pages/_app.tsx' : 'pages/_app.tsx', indexPage: false });
        write(indexPath, 'export default function Home() { return null; }');
        expectClean((await validate()).issues);
      },
    );

    it('fails when no page serves the root redirect URI', async () => {
      fixture({ indexPage: false });
      write('pages/about.tsx', 'export default function About() { return null; }');
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'Missing page for the redirect URI path /' }),
      );
    });

    const envWithRedirect = (uri: string) =>
      `NEXT_PUBLIC_WORKOS_CLIENT_ID=client_test\nNEXT_PUBLIC_WORKOS_REDIRECT_URI=${uri}\n`;

    it.each(['pages/about.jsx', 'pages/about/index.tsx', 'src/pages/about.tsx'])(
      'accepts %s for a --redirect-uri path of /about without a root page',
      async (aboutPath) => {
        fixture({
          appPath: aboutPath.startsWith('src/') ? 'src/pages/_app.tsx' : 'pages/_app.tsx',
          env: envWithRedirect('http://localhost:3000/about'),
          indexPage: false,
        });
        write(aboutPath, 'export default function About() { return null; }');
        expectClean((await validate()).issues);
      },
    );

    it.each([
      ['unquoted', 'http://localhost:3000/missing'],
      ['double-quoted', '"http://localhost:3000/missing"'],
      ['single-quoted', "'http://localhost:3000/missing'"],
    ])('fails when the %s --redirect-uri path has no page, even with a root page', async (_label, uri) => {
      fixture({ env: envWithRedirect(uri) });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'Missing page for the redirect URI path /missing' }),
      );
    });

    it('fails for a redirect URI under pages/api, even when the API route exists', async () => {
      fixture({ env: envWithRedirect('http://localhost:3000/api/auth') });
      write('pages/api/auth.ts', 'export default function handler(req, res) { res.json({}); }');
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          message: 'The redirect URI path /api/auth is an API route, which never renders AuthKitProvider',
        }),
      );
    });

    const PROP_ERROR = 'The AuthKitProvider redirectUri prop does not read process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI';

    it.each([
      ['hardcodes the URI', '"http://localhost:3000/"'],
      ['reads a different env var', '{process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI_OLD}'],
    ])('fails when the provider prop %s', async (_label, prop) => {
      fixture({
        appSource: app(`<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri=${prop}>`),
      });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('fails when only an unrelated file reads the env var and the prop is hardcoded', async () => {
      fixture({
        appSource: app(
          `<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri="http://localhost:5173/callback">`,
        ),
      });
      write('lib/unused.js', 'export const redirect = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('accepts a same-file const bound to the env var', async () => {
      const source = app(
        `<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={redirectUri}>`,
      );
      fixture({ appSource: `const redirectUri = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;\n${source}` });
      expectClean((await validate()).issues);
    });

    const withTarget = (prelude: string, prop = 'redirectUri={target}') =>
      `${prelude}\n${app(`<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} ${prop}>`)}`;

    it('accepts spaces around = in the prop', async () => {
      fixture({
        appSource: withTarget(
          'const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;',
          'redirectUri = { target }',
        ),
      });
      expectClean((await validate()).issues);
    });

    it('accepts a declaration followed by an ordinary statement without a semicolon', async () => {
      fixture({
        appSource: withTarget(
          'const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI // the registered URL\nconst unused = 1',
        ),
      });
      expectClean((await validate()).issues);
    });

    it('accepts a declaration whose initializer starts on the next line', async () => {
      fixture({
        appSource: withTarget('const target =\n  process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\nconst unused = 1'),
      });
      expectClean((await validate()).issues);
    });

    it.each([
      ['a hardcoded local const, despite an unrelated export of the same name', "'http://localhost:5173/callback'"],
      ['a local const that appends to the env read', "process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI + '/wrong'"],
      ['an append on the next line', "process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n  + '/wrong'"],
      ['an append after a trailing operator', "process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI +\n  '/wrong'"],
      ['a fallback on the next line', "process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n  || 'http://localhost:5173'"],
      ['a member access on the next line', 'process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n  ?.trim()'],
      ['a continuation after a comment line', "process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n  // note\n  + '/wrong'"],
    ])('fails for %s', async (_label, initializer) => {
      fixture({ appSource: withTarget(`const target = ${initializer};`) });
      write('lib/unused.js', 'export const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('accepts an aliased import from the module that exports the binding', async () => {
      fixture({ appSource: withTarget("import { redirect as target } from '@/lib/auth';") });
      write('lib/auth.ts', 'export const redirect = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      expectClean((await validate()).issues);
    });

    it('fails when the imported module does not export the env read', async () => {
      fixture({ appSource: withTarget("import { target } from '../lib/auth';") });
      write('lib/auth.ts', "export const target = 'http://localhost:5173/callback';");
      write('lib/unused.js', 'export const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('fails when the prop names a binding that is neither declared nor imported', async () => {
      fixture({ appSource: withTarget('') });
      write('lib/unused.js', 'export const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('fails when there is no custom App file', async () => {
      fixture();
      rmSync(join(testDir, 'pages'), { recursive: true, force: true });
      write('pages/index.tsx', `export const redirectUri = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;`);
      const result = await validate();
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'Missing file: {pages,src/pages}/_app.{ts,tsx,js,jsx}' }),
      );
    });

    // The provider in _app is the integration itself, so its absence is an error.
    it('fails when _app does not render AuthKitProvider', async () => {
      fixture({
        appSource:
          'const redirectUri = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;\nexport default function App({ Component, pageProps }) { return <Component {...pageProps} />; }\n',
      });
      const result = await validate();
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          type: 'pattern',
          severity: 'error',
          message: 'File pages/_app.tsx missing one of: AuthKitProvider',
        }),
      );
      expect(result.passed).toBe(false);
    });

    it('fails when the client omits redirectUri', async () => {
      fixture({ appSource: app('<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID}>') });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'The AuthKit client does not set redirectUri' }),
      );
    });

    it.each(['process.env.WORKOS_REDIRECT_URI', 'import.meta.env.VITE_WORKOS_REDIRECT_URI'])(
      'fails when the client reads %s instead of the NEXT_PUBLIC_ redirect var',
      async (read) => {
        fixture({
          appSource: app(`<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={${read}}>`),
        });
        const result = await validate();
        expect(result.passed).toBe(false);
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            severity: 'error',
            message: `The client reads ${read}, but the installer exposes process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI`,
          }),
        );
      },
    );

    it('accepts the redirect URI read from a shared client module', async () => {
      fixture({
        appSource: `import { authConfig } from '../lib/auth-config';\n${app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={authConfig.redirectUri}>',
        )}`,
      });
      write(
        'lib/auth-config.ts',
        'export const authConfig = { redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI };',
      );
      expectClean((await validate()).issues);
    });

    it.each([
      [
        'accepts',
        'a multi-line object with as const',
        '{\n  redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI,\n} as const',
        true,
      ],
      [
        'fails',
        'an object key appended to on the next line',
        "{\n  redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n    + '/wrong',\n}",
        false,
      ],
      [
        'fails',
        'an object read through a fallback',
        '{ redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI }\n  || {}',
        false,
      ],
    ])('%s a shared config that is %s', async (_verb, _label, initializer, passes) => {
      fixture({
        appSource: `import { authConfig } from '../lib/auth-config';\n${app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={authConfig.redirectUri}>',
        )}`,
      });
      write('lib/auth-config.ts', `export const authConfig = ${initializer}\n`);
      const issues = (await validate()).issues;
      if (passes) expectClean(issues);
      else expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it.each([
      ['a ternary with < in another prop', 'onRedirectCallback={() => (count < 1 ? go() : null)} redirectUri={target}'],
      [
        'a generic call in another prop',
        'onRedirectCallback={useCallback<() => void>(() => {}, [])} redirectUri={target}',
      ],
      ['a cast to a generic type in the prop', 'redirectUri={target as NonNullable<string>}'],
      [
        'the env read cast in the prop',
        'redirectUri={process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI as Readonly<string>}',
      ],
    ])('accepts a provider with %s', async (_label, props) => {
      fixture({ appSource: withTarget('const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;', props) });
      expectClean((await validate()).issues);
    });

    it.each([
      ['a line comment', '// const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;'],
      ['a block comment', '/* const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI; */'],
      ['a string', "const docs = 'const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;';"],
      ['a template literal', 'const docs = `\nconst target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;\n`;'],
    ])('fails when the env read binding appears only in %s', async (_label, decoy) => {
      fixture({ appSource: withTarget(`${decoy}\nconst target = 'http://localhost:5173/callback';`) });
      const result = await validate();
      expect(result.passed).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
    });

    it('fails when the env read is a string in the prop', async () => {
      fixture({
        appSource: app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={"process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI"}>',
        ),
      });
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: PROP_ERROR }),
      );
    });

    it.each([
      [
        'passes',
        'a decoy hardcoded binding',
        "'http://localhost:5173/callback'",
        'process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI',
      ],
      [
        'fails',
        'a decoy env read binding',
        'process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI',
        "'http://localhost:5173/callback'",
      ],
    ])(
      '%s when a template literal with ${...} holding %s precedes the declaration',
      async (verb, _label, decoy, real) => {
        fixture({
          appSource: withTarget(
            `const label = \`origin \${\`const target = \${${JSON.stringify(decoy)}}\`} \${'}'}\`;\nconst target = ${real};`,
          ),
        });
        const issues = (await validate()).issues;
        if (verb === 'passes') expectClean(issues);
        else expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', message: PROP_ERROR }));
      },
    );

    it.each([
      [
        'parenthesized across lines',
        'const target =\n  // registered in the dashboard\n  (\n    process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI\n  );',
      ],
      [
        'with a type annotation and satisfies',
        'const target: string | undefined =\n  process.env\n    .NEXT_PUBLIC_WORKOS_REDIRECT_URI satisfies\n    string | undefined;',
      ],
      ['with a non-null assertion', 'const target =\n  process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI!;'],
    ])('accepts a const whose initializer spans several lines, %s', async (_label, declaration) => {
      fixture({ appSource: withTarget(declaration) });
      expectClean((await validate()).issues);
    });

    it('accepts a const declared in the App component body', async () => {
      fixture({
        appSource: app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={target}>',
        ).replace('return (', 'const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;\n  return ('),
      });
      expectClean((await validate()).issues);
    });

    it.each([
      [
        'a parameter shadows the top-level const',
        withTarget('const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;').replace(
          '{ Component, pageProps }',
          '{ Component, pageProps, target }',
        ),
      ],
      [
        'a later spread may replace the prop',
        withTarget('const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;', 'redirectUri={target} {...props}'),
      ],
      ['the binding is destructured', withTarget('const { target } = process.env;')],
    ])('fails when %s', async (_label, appSource) => {
      fixture({ appSource });
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: PROP_ERROR }),
      );
    });

    it('accepts a module that exports the binding through an export list', async () => {
      fixture({ appSource: withTarget("import { target } from '@/lib/auth';") });
      write(
        'lib/auth.ts',
        'const redirect = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;\nexport { redirect as target };',
      );
      expectClean((await validate()).issues);
    });

    it('fails when the module only re-exports the binding from elsewhere', async () => {
      fixture({ appSource: withTarget("import { target } from '@/lib/auth';") });
      write('lib/auth.ts', "export { target } from './env';");
      write('lib/env.ts', 'export const target = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: PROP_ERROR }),
      );
    });

    it('fails when a later spread may replace the shared config key', async () => {
      fixture({
        appSource: `import { authConfig } from '../lib/auth-config';\n${app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} redirectUri={authConfig.redirectUri}>',
        )}`,
      });
      write(
        'lib/auth-config.ts',
        'export const authConfig = { redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI, ...overrides };',
      );
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: PROP_ERROR }),
      );
    });

    it.each([
      ['a shared client module', 'lib/broken.ts', 'export const broken = {'],
      ['the custom App', 'pages/_app.tsx', `${app()}\nexport const broken = <div>;`],
    ])('warns that the scan is incomplete, without an error, when %s does not parse', async (_label, path, source) => {
      fixture();
      write(path, source);
      const result = await validate();
      const warning = result.issues.find((issue) => issue.message === INCOMPLETE);
      expect(warning?.severity).toBe('warning');
      // The hint names the file that did not parse, not the size limits.
      expect(warning?.hint).toContain(`Could not parse ${path}`);
      expect(warning?.hint).not.toContain('256');
      expect(errors(result.issues)).toEqual([]);
    });

    it.each([
      ['a comment', 'export const broken = {\n// process.env.WORKOS_REDIRECT_URI'],
      ['a string', "const note = 'process.env.WORKOS_REDIRECT_URI';\nexport const broken = {"],
    ])('does not read redirect env reads from %s in a script that does not parse', async (_label, source) => {
      fixture();
      write('lib/broken.ts', source);
      const result = await validate();
      expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'warning', message: INCOMPLETE }));
      expect(errors(result.issues)).toEqual([]);
    });

    it('keeps the size-limit hint when the scan is cut short', async () => {
      fixture();
      write('lib/huge.ts', `export const big = '${'x'.repeat(300 * 1024)}';`);
      const warning = (await validate()).issues.find((issue) => issue.message === INCOMPLETE);
      expect(warning?.hint).toContain('256 KiB per file');
    });

    it.each([
      ['a long sum', `export const total = 0${'+1'.repeat(65000)};`],
      ['a long member chain', `export const deep = globalThis${'.next'.repeat(50000)};`],
    ])('checks a valid shared module holding %s without overflowing the stack', async (_label, source) => {
      fixture();
      write('lib/shared.ts', source);
      const result = await validate();
      expect(errors(result.issues)).toEqual([]);
      // The walk reads whatever parsed; how deep the parser itself gets depends on the
      // thread's stack, and when it gives up the scan says so. Validation never throws.
      const warning = result.issues.find((issue) => issue.message === INCOMPLETE);
      if (warning) expect(warning.hint).toContain('Could not parse lib/shared.ts');
    });

    it.each([
      ['a non-null receiver', 'redirectUri={cfg!.redirectUri}'],
      ['a cast receiver', 'redirectUri={(cfg as typeof cfg).redirectUri}'],
    ])('accepts a shared config read through %s', async (_label, prop) => {
      fixture({
        appSource: withTarget('const cfg = { redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI };', prop),
      });
      expectClean((await validate()).issues);
    });

    it('accepts an env read with a non-null assertion on process.env', async () => {
      fixture({ appSource: withTarget('const target = process.env!.NEXT_PUBLIC_WORKOS_REDIRECT_URI;') });
      expectClean((await validate()).issues);
    });

    it.each([
      [
        'a computed key',
        "const k = 'redirectUri';\nconst cfg = { redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI, [k]: 'http://x' };",
      ],
      [
        'a computed string key',
        "const cfg = { redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI, ['redirectUri']: 'http://x' };",
      ],
    ])('fails when a later %s may replace the config key', async (_label, prelude) => {
      fixture({ appSource: withTarget(prelude, 'redirectUri={cfg.redirectUri}') });
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: PROP_ERROR }),
      );
    });

    it('parses a <T>x cast in a .ts module', async () => {
      fixture({ appSource: withTarget("import { target } from '../lib/auth';") });
      write('lib/auth.ts', 'export const target = <string>process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(result.issues.some((issue) => issue.message === INCOMPLETE)).toBe(false);
      expect(errors(result.issues)).toEqual([]);
    });

    it('fails when redirectUri appears only in a comment or a string', async () => {
      fixture({
        appSource: `// redirectUri={process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI}\nconst note = 'redirectUri';\n${app(
          '<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID}>',
        )}`,
      });
      expect((await validate()).issues).toContainEqual(
        expect.objectContaining({ severity: 'error', message: 'The AuthKit client does not set redirectUri' }),
      );
    });

    it('does not flag a wrong redirect env read that appears only in a comment or a string', async () => {
      fixture({
        appSource: `// was process.env.WORKOS_REDIRECT_URI\nconst note = 'import.meta.env.VITE_WORKOS_REDIRECT_URI';\n${app()}`,
      });
      expectClean((await validate()).issues);
    });

    it.each(['pages/api/auth.ts', 'src/pages/api/callback.ts'])(
      'does not scan %s as client source',
      async (apiPath) => {
        fixture({ appSource: app('<AuthKitProvider clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID}>') });
        write(apiPath, 'export const config = { redirectUri: process.env.WORKOS_REDIRECT_URI };');
        const result = await validate();
        // The API route neither satisfies the redirectUri check nor triggers a wrong-env-read error.
        expect(result.issues).toContainEqual(
          expect.objectContaining({ severity: 'error', message: 'The AuthKit client does not set redirectUri' }),
        );
        expect(result.issues.some((issue) => issue.message.startsWith('The client reads'))).toBe(false);
      },
    );

    it('does not flag a wrong redirect env read inside pages/api', async () => {
      fixture();
      write('pages/api/session.ts', 'const uri = process.env.WORKOS_REDIRECT_URI;');
      const result = await validate();
      expect(errors(result.issues)).toEqual([]);
    });
  });
});
