/* Next.js Pages Router integration (client-side authkit-react) — auto-discovered by registry */
import type { FrameworkConfig } from '../../lib/framework-config.js';
import type { InstallerOptions } from '../../utils/types.js';
import { enableDebugLogs } from '../../utils/debug.js';
import { getPackageVersion } from '../../utils/package-json.js';
import { getNextJsVersionBucket } from '../nextjs/utils.js';

/**
 * AuthKit for Next.js needs the App Router, so a Pages-Router-only project gets
 * authkit-react instead: client-side auth through AuthKitProvider in
 * pages/_app. The React reference targets Vite and Create React App, so this
 * addendum carries what differs in a Pages Router app.
 */
export const NEXTJS_PAGES_PROMPT_ADDENDUM = `## Next.js Pages Router

This is a Next.js app that uses the Pages Router only (no app/ directory). AuthKit for Next.js (@workos-inc/authkit-nextjs) requires the App Router, so install client-side auth with @workos-inc/authkit-react instead. Where the React reference above assumes Vite or Create React App, follow these instructions:

- Install @workos-inc/authkit-react with the project's package manager. Do not install @workos-inc/authkit-nextjs, and do not create an app/ directory, middleware, proxy, route handlers or server actions.
- Wrap the app in AuthKitProvider in the custom App component (pages/_app.tsx, pages/_app.jsx, or the same file under src/pages). Create that file if the project has none, keeping any existing providers, global CSS imports and layout.
- Read the installed env vars with process.env, which Next.js inlines into browser code at build time: clientId={process.env.NEXT_PUBLIC_WORKOS_CLIENT_ID} and redirectUri={process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI}. Pass redirectUri explicitly; it is the URL the installer registers. Do not use VITE_ or REACT_APP_ names or import.meta.env.
- The redirect URI is usually the app root, and AuthKitProvider completes sign-in on whatever page loads there. Do not create a separate callback handler or API route. Check the path of NEXT_PUBLIC_WORKOS_REDIRECT_URI in .env.local: if no page serves it (pages/index.* for the root, pages/<path>.* otherwise, or the same under src/pages), create that page, or sign-in returns to a 404.
- The Pages Router renders on the server first. Use useAuth() only inside components rendered under AuthKitProvider, and keep window, document and localStorage access inside effects or event handlers. No "use client" directive is needed.
- Add sign-in and sign-out controls with useAuth() (signIn(), signOut(), user, isLoading) on an existing page, such as the home page.
- Do not add server-side auth: no getServerSideProps session checks and no pages/api token verification.
`;

export const config: FrameworkConfig = {
  metadata: {
    name: 'Next.js (Pages Router)',
    integration: 'nextjs-pages',
    docsUrl: 'https://workos.com/docs/user-management/authkit/react',
    unsupportedVersionDocsUrl: 'https://workos.com/docs/user-management/authkit/react',
    skillName: 'workos-authkit-react',
    language: 'javascript',
    stability: 'stable',
    // Mutually exclusive with nextjs (see detectSingleIntegration); ahead of the React SPA.
    priority: 99,
  },

  detection: {
    packageName: 'next',
    packageDisplayName: 'Next.js',
    getVersion: (packageJson: any) => getPackageVersion('next', packageJson),
    getVersionBucket: getNextJsVersionBucket,
  },

  environment: {
    uploadToHosting: false,
    requiresApiKey: false,
    browserEnvOnly: true,
    getEnvVars: (_apiKey: string, clientId: string) => ({
      NEXT_PUBLIC_WORKOS_CLIENT_ID: clientId,
    }),
  },

  analytics: {
    getTags: () => ({ router: 'pages' }),
  },

  prompts: {
    getAdditionalContextLines: () => ['Router: pages (client-side authkit-react)'],
    integrationAddendum: NEXTJS_PAGES_PROMPT_ADDENDUM,
  },

  ui: {
    successMessage: 'WorkOS AuthKit integration complete',
    getOutroChanges: () => [
      'Analyzed your Next.js project structure (pages router)',
      'Created and configured WorkOS AuthKit (client-side, authkit-react)',
      'Integrated authentication into your application',
    ],
    getOutroNextSteps: () => [
      'Start your development server to test authentication',
      'Visit the WorkOS Dashboard to manage users and settings',
    ],
  },
};

export async function run(options: InstallerOptions): Promise<string> {
  if (options.debug) {
    enableDebugLogs();
  }

  const { runAgentInstaller } = await import('../../lib/agent-runner.js');
  return runAgentInstaller(config, options);
}
