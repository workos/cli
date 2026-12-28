import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  AuthPatternFinding,
  AuthPatternInfo,
  FrameworkInfo,
  EnvironmentInfo,
  SdkInfo,
  DoctorOptions,
} from '../types.js';
import { isNextjsPagesAuthKitReact } from './framework.js';

// --- Helpers ---

/** Return the first path that exists, or null */
function findFile(paths: string[]): string | null {
  for (const p of paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** Read file content safely, return null on any error */
function readFileSafe(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/** Test if a file exists and its content matches a regex */
function fileContains(filePath: string, pattern: RegExp): boolean {
  const content = readFileSafe(filePath);
  if (!content) return false;
  return pattern.test(content);
}

const SKIP_DIRS = new Set(['node_modules', '.next', '.turbo', 'dist', '.git', 'coverage']);

/**
 * Find files matching a name pattern in a directory tree, limited to maxDepth levels.
 * Skips node_modules, .next, dist, etc.
 */
function findFilesShallow(dir: string, namePattern: RegExp, maxDepth = 3): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;

  function walk(currentDir: string, depth: number) {
    if (depth > maxDepth) return;
    try {
      const dirents = readdirSync(currentDir, { withFileTypes: true });
      for (const dirent of dirents) {
        const fullPath = join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          if (!SKIP_DIRS.has(dirent.name)) {
            walk(fullPath, depth + 1);
          }
        } else if (dirent.isFile() && namePattern.test(dirent.name)) {
          results.push(fullPath);
        }
      }
    } catch {
      // Directory unreadable
    }
  }

  walk(dir, 0);
  return results;
}

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const entry = trimmed.startsWith('export ') ? trimmed.slice(7) : trimmed;
    const eqIndex = entry.indexOf('=');
    if (eqIndex === -1) continue;
    const key = entry.slice(0, eqIndex).trim();
    let value = entry.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/** Load all env vars from .env and .env.local files */
function loadProjectEnvRaw(installDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of ['.env', '.env.local']) {
    const content = readFileSafe(join(installDir, file));
    if (content) Object.assign(env, parseEnvFile(content));
  }
  return env;
}

// --- Check Context ---

interface CheckContext {
  framework: FrameworkInfo;
  environment: EnvironmentInfo;
  sdk: SdkInfo;
  installDir: string;
}

// --- Individual Checks ---

/** Resolve the app directory root (app/ or src/app/) for Next.js */
function resolveAppDir(installDir: string): string | null {
  const srcApp = join(installDir, 'src', 'app');
  if (existsSync(srcApp)) return srcApp;
  const app = join(installDir, 'app');
  if (existsSync(app)) return app;
  return null;
}

function checkSignoutGetHandler(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'Next.js') return [];
  const appDir = resolveAppDir(ctx.installDir);
  if (!appDir) return [];

  const routeFiles = findFilesShallow(appDir, /^route\.(ts|tsx|js|jsx)$/);
  const signoutRoutes = routeFiles.filter((f) => /[/\\](sign-?out|logout)[/\\]/.test(f));

  const findings: AuthPatternFinding[] = [];
  const GET_EXPORT = /export\s+(async\s+)?function\s+GET|export\s+const\s+GET/;

  for (const route of signoutRoutes) {
    if (fileContains(route, GET_EXPORT)) {
      findings.push({
        code: 'SIGNOUT_GET_HANDLER',
        severity: 'error',
        message: 'Signout/logout route uses GET handler — vulnerable to CSRF and prefetch-triggered logouts',
        filePath: relative(ctx.installDir, route),
        remediation:
          'Convert to a POST server action. GET routes with side effects are vulnerable to CSRF and will be triggered by Next.js link prefetching.',
        docsUrl: 'https://workos.com/docs/authkit/nextjs#ending-the-session',
      });
    }
  }
  return findings;
}

