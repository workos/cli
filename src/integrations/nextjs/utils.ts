import { resolve } from 'node:path';
import fg from 'fast-glob';
import ui from '../../utils/ui.js';
import { getVersionBucket } from '../../utils/semver.js';
import type { InstallerOptions } from '../../utils/types.js';
import { IGNORE_PATTERNS } from '../../lib/constants.js';
import { InstallDeclinedError } from '../../lib/installer-errors.js';
import { formatWorkOSCommandArgs } from '../../utils/command-invocation.js';
import { isJsonMode } from '../../utils/output.js';
import type { RecoveryHints } from '../../utils/recovery-hints.js';

export function getNextJsVersionBucket(version: string | undefined): string {
  return getVersionBucket(version, 11);
}

export enum NextJsRouter {
  APP_ROUTER = 'app-router',
  PAGES_ROUTER = 'pages-router',
}

/** The flag that opts a Pages-Router-only project into the client-side authkit-react setup. */
export const NEXTJS_PAGES_OPT_IN_FLAG = '--router pages';

export const NEXTJS_PAGES_ROUTER_UNSUPPORTED_MESSAGE =
  'AuthKit for Next.js supports App Router only. This installer cannot configure Pages Router. ' +
  'Use an App Router project or follow the manual setup guide: https://workos.com/docs/authkit/nextjs';

/** The flags a re-run needs to install into the same project with the same URLs. */
export type NextJsPagesRerunTarget = Pick<InstallerOptions, 'installDir' | 'redirectUri' | 'homepageUrl'>;

/**
 * A URL flag for the re-run command, or nothing when the URL can't be shown
 * safely: userinfo (user:pass@) is a credential, and an unparsable value might
 * hide one. The hint's description still says to repeat the original command.
 */
function urlFlag(flag: string, url: string | undefined): string[] {
  if (!url) return [];
  try {
    const { username, password } = new URL(url);
    return username || password ? [] : [flag, url];
  } catch {
    return [];
  }
}

/** Next steps for a Pages-Router-only project that did not take the authkit-react setup. */
export function nextjsPagesRouterRecovery({
  installDir,
  redirectUri,
  homepageUrl,
}: NextJsPagesRerunTarget): RecoveryHints {
  // Repeat the target and URLs, never credentials. --install-dir only when it isn't cwd.
  const projectDir = resolve(installDir);
  const target = [
    ...(projectDir === process.cwd() ? [] : ['--install-dir', projectDir]),
    ...urlFlag('--redirect-uri', redirectUri),
    ...urlFlag('--homepage-url', homepageUrl),
  ];
  return {
    hints: [
      {
        description:
          'Set up client-side auth with @workos-inc/authkit-react instead: re-run your original command with --router pages added.',
        command: formatWorkOSCommandArgs(['install', '--router', 'pages', ...target]),
      },
      {
        description:
          'Or add an App Router root layout (app/layout.tsx) and re-run the installer to set up AuthKit for Next.js.',
        docsUrl: 'https://workos.com/docs/authkit/nextjs',
      },
    ],
  };
}

/** The SDK uses App Router request/cookie APIs; Pages Router handlers are not compatible. */
export function assertSupportedNextJsRouter(router: NextJsRouter, target: NextJsPagesRerunTarget): void {
  if (router !== NextJsRouter.PAGES_ROUTER) return;
  const message = NEXTJS_PAGES_ROUTER_UNSUPPORTED_MESSAGE;
  // --json streams carry only the structured error.
  if (!isJsonMode()) ui.log.warn(message);
  throw new InstallDeclinedError(message, 'unsupported_nextjs_router', nextjsPagesRouterRecovery(target));
}

export type NextJsRouterLayout = 'app' | 'pages' | 'mixed' | 'none';

/**
 * Which router trees this project has, at its own root (pages/ or src/pages/,
 * app/ or src/app/): an App Router layout, Pages Router routes, both or
 * neither. A custom _app is optional, so any page counts; API routes alone
 * do not make a Pages Router app. Nested projects (examples/, packages/) are
 * not this project's routers.
 */
