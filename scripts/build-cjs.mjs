// Compile the CommonJS build, code and declarations, into dist/cjs.
//
// tsc decides what "Node16" module output means from the nearest package.json
// above each SOURCE file: under a package whose "type" is "module" it emits
// ES module syntax, which is wrong for dist/cjs. The package's type has to
// stay "module" for dist/esm, so the CommonJS build is compiled from a copy
// of src/ placed in a throwaway directory that carries a "type": "commonjs"
// package.json of its own.
//
// The directory mirrors the repository: src/ in, dist/cjs/ out. The paths tsc
// writes into the source maps are relative, so they are already right when
// the output is copied to the real dist/cjs. The directory's name is unique
// to the run: two builds at once do not meet.
//
// The output lands under a package whose type is "module", where Node and
// TypeScript read .js and .d.ts as ES modules. So .js becomes .cjs, .d.ts
// becomes .d.cts, and what names those files follows: the relative
// specifiers, the debug comment and the source map's "file".

import { spawn } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// A sibling of src/, so that tsc finds node_modules above it. Git ignores it.
const staging = await mkdtemp(join(root, '.cjs-build-'));

try {
  await stage();
  await compile();
  await renameOutput(join(staging, 'dist', 'cjs'));
  await cp(join(staging, 'dist', 'cjs'), join(root, 'dist', 'cjs'), { recursive: true });
} catch (error) {
  console.error(`build-cjs: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await rm(staging, { recursive: true, force: true });
}

async function stage() {
  const base = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
  const overrides = JSON.parse(await readFile(join(root, 'tsconfig.cjs.json'), 'utf8'));
  // Merged here rather than through "extends". The relative paths in
  // tsconfig.cjs.json then mean the staged src/ and dist/.
  const config = {
    compilerOptions: { ...base.compilerOptions, ...overrides.compilerOptions },
    include: overrides.include,
  };

  await cp(join(root, 'src'), join(staging, 'src'), { recursive: true });
  await writeJson(join(staging, 'package.json'), { private: true, type: 'commonjs' });
  await writeJson(join(staging, 'tsconfig.json'), config);
}

async function compile() {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const code = await new Promise((resolve, reject) => {
    spawn(process.execPath, [tsc, '-p', join(staging, 'tsconfig.json')], { stdio: 'inherit' })
      .on('error', reject)
      .on('exit', resolve);
  });

  if (code !== 0) {
    throw new Error(`tsc exited with ${code}`);
  }
}

async function renameOutput(dir) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }

    const file = join(entry.parentPath, entry.name);
    if (file.endsWith('.js.map')) {
      const map = JSON.parse(await readFile(file, 'utf8'));
      map.file = map.file.replace(/\.js$/, '.cjs');
      await writeFile(file, JSON.stringify(map));
      await rename(file, file.replace(/\.js\.map$/, '.cjs.map'));
    } else if (file.endsWith('.js')) {
      const source = await readFile(file, 'utf8');
      await writeFile(
        file,
        source
          .replace(/(\brequire\((["']))(\.\.?\/[^"'\n]+)\.js\2\)/g, '$1$3.cjs$2)')
          .replace(/(\/\/# sourceMappingURL=\S+)\.js\.map$/, '$1.cjs.map'),
      );
      await rename(file, file.replace(/\.js$/, '.cjs'));
    } else if (file.endsWith('.d.ts')) {
      const source = await readFile(file, 'utf8');
      // `from './x.js'`, and `import('./x.js')` in an inferred type.
      await writeFile(file, source.replace(/(\b(?:from\s+|import\()(["']))(\.\.?\/[^"'\n]+)\.js\2/g, '$1$3.cjs$2'));
      await rename(file, file.replace(/\.d\.ts$/, '.d.cts'));
    }
  }
}

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}