function checkSignoutLinkPrefetch(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'Next.js') return [];
  const appDir = resolveAppDir(ctx.installDir);
  if (!appDir) return [];

  const tsxFiles = findFilesShallow(appDir, /\.(tsx|jsx)$/);
  // Match <Link>, <NextLink>, or other common aliases
  const LINK_PATTERN = /<(?:Next)?Link\s[^>]*href\s*=\s*["'{`/]*(\/sign-?out|\/logout)/;

  const findings: AuthPatternFinding[] = [];
  for (const file of tsxFiles) {
    if (fileContains(file, LINK_PATTERN)) {
      findings.push({
        code: 'SIGNOUT_LINK_PREFETCH',
        severity: 'warning',
        message:
          'Link component points to signout/logout — Next.js will prefetch this in production, potentially triggering logouts',
        filePath: relative(ctx.installDir, file),
        remediation:
          'Use a <form> with a server action or <button> with onClick handler instead of <Link> for signout.',
      });
    }
  }
  return findings;
}

function checkMissingMiddleware(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'Next.js') return [];

  const middlewarePaths = [
    'middleware.ts',
    'middleware.js',
    'proxy.ts',
    'proxy.js',
    'src/middleware.ts',
    'src/middleware.js',
    'src/proxy.ts',
    'src/proxy.js',
  ].map((p) => join(ctx.installDir, p));

  if (findFile(middlewarePaths)) return [];

  return [
    {
      code: 'MISSING_MIDDLEWARE',
      severity: 'error',
      message: 'No middleware.ts or proxy.ts found — AuthKit session handling requires middleware',
      remediation: 'Create middleware.ts at the project root with authkitMiddleware() from @workos-inc/authkit-nextjs.',
      docsUrl: 'https://workos.com/docs/authkit/nextjs/middleware',
    },
  ];
}

function checkMiddlewareWrongLocation(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'Next.js') return [];

  const wrongPaths = ['app/middleware.ts', 'app/middleware.js', 'src/app/middleware.ts', 'src/app/middleware.js'].map(
    (p) => join(ctx.installDir, p),
  );

  const found = findFile(wrongPaths);
  if (!found) return [];

  return [
    {
      code: 'MIDDLEWARE_WRONG_LOCATION',
      severity: 'warning',
      message: 'middleware.ts found inside app/ directory — must be at project root or src/',
      filePath: relative(ctx.installDir, found),
      remediation: 'Move middleware.ts to the project root (or src/ if using src/ directory).',
      docsUrl: 'https://workos.com/docs/authkit/nextjs/middleware',
    },
  ];
}

function checkMissingAuthKitProvider(ctx: CheckContext): AuthPatternFinding[] {
  const layoutPaths: string[] = [];
  let docsUrl = 'https://workos.com/docs/authkit/nextjs/setup';

  if (isNextjsPagesAuthKitReact(ctx.framework)) {
    // The Pages Router has no root layout; the custom App wraps every page.
    for (const dir of ['pages', join('src', 'pages')]) {
      for (const ext of ['tsx', 'jsx', 'ts', 'js']) {
        layoutPaths.push(join(ctx.installDir, dir, `_app.${ext}`));
      }
    }
    docsUrl = 'https://workos.com/docs/user-management/authkit/react';
  } else if (ctx.framework.name === 'Next.js') {
    layoutPaths.push(
      join(ctx.installDir, 'app', 'layout.tsx'),
      join(ctx.installDir, 'app', 'layout.jsx'),
      join(ctx.installDir, 'src', 'app', 'layout.tsx'),
      join(ctx.installDir, 'src', 'app', 'layout.jsx'),
    );
  } else if (ctx.framework.name === 'React Router' && ctx.framework.variant === 'declarative') {
    layoutPaths.push(
      join(ctx.installDir, 'src', 'App.tsx'),
      join(ctx.installDir, 'src', 'App.jsx'),
      join(ctx.installDir, 'app', 'root.tsx'),
      join(ctx.installDir, 'app', 'root.jsx'),
    );
  } else {
    return [];
  }

  const layoutFile = findFile(layoutPaths);
  if (!layoutFile) return []; // Can't check if layout doesn't exist

  if (fileContains(layoutFile, /AuthKitProvider/)) return [];

  return [
    {
      code: 'MISSING_AUTHKIT_PROVIDER',
      severity: 'warning',
      message: 'AuthKitProvider not found in root layout — required for AuthKit session management',
      filePath: relative(ctx.installDir, layoutFile),
      remediation: 'Wrap your app with <AuthKitProvider> in the root layout.',
      docsUrl,
    },
  ];
}

