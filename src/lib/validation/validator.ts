import { open, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join, posix } from 'path';
import fg from 'fast-glob';
import type { ValidationResult, ValidationRules, ValidationIssue } from './types.js';
import { runBuildValidation } from './build-validator.js';
import { detectPort, getClientEnvPrefix, getSignInPath } from '../port-detection.js';
import { nextjsRoutePath, findNextjsSignInPage } from '../../integrations/nextjs/utils.js';
import nextjsRules from './rules/nextjs.json' with { type: 'json' };
import nextjsPagesRules from './rules/nextjs-pages.json' with { type: 'json' };
import reactRouterRules from './rules/react-router.json' with { type: 'json' };
import reactRules from './rules/react.json' with { type: 'json' };
import tanstackStartRules from './rules/tanstack-start.json' with { type: 'json' };
import vanillaJsRules from './rules/vanilla-js.json' with { type: 'json' };

const RULES_BY_FRAMEWORK: Readonly<Record<string, ValidationRules>> = {
  nextjs: nextjsRules as ValidationRules,
  'nextjs-pages': nextjsPagesRules as ValidationRules,
  'react-router': reactRouterRules as ValidationRules,
  react: reactRules as ValidationRules,
  'tanstack-start': tanstackStartRules as ValidationRules,
  'vanilla-js': vanillaJsRules as ValidationRules,
};

export interface ValidateOptions {
  variant?: string;
  runBuild?: boolean;
}

export async function validateInstallation(
  framework: string,
  projectDir: string,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const startTime = Date.now();
  const issues: ValidationIssue[] = [];

  // Load rules for framework (with optional variant)
  const rules = await loadRules(framework, options.variant);
  if (!rules) {
    return {
      passed: true,
      framework,
      issues: [],
      durationMs: Date.now() - startTime,
    };
  }

  // Run validations
  issues.push(...(await validatePackages(rules, projectDir)));
  issues.push(...(await validateEnvVars(rules, projectDir)));
  issues.push(...(await validateFiles(rules, projectDir)));

  // Run framework-specific cross-validations
  issues.push(...(await validateFrameworkSpecific(framework, projectDir)));

  // Run build validation if enabled
  if (options.runBuild !== false) {
    const buildResult = await runBuildValidation(projectDir);
    issues.push(...buildResult.issues);
  }

  return {
    passed: issues.filter((i) => i.severity === 'error').length === 0,
    framework,
    issues,
    durationMs: Date.now() - startTime,
  };
}

async function loadRules(framework: string, variant?: string): Promise<ValidationRules | null> {
  const rules = RULES_BY_FRAMEWORK[framework];
  if (!rules) return null;

  // Merge variant rules if specified
  if (variant && rules.variants?.[variant]) {
    const variantRules = rules.variants[variant];
    return {
      ...rules,
      files: [...rules.files, ...(variantRules.files || [])],
      packages: [...rules.packages, ...(variantRules.packages || [])],
      envVars: [...rules.envVars, ...(variantRules.envVars || [])],
    };
  }

  return rules;
}

export async function validatePackages(rules: ValidationRules, projectDir: string): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const pkgPath = join(projectDir, 'package.json');
  if (!existsSync(pkgPath)) return issues;

  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
  } catch {
    // Malformed package.json - skip package validation
    return issues;
  }

  const deps = (pkg.dependencies || {}) as Record<string, string>;
  const devDeps = (pkg.devDependencies || {}) as Record<string, string>;
  const allDeps = { ...devDeps, ...deps };

  for (const rule of rules.packages) {
    const location = rule.location || 'any';
    const searchIn = location === 'any' ? allDeps : location === 'dependencies' ? deps : devDeps;

    if (![rule.name, ...(rule.alternates || [])].some((name) => searchIn[name])) {
      issues.push({
        type: 'package',
        severity: 'error',
        message: `Missing package: ${rule.name}`,
        hint: `Run: npm install ${location === 'devDependencies' ? '--save-dev ' : ''}${rule.name}${
          rule.alternates?.length ? ` (or one of: ${rule.alternates.join(', ')})` : ''
        }`,
      });
    }
  }

  return issues;
}

export async function validateEnvVars(rules: ValidationRules, projectDir: string): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const envPath = join(projectDir, '.env.local');
  let envContent = '';

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    if (rules.envVars.length > 0) {
      issues.push({
        type: 'env',
        severity: 'error',
        message: 'Missing .env.local file',
        hint: 'Create .env.local with required environment variables',
      });
    }
    return issues;
  }

  for (const rule of rules.envVars) {
    // Check primary name and any alternates
    const varsToCheck = [rule.name, ...(rule.alternates || [])];
    const found = varsToCheck.some((varName) => {
      const pattern = new RegExp(`^${varName}=.+`, 'm');
      return pattern.test(envContent);
    });

    if (!found) {
      const hint = rule.alternates
        ? `Add ${rule.name} (or one of: ${rule.alternates.join(', ')}) to .env.local`
        : `Add ${rule.name}=your_value to .env.local`;

      issues.push({
        type: 'env',
        severity: rule.required === false ? 'warning' : 'error',
        message: `Missing environment variable: ${rule.name}`,
        hint,
      });
    }
  }

  return issues;
}

