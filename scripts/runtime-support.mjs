// The runtime support gate: checks the built package, and the sip.js it
// runs on, against the oldest runtimes docs/runtime-support.md promises.
//
// Two checks, both on the shipped JavaScript rather than on src/:
//
// 1. Syntax. Every file must parse at SYNTAX_TARGET (the ECMAScript edition
//    tsconfig.json emits), and each syntax feature found is looked up in
//    SYNTAX: the newest one sets a syntax floor per engine.
// 2. Runtime APIs. Each built-in API in APIS that the code names (a global,
//    a static such as `AbortSignal.timeout`, or a method such as `.at(`) is
//    looked up the same way. The detection is by name, so it errs towards
//    reporting: `.at(` on any object counts as Array.prototype.at. An API that
//    is not in the table is not seen, so a new built-in the code starts to
//    use must be added here, with the versions that shipped it.
//
// The floor the code needs must not be newer than MINIMUMS, per engine.
//
// Usage: node scripts/runtime-support.mjs   (after npm run build)

import { parse } from 'acorn';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './entry-point.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The ECMAScript edition tsconfig.json targets, as acorn's ecmaVersion. */
export const SYNTAX_TARGET = 2022;

/**
 * The oldest supported engine versions: Chromium (Chrome, Edge, Android
 * WebView, Electron), Gecko (Firefox) and WebKit (Safari on macOS, and every
 * iOS browser and WKWebView, which run the system WebKit).
 */
export const MINIMUMS = { chromium: 103, firefox: 100, safari: 16.0 };

/** Electron's release lines and the Chromium each ships, oldest first. */
export const ELECTRON_CHROMIUM = [
  [18, 100], [19, 102], [20, 104], [21, 106], [22, 108], [23, 110], [24, 112],
  [25, 114], [26, 116], [27, 118], [28, 120], [29, 122], [30, 124],
];

/** The first Electron line whose Chromium is at least `chromium`. */
export function electronFor(chromium) {
  const line = ELECTRON_CHROMIUM.find(([, version]) => version >= chromium);
  if (!line) throw new Error(`no Electron line in the table ships Chromium ${chromium}`);
  return line[0];
}

// [Chromium, Firefox, Safari] in which each feature first shipped unflagged.
const v = (chromium, firefox, safari) => ({ chromium, firefox, safari });

/** Syntax features, by the name the walker below reports. */
export const SYNTAX = {
  'optional catch binding': v(66, 58, 11.1),
  'for await': v(63, 57, 11.1),
  'dynamic import': v(63, 67, 11.1),
  'import.meta': v(64, 62, 11.1),
  'regexp s flag': v(62, 78, 11.1),
  'regexp named group': v(64, 78, 11.1),
  'regexp lookbehind': v(62, 78, 16.4),
  'regexp d flag': v(90, 88, 15),
  'bigint literal': v(67, 68, 14),
  'numeric separator': v(75, 70, 13),
  'optional chaining': v(80, 74, 13.1),
  'nullish coalescing': v(80, 72, 13.1),
  'logical assignment': v(85, 79, 14),
  'public class field': v(72, 69, 14.1),
  'static class field': v(72, 75, 14.1),
  'private class field': v(74, 90, 14.1),
  'private method': v(84, 90, 15),
  'private brand check': v(91, 90, 15),
  'class static block': v(94, 93, 16.4),
  'top-level await': v(89, 89, 15),
};

/**
 * Built-in APIs. `global` is a free identifier, `static` an `Owner.name`
 * member, and `method` any `.name(` call.
 */
