// Compile the CommonJS build into dist/cjs.
//
// tsc decides what "Node16" module output means from the nearest package.json
// above each SOURCE file: under a package whose "type" is "module" it emits
// ES module syntax, which is wrong for dist/cjs. The package's type has to
// stay "module" for dist/esm, so the CommonJS build is compiled from a copy
// of src/ placed in a throwaway directory that carries a "type": "commonjs"
// package.json of its own.
//
// The copy sits at the repository root's depth (a sibling of src/, dist/ and
// the rest), so the source paths tsc writes into the source maps stay the
// same shape as the ESM build's, and point back at real files.
//
// The output lands under a package whose type is "module", where Node would
// read every .js file as an ES module, so each compiled file is renamed to
// .cjs, and the debug comment and the relative require() targets inside
// them follow the rename.

import { spawn } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = join(root, 'dist', 'cjs');
// A sibling of src/, named so that nothing else uses it; it is removed
// before and after the build, and git ignores it.
const stagingName = '.cjs-build';
const staging = join(root, stagingName);

const base = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
const overrides = JSON.parse(await readFile(join(root, 'tsconfig.cjs.json'), 'utf8'));

await rm(staging, { recursive: true, force: true });
await mkdir(staging, { recursive: true });
await cp(join(root, 'src'), join(staging, 'src'), { recursive: true });
await writeFile(
  join(staging, 'package.json'),
  `${JSON.stringify({ private: true, type: 'commonjs' }, null, 2)}\n`,
);

// The base config is merged here rather than through "extends", so every
// path can be absolute and the staged config does not depend on where it
// sits relative to the repository.
const config = {
  compilerOptions: {
    ...base.compilerOptions,
    ...overrides.compilerOptions,
    rootDir: join(staging, 'src'),
    outDir,
  },
  include: [join(staging, 'src', '**', '*')],
};

await writeFile(join(staging, 'tsconfig.json'), `${JSON.stringify(config, null, 2)}\n`);

const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const code = await new Promise((resolve) => {
  spawn(process.execPath, [tsc, '-p', join(staging, 'tsconfig.json')], { stdio: 'inherit' })
    .on('exit', resolve);
});

await rm(staging, { recursive: true, force: true });

if (code !== 0) {
  console.error(`build-cjs: tsc exited with ${code}`);
  process.exit(1);
}

// Each compiled file moves from name.js to name.cjs; its source map, beside
// it, from name.js.map to name.cjs.map; the debug comment at the end of the
// file, the relative require() targets inside it and the map's own "file"
// field follow the rename.
//
// The scripts go first and are removed as they go, so the pass that takes
// the maps (matched on the whole ".js.map" suffix) cannot meet a script.
for (const file of await collect(outDir, (name) => name.endsWith('.js'))) {
  const renamed = `${file.slice(0, -3)}.cjs`;
  let source = await readFile(file, 'utf8');

  source = source.replace(/(require\((["']))(\.\.?\/[^"']+?)\.js\2\)/g, '$1$3.cjs$2)');
  source = source.replace(/\/\/# sourceMappingURL=(\S+)\.js\.map$/, '//# sourceMappingURL=$1.cjs.map');

  await writeFile(renamed, source);
  await rm(file);
}

for (const file of await collect(outDir, (name) => name.endsWith('.js.map'))) {
  const map = JSON.parse(await readFile(file, 'utf8'));
  map.file = `${map.file.slice(0, -3)}.cjs`;
  // The sources were compiled from the staged copy, which is gone by now.
  // The copy held src/ one level down (".cjs-build/src/x"), at the depth
  // the real src/ is at itself ("src/x"), so the staged pair is replaced by
  // "src" and the path then leads to the real file.
  map.sources = map.sources.map((source) => source.replace(`/${stagingName}/src/`, '/src/'));
  await writeFile(`${file.slice(0, -7)}.cjs.map`, JSON.stringify(map));
  await rm(file);
}

async function collect(dir, accept) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await collect(path, accept)));
    } else if (accept(entry.name)) {
      found.push(path);
    }
  }

  return found;
}
