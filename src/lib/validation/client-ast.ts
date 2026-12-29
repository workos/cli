import { parse } from '@babel/parser';

/**
 * Syntax-tree checks over the client source the validator scans, so comments,
 * strings and line breaks never decide whether code reads the redirect URI.
 */

export type ClientAst = ReturnType<typeof parse>;

type Program = ClientAst['program'];
type Statement = Program['body'][number];
type Expression = Extract<Statement, { type: 'ExpressionStatement' }>['expression'];
type JSXOpeningElement = Extract<Expression, { type: 'JSXElement' }>['openingElement'];
type ObjectMember = Extract<Expression, { type: 'ObjectExpression' }>['properties'][number];
type VariableDeclarator = Extract<Statement, { type: 'VariableDeclaration' }>['declarations'][number];
type ClassMember = Extract<Statement, { type: 'ClassDeclaration' }>['body']['body'][number];
type Parameter = Extract<Expression, { type: 'ArrowFunctionExpression' }>['params'][number];
type SyntaxNode =
  | Program
  | Statement
  | Expression
  | JSXOpeningElement
  | JSXOpeningElement['attributes'][number]
  | ObjectMember
  | VariableDeclarator
  | VariableDeclarator['id']
  | ClassMember
  | Parameter;

/** Markup is read as text: the AST checks cover script files only. */
export function isMarkup(path: string): boolean {
  return /\.html?$/.test(path);
}

/**
 * The module AST of a script file, or undefined when it does not parse. `.ts`
 * files parse without JSX so `<T>x` casts read as casts.
 */
export function parseClient(path: string, content: string): ClientAst | undefined {
  try {
    return parse(content, {
      sourceType: 'module',
      errorRecovery: true,
      plugins: path.endsWith('.ts') ? ['typescript'] : ['typescript', 'jsx'],
    });
  } catch {
    return undefined;
  }
}

/** Whether the code passes a redirectUri: a JSX prop, an object key, or a binding of that name. */
export function setsRedirectUri(ast: ClientAst): boolean {
  return walk(ast.program, (node) => {
    if (node.type === 'JSXAttribute') return node.name.type === 'JSXIdentifier' && node.name.name === 'redirectUri';
    if (node.type === 'ObjectProperty' || node.type === 'ObjectMethod') return keyName(node) === 'redirectUri';
    if (node.type === 'VariableDeclarator') return node.id.type === 'Identifier' && node.id.name === 'redirectUri';
    return false;
  });
}

/** Every redirect URI env read in the code, e.g. `import.meta.env.VITE_WORKOS_REDIRECT_URI`. */
export function redirectEnvReads(ast: ClientAst): string[] {
  const reads: string[] = [];
  walk(ast.program, (node) => {
    // Test the last key first, so a long member chain is not rebuilt at every link.
    if (
      node.type !== 'MemberExpression' ||
      node.computed ||
      node.property.type !== 'Identifier' ||
      !node.property.name.endsWith('WORKOS_REDIRECT_URI')
    )
      return false;
    const path = memberPath(node);
    if (path !== undefined && /^(?:import\.meta\.env|process\.env)\.\w*WORKOS_REDIRECT_URI$/.test(path))
      reads.push(path);
    return false;
  });
  return reads;
}

/**
 * Whether the AuthKitProvider rendered in this file gets its redirectUri prop
 * from exactly envRead: `redirectUri={envRead}`, or `{name}` / `{name.key}` where
 * name is declared in scope, or else imported from a client module that exports
 * it, with envRead (or an object literal whose key is envRead) as its initializer.
 * importedAst resolves an import specifier to the AST of a scanned client module.
 */
export function providerReadsEnv(
  ast: ClientAst,
  envRead: string,
  importedAst: (specifier: string) => ClientAst | undefined,
): boolean {
  const prop = providerRedirectUri(ast);
  if (!prop) return false;
  const value = unwrap(prop.expression);
  if (isEnvRead(value, envRead)) return true;

  let name: string;
  let key: string | undefined;
  const receiver = value.type === 'MemberExpression' ? unwrap(value.object) : undefined;
  if (value.type === 'Identifier') name = value.name;
  else if (value.type === 'MemberExpression' && receiver?.type === 'Identifier') {
    name = receiver.name;
    key = propertyName(value);
    if (key === undefined) return false;
  } else return false;
  const readsEnv = (initializer: Expression | null | undefined) =>
    initializer != null &&
    (key === undefined ? isEnvRead(unwrap(initializer), envRead) : objectKeyReads(unwrap(initializer), key, envRead));

  // A declaration in the provider's own file wins over any other source.
  const local = localBinding(prop.ancestors, name);
  if (local !== undefined) return local !== 'other' && readsEnv(local);

  const imported = importedBinding(ast.program, name);
  if (!imported) return false;
  const module = importedAst(imported.specifier);
  return module !== undefined && readsEnv(exportedInitializer(module.program, imported.exported));
}