export const APIS = [
  { name: 'globalThis', global: 'globalThis', ...v(71, 65, 12.1) },
  { name: 'queueMicrotask', global: 'queueMicrotask', ...v(71, 69, 12.1) },
  { name: 'AbortController', global: 'AbortController', ...v(66, 57, 12.1) },
  { name: 'structuredClone', global: 'structuredClone', ...v(98, 94, 15.4) },
  { name: 'WeakRef', global: 'WeakRef', ...v(84, 79, 14.1) },
  { name: 'FinalizationRegistry', global: 'FinalizationRegistry', ...v(84, 79, 14.1) },
  { name: 'AggregateError', global: 'AggregateError', ...v(85, 79, 14) },
  { name: 'Iterator helpers', global: 'Iterator', ...v(122, 131, 18.4) },
  { name: 'Object.fromEntries', static: 'Object.fromEntries', ...v(73, 63, 12.1) },
  { name: 'Object.hasOwn', static: 'Object.hasOwn', ...v(93, 92, 15.4) },
  { name: 'Object.groupBy', static: 'Object.groupBy', ...v(117, 119, 17.4) },
  { name: 'Map.groupBy', static: 'Map.groupBy', ...v(117, 119, 17.4) },
  { name: 'Promise.allSettled', static: 'Promise.allSettled', ...v(76, 71, 13) },
  { name: 'Promise.any', static: 'Promise.any', ...v(85, 79, 14) },
  { name: 'Promise.withResolvers', static: 'Promise.withResolvers', ...v(119, 121, 17.4) },
  { name: 'Promise.try', static: 'Promise.try', ...v(128, 134, 18.2) },
  { name: 'Array.fromAsync', static: 'Array.fromAsync', ...v(121, 115, 16.4) },
  { name: 'AbortSignal.timeout', static: 'AbortSignal.timeout', ...v(103, 100, 16) },
  { name: 'AbortSignal.any', static: 'AbortSignal.any', ...v(116, 124, 17.4) },
  { name: 'RegExp.escape', static: 'RegExp.escape', ...v(136, 134, 18.2) },
  { name: 'crypto.randomUUID', static: 'crypto.randomUUID', ...v(92, 95, 15.4) },
  { name: 'Array/String .at()', method: 'at', ...v(92, 90, 15.4) },
  { name: 'Array .flat()', method: 'flat', ...v(69, 62, 12) },
  { name: 'Array .flatMap()', method: 'flatMap', ...v(69, 62, 12) },
  { name: 'Array .findLast()', method: 'findLast', ...v(97, 104, 15.4) },
  { name: 'Array .findLastIndex()', method: 'findLastIndex', ...v(97, 104, 15.4) },
  { name: 'Array .toSorted()', method: 'toSorted', ...v(110, 115, 16) },
  { name: 'Array .toReversed()', method: 'toReversed', ...v(110, 115, 16) },
  { name: 'Array .toSpliced()', method: 'toSpliced', ...v(110, 115, 16) },
  { name: 'Array .with()', method: 'with', ...v(110, 115, 16) },
  { name: 'String .matchAll()', method: 'matchAll', ...v(73, 67, 13) },
  { name: 'String .replaceAll()', method: 'replaceAll', ...v(85, 77, 13.1) },
  { name: 'String .isWellFormed()', method: 'isWellFormed', ...v(111, 119, 16.4) },
  { name: 'String .toWellFormed()', method: 'toWellFormed', ...v(111, 119, 16.4) },
  { name: 'Set .union()', method: 'union', ...v(122, 127, 17) },
  { name: 'Set .intersection()', method: 'intersection', ...v(122, 127, 17) },
  { name: 'Set .difference()', method: 'difference', ...v(122, 127, 17) },
  { name: 'Set .symmetricDifference()', method: 'symmetricDifference', ...v(122, 127, 17) },
  { name: 'Set .isSubsetOf()', method: 'isSubsetOf', ...v(122, 127, 17) },
  { name: 'Set .isSupersetOf()', method: 'isSupersetOf', ...v(122, 127, 17) },
  { name: 'Set .isDisjointFrom()', method: 'isDisjointFrom', ...v(122, 127, 17) },
  { name: 'ArrayBuffer .transfer()', method: 'transfer', ...v(114, 122, 17.4) },
  { name: 'RTCPeerConnection .restartIce()', method: 'restartIce', ...v(77, 70, 14.1) },
];

/**
 * Built-ins that shipped after MINIMUMS. The smoke test deletes them before
 * loading the package, so that a use the name scan misses still fails.
 */
export const POST_FLOOR_BUILTINS = [
  'Array.prototype.findLast', 'Array.prototype.findLastIndex', 'Array.prototype.toSorted',
  'Array.prototype.toReversed', 'Array.prototype.toSpliced', 'Array.prototype.with',
  'Array.fromAsync', 'Object.groupBy', 'Map.groupBy', 'Promise.withResolvers', 'Promise.try',
  'String.prototype.isWellFormed', 'String.prototype.toWellFormed', 'Set.prototype.union',
  'Set.prototype.intersection', 'Set.prototype.difference', 'Set.prototype.symmetricDifference',
  'Set.prototype.isSubsetOf', 'Set.prototype.isSupersetOf', 'Set.prototype.isDisjointFrom',
  'ArrayBuffer.prototype.transfer', 'ArrayBuffer.prototype.transferToFixedLength',
  'AbortSignal.any', 'RegExp.escape', 'Iterator', 'Error.isError', 'Math.sumPrecise',
];

const ENGINES = ['chromium', 'firefox', 'safari'];