/** Extract callback path from redirect URI env vars or framework default */
function resolveCallbackPath(ctx: CheckContext): string | null {
  // Check env vars for actual redirect URI (including NEXT_PUBLIC_ variant)
  const projectEnv = loadProjectEnvRaw(ctx.installDir);
  const redirectUri =
    projectEnv.WORKOS_REDIRECT_URI ?? projectEnv.NEXT_PUBLIC_WORKOS_REDIRECT_URI ?? ctx.environment.redirectUri;

  if (redirectUri) {
    try {
      return new URL(redirectUri).pathname;
    } catch {
      // Invalid URL, fall through to framework default
    }
  }

  return ctx.framework.expectedCallbackPath ?? null;
}

function checkCallbackRouteMissing(ctx: CheckContext): AuthPatternFinding[] {
  const callbackPath = resolveCallbackPath(ctx);
  if (!callbackPath) return [];

  // Build expected route file paths based on framework
  const possiblePaths: string[] = [];

  if (ctx.framework.name === 'Next.js') {
    // app/auth/callback/route.ts (or src/app/)
    const routeDir = callbackPath.replace(/^\//, ''); // 'auth/callback'
    for (const prefix of ['app', 'src/app']) {
      for (const ext of ['ts', 'tsx', 'js', 'jsx']) {
        possiblePaths.push(join(ctx.installDir, prefix, routeDir, `route.${ext}`));
      }
    }
  } else if (ctx.framework.name === 'React Router') {
    // Flat: app/routes/auth.callback.tsx  Nested: app/routes/auth/callback.tsx
    const segments = callbackPath.replace(/^\//, '').split('/');
    const flat = segments.join('.');
    const nested = segments.join('/');
    for (const ext of ['tsx', 'jsx', 'ts', 'js']) {
      possiblePaths.push(join(ctx.installDir, 'app', 'routes', `${flat}.${ext}`));
      possiblePaths.push(join(ctx.installDir, 'app', 'routes', nested + `.${ext}`));
    }
  } else if (ctx.framework.name === 'TanStack Start') {
    // Flat: routes/api.auth.callback.tsx  Nested: routes/api/auth/callback.tsx
    // Both conventions work in both src/ and app/ directories
    const segments = callbackPath.replace(/^\//, '').split('/');
    const flat = segments.join('.');
    const nested = segments.join('/');
    for (const prefix of ['src', 'app']) {
      for (const ext of ['tsx', 'jsx', 'ts', 'js']) {
        possiblePaths.push(join(ctx.installDir, prefix, 'routes', `${flat}.${ext}`));
        possiblePaths.push(join(ctx.installDir, prefix, 'routes', nested + `.${ext}`));
      }
    }
  }

  if (possiblePaths.length === 0) return [];
  if (findFile(possiblePaths)) return [];

  return [
    {
      code: 'CALLBACK_ROUTE_MISSING',
      severity: 'error',
      message: `No callback route found at expected path ${callbackPath}`,
      remediation: `Create the callback route handler at the path matching your WORKOS_REDIRECT_URI.`,
      docsUrl: 'https://workos.com/docs/authkit/redirect-uri',
    },
  ];
}

const CLIENT_ENV_PREFIXES = ['NEXT_PUBLIC_', 'VITE_', 'REACT_APP_', 'EXPO_PUBLIC_'];

function checkApiKeyLeakedToClient(ctx: CheckContext): AuthPatternFinding[] {
  const projectEnv = loadProjectEnvRaw(ctx.installDir);
  const findings: AuthPatternFinding[] = [];

  for (const [key, value] of Object.entries(projectEnv)) {
    const hasClientPrefix = CLIENT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
    if (!hasClientPrefix) continue;

    const isApiKey = key.includes('WORKOS_API_KEY');
    const isSecretValue = value?.startsWith('sk_test_') || value?.startsWith('sk_live_');

    if (isApiKey || isSecretValue) {
      findings.push({
        code: 'API_KEY_LEAKED_TO_CLIENT',
        severity: 'error',
        message: `Secret API key exposed via client-accessible env var ${key}`,
        remediation: `Remove the client prefix. WORKOS_API_KEY must be server-only (no NEXT_PUBLIC_, VITE_, REACT_APP_, or EXPO_PUBLIC_ prefix).`,
      });
    }
  }
  return findings;
}

function checkWrongCallbackLoader(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'React Router') return [];
  const callbackPath = ctx.framework.expectedCallbackPath;
  if (!callbackPath) return [];

  const segments = callbackPath.replace(/^\//, '').split('/');
  const flat = segments.join('.');
  const nested = segments.join('/');

  const possiblePaths: string[] = [];
  for (const ext of ['tsx', 'jsx', 'ts', 'js']) {
    possiblePaths.push(join(ctx.installDir, 'app', 'routes', `${flat}.${ext}`));
    possiblePaths.push(join(ctx.installDir, 'app', 'routes', nested + `.${ext}`));
  }

  const callbackFile = findFile(possiblePaths);
  if (!callbackFile) return []; // No callback route to check

  // authkitLoader is for regular routes; authLoader is for the callback
  if (fileContains(callbackFile, /authkitLoader/) && !fileContains(callbackFile, /authLoader/)) {
    return [
      {
        code: 'WRONG_CALLBACK_LOADER',
        severity: 'warning',
        message: 'Callback route uses authkitLoader instead of authLoader',
        filePath: relative(ctx.installDir, callbackFile),
        remediation:
          'Use authLoader (not authkitLoader) for the callback route. authkitLoader is for regular routes that need auth context.',
      },
    ];
  }
  return [];
}

function checkMissingRootAuthLoader(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'React Router') return [];

  const rootPaths = ['app/root.tsx', 'app/root.jsx', 'app/routes/_index.tsx', 'app/routes/_index.jsx'].map((p) =>
    join(ctx.installDir, p),
  );

  const rootFile = findFile(rootPaths);
  if (!rootFile) return [];

  if (fileContains(rootFile, /authkitLoader/)) return [];

  return [
    {
      code: 'MISSING_ROOT_AUTH_LOADER',
      severity: 'warning',
      message: 'Root route does not use authkitLoader — child routes will not have auth context',
      filePath: relative(ctx.installDir, rootFile),
      remediation: 'Add authkitLoader to your root route so child routes can access auth state.',
    },
  ];
}

function checkMissingAuthkitMiddleware(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'TanStack Start') return [];

  const startPaths = ['src/start.ts', 'src/start.tsx', 'app/start.ts', 'app/start.tsx'].map((p) =>
    join(ctx.installDir, p),
  );

  const startFile = findFile(startPaths);
  if (!startFile) return []; // Can't check if start file doesn't exist

  if (fileContains(startFile, /authkitMiddleware/)) return [];

  return [
    {
      code: 'MISSING_AUTHKIT_MIDDLEWARE',
      severity: 'warning',
      message: 'start.ts does not reference authkitMiddleware — AuthKit session handling requires it',
      filePath: relative(ctx.installDir, startFile),
      remediation:
        'Add authkitMiddleware to requestMiddleware in src/start.ts:\n' +
        '  import { authkitMiddleware } from "@workos/authkit-tanstack-react-start";\n' +
        '  export default createStart({ requestMiddleware: [authkitMiddleware()] });',
    },
  ];
}

function checkCookiePasswordTooShort(ctx: CheckContext): AuthPatternFinding[] {
  if (ctx.framework.name !== 'React Router' && ctx.framework.name !== 'TanStack Start') return [];

  const projectEnv = loadProjectEnvRaw(ctx.installDir);
  const password = projectEnv.WORKOS_COOKIE_PASSWORD;

  // Only warn if password is set but too short; missing password is a separate concern
  if (!password || password.length >= 32) return [];

  return [
    {
      code: 'COOKIE_PASSWORD_TOO_SHORT',
      severity: 'warning',
      message: `WORKOS_COOKIE_PASSWORD is ${password.length} characters — minimum 32 required for secure encryption`,
      remediation: 'Set WORKOS_COOKIE_PASSWORD to a random string of at least 32 characters.',
    },
  ];
}

const REACT_SPA_SDKS = new Set(['@workos-inc/authkit-react']);

function checkMissingApiHostname(ctx: CheckContext): AuthPatternFinding[] {
  if (!ctx.sdk.name || !REACT_SPA_SDKS.has(ctx.sdk.name)) return [];

  const sourceFiles = findFilesShallow(ctx.installDir, /\.(tsx|jsx|ts|js)$/, 4);
  const providerFiles = sourceFiles.filter((f) => fileContains(f, /AuthKitProvider/));
  if (providerFiles.length === 0) return [];

  const hasApiHostname = providerFiles.some((f) => fileContains(f, /apiHostname/));
  if (hasApiHostname) return [];

  return [
    {
      code: 'MISSING_API_HOSTNAME',
      severity: 'warning',
      message: 'AuthKitProvider does not specify apiHostname — authorize requests will route through api.workos.com',
      filePath: relative(ctx.installDir, providerFiles[0]),
      remediation:
        'Set the apiHostname prop on AuthKitProvider to your custom Authentication API domain (e.g. auth.example.com) to avoid routing through api.workos.com.',
      docsUrl: 'https://workos.com/docs/custom-domains',
    },
  ];
}

// --- Cross-language checks (run for ALL projects, not just JS/AuthKit) ---

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|py|rb|go|java|kt|php|cs|swift|dart)$/;
const SECRET_SOURCE_IGNORED_SEGMENTS = new Set(['__fixtures__', '__tests__', 'evals', 'fixtures', 'test', 'tests']);

function isIgnoredSecretSourcePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((part) => SECRET_SOURCE_IGNORED_SEGMENTS.has(part))) return true;
  return /\.(spec|test)\.[^.]+$/.test(normalized);
}

function checkApiKeyInSource(ctx: CheckContext): AuthPatternFinding[] {
  const API_KEY_PATTERN = /sk_(test|live)_[A-Za-z0-9]{10,}/;
  const sourceFiles = findFilesShallow(ctx.installDir, SOURCE_EXTENSIONS, 4);
  const findings: AuthPatternFinding[] = [];

  for (const file of sourceFiles) {
    const relativePath = relative(ctx.installDir, file);
    if (isIgnoredSecretSourcePath(relativePath)) continue;
    const content = readFileSafe(file);
    if (!content) continue;
    if (API_KEY_PATTERN.test(content)) {
      findings.push({
        code: 'API_KEY_IN_SOURCE',
        severity: 'error',
        message: `WorkOS API key hardcoded in source file`,
        filePath: relativePath,
        remediation:
          'Move the API key to an environment variable (WORKOS_API_KEY) and load it from .env or your secret manager.',
      });
    }
  }
  return findings;
}

function checkEnvFileNotGitignored(ctx: CheckContext): AuthPatternFinding[] {
  const envFiles = ['.env', '.env.local'].filter((f) => existsSync(join(ctx.installDir, f)));
  if (envFiles.length === 0) return [];

  const gitignorePath = join(ctx.installDir, '.gitignore');
  const gitignore = readFileSafe(gitignorePath);

  const findings: AuthPatternFinding[] = [];
  for (const envFile of envFiles) {
    const isIgnored =
      gitignore !== null &&
      gitignore.split(/\r?\n/).some((line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('#') || trimmed === '') return false;
        return trimmed === envFile || trimmed === '.env*' || trimmed === '.env.*' || trimmed === '.env';
      });

    if (!isIgnored) {
      findings.push({
        code: 'ENV_FILE_NOT_GITIGNORED',
        severity: 'warning',
        message: `${envFile} is not in .gitignore — secrets may be committed to version control`,
        filePath: envFile,
        remediation: `Add ${envFile} to your .gitignore file.`,
      });
    }
  }
  return findings;
}