export async function validateFiles(rules: ValidationRules, projectDir: string): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  for (const rule of rules.files) {
    let matches: string[];
    try {
      matches = await fg(rule.path, { cwd: projectDir });
      if (rules.framework === 'nextjs' && rule.urlPath) {
        matches = matches.filter((file) => nextjsRoutePath(file) === rule.urlPath);
      }
    } catch {
      // Invalid glob pattern - skip
      continue;
    }

    if (matches.length === 0) {
      issues.push({
        type: 'file',
        severity: 'error',
        message: `Missing file: ${rule.path}`,
        hint: `Create ${rule.path}`,
      });
      continue;
    }

    // Any matching file may satisfy the rule, but its patterns must occur together.
    if (rule.mustContain || rule.mustContainAny) {
      let patternIssues: ValidationIssue[] | undefined;
      for (const file of matches) {
        let content: string;
        try {
          content = await readFile(join(projectDir, file), 'utf-8');
        } catch {
          // A failed read must not hide another matching file.
          continue;
        }

        const fileIssues: ValidationIssue[] = [];
        for (const pattern of rule.mustContain ?? []) {
          if (!content.includes(pattern)) {
            fileIssues.push({
              type: 'pattern',
              severity: rule.severity ?? 'warning',
              message: `File ${file} missing expected pattern: "${pattern}"`,
              hint: `Ensure ${file} contains: ${pattern}`,
            });
          }
        }
        if (rule.mustContainAny && !rule.mustContainAny.some((pattern) => content.includes(pattern))) {
          fileIssues.push({
            type: 'pattern',
            severity: rule.severity ?? 'warning',
            message: `File ${file} missing one of: ${rule.mustContainAny.join(', ')}`,
            hint: `Ensure ${file} contains one of these patterns`,
          });
        }

        if (fileIssues.length === 0) {
          patternIssues = [];
          break;
        }
        // Retain one file's actionable diagnostics only if no match satisfies the rule.
        patternIssues ??= fileIssues;
      }
      issues.push(...(patternIssues ?? []));
    }
  }

  return issues;
}

/**
 * Framework-specific cross-validations that require reading multiple sources.
 */
export async function validateFrameworkSpecific(framework: string, projectDir: string): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  // Universal cross-validations
  await validateCredentialFormats(projectDir, issues);
  await validateDuplicateEnvVars(projectDir, issues);

  // Framework-specific validations
  switch (framework) {
    case 'nextjs': {
      const signInPage = await findNextjsSignInPage(projectDir);
      if (signInPage)
        issues.push({
          type: 'file',
          severity: 'error',
          message: `Page ${signInPage} conflicts with the required /sign-in route handler`,
          hint: 'Keep the existing page unchanged and configure AuthKit manually, or move it before running the installer.',
        });
      await validateNextjsRedirectUri(projectDir, issues);
      await validateNextjsMiddlewarePlacement(projectDir, issues);
      await validateCookiePasswordLength(projectDir, issues, 'WORKOS_COOKIE_PASSWORD');
      break;
    }
    case 'react':
      await validateReactProviderWrapping(projectDir, issues);
      await validateClientOnlyApp(framework, projectDir, issues);
      break;
    case 'vanilla-js':
      await validateClientOnlyApp(framework, projectDir, issues);
      break;
    case 'nextjs-pages':
      await validateNextjsPagesRedirectPage(projectDir, issues);
      await validateClientOnlyApp(framework, projectDir, issues);
      break;
    case 'react-router':
      await validateReactRouterRedirectUri(projectDir, issues);
      await validateCookiePasswordLength(projectDir, issues, 'WORKOS_COOKIE_PASSWORD');
      break;
    case 'tanstack-start':
      await validateTanstackStartRedirectUri(projectDir, issues);
      await validateCookiePasswordLength(projectDir, issues, 'WORKOS_COOKIE_PASSWORD');
      break;
  }

  return issues;
}

/**
 * authkit-react finishes sign-in on the page at the registered redirect URI
 * (the app root unless --redirect-uri chose another path), so that page must exist.
 */