export async function detectNextJsRouterLayout(installDir: string): Promise<NextJsRouterLayout> {
  const [pagesMatches, appMatches] = await Promise.all([
    fg('{pages,src/pages}/**/*.@(ts|tsx|js|jsx|mdx)', {
      cwd: installDir,
      ignore: [...IGNORE_PATTERNS, '{pages,src/pages}/api/**'],
    }),
    fg('{app,src/app}/**/layout.@(ts|tsx|js|jsx)', { cwd: installDir, ignore: IGNORE_PATTERNS }),
  ]);
  const hasPagesDir = pagesMatches.length > 0;
  const hasAppDir = appMatches.length > 0;
  if (hasPagesDir && hasAppDir) return 'mixed';
  if (hasPagesDir) return 'pages';
  if (hasAppDir) return 'app';
  return 'none';
}

export async function getNextJsRouter({
  installDir,
  router,
}: Pick<InstallerOptions, 'installDir' | 'router'>): Promise<NextJsRouter> {
  // TypeScript and yargs constrain normal callers, but runtime input must not
  // silently turn an unsupported selection into permission to change App Router files.
  if (router !== undefined && router !== 'app' && router !== 'pages') {
    const message = 'Unsupported Next.js router selection. Use --router app, --router pages, or omit --router.';
    if (!isJsonMode()) ui.log.warn(message);
    throw new InstallDeclinedError(message, 'unsupported_nextjs_router');
  }
  const layout = await detectNextJsRouterLayout(installDir);

  // The authkit-react setup is only for projects without an App Router tree;
  // anything with one keeps AuthKit for Next.js.
  if (router === 'pages' && layout !== 'pages') {
    const message =
      `${NEXTJS_PAGES_OPT_IN_FLAG} is only for Next.js projects that use the Pages Router alone (routes in pages/ or src/pages/, no app/ layout). ` +
      'Omit --router pages to set up AuthKit for Next.js.';
    if (!isJsonMode()) ui.log.warn(message);
    throw new InstallDeclinedError(message, 'unsupported_nextjs_router');
  }

  if (layout === 'pages') {
    if (!isJsonMode()) ui.log.detail(`Detected ${getNextJsRouterName(NextJsRouter.PAGES_ROUTER)}`);
    return NextJsRouter.PAGES_ROUTER;
  }

  if (layout === 'app') {
    if (!isJsonMode()) ui.log.detail(`Detected ${getNextJsRouterName(NextJsRouter.APP_ROUTER)}`);
    return NextJsRouter.APP_ROUTER;
  }

  // Mixed projects use App Router. Do not offer a Pages Router choice that the
  // installer will subsequently reject. Mixed projects keep their pages tree.
  if (layout === 'mixed' && !isJsonMode()) {
    ui.log.warn('Only App Router is supported. Using App Router; Pages Router routes will not be configured.');
  }
  return NextJsRouter.APP_ROUTER;
}

/** Route groups change file locations, not the public URL. */
export function nextjsRoutePath(file: string): string {
  const segments = file
    .replace(/^(src\/)?app\//, '')
    .split('/')
    .slice(0, -1);
  return '/' + segments.filter((segment) => !/^\(.*\)$/.test(segment)).join('/');
}

export async function findNextjsSignInPage(installDir: string): Promise<string | undefined> {
  const pages = await fg('{,src/}app/**/sign-in/page.{ts,tsx,js,jsx}', { cwd: installDir, ignore: IGNORE_PATTERNS });
  return pages.find((file) => nextjsRoutePath(file) === '/sign-in');
}

/** The current installer owns /sign-in; never overwrite a page at that URL. */
export async function assertNextjsSignInRouteAvailable(installDir: string): Promise<void> {
  if (await findNextjsSignInPage(installDir)) {
    const message =
      'This installer requires a dedicated /sign-in route, but a page already serves that URL. ' +
      'It was left unchanged. Configure AuthKit manually or move that page before running the installer.';
    ui.log.warn(message);
    throw new InstallDeclinedError(message, 'conflicting_sign_in_route');
  }
}

export const getNextJsRouterName = (router: NextJsRouter) => {
  return router === NextJsRouter.APP_ROUTER ? 'app router' : 'pages router';
};
