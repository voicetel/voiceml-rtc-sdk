// The manifest says `sideEffects: false`, so a bundler drops any module whose
// exports an application does not use. That is safe only while loading a
// module does nothing but define them. This holds every module of src/ to it.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

// Constructing one of these touches nothing but the new object.
const PURE_CONSTRUCTORS = new Set(['Map', 'RegExp', 'Set', 'WeakMap', 'WeakSet']);

/** What a module does when it is loaded, other than define things. */
function sideEffects(source: string): string[] {
  const file = ts.createSourceFile('module.ts', source, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];

  function evaluate(node: ts.Node): void {
    // The body of a function runs when it is called, not when it is defined.
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) {
      return;
    }
    if (ts.isPropertyDeclaration(node) && !ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.StaticKeyword)) {
      return;
    }
    if (isEffect(node, file)) {
      found.push(node.getText(file).split('\n')[0]);
      return;
    }
    ts.forEachChild(node, evaluate);
  }

  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause) {
      found.push(statement.getText(file));
    } else if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) {
      evaluate(statement);
    }
  }
  return found;
}

const EFFECTS = new Set([
  ts.SyntaxKind.AwaitExpression,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.ClassStaticBlockDeclaration,
  ts.SyntaxKind.Decorator,
  ts.SyntaxKind.DeleteExpression,
  ts.SyntaxKind.PostfixUnaryExpression,
]);

function isEffect(node: ts.Node, file: ts.SourceFile): boolean {
  if (ts.isNewExpression(node)) {
    return !PURE_CONSTRUCTORS.has(node.expression.getText(file));
  }
  if (ts.isTaggedTemplateExpression(node)) {
    return node.tag.getText(file) !== 'String.raw';
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken;
  }
  return EFFECTS.has(node.kind) || (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind));
}

function isAssignment(operator: ts.SyntaxKind): boolean {
  return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
}

describe('loading a module', () => {
  it('is declared free of side effects', () => {
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).sideEffects).toBe(false);
  });

  it.each(readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).sort())(
    'only defines its exports: src/%s',
    (name) => {
      expect(sideEffects(readFileSync(join(root, 'src', name), 'utf8'))).toEqual([]);
    },
  );

  it.each([
    "import './polyfill.js';",
    'register(Device);',
    'const timer = setInterval(poll, 1000);',
    'globalThis.device = undefined;',
    'Device.prototype.extra = () => undefined;',
    'export const device = new Device(token);',
    'export class Device { static audio = createAudio(); }',
    'export class Device { static { install(); } }',
    'if (supported) { count += 1; }',
  ])('would be caught doing more: %s', (source) => {
    expect(sideEffects(source)).toHaveLength(1);
  });

  it.each([
    "import { a } from './a.js'; export * from './b.js'; export const c = a;",
    "const names = new Set(['a']); const pattern = new RegExp('a'); const text = String.raw`\\a`;",
    'export class Device { static readonly State = DeviceState; private log = createLog(); destroy() { stop(); } }',
    'export const start = () => setInterval(poll, 1000); export function stop() { clearInterval(timer); }',
  ])('may define: %s', (source) => {
    expect(sideEffects(source)).toEqual([]);
  });
});
