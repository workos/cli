import { readFile } from 'node:fs/promises';
import { describe, it, expect, vi } from 'vitest';
import { parseAst } from 'vitest/node';
import { COMMAND_ALIASES } from '../lib/command-aliases.js';

vi.mock('../lib/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/settings.js')>();
  return { ...actual, getVersion: vi.fn(() => '0.7.3') };
});

const { buildCommandTree, commandRegistry, extractHelpJsonCommand } = await import('./help-json.js');

describe('help-json', () => {
  describe('extractHelpJsonCommand()', () => {
    it('extracts a direct command', () => {
      expect(extractHelpJsonCommand(['doctor', '--help', '--json'])).toBe('doctor');
    });

    it('skips --mode values before the command', () => {
      expect(extractHelpJsonCommand(['--mode', 'agent', 'doctor', '--help', '--json'])).toBe('doctor');
    });

    it('skips --mode= values before the command', () => {
      expect(extractHelpJsonCommand(['--mode=agent', 'doctor', '--help', '--json'])).toBe('doctor');
    });

    it('returns undefined when only global flags are present', () => {
      expect(extractHelpJsonCommand(['--mode', 'agent', '--help', '--json'])).toBeUndefined();
    });

    it('resolves command aliases', () => {
      expect(extractHelpJsonCommand(['org', '--help', '--json'])).toBe('organization');
      expect(extractHelpJsonCommand(['integrate', '--help', '--json'])).toBe('install');
    });
  });

  describe('buildCommandTree() — full tree', () => {
    it('returns root with name "workos"', () => {
      const tree = buildCommandTree();
      expect(tree).toHaveProperty('name', 'workos');
    });

    it('includes version string', () => {
      const tree = buildCommandTree();
      expect(tree).toHaveProperty('version', '0.7.3');
    });

    it('includes top-level description', () => {
      const tree = buildCommandTree();
      expect(tree).toHaveProperty('description');
      expect((tree as { description: string }).description.length).toBeGreaterThan(0);
    });

    it('includes all public commands', () => {
      const tree = buildCommandTree();
      const names = (tree as { commands: { name: string }[] }).commands.map((c) => c.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'auth login',
          'auth logout',
          'auth status',
          'skills',
          'doctor',
          'verify-login',
          'profile',
          'organization',
          'user',
          'install',
        ]),
      );
    });

    it('advertises App Router and the Pages Router authkit-react opt-in for the installer', () => {
      const tree = buildCommandTree('install') as {
        options: { name: string; choices?: string[]; description: string }[];
      };
      const router = tree.options.find((option) => option.name === 'router');
      expect(router?.choices).toEqual(['app', 'pages']);
      expect(router?.description).toContain('client-side authkit-react in a Pages-Router-only project');
    });

    it('includes global options with types and defaults', () => {
      const tree = buildCommandTree();
      const opts = (tree as { options: { name: string; type: string; default?: unknown }[] }).options;
      const jsonOpt = opts.find((o) => o.name === 'json');
      expect(jsonOpt).toBeDefined();
      expect(jsonOpt!.type).toBe('boolean');
      expect(jsonOpt!.default).toBe(false);
    });

    it('includes global interaction mode option with choices', () => {
      const tree = buildCommandTree();
      const opts = (tree as { options: { name: string; type: string; choices?: string[] }[] }).options;
      const modeOpt = opts.find((o) => o.name === 'mode');
      expect(modeOpt).toBeDefined();
      expect(modeOpt!.type).toBe('string');
      expect(modeOpt!.choices).toEqual(['human', 'agent', 'ci']);
    });

    it('output is valid JSON-serializable', () => {
      const tree = buildCommandTree();
      const json = JSON.stringify(tree);
      expect(() => JSON.parse(json)).not.toThrow();
    });
  });

  describe('buildCommandTree() — subcommand subtrees', () => {
    it('returns env subtree with subcommands', () => {
      const tree = buildCommandTree('profile');
      expect(tree.name).toBe('profile');
      const subNames = tree.commands!.map((c) => c.name);
      expect(subNames).toEqual(expect.arrayContaining(['add', 'remove', 'switch', 'list', 'claim', 'provision']));
    });

    it('returns organization subtree with CRUD subcommands', () => {
      const tree = buildCommandTree('organization');
      expect(tree.name).toBe('organization');
      const subNames = tree.commands!.map((c) => c.name);
      expect(subNames).toEqual(expect.arrayContaining(['create', 'update', 'get', 'list', 'delete']));
    });

    it('returns user subtree with subcommands', () => {
      const tree = buildCommandTree('user');
      expect(tree.name).toBe('user');
      const subNames = tree.commands!.map((c) => c.name);
      expect(subNames).toEqual(expect.arrayContaining(['get', 'list', 'update', 'delete']));
    });

    it('returns full tree for unknown subcommand', () => {
      const tree = buildCommandTree('nonexistent');
      expect(tree).toHaveProperty('name', 'workos');
      expect(tree).toHaveProperty('version');
    });
  });

  describe('accurate command copy', () => {
    it('migrations description advertises the generic-CSV / Supabase path', () => {
      const tree = buildCommandTree('migrations');
      expect(tree.name).toBe('migrations');
      expect(tree.description).toMatch(/CSV/i);
      expect(tree.description).toMatch(/Supabase/i);
    });

    it('migrations subcommands include the discoverable export entry point', () => {
      const tree = buildCommandTree('migrations');
      const subNames = tree.commands!.map((c) => c.name);
      expect(subNames).toContain('export');
      // process-roles is the name the package actually registers (not process-role-definitions)
      expect(subNames).toContain('process-roles');
      expect(subNames).not.toContain('process-role-definitions');
    });

    it('env remove description states it is local-only', () => {
      const env = buildCommandTree('profile');
      const remove = env.commands!.find((c) => c.name === 'remove');
      expect(remove!.description).toMatch(/local/i);
    });

    it('env claim description states the action is permanent', () => {
      const env = buildCommandTree('profile');
      const claim = env.commands!.find((c) => c.name === 'claim');
      expect(claim!.description).toMatch(/permanent/i);
    });
  });

  describe('positional schemas', () => {
    it('env add has optional positionals', () => {
      const env = buildCommandTree('profile');
      const add = env.commands!.find((c) => c.name === 'add');
      expect(add).toBeDefined();
      expect(add!.positionals).toBeDefined();
      const namePos = add!.positionals!.find((p) => p.name === 'name');
      expect(namePos).toBeDefined();
      expect(namePos!.required).toBe(false);
    });

    it('env remove has required positional', () => {
      const env = buildCommandTree('profile');
      const remove = env.commands!.find((c) => c.name === 'remove');
      expect(remove!.positionals![0].required).toBe(true);
    });

    it('organization create has required name positional', () => {
      const org = buildCommandTree('organization');
      const create = org.commands!.find((c) => c.name === 'create');
      const namePos = create!.positionals!.find((p) => p.name === 'name');
      expect(namePos!.required).toBe(true);
    });

    it('organization delete has required orgId positional', () => {
      const org = buildCommandTree('organization');
      const del = org.commands!.find((c) => c.name === 'delete');
      const orgId = del!.positionals!.find((p) => p.name === 'orgId');
      expect(orgId).toBeDefined();
      expect(orgId!.required).toBe(true);
    });

    it('user update has required userId positional', () => {
      const user = buildCommandTree('user');
      const update = user.commands!.find((c) => c.name === 'update');
      const userId = update!.positionals!.find((p) => p.name === 'userId');
      expect(userId!.required).toBe(true);
    });
  });

  describe('option schemas', () => {
    it('install command has direct option with alias', () => {
      const install = buildCommandTree('install');
      const direct = install.options!.find((o) => o.name === 'direct');
      expect(direct).toBeDefined();
      expect(direct!.alias).toBe('D');
      expect(direct!.type).toBe('boolean');
      expect(direct!.default).toBe(false);
    });

    it('organization list has pagination options', () => {
      const org = buildCommandTree('organization');
      const list = org.commands!.find((c) => c.name === 'list');
      const optNames = list!.options!.map((o) => o.name);
      expect(optNames).toEqual(expect.arrayContaining(['limit', 'before', 'after', 'order']));
    });

    it('user list has email filter and environment override', () => {
      const user = buildCommandTree('user');
      const list = user.commands!.find((c) => c.name === 'list');
      const optNames = list!.options!.map((o) => o.name);
      // --organization was dropped in the dashboard-plane migration (no backing
      // variable on the list operation); --environment-id targets the env.
      expect(optNames).toEqual(expect.arrayContaining(['email', 'environment-id']));
      expect(optNames).not.toContain('organization');
    });
  });

  it('matches the public top-level commands registered in bin.ts', async () => {
    // Inspect the parser chain without starting the CLI or descending into subcommand builders.
    const source = await readFile(new URL('../bin.ts', import.meta.url), 'utf8');
    const program = parseAst(source, { lang: 'ts' }, 'bin.ts');
    const runCli = program.body.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'runCli');
    if (runCli?.type !== 'FunctionDeclaration') throw new Error('Could not find runCli in bin.ts');
    const parser = runCli.body.body
      .flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []))
      .find(({ id }) => id.type === 'Identifier' && id.name === 'parser');
    if (!parser?.init) throw new Error('Could not find the parser in runCli');

    const cliNames = new Set<string>();
    let call = parser.init;
    while (call.type === 'CallExpression' && call.callee.type === 'MemberExpression') {
      const { object, property } = call.callee;
      if (property.type === 'Identifier' && property.name === 'command') {
        const [signature, description] = call.arguments;
        if (!(description?.type === 'Literal' && description.value === false)) {
          const primary = signature?.type === 'ArrayExpression' ? signature.elements[0] : signature;
          if (primary?.type !== 'Literal' || typeof primary.value !== 'string') {
            throw new Error(`Expected a literal command signature in bin.ts: ${source.slice(call.start, call.end)}`);
          }
          const name = primary.value.split(/\s+/, 1)[0]!;
          // Array aliases use the first name; separately registered aliases and $0 have no registry entry.
          if (name !== '$0' && !Object.hasOwn(COMMAND_ALIASES, name)) cliNames.add(name);
        }
      }
      call = object;
    }

    const registryNames = new Set(commandRegistry.map(({ name }) => name.split(' ', 1)[0]!));
    expect({
      missingFromRegistry: [...cliNames].filter((name) => !registryNames.has(name)).sort(),
      missingFromCli: [...registryNames].filter((name) => !cliNames.has(name)).sort(),
    }).toEqual({ missingFromRegistry: [], missingFromCli: [] });
  });
});
