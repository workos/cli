import { describe, expect, it } from 'vitest';
import { config, NEXTJS_PAGES_PROMPT_ADDENDUM } from './index.js';
import { config as reactConfig } from '../react/index.js';
import { config as nextjsConfig } from '../nextjs/index.js';
import { buildRegistry } from '../../lib/registry.js';

describe('nextjs-pages integration config', () => {
  it('identifies as the nextjs-pages integration, detected by the next package', () => {
    expect(config.metadata.integration).toBe('nextjs-pages');
    expect(config.metadata.language).toBe('javascript');
    expect(config.metadata.skillName).toBe('workos-authkit-react');
    expect(config.detection.packageName).toBe('next');
    expect(config.detection.getVersion({ dependencies: { next: '15.1.0' } })).toBe('15.1.0');
  });

  it('is a browser-only SDK with no API key or hosting upload', () => {
    expect(config.environment.requiresApiKey).toBe(false);
    expect(config.environment.browserEnvOnly).toBe(true);
    expect(config.environment.uploadToHosting).toBe(false);
    expect(config.environment.getEnvVars('sk_test_fake', 'client_test')).toEqual({
      NEXT_PUBLIC_WORKOS_CLIENT_ID: 'client_test',
    });
  });

  it('carries the Pages Router prompt addendum', () => {
    expect(config.prompts.integrationAddendum).toBe(NEXTJS_PAGES_PROMPT_ADDENDUM);
    expect(NEXTJS_PAGES_PROMPT_ADDENDUM).toMatch(/^## Next\.js Pages Router\n/);
    expect(NEXTJS_PAGES_PROMPT_ADDENDUM).toContain('process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID');
    expect(NEXTJS_PAGES_PROMPT_ADDENDUM).toContain('process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI');
    expect(config.prompts.getAdditionalContextLines?.({})).toEqual(['Router: pages (client-side authkit-react)']);
  });

  it('tags analytics with the pages router', () => {
    expect(config.analytics.getTags({})).toEqual({ router: 'pages' });
  });

  it('gives the same next steps as the React integration', () => {
    expect(config.ui.getOutroNextSteps({})).toEqual(reactConfig.ui.getOutroNextSteps({}));
    expect(config.ui.getOutroNextSteps({})).toEqual([
      'Start your development server to test authentication',
      'Visit the WorkOS Dashboard to manage users and settings',
    ]);
  });
});

describe('nextjs-pages detection order', () => {
  it('is checked after nextjs and before the React SPA', async () => {
    const order = (await buildRegistry()).detectionOrder().map((c) => c.metadata.integration);
    expect(order.indexOf('nextjs-pages')).toBeGreaterThan(order.indexOf('nextjs'));
    expect(order.indexOf('nextjs-pages')).toBeLessThan(order.indexOf('react'));
    expect(config.metadata.priority).toBeLessThan(nextjsConfig.metadata.priority);
    expect(config.metadata.priority).toBeGreaterThan(reactConfig.metadata.priority);
  });
});