function checkMixedEnvironmentCredentials(ctx: CheckContext): AuthPatternFinding[] {
  const projectEnv = loadProjectEnvRaw(ctx.installDir);
  const apiKey = projectEnv.WORKOS_API_KEY;
  const redirectUri = projectEnv.WORKOS_REDIRECT_URI ?? projectEnv.NEXT_PUBLIC_WORKOS_REDIRECT_URI;

  if (!apiKey || !redirectUri) return [];

  const isTestKey = apiKey.startsWith('sk_test_');
  const isLiveKey = apiKey.startsWith('sk_live_');

  let isProductionUri = false;
  try {
    const url = new URL(redirectUri);
    isProductionUri = url.hostname !== 'localhost' && !url.hostname.startsWith('127.0.0.');
  } catch {
    return [];
  }

  if (isTestKey && isProductionUri) {
    return [
      {
        code: 'MIXED_ENVIRONMENT',
        severity: 'warning',
        message: 'Staging API key (sk_test_) used with a production redirect URI',
        remediation:
          'Use sk_live_ API key for production redirect URIs, or change the redirect URI to localhost for staging.',
      },
    ];
  }

  if (isLiveKey && !isProductionUri) {
    return [
      {
        code: 'MIXED_ENVIRONMENT',
        severity: 'warning',
        message: 'Production API key (sk_live_) used with a localhost redirect URI',
        remediation:
          'Use sk_test_ API key for localhost development, or update the redirect URI to your production domain.',
      },
    ];
  }

  return [];
}

