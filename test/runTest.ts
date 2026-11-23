import * as fs from 'fs';
import * as path from 'path';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import { annotateFailure } from './annotate';

// The folders @vscode/test-electron unpacks a numbered release into, such as
// vscode-win32-x64-archive-1.147.0. Insiders folders end in "insiders", so they never match.
const RELEASE_DIR = /^vscode-(?<platform>[a-z0-9-]+)-(?<version>[0-9.]+)$/;

/**
 * The tests run the latest stable VS Code, and each new release unpacks into a folder of its
 * own, about 1 GB, beside the earlier ones, which are never used again. Delete the earlier
 * releases for this platform, keeping the one about to run.
 */
async function pruneOlderReleases(cachePath: string, vscodeExecutablePath: string): Promise<void> {
  const current = path.relative(cachePath, vscodeExecutablePath).split(path.sep)[0];
  const platform = RELEASE_DIR.exec(current)?.groups?.platform;
  if (!platform) return;
  const entries = await fs.promises.readdir(cachePath).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry === current || RELEASE_DIR.exec(entry)?.groups?.platform !== platform) continue;
    try {
      await fs.promises.rm(path.join(cachePath, entry), { recursive: true, force: true, maxRetries: 3 });
      console.log(`Removed an older test copy of VS Code: ${entry}`);
    } catch (err) {
      // A copy still running elsewhere can hold its files open; the next run tries again.
      console.warn(`Could not remove the older test copy of VS Code in ${entry}:`, err);
    }
  }
}

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '..');
  const cachePath = path.join(extensionDevelopmentPath, '.vscode-test');
  try {
    const vscodeExecutablePath = await downloadAndUnzipVSCode({ cachePath, extensionDevelopmentPath });
    await pruneOlderReleases(cachePath, vscodeExecutablePath);
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath: path.resolve(__dirname, 'suite', 'index'),
      launchArgs: [path.join(extensionDevelopmentPath, 'samples'), '--disable-extensions', '--disable-workspace-trust'],
    });
  } catch (err) {
    console.error('Extension tests failed:', err);
    // Also when VS Code couldn't be downloaded or started, before any test ran.
    annotateFailure('VS Code integration tests', err);
    process.exit(1);
  }
}

void main();