function visit(node, enter) {
  if (!node || typeof node.type !== 'string') return;
  enter(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) visit(child, enter);
    else if (value && typeof value.type === 'string') visit(value, enter);
  }
}

function regexpFeatures({ pattern, flags }) {
  const found = [];
  if (flags.includes('s')) found.push('regexp s flag');
  if (flags.includes('d')) found.push('regexp d flag');
  if (/\(\?<[=!]/.test(pattern)) found.push('regexp lookbehind');
  if (/\(\?<[A-Za-z_$]/.test(pattern)) found.push('regexp named group');
  return found;
}

/** A dotted name or a computed member whose property is a string literal. */
const memberName = (node) => {
  if (node.type !== 'MemberExpression') return undefined;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  return undefined;
};

const staticName = (node) => {
  const property = memberName(node);
  return property && node.object.type === 'Identifier' ? `${node.object.name}.${property}` : undefined;
};

/** The syntax features of one AST node, by SYNTAX name. */
function syntaxOf(node, topLevelAwait, declared) {
  switch (node.type) {
    case 'PropertyDefinition':
      if (node.key.type === 'PrivateIdentifier') return ['private class field'];
      return [node.static ? 'static class field' : 'public class field'];
    case 'MethodDefinition':
      return node.key.type === 'PrivateIdentifier' ? ['private method'] : [];
    case 'StaticBlock':
      return ['class static block'];
    case 'BinaryExpression':
      return node.left.type === 'PrivateIdentifier' ? ['private brand check'] : [];
    case 'ChainExpression':
      return ['optional chaining'];
    case 'LogicalExpression':
      return node.operator === '??' ? ['nullish coalescing'] : [];
    case 'AssignmentExpression':
      return ['??=', '||=', '&&='].includes(node.operator) ? ['logical assignment'] : [];
    case 'NewExpression':
    case 'CallExpression': {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'RegExp' || declared.has('RegExp')) return [];
      const [pattern, flags] = node.arguments;
      if (pattern?.type !== 'Literal' || typeof pattern.value !== 'string') return [];
      if (flags && (flags.type !== 'Literal' || typeof flags.value !== 'string')) return [];
      return regexpFeatures({ pattern: pattern.value, flags: flags?.value ?? '' });
    }
    case 'Literal':
      if (node.regex) return regexpFeatures(node.regex);
      if (typeof node.bigint === 'string') return ['bigint literal'];
      return typeof node.raw === 'string' && /^[0-9.]/.test(node.raw) && node.raw.includes('_') ? ['numeric separator'] : [];
    case 'ForOfStatement':
      return node.await ? ['for await'] : [];
    case 'ImportExpression':
      return ['dynamic import'];
    case 'MetaProperty':
      return node.meta.name === 'import' ? ['import.meta'] : [];
    case 'CatchClause':
      return node.param ? [] : ['optional catch binding'];
    case 'AwaitExpression':
      return topLevelAwait.has(node) ? ['top-level await'] : [];
    default:
      return [];
  }
}

/** The APIS entries one AST node names. */
function apisOf(node, declared) {
  const hits = [];
  if (node.type === 'Identifier' && !declared.has(node.name)) {
    for (const api of APIS) if (api.global === node.name) hits.push(api);
  }
  const owner = staticName(node);
  if (owner) for (const api of APIS) if (api.static === owner) hits.push(api);
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    const property = memberName(node.callee);
    if (property) for (const api of APIS) if (api.method === property) hits.push(api);
  }
  return hits;
}

// Await expressions outside any function: top-level await.
function topLevelAwaits(ast) {
  const found = new Set();
  const walk = (node, inFunction) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'AwaitExpression' && !inFunction) found.add(node);
    const fn = inFunction || /Function/.test(node.type);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) walk(child, fn);
      else if (value && typeof value.type === 'string') walk(value, fn);
    }
  };
  walk(ast, false);
  return found;
}

// Names the module binds itself, so a local `Iterator` is not the built-in.
function declaredNames(ast) {
  const names = new Set();
  visit(ast, (node) => {
    if ((node.type === 'VariableDeclarator' || node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id?.type === 'Identifier') {
      names.add(node.id.name);
    }
    if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      names.add(node.local.name);
    }
  });
  return names;
}

/**
 * Parses `source` at SYNTAX_TARGET and lists the syntax features and APIs
 * it uses. Throws a SyntaxError when the source needs a newer edition.
 */