/** The redirectUri expression of the first AuthKitProvider element, with the nodes that enclose it. */
function providerRedirectUri(ast: ClientAst): { expression: Expression; ancestors: SyntaxNode[] } | undefined {
  let found: { expression: Expression; ancestors: SyntaxNode[] } | undefined;
  walk(ast.program, (node, ancestors) => {
    if (node.type !== 'JSXOpeningElement' || node.name.type !== 'JSXIdentifier' || node.name.name !== 'AuthKitProvider')
      return false;
    const index = lastIndex(
      node.attributes,
      (attribute) =>
        attribute.type === 'JSXAttribute' &&
        attribute.name.type === 'JSXIdentifier' &&
        attribute.name.name === 'redirectUri',
    );
    const attribute = node.attributes[index];
    // A later {...spread} may replace the prop.
    const overridden = node.attributes.slice(index + 1).some((later) => later.type === 'JSXSpreadAttribute');
    if (
      attribute?.type === 'JSXAttribute' &&
      !overridden &&
      attribute.value?.type === 'JSXExpressionContainer' &&
      attribute.value.expression.type !== 'JSXEmptyExpression'
    )
      found = { expression: attribute.value.expression, ancestors: [...ancestors] };
    return true;
  });
  return found;
}

/** Type-only wrappers that leave the runtime value unchanged: `as`, `satisfies`, `!`, `<T>x`, parentheses. */
function unwrap(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression' ||
    current.type === 'TSTypeAssertion' ||
    current.type === 'ParenthesizedExpression'
  )
    current = current.expression;
  return current;
}

function isEnvRead(node: SyntaxNode, envRead: string): boolean {
  return node.type === 'MemberExpression' && memberPath(node) === envRead;
}

/**
 * A plain dotted member chain as text, e.g. `process.env.NAME`, with type-only
 * wrappers on each receiver dropped; undefined for computed or optional access.
 */
function memberPath(node: SyntaxNode): string | undefined {
  const keys: string[] = [];
  let current = unwrap(node);
  while (current.type === 'MemberExpression') {
    if (current.computed || current.property.type !== 'Identifier') return undefined;
    keys.push(current.property.name);
    current = unwrap(current.object);
  }
  let base: string;
  if (current.type === 'Identifier') base = current.name;
  else if (current.type === 'MetaProperty') base = `${current.meta.name}.${current.property.name}`;
  else return undefined;
  return [base, ...keys.reverse()].join('.');
}

/** The key `name.key` or `name['key']` reads. */
function propertyName(node: Extract<Expression, { type: 'MemberExpression' }>): string | undefined {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  return node.property.type === 'StringLiteral' ? node.property.value : undefined;
}

function keyName(member: Extract<ObjectMember, { key: unknown }>): string | undefined {
  if (!member.computed && member.key.type === 'Identifier') return member.key.name;
  return member.key.type === 'StringLiteral' ? member.key.value : undefined;
}

/** Whether value is one object literal whose key, as JavaScript reads it, is exactly envRead. */
function objectKeyReads(value: SyntaxNode, key: string, envRead: string): boolean {
  if (value.type !== 'ObjectExpression') return false;
  // The last property with the key wins, unless a later spread or computed key may replace it.
  const index = lastIndex(value.properties, (member) => member.type !== 'SpreadElement' && keyName(member) === key);
  const member = value.properties[index];
  if (member?.type !== 'ObjectProperty' || value.properties.slice(index + 1).some(mayReplaceKey)) return false;
  return isEnvRead(unwrap(member.value), envRead);
}

/** Whether a later member could set a key that is not known until run time: a spread or a computed key. */
function mayReplaceKey(member: ObjectMember): boolean {
  return member.type === 'SpreadElement' || (member.computed && keyName(member) === undefined);
}

function lastIndex<T>(items: readonly T[], matches: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (matches(items[i])) return i;
  return -1;
}

/**
 * How the nearest enclosing scope binds name: the initializer of a `const|let|var
 * name = …`, 'other' for any other binding (a parameter, destructuring, a function),
 * or undefined when no enclosing scope declares it.
 */
