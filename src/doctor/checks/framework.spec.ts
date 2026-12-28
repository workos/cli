import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkFramework, isNextjsPagesAuthKitReact } from './framework.js';

function makePackageJson(deps: Record<string, string> = {}): string {
  return JSON.stringify({ dependencies: deps });
}

describe('checkFramework - new frameworks', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'doctor-fw-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('detects Expo (managed)', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ expo: '~50.0.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Expo');
    expect(result.variant).toBe('managed');
  });

  it('detects Expo (bare) when ios/ or android/ exists', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ expo: '~50.0.0' }));
    await mkdir(join(dir, 'ios'));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Expo');
    expect(result.variant).toBe('bare');
  });

  it('detects React Native without Expo', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ 'react-native': '0.73.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('React Native');
  });

  it('prefers Expo over React Native', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ expo: '~50.0.0', 'react-native': '0.73.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Expo');
  });

  it('detects SvelteKit', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ '@sveltejs/kit': '2.0.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('SvelteKit');
  });

  it('detects Nuxt 3', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ nuxt: '3.8.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Nuxt');
    expect(result.variant).toBe('Nuxt 3');
  });

  it('detects Vue.js standalone', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ vue: '3.4.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Vue.js');
  });

  it('prefers Nuxt over Vue', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ nuxt: '3.8.0', vue: '3.4.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Nuxt');
  });

  it('detects Astro', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ astro: '4.0.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Astro');
  });

  it('detects Svelte (without Kit)', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ svelte: '4.0.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Svelte');
  });

  it('prefers SvelteKit over Svelte', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ '@sveltejs/kit': '2.0.0', svelte: '4.0.0' }));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('SvelteKit');
  });

  it('reports the vite.config port for a modern TanStack Start app (detectPort fan-out)', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({ '@tanstack/react-start': '^1.0.0' }));
    await writeFile(join(dir, 'vite.config.ts'), 'export default { server: { host: "::", port: 8080 } }\n');
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('TanStack Start');
    expect(result.detectedPort).toBe(8080);
  });

  it('returns null for no frameworks', async () => {
    await writeFile(join(dir, 'package.json'), makePackageJson({}));
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBeNull();
  });

  it('returns null for no package.json', async () => {
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBeNull();
  });
});

describe('checkFramework - Next.js router layouts', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'doctor-fw-next-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFixture(relativePath: string, content = 'export default function Page() { return null; }\n') {
    const fullPath = join(dir, relativePath);
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content);
  }

  it('detects a Pages-only app on authkit-react as the nextjs-pages setup with a root redirect', async () => {
    await writeFixture('package.json', makePackageJson({ next: '15.0.0', '@workos-inc/authkit-react': '^0.1.0' }));
    await writeFixture('pages/index.tsx');
    const result = await checkFramework({ installDir: dir });
    expect(result.name).toBe('Next.js');
    expect(result.variant).toBe('pages-router-authkit-react');
    expect(isNextjsPagesAuthKitReact(result)).toBe(true);
    expect(result.expectedCallbackPath).toBe('/');
    expect(result.detectedPort).toBe(3000);
  });

  it('keeps an App Router app on authkit-nextjs as app-router with /auth/callback', async () => {
    await writeFixture('package.json', makePackageJson({ next: '15.0.0', '@workos-inc/authkit-nextjs': '^2.0.0' }));
    await writeFixture('app/layout.tsx');
    const result = await checkFramework({ installDir: dir });
    expect(result.variant).toBe('app-router');
    expect(isNextjsPagesAuthKitReact(result)).toBe(false);
    expect(result.expectedCallbackPath).toBe('/auth/callback');
  });

  it('keeps a mixed app on authkit-react as hybrid', async () => {
    await writeFixture('package.json', makePackageJson({ next: '15.0.0', '@workos-inc/authkit-react': '^0.1.0' }));
    await writeFixture('app/layout.tsx');
    await writeFixture('pages/index.tsx');
    const result = await checkFramework({ installDir: dir });
    expect(result.variant).toBe('hybrid');
    expect(result.expectedCallbackPath).toBe('/auth/callback');
  });

  it('keeps a Pages-only app on authkit-nextjs as pages-router', async () => {
    await writeFixture(
      'package.json',
      makePackageJson({
        next: '15.0.0',
        '@workos-inc/authkit-nextjs': '^2.0.0',
        '@workos-inc/authkit-react': '^0.1.0',
      }),
    );
    await writeFixture('pages/index.tsx');
    const result = await checkFramework({ installDir: dir });
    expect(result.variant).toBe('pages-router');
    expect(result.expectedCallbackPath).toBe('/auth/callback');
  });
});