export function scanSource(source, { module = true } = {}) {
  const ast = parse(source, { ecmaVersion: SYNTAX_TARGET, sourceType: module ? 'module' : 'script' });
  const topLevel = topLevelAwaits(ast);
  const declared = declaredNames(ast);
  const syntax = new Set();
  const apis = new Map();
  visit(ast, (node) => {
    for (const feature of syntaxOf(node, topLevel, declared)) syntax.add(feature);
    for (const api of apisOf(node, declared)) apis.set(api.name, api);
  });
  return { syntax, apis };
}

/** The JavaScript files under `dir`, relative to it. */
function scriptsIn(dir) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => /\.(js|mjs|cjs)$/.test(name)).sort();
}

/**
 * Scans every file of each `{ dir, module }` set and returns the features
 * used, the first file to use each, any parse failures, the file count, and
 * the floor the features need per engine with the feature that sets it.
 */
export function scanTrees(trees) {
  const sources = [];
  for (const { dir, module } of trees) {
    for (const name of scriptsIn(dir)) {
      sources.push({
        file: relative(root, join(dir, name)),
        source: readFileSync(join(dir, name), 'utf8'),
        module: typeof module === 'function' ? module(name) : module && !name.endsWith('.cjs'),
      });
    }
  }
  return scanSources(sources);
}

/** scanTrees over `{ file, source, module }` entries already read. */
export function scanSources(sources) {
  const features = new Map();
  const errors = [];
  for (const { file, source, module } of sources) {
    let result;
    try {
      result = scanSource(source, { module });
    } catch (error) {
      errors.push(`${file}: does not parse as ES${SYNTAX_TARGET}: ${error.message}`);
      continue;
    }
    for (const feature of result.syntax) if (!features.has(feature)) features.set(feature, { file, ...SYNTAX[feature] });
    for (const [apiName, api] of result.apis) if (!features.has(apiName)) features.set(apiName, { file, ...api });
  }
  const floor = {};
  for (const engine of ENGINES) {
    floor[engine] = { version: 0, by: undefined };
    for (const [name, entry] of features) {
      if (entry[engine] > floor[engine].version) floor[engine] = { version: entry[engine], by: name };
    }
  }
  return { files: sources.length, features, errors, floor };
}

/** Problems with `scan` against MINIMUMS, as messages; empty when it fits. */
export function check(scan, minimums = MINIMUMS) {
  const problems = [...scan.errors];
  for (const [name, entry] of scan.features) {
    for (const engine of ENGINES) {
      if (entry[engine] > minimums[engine]) {
        problems.push(`${name} (${entry.file}) needs ${engine} ${entry[engine]}; the declared minimum is ${minimums[engine]}`);
      }
    }
  }
  return problems;
}

/**
 * The shipped JavaScript: the package's two builds, the sip.js peer, and the
 * browser bundles, which carry sip.js inside (the IIFE is a classic script,
 * the other bundle an ES module).
 */
export function shippedTrees() {
  const trees = [
    { dir: join(root, 'dist', 'esm'), module: true },
    { dir: join(root, 'dist', 'cjs'), module: false },
    { dir: join(root, 'node_modules', 'sip.js', 'lib'), module: true },
    { dir: join(root, 'dist', 'browser'), module: (name) => name.includes('.esm.') },
  ];
  const missing = trees.filter(({ dir }) => !existsSync(dir)).map(({ dir }) => relative(root, dir));
  if (missing.length) throw new Error(`missing ${missing.join(', ')}: run npm ci, or npm run build`);
  return trees;
}

/** The support matrix rows docs/runtime-support.md and README.md carry. */
export function matrixRows(minimums = MINIMUMS) {
  const safari = minimums.safari.toFixed(1);
  return [
    `| Chrome | ${minimums.chromium} |`,
    `| Edge | ${minimums.chromium} |`,
    `| Firefox | ${minimums.firefox} |`,
    `| Safari (macOS) | ${safari} |`,
    `| Safari and WKWebView (iOS, iPadOS) | iOS ${safari} |`,
    `| Android System WebView | ${minimums.chromium} |`,
    `| Electron | ${electronFor(minimums.chromium)} |`,
  ];
}

if (isMainModule(import.meta.url)) {
  const scan = scanTrees(shippedTrees());
  for (const [name, entry] of [...scan.features].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`${name.padEnd(34)} chromium ${String(entry.chromium).padEnd(4)} firefox ${String(entry.firefox).padEnd(4)} safari ${String(entry.safari).padEnd(5)} ${entry.file}`);
  }
  for (const engine of ENGINES) {
    console.log(`floor: ${engine} ${scan.floor[engine].version} (${scan.floor[engine].by}); declared ${MINIMUMS[engine]}`);
  }
  const problems = check(scan);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length) process.exit(1);
  console.log('OK: the built package and sip.js fit the declared minimum runtimes');
}