async function validateNextjsPagesRedirectPage(projectDir: string, issues: ValidationIssue[]) {
  let path = '/';
  try {
    const env = await readFile(join(projectDir, '.env.local'), 'utf-8');
    const value = env.match(/^NEXT_PUBLIC_WORKOS_REDIRECT_URI=(.+)$/m)?.[1].trim();
    // dotenv strips one pair of matching quotes.
    const uri = value?.replace(/^(['"])(.*)\1$/, '$2');
    if (uri) path = new URL(uri).pathname;
  } catch {
    // A missing file or an invalid URL is reported by the env checks.
  }
  const route = path.replace(/^\/+|\/+$/g, '');
  // pages/api holds server endpoints: the browser never renders AuthKitProvider there.
  if (route === 'api' || route.startsWith('api/')) {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `The redirect URI path ${path} is an API route, which never renders AuthKitProvider`,
      hint: 'Register a browser page instead: re-run the installer with --redirect-uri pointing at a page (the default / uses pages/index.tsx), or create that page under pages/ outside pages/api.',
    });
    return;
  }
  const candidates = route ? [route, `${route}/index`] : ['index'];
  const patterns = candidates.map((c) => `{pages,src/pages}/${fg.escapePath(c)}.{ts,tsx,js,jsx,mdx}`);
  const pages = await fg(patterns, { cwd: projectDir });
  if (pages.length === 0) {
    const file = route ? `pages/${route}.tsx` : 'pages/index.tsx';
    issues.push({
      type: 'file',
      severity: 'error',
      message: `Missing page for the redirect URI path ${path}`,
      hint: `Create ${file} (under src/pages when the app uses src/pages). AuthKit returns there after sign-in, so without it sign-in ends on a 404.`,
    });
  }
}

/** Check callback configuration, not whether arbitrary client routes execute. */
async function validateClientOnlyApp(framework: string, projectDir: string, issues: ValidationIssue[]) {
  const signInPath = getSignInPath(framework);
  const prefix = getClientEnvPrefix(projectDir);
  if (signInPath)
    issues.push({
      type: 'file',
      severity: 'warning',
      message: `Client-side ${signInPath} route requires browser verification`,
      hint: `Open ${signInPath} while signed out and confirm it starts AuthKit sign-in without a click. Then set the app origin plus ${signInPath} as the Initiate login URI in the WorkOS dashboard; the installer leaves that setting unchanged.`,
    });
  const { sources, files, complete } = await readClientSource(projectDir, prefix);
  if (!complete)
    issues.push({
      type: 'file',
      severity: 'warning',
      message: 'Client source checks were incomplete; callback configuration could not be fully checked',
      hint: 'The check is limited to 256 source files, 256 KiB per file, and 4 MiB total. Check that the SDK uses the installed redirect URI in the browser.',
    });
  if (complete && !sources.some((content) => content.includes('redirectUri')))
    issues.push({
      type: 'pattern',
      severity: 'error',
      message: 'The AuthKit client does not set redirectUri',
      hint: 'Pass the installed WORKOS_REDIRECT_URI env var as redirectUri to AuthKitProvider or createClient(). The SDK default, the page origin, is not registered.',
    });
  if (!prefix) return;
  const expected = BROWSER_REDIRECT_ENV[prefix];
  // The Pages Router setup has only the prefixed var, so a literal URI would drift from the registered one.
  if (framework === 'nextjs-pages' && complete && !files.some((file) => providerReadsEnv(file, expected, files)))
    issues.push({
      type: 'pattern',
      severity: 'error',
      message: `The AuthKitProvider redirectUri prop does not read ${expected}`,
      hint: `Pass redirectUri={${expected}} to AuthKitProvider, directly or through a const bound to it. It holds the redirect URI the installer registered.`,
    });
  const reads = new Set(
    sources.flatMap((content) => [...content.matchAll(REDIRECT_ENV_REFERENCE)].map(([read]) => read)),
  );
  reads.delete(expected);
  for (const read of reads)
    issues.push({
      type: 'env',
      severity: 'error',
      message: `The client reads ${read}, but the installer exposes ${expected}`,
      hint: `Read ${expected} as the redirect URI.`,
    });
}

/** The one expression each bundler's browser code must use to read the installed redirect URI. */
const BROWSER_REDIRECT_ENV = {
  NEXT_PUBLIC_: 'process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI',
  VITE_: 'import.meta.env.VITE_WORKOS_REDIRECT_URI',
  REACT_APP_: 'process.env.REACT_APP_WORKOS_REDIRECT_URI',
} satisfies Record<NonNullable<ReturnType<typeof getClientEnvPrefix>>, string>;

interface SourceFile {
  /** Project-relative POSIX path, as fast-glob returns it. */
  path: string;
  content: string;
}

/**
 * Whether the AuthKitProvider rendered in this file gets its redirectUri prop
 * from exactly envRead: `redirectUri={envRead}`, or `redirectUri={name}` /
 * `{name.key}` where name is declared in this file, or else imported from a
 * client module that exports it, with envRead as its whole initializer.
 */
function providerReadsEnv(file: SourceFile, envRead: string, files: SourceFile[]): boolean {
  const start = file.content.indexOf('<AuthKitProvider');
  if (start === -1) return false;
  // The provider's props end where its first child or closing tag begins.
  const end = file.content.indexOf('<', start + 1);
  const tag = file.content.slice(start, end === -1 ? undefined : end);
  const value = tag.match(/\bredirectUri\s*=\s*\{\s*([\w$.]+)\s*\}/)?.[1];
  if (!value) return false;
  if (value === envRead) return true;

  const [name, key, ...rest] = value.split('.');
  if (rest.length > 0 || !IDENTIFIER.test(name)) return false;
  const readsEnv = (initializer: string | undefined) =>
    initializer !== undefined && (key === undefined ? initializer === envRead : objectKeyIs(initializer, key, envRead));

  // A declaration in the provider's own file wins over any other source.
  const local = declarationInitializer(file.content, name);
  if (local !== undefined) return readsEnv(local);

  const imported = importedBinding(file.content, name);
  if (!imported) return false;
  const module = resolveModule(file.path, imported.specifier, files);
  return module !== undefined && readsEnv(declarationInitializer(module.content, imported.exported, true));
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The complete initializer of `const|let|var name = …`, comments dropped, if declared. */
function declarationInitializer(source: string, name: string, exported = false): string | undefined {
  const declaration = new RegExp(
    `${exported ? '\\bexport\\s+' : '\\b'}(?:const|let|var)\\s+${escapeRegExp(name)}\\s*(?::[^=]+)?=\\s*`,
  ).exec(source);
  if (!declaration) return undefined;
  return initializerAt(source, declaration.index + declaration[0].length);
}

// A line that starts with one of these continues the expression on the line before it.
const CONTINUATION_START = /^(?:[+\-*/%?:.[(`]|\|\||&&)/;
// So does a line that ends with one of these.
const CONTINUATION_END = /[+\-*/%?:.=<>&|^]$/;

/**
 * The expression starting at from, read to the end of its statement as JavaScript
 * reads it: up to a `;` or `,` outside brackets, or a line break that no operator
 * on either side carries across.
 */
function initializerAt(source: string, from: number): string {
  let text = '';
  let depth = 0;
  let i = from;
  while (i < source.length) {
    const char = source[i];
    if (source.startsWith('//', i) || source.startsWith('/*', i)) {
      i = afterComment(source, i);
      text += ' ';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      let close = i + 1;
      while (close < source.length && source[close] !== char) close += source[close] === '\\' ? 2 : 1;
      text += source.slice(i, close + 1);
      i = close + 1;
      continue;
    }
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (char === ';' || char === ',')) break;
    else if (depth === 0 && char === '\n') {
      const before = text.trimEnd();
      if (before !== '' && !CONTINUATION_END.test(before) && !CONTINUATION_START.test(nextCode(source, i + 1))) break;
    }
    text += char;
    i++;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** The index just past the comment that starts at i. */
function afterComment(source: string, i: number): number {
  const end = source.startsWith('//', i) ? source.indexOf('\n', i) : source.indexOf('*/', i + 2);
  if (end === -1) return source.length;
  return source.startsWith('//', i) ? end : end + 2;
}

/** The first two characters of code at or after from, skipping blank space and comments. */
function nextCode(source: string, from: number): string {
  let i = from;
  for (;;) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (!source.startsWith('//', i) && !source.startsWith('/*', i)) return source.slice(i, i + 2);
    i = afterComment(source, i);
  }
}

/** Whether an initializer is one object literal whose key is exactly value, with nothing appended. */
function objectKeyIs(initializer: string, key: string, value: string): boolean {
  const literal = initializer.replace(/\s+(?:as\s+const|satisfies\s+[\w$.]+)$/, '');
  if (!literal.startsWith('{') || closingBrace(literal) !== literal.length - 1) return false;
  return new RegExp(`[{,]\\s*${escapeRegExp(key)}\\s*:\\s*${escapeRegExp(value)}\\s*[,}]`).test(literal);
}

/** The index of the brace that closes the one opening text. */
function closingBrace(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/** The module and exported name behind a named import of local, e.g. `import { a as local } from './m'`. */
function importedBinding(source: string, local: string): { specifier: string; exported: string } | undefined {
  for (const [, names, specifier] of source.matchAll(/\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const part of names.split(',')) {
      const [exported, alias] = part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/);
      if ((alias ?? exported) === local) return { specifier, exported };
    }
  }
  return undefined;
}

/** A relative or `@/` import resolved against the scanned client files. */
function resolveModule(fromPath: string, specifier: string, files: SourceFile[]): SourceFile | undefined {
  const bases = specifier.startsWith('.')
    ? [posix.join(posix.dirname(fromPath), specifier)]
    : specifier.startsWith('@/')
      ? [specifier.slice(2), posix.join('src', specifier.slice(2))]
      : [];
  const extensions = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'];
  const candidates = new Set(bases.flatMap((base) => extensions.map((ext) => posix.normalize(base + ext))));
  return files.find((file) => candidates.has(file.path));
}

/** A redirect URI env read, e.g. import.meta.env.VITE_WORKOS_REDIRECT_URI. */
const REDIRECT_ENV_REFERENCE = /(?:import\.meta\.env|process\.env)\.\w*WORKOS_REDIRECT_URI\b/g;

const MAX_SOURCE_FILES = 256;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;

/** Read at most limit + 1 bytes, rather than loading a huge file before checking. */
async function readBoundedSource(path: string, limit: number): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return length > limit ? undefined : bytes.subarray(0, length).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Bounded checks of conventional client source roots, not a module resolver.
 * Server-only paths and other workspace packages are deliberately excluded.
 * Keep src/auth.config.ts: unlike the root bundler config, it can be browser code.
 * Incomplete scans are inconclusive, not evidence of missing configuration.
 */
async function readClientSource(
  projectDir: string,
  prefix: ReturnType<typeof getClientEnvPrefix>,
): Promise<{ sources: string[]; files: SourceFile[]; complete: boolean }> {
  const extension = '*.{ts,tsx,js,jsx,mjs,html,htm}';
  const files = fg.stream(
    prefix === 'REACT_APP_'
      ? [`src/**/${extension}`]
      : prefix === 'NEXT_PUBLIC_'
        ? [`{pages,src,components,lib}/**/${extension}`]
        : [extension, `{src,app,client}/**/${extension}`],
    {
      cwd: projectDir,
      followSymbolicLinks: false,
      suppressErrors: false,
      ignore: [
        '**/{node_modules,dist,build,coverage,server,api,functions,scripts,packages,examples,fixtures,__tests__}/**',
        '**/.*/**',
        '**/*.{spec,test,server}.*',
        '**/server.*',
        '*.config.*',
      ],
    },
  );
  const read: SourceFile[] = [];
  const result = (complete: boolean) => ({ sources: read.map((file) => file.content), files: read, complete });
  let remaining = MAX_SCAN_BYTES;
  try {
    for await (const file of files) {
      if (read.length >= MAX_SOURCE_FILES) return result(false);
      const content = await readBoundedSource(join(projectDir, String(file)), Math.min(MAX_SOURCE_BYTES, remaining));
      if (content === undefined) return result(false);
      remaining -= Buffer.byteLength(content);
      read.push({ path: String(file), content });
    }
  } catch {
    return result(false);
  }
  return result(true);
}

/**
 * Compares the redirect URI's effective port to the detected dev server port,
 * for local dev hosts only, and records an error-severity issue on mismatch.
 * Skips production URIs and placeholder hosts like http://test.
 */
function validateRedirectUriPort(url: URL, framework: string, projectDir: string, issues: ValidationIssue[]): void {
  // Only enforce for local dev hosts; skip production URIs and placeholder
  // hosts like http://test. Node parses IPv6 hostnames with brackets: [::1].
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (!localHosts.has(url.hostname)) return;

  const effectivePort = url.port || (url.protocol === 'https:' ? '443' : '80');
  const detected = detectPort(framework, projectDir);

  if (Number(effectivePort) !== detected) {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `Redirect URI port :${effectivePort} does not match the detected dev server port :${detected}`,
      hint:
        `Update the redirect URI to use port :${detected} in .env.local and the WorkOS dashboard ` +
        `(redirect URI, CORS origin, homepage URL), or change your dev server to run on port ${effectivePort}.`,
    });
  }
}

/**
 * Validates that the Next.js redirect URI matches an existing callback route.
 *
 * Common failure: .env.local has /auth/callback but route is at /api/auth/callback
 */
async function validateNextjsRedirectUri(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  const envPath = join(projectDir, '.env.local');
  let envContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return; // No .env.local - other validators handle this
  }

  // Extract redirect URI value
  const match = envContent.match(/^NEXT_PUBLIC_WORKOS_REDIRECT_URI=(.+)$/m);
  if (!match) {
    return; // Missing env var - other validators handle this
  }

  const redirectUri = match[1].trim();
  let callbackPath: string;

  try {
    const url = new URL(redirectUri);
    callbackPath = url.pathname;
    validateRedirectUriPort(url, 'nextjs', projectDir, issues);
  } catch {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `Invalid redirect URI: ${redirectUri}`,
      hint: 'NEXT_PUBLIC_WORKOS_REDIRECT_URI must be a valid URL',
    });
    return;
  }

  // Remove leading slash for path matching
  const routePath = callbackPath.replace(/^\//, '');

  const routeFiles = await fg('{,src/}app/**/route.{ts,tsx,js,jsx}', { cwd: projectDir });
  const routeExists = routeFiles.some((file) => nextjsRoutePath(file) === callbackPath);

  if (!routeExists) {
    // Check what routes DO exist to give a better hint
    const existingRoutes = await fg(
      ['app/**/callback/**/route.{ts,tsx,js,jsx}', 'src/app/**/callback/**/route.{ts,tsx,js,jsx}'],
      {
        cwd: projectDir,
      },
    );

    let hint = `Create a route handler at app/${routePath}/route.ts`;
    if (existingRoutes.length > 0) {
      // Found a route at a different path - likely the mismatch
      const actualPath = nextjsRoutePath(existingRoutes[0]);
      hint =
        `Found callback route at ${existingRoutes[0]} but redirect URI points to ${callbackPath}. Either:\n` +
        `  1. Change NEXT_PUBLIC_WORKOS_REDIRECT_URI to ${new URL(redirectUri).origin}${actualPath}\n` +
        `  2. Move the route to app/${routePath}/route.ts`;
    }

    issues.push({
      type: 'file',
      severity: 'error',
      message: `Redirect URI path "${callbackPath}" has no matching route file`,
      hint,
    });
  }
}

/**
 * Validates that the React Router redirect URI matches an existing callback route.
 *
 * React Router v7 framework mode uses file-based routing:
 * - /auth/callback → app/routes/auth.callback.tsx (dot notation)
 * - /auth/callback → app/routes/auth/callback.tsx (nested folders)
 */
async function validateReactRouterRedirectUri(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  const envPath = join(projectDir, '.env.local');
  let envContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return;
  }

  const match = envContent.match(/^WORKOS_REDIRECT_URI=(.+)$/m);
  if (!match) {
    return;
  }

  const redirectUri = match[1].trim();
  let callbackPath: string;

  try {
    const url = new URL(redirectUri);
    callbackPath = url.pathname;
    validateRedirectUriPort(url, 'react-router', projectDir, issues);
  } catch {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `Invalid redirect URI: ${redirectUri}`,
      hint: 'WORKOS_REDIRECT_URI must be a valid URL',
    });
    return;
  }

  const routePath = callbackPath.replace(/^\//, '');
  // React Router uses dot notation: /auth/callback → auth.callback
  const dotPath = routePath.replace(/\//g, '.');

  // Check possible route file locations
  const routePatterns = [
    // Dot notation (e.g., app/routes/auth.callback.tsx)
    `app/routes/${dotPath}.tsx`,
    `app/routes/${dotPath}.ts`,
    `app/routes/${dotPath}.jsx`,
    `app/routes/${dotPath}.js`,
    // Nested folders (e.g., app/routes/auth/callback.tsx)
    `app/routes/${routePath}.tsx`,
    `app/routes/${routePath}.ts`,
    `app/routes/${routePath}.jsx`,
    `app/routes/${routePath}.js`,
    // Index file in folder (e.g., app/routes/auth/callback/index.tsx)
    `app/routes/${routePath}/index.tsx`,
    `app/routes/${routePath}/index.ts`,
    `app/routes/${routePath}/index.jsx`,
    `app/routes/${routePath}/index.js`,
    // Route file in folder (e.g., app/routes/auth/callback/route.tsx)
    `app/routes/${routePath}/route.tsx`,
    `app/routes/${routePath}/route.ts`,
    `app/routes/${routePath}/route.jsx`,
    `app/routes/${routePath}/route.js`,
  ];

  const routeExists = routePatterns.some((pattern) => existsSync(join(projectDir, pattern)));

  if (!routeExists) {
    const existingRoutes = await fg(['app/routes/**/*callback*.{ts,tsx,js,jsx}'], {
      cwd: projectDir,
    });

    let hint = `Create a route at app/routes/${dotPath}.tsx`;
    if (existingRoutes.length > 0) {
      const actualFile = existingRoutes[0];
      // Convert file path back to URL path
      const actualPath =
        '/' +
        actualFile
          .replace(/^app\/routes\//, '')
          .replace(/\.(tsx?|jsx?)$/, '')
          .replace(/\/(index|route)$/, '')
          .replace(/\./g, '/');
      hint =
        `Found callback route at ${actualFile} but redirect URI points to ${callbackPath}. Either:\n` +
        `  1. Change WORKOS_REDIRECT_URI to ${new URL(redirectUri).origin}${actualPath}\n` +
        `  2. Move the route to app/routes/${dotPath}.tsx`;
    }

    issues.push({
      type: 'file',
      severity: 'error',
      message: `Redirect URI path "${callbackPath}" has no matching route file`,
      hint,
    });
  }
}

/**
 * Validates that the TanStack Start redirect URI matches an existing callback route.
 *
 * TanStack Start uses file-based routing:
 * Checks conventional nested, flat, index, and route files under app/routes or src/routes.
 * Custom router configuration and runtime handler behavior are not inferred from source.
 */
async function validateTanstackStartRedirectUri(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  const envPath = join(projectDir, '.env.local');
  let envContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return;
  }

  const match = envContent.match(/^WORKOS_REDIRECT_URI=(.+)$/m);
  if (!match) {
    return;
  }

  const redirectUri = match[1].trim();
  let callbackPath: string;

  try {
    const url = new URL(redirectUri);
    callbackPath = url.pathname;
    validateRedirectUriPort(url, 'tanstack-start', projectDir, issues);
  } catch {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `Invalid redirect URI: ${redirectUri}`,
      hint: 'WORKOS_REDIRECT_URI must be a valid URL',
    });
    return;
  }

  const routePath = callbackPath.replace(/^\//, '');

  const dotPath = routePath.replace(/\//g, '.');
  const routePatterns = ['app', 'src'].flatMap((root) =>
    [routePath, dotPath].flatMap((path) =>
      ['', '/index', '/route', '.index', '.route'].flatMap((suffix) =>
        ['ts', 'tsx', 'js', 'jsx'].map((ext) => `${root}/routes/${path}${suffix}.${ext}`),
      ),
    ),
  );

  const routeExists = routePatterns.some((pattern) => existsSync(join(projectDir, pattern)));

  if (!routeExists) {
    const existingRoutes = await fg(
      [
        '{app,src}/routes/**/*callback*.{ts,tsx,js,jsx}',
        '{app,src}/routes/**/*callback*/{index,route}.{ts,tsx,js,jsx}',
      ],
      { cwd: projectDir },
    );

    let hint = `Create a route at app/routes/${routePath}.tsx or src/routes/${routePath}.tsx`;
    if (existingRoutes.length > 0) {
      const actualFile = existingRoutes[0];
      const actualPath =
        '/' +
        actualFile
          .replace(/^(app|src)\/routes\//, '')
          .replace(/\.(tsx?|jsx?)$/, '')
          .replace(/\./g, '/')
          .replace(/\/(index|route)$/, '');
      hint =
        `Found callback route at ${actualFile} but redirect URI points to ${callbackPath}. Either:\n` +
        `  1. Change WORKOS_REDIRECT_URI to ${new URL(redirectUri).origin}${actualPath}\n` +
        `  2. Move the route to app/routes/${routePath}.tsx or src/routes/${routePath}.tsx`;
    }

    issues.push({
      type: 'file',
      severity: 'error',
      message: `Redirect URI path "${callbackPath}" has no matching route file`,
      hint,
    });
  }
}

/**
 * Validates cookie password is at least 32 characters.
 * WorkOS requires this for secure session encryption.
 */
async function validateCookiePasswordLength(
  projectDir: string,
  issues: ValidationIssue[],
  envVarName: string,
): Promise<void> {
  const envPath = join(projectDir, '.env.local');
  let envContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return; // No .env.local - other validators handle this
  }

  const match = envContent.match(new RegExp(`^${envVarName}=(.*)$`, 'm'));
  if (!match) {
    return; // Missing env var - other validators handle this
  }

  const password = match[1].trim();
  if (password.length < 32) {
    issues.push({
      type: 'env',
      severity: 'error',
      message: `${envVarName} must be at least 32 characters (currently ${password.length})`,
      hint: `Generate a secure password: openssl rand -base64 32`,
    });
  }
}

/**
 * Validates credential formats:
 * - API key should start with sk_
 * - Client ID should start with client_
 */
async function validateCredentialFormats(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  const envPath = join(projectDir, '.env.local');
  let envContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return;
  }

  // Check API key format (any common variation)
  const apiKeyPatterns = [/^WORKOS_API_KEY=(.*)$/m, /^NEXT_PUBLIC_WORKOS_API_KEY=(.*)$/m];

  for (const pattern of apiKeyPatterns) {
    const match = envContent.match(pattern);
    if (match) {
      const value = match[1].trim();
      if (value && !value.startsWith('sk_')) {
        issues.push({
          type: 'env',
          severity: 'error',
          message: `Invalid API key format: "${value.substring(0, 10)}..."`,
          hint: 'WorkOS API keys start with "sk_". Check your WorkOS Dashboard for the correct key.',
        });
      }
    }
  }

  // Check Client ID format
  const clientIdPatterns = [/^WORKOS_CLIENT_ID=(.*)$/m, /^NEXT_PUBLIC_WORKOS_CLIENT_ID=(.*)$/m];

  for (const pattern of clientIdPatterns) {
    const match = envContent.match(pattern);
    if (match) {
      const value = match[1].trim();
      if (value && !value.startsWith('client_')) {
        issues.push({
          type: 'env',
          severity: 'error',
          message: `Invalid Client ID format: "${value.substring(0, 15)}..."`,
          hint: 'WorkOS Client IDs start with "client_". Check your WorkOS Dashboard for the correct ID.',
        });
      }
    }
  }
}

/**
 * Validates Next.js middleware/proxy is at the correct location.
 * Must be alongside the app/ directory — Next.js only watches for these files
 * in the parent directory of app/.
 */
async function validateNextjsMiddlewarePlacement(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  // Determine where app/ lives to know where middleware/proxy should be
  const appInSrc = existsSync(join(projectDir, 'src', 'app'));
  const expectedDir = appInSrc ? 'src/' : '';

  const correctPaths = [
    `${expectedDir}middleware.ts`,
    `${expectedDir}middleware.js`,
    `${expectedDir}proxy.ts`,
    `${expectedDir}proxy.js`,
  ];

  const hasCorrectPlacement = correctPaths.some((p) => existsSync(join(projectDir, p)));
  if (hasCorrectPlacement) {
    return;
  }

  // Check for middleware/proxy at the wrong level
  const allPossible = [
    'middleware.ts',
    'middleware.js',
    'src/middleware.ts',
    'src/middleware.js',
    'proxy.ts',
    'proxy.js',
    'src/proxy.ts',
    'src/proxy.js',
  ];
  const wrongLevel = allPossible.find((p) => existsSync(join(projectDir, p)) && !correctPaths.includes(p));

  if (wrongLevel) {
    issues.push({
      type: 'file',
      severity: 'error',
      message: `${wrongLevel} is at the wrong level — app/ is in ${appInSrc ? 'src/' : 'root'}`,
      hint: `Move it to ${expectedDir}${wrongLevel.replace(/^src\//, '')} (must be alongside app/ directory). Next.js silently ignores middleware/proxy files at the wrong level.`,
    });
    return;
  }

  // Check for deeply misplaced middleware
  const misplaced = await fg(['**/{middleware,proxy}.{ts,js}'], {
    cwd: projectDir,
    ignore: ['node_modules/**'],
  });

  if (misplaced.length > 0) {
    issues.push({
      type: 'file',
      severity: 'error',
      message: `middleware/proxy found at wrong location: ${misplaced[0]}`,
      hint: `Must be at ${expectedDir}middleware.ts or ${expectedDir}proxy.ts (alongside app/ directory).`,
    });
  }
}

/**
 * Validates React SPA has AuthKitProvider wrapping the app.
 */
async function validateReactProviderWrapping(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  // Common entry points for React apps
  const entryPatterns = [
    'src/main.tsx',
    'src/main.jsx',
    'src/index.tsx',
    'src/index.jsx',
    'src/App.tsx',
    'src/App.jsx',
    'app/layout.tsx',
    'app/layout.jsx',
  ];

  let foundProvider = false;

  for (const pattern of entryPatterns) {
    const filePath = join(projectDir, pattern);
    if (!existsSync(filePath)) continue;

    try {
      const content = await readFile(filePath, 'utf-8');
      if (content.includes('AuthKitProvider')) {
        foundProvider = true;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!foundProvider) {
    // Check if package is installed (if not, other validators handle it)
    const pkgPath = join(projectDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (deps['@workos-inc/authkit-react']) {
          issues.push({
            type: 'pattern',
            severity: 'warning',
            message: 'AuthKitProvider not found in common entry points',
            hint: 'Wrap your app with <AuthKitProvider> in main.tsx or App.tsx. See: https://workos.com/docs/user-management/react/authkit',
          });
        }
      } catch {
        // Malformed package.json - skip
      }
    }
  }
}

/**
 * Detects duplicate env vars between .env and .env.local with different values.
 * This can cause confusing behavior where wrong values are used.
 */
async function validateDuplicateEnvVars(projectDir: string, issues: ValidationIssue[]): Promise<void> {
  const envPath = join(projectDir, '.env');
  const envLocalPath = join(projectDir, '.env.local');

  let envContent: string;
  let envLocalContent: string;

  try {
    envContent = await readFile(envPath, 'utf-8');
  } catch {
    return; // No .env file - no conflict possible
  }

  try {
    envLocalContent = await readFile(envLocalPath, 'utf-8');
  } catch {
    return; // No .env.local - no conflict possible
  }

  // Parse env files into key-value maps
  const parseEnv = (content: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (match) {
        map.set(match[1], match[2].trim());
      }
    }
    return map;
  };

  const envVars = parseEnv(envContent);
  const envLocalVars = parseEnv(envLocalContent);

  // Check for WorkOS-related vars that differ
  const workosVars = [
    'WORKOS_API_KEY',
    'WORKOS_CLIENT_ID',
    'WORKOS_REDIRECT_URI',
    'WORKOS_COOKIE_PASSWORD',
    'NEXT_PUBLIC_WORKOS_CLIENT_ID',
    'NEXT_PUBLIC_WORKOS_REDIRECT_URI',
  ];

  for (const varName of workosVars) {
    const envValue = envVars.get(varName);
    const localValue = envLocalVars.get(varName);

    if (envValue && localValue && envValue !== localValue) {
      issues.push({
        type: 'env',
        severity: 'warning',
        message: `${varName} has different values in .env and .env.local`,
        hint: `.env.local takes precedence. Remove from .env to avoid confusion, or ensure they match.`,
      });
    }
  }
}