function localBinding(ancestors: SyntaxNode[], name: string): Expression | null | 'other' | undefined {
  for (const scope of [...ancestors].reverse()) {
    if (scope.type === 'Program' || scope.type === 'BlockStatement') {
      for (const statement of scope.body) {
        const declaration =
          statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
            ? statement.declaration
            : statement;
        if (!declaration) continue;
        if (declaration.type === 'VariableDeclaration') {
          for (const declarator of declaration.declarations) {
            if (declarator.id.type === 'Identifier' && declarator.id.name === name) return declarator.init ?? null;
            if (bindsName(declarator.id, name)) return 'other';
          }
        } else if (
          (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') &&
          declaration.id?.name === name
        )
          return 'other';
      }
    } else if (
      scope.type === 'FunctionDeclaration' ||
      scope.type === 'FunctionExpression' ||
      scope.type === 'ArrowFunctionExpression' ||
      scope.type === 'ObjectMethod' ||
      scope.type === 'ClassMethod' ||
      scope.type === 'ClassPrivateMethod'
    ) {
      if (scope.params.some((param) => bindsName(param, name))) return 'other';
    }
  }
  return undefined;
}

/** Whether a binding pattern (a parameter or declarator target) introduces name. */
function bindsName(pattern: SyntaxNode, name: string): boolean {
  const pending: (SyntaxNode | null)[] = [pattern];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node.type === 'Identifier' && node.name === name) return true;
    if (node.type === 'AssignmentPattern') pending.push(node.left);
    else if (node.type === 'RestElement') pending.push(node.argument);
    else if (node.type === 'TSParameterProperty') pending.push(node.parameter);
    else if (node.type === 'ArrayPattern') for (const element of node.elements) pending.push(element);
    else if (node.type === 'ObjectPattern')
      for (const property of node.properties) pending.push(property.type === 'RestElement' ? property : property.value);
  }
  return false;
}

/** The module and exported name behind a named value import of local, e.g. `import { a as local } from './m'`. */
function importedBinding(program: Program, local: string): { specifier: string; exported: string } | undefined {
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type' || specifier.local.name !== local)
        continue;
      const exported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
      return { specifier: statement.source.value, exported };
    }
  }
  return undefined;
}

/**
 * The initializer of the top-level `const|let|var` a module exports as name:
 * `export const name = …`, or `const local = …` with `export { local as name }`.
 */
function exportedInitializer(program: Program, name: string): Expression | null | undefined {
  const declared = (local: string, exportedOnly: boolean) => {
    for (const statement of program.body) {
      const declaration =
        statement.type === 'ExportNamedDeclaration' ? statement.declaration : exportedOnly ? null : statement;
      if (declaration?.type !== 'VariableDeclaration') continue;
      for (const declarator of declaration.declarations)
        if (declarator.id.type === 'Identifier' && declarator.id.name === local) return declarator.init ?? null;
    }
    return undefined;
  };
  const direct = declared(name, true);
  if (direct !== undefined) return direct;
  for (const statement of program.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.source || statement.exportKind === 'type') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ExportSpecifier' || specifier.exportKind === 'type') continue;
      const exported = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
      if (exported === name) return declared(specifier.local.name, false);
    }
  }
  return undefined;
}

// Position, comment and parser bookkeeping fields hold no code to visit.
const SKIPPED_FIELDS = new Set([
  'loc',
  'extra',
  'errors',
  'comments',
  'leadingComments',
  'trailingComments',
  'innerComments',
]);

/**
 * Visit every node under root depth-first in source order, with its enclosing
 * nodes outermost first, until visit returns true. Returns whether it stopped
 * early. An explicit stack, not recursion, so deeply nested code that parsed
 * cannot overflow the call stack here.
 */
function walk(root: SyntaxNode, visit: (node: SyntaxNode, ancestors: readonly SyntaxNode[]) => boolean): boolean {
  const ancestors: SyntaxNode[] = [];
  const pending: { node: SyntaxNode; depth: number }[] = [{ node: root, depth: 0 }];
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!;
    // Depth-first order means the nodes above this one are exactly the first depth entries.
    ancestors.length = depth;
    if (visit(node, ancestors)) return true;
    ancestors.push(node);
    const children: SyntaxNode[] = [];
    for (const [field, value] of Object.entries(node)) {
      if (SKIPPED_FIELDS.has(field)) continue;
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) children.push(child);
    }
    for (let i = children.length - 1; i >= 0; i--) pending.push({ node: children[i], depth: depth + 1 });
  }
  return false;
}

function isNode(value: unknown): value is SyntaxNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}