// --- Main Entry Point ---

type CheckFn = (ctx: CheckContext) => AuthPatternFinding[];

const CROSS_FRAMEWORK_CHECKS: CheckFn[] = [
  checkApiKeyLeakedToClient,
  checkApiKeyInSource,
  checkEnvFileNotGitignored,
  checkMixedEnvironmentCredentials,
  checkMissingApiHostname,
];

const NEXTJS_CHECKS: CheckFn[] = [
  checkSignoutGetHandler,
  checkSignoutLinkPrefetch,
  checkMissingMiddleware,
  checkMiddlewareWrongLocation,
  checkMissingAuthKitProvider,
  checkCallbackRouteMissing,
];

// authkit-react signs in on the page at the redirect URI, so the middleware,
// callback route and server-side sign-out checks don't apply.
const NEXTJS_PAGES_AUTHKIT_REACT_CHECKS: CheckFn[] = [checkMissingAuthKitProvider];

const REACT_ROUTER_CHECKS: CheckFn[] = [
  checkWrongCallbackLoader,
  checkMissingRootAuthLoader,
  checkMissingAuthKitProvider,
  checkCallbackRouteMissing,
  checkCookiePasswordTooShort,
];

const TANSTACK_CHECKS: CheckFn[] = [
  checkMissingAuthkitMiddleware,
  checkCallbackRouteMissing,
  checkCookiePasswordTooShort,
];

export async function checkAuthPatterns(
  options: DoctorOptions,
  framework: FrameworkInfo,
  environment: EnvironmentInfo,
  sdk: SdkInfo,
): Promise<AuthPatternInfo> {
  const ctx: CheckContext = {
    framework,
    environment,
    sdk,
    installDir: options.installDir,
  };

  const checks: CheckFn[] = [...CROSS_FRAMEWORK_CHECKS];

  switch (framework.name) {
    case 'Next.js':
      checks.push(...(isNextjsPagesAuthKitReact(framework) ? NEXTJS_PAGES_AUTHKIT_REACT_CHECKS : NEXTJS_CHECKS));
      break;
    case 'React Router':
      checks.push(...REACT_ROUTER_CHECKS);
      break;
    case 'TanStack Start':
      checks.push(...TANSTACK_CHECKS);
      break;
  }

  const findings: AuthPatternFinding[] = [];
  for (const check of checks) {
    findings.push(...check(ctx));
  }

  return {
    checksRun: checks.length,
    findings,
  };
}
