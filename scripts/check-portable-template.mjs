import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

try {
  if (process.argv.length > 3) throw new Error('Usage: node scripts/check-portable-template.mjs [builder-root]');
  // Follow pnpm links and Windows junctions from the local CLI to its own dependency.
  const cli = realpathSync(resolve(process.argv[2] ?? project, 'node_modules/electron-builder/cli.js'));
  const manifest = createRequire(cli).resolve('app-builder-lib/package.json');
  const library = `app-builder-lib@${JSON.parse(read(manifest)).version}`;
  const templatePath = join(dirname(manifest), 'templates/nsis/portable.nsi');
  const template = read(templatePath);
  const settings = JSON.parse(read(join(project, 'package.json')));
  const patchPath = settings.pnpm.patchedDependencies[library];
  if (!patchPath) throw new Error(`No portable launcher patch is pinned for ${library} (${manifest}).`);
  // On this pinned builder, portable.useZip embeds the application with NSIS
  // File /r. The default 7z path stages a second full copy in TEMP on startup.
  if (settings.build.portable.useZip !== true || settings.build.portable.unpackDirName !== true
      || !template.includes('File /r "${APP_DIR_64}\\*.*"')) throw new Error('Expected direct extraction into a private portable directory.');

  // Compare the resulting lines of every hunk, including context around deletions.
  // Older shared installs have the same version and cleanup code but no startup lock.
  const blocks = read(join(project, patchPath)).split(/^@@ .*@@.*\n/m).slice(1).map(hunk =>
    hunk.split('\n').filter(line => /^[ +]/.test(line)).map(line => line.slice(1)).join('\n'));
  if (!blocks.some(block => block.includes('YunQiaoAI-portable-init.lock')) ||
      blocks.some(block => !block || !template.includes(block))) {
    throw new Error(`${templatePath} does not match ${patchPath}. Check the startup lock, quoted launch and private cleanup.`);
  }
  console.log(`Windows portable template verified (${library}): ${templatePath}`);
} catch (error) {
  console.error('Windows portable template check failed.', error.message);
  console.error('Leave shared node_modules and junctions intact. In a fresh checkout with its own dependencies, run pnpm install --frozen-lockfile (pnpm 9), then npm run package:win there.');
  process.exitCode = 1;
}
