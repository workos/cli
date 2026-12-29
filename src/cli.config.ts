import type { InstallerConfig } from './lib/settings.js';
import pkg from '../package.json' with { type: 'json' };

export const version = pkg.version;

export const config = {
  model: 'claude-opus-5-5',
  doctorModel: 'claude-haiku-4-5-20251001',

  // Production defaults - override via env vars for local dev.
  // The LLM gateway and CLI telemetry endpoints live under the WorkOS API
  // host, so they're derived from WORKOS_API_URL rather than configured here.
  workos: {
    clientId: 'client_01KFKHSZWK9ADVJV854PDFQCCR',
    authkitDomain: 'https://signin.workos.com',
  },

  telemetry: {
    enabled: true,
    eventName: 'installer interaction',
  },

  proxy: {
    // Refresh token when it expires within this window (default: 1 minute)
    refreshThresholdMs: 60_000,
  },

  logging: {
    debugMode: false,
  },

  documentation: {
    workosDocsUrl: 'https://workos.com/docs/authkit',
    dashboardUrl: 'https://dashboard.workos.com',
    issuesUrl: 'https://github.com/workos/cli/issues',
  },

  frameworks: {
    nextjs: {
      port: 3000,
      callbackPath: '/auth/callback',
      signInPath: '/sign-in',
    },
    // Client-side authkit-react in a Pages-Router-only Next.js app. authkit-react
    // finishes sign-in on whichever page loads at the redirect path, so the app
    // root needs no callback page.
    nextjsPages: {
      port: 3000,
      callbackPath: '/',
    },
    react: {
      port: 5173,
      callbackPath: '/callback',
      signInPath: '/login',
    },
    tanstackStart: {
      port: 3000,
      callbackPath: '/api/auth/callback',
      signInPath: '/api/auth/sign-in',
    },
    reactRouter: {
      port: 5173,
      callbackPath: '/callback',
      signInPath: '/login',
    },
    vanillaJs: {
      port: 5173,
      callbackPath: '/callback',
      signInPath: '/login',
    },
    python: {
      port: 8000,
      callbackPath: '/auth/callback/',
      signInPath: '/auth/login/',
    },
    ruby: {
      port: 3000,
      callbackPath: '/auth/callback',
      signInPath: '/auth/login',
    },
    php: {
      port: 8000,
      callbackPath: '/auth/callback',
      signInPath: '/login.php',
    },
    phpLaravel: {
      port: 8000,
      callbackPath: '/auth/callback',
      signInPath: '/login',
    },
    go: {
      port: 8080,
      callbackPath: '/auth/callback',
      signInPath: '/auth/login',
    },
    dotnet: {
      port: 5000,
      callbackPath: '/auth/callback',
      signInPath: '/auth/login',
    },
    elixir: {
      port: 4000,
      callbackPath: '/auth/callback',
      signInPath: '/auth/sign-in',
    },
    sveltekit: {
      port: 5173,
      callbackPath: '/callback',
      signInPath: '/sign-in',
    },
    node: {
      port: 3000,
      callbackPath: '/auth/callback',
      signInPath: '/login',
    },
    kotlin: {
      port: 8080,
      callbackPath: '/auth/callback',
      signInPath: '/auth/login',
    },
  },

  legacy: {
    oauthPort: 8239,
  },

  branding: {
    showAsciiArt: true,
    useCompact: false,
    compactAsciiArt: `⚡ WorkOS AuthKit Installer`,
    asciiArt: `░██       ░██                     ░██         ░██████     ░██████
░██       ░██                     ░██        ░██   ░██   ░██   ░██
░██  ░██  ░██  ░███████  ░██░████ ░██    ░██░██     ░██ ░██
░██ ░████ ░██ ░██    ░██ ░███     ░██   ░██ ░██     ░██  ░████████
░██░██ ░██░██ ░██    ░██ ░██      ░███████  ░██     ░██         ░██
░████   ░████ ░██    ░██ ░██      ░██   ░██  ░██   ░██   ░██   ░██
░███     ░███  ░███████  ░██      ░██    ░██  ░██████     ░██████



   ░███                  ░██    ░██        ░██     ░██ ░██   ░██
  ░██░██                 ░██    ░██        ░██    ░██        ░██
 ░██  ░██  ░██    ░██ ░████████ ░████████  ░██   ░██   ░██░████████
░█████████ ░██    ░██    ░██    ░██    ░██ ░███████    ░██   ░██
░██    ░██ ░██    ░██    ░██    ░██    ░██ ░██   ░██   ░██   ░██
░██    ░██ ░██   ░███    ░██    ░██    ░██ ░██    ░██  ░██   ░██
░██    ░██  ░█████░██     ░████ ░██    ░██ ░██     ░██ ░██    ░████    `,
  },
} as const satisfies InstallerConfig;
