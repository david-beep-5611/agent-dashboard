// Boots the pieces an E1 test drives: the real server (tests/system/harness.ts), a Vite
// dev server on a free port whose VITE_API_BASE points at it, and headless Firefox
// (tests/e2e/bidi.ts). The setup mirrors tests/e2e/ui.e2e.test.ts.
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { startServer, waitFor, freePort, type RunningServer } from '../system/harness.js';
import { launchFirefox, type Browser } from './bidi.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export interface Stack {
  server: RunningServer;
  webBase: string;
  browser: Browser;
  // Closes Firefox, Vite and the server. Never throws.
  stop(): Promise<void>;
}

export async function startStack(env: Record<string, string> = {}): Promise<Stack> {
  const server = await startServer(env);
  let vite: ChildProcess | undefined;
  let browser: Browser | undefined;

  const stop = async (): Promise<void> => {
    if (browser) await browser.close().catch(() => {});
    await stopVite(vite);
    await server.stop().catch(() => {});
  };

  try {
    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    const viteBin = join(repoRoot, 'node_modules', '.bin', 'vite');
    const child = spawn(
      viteBin,
      ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort', 'apps/web'],
      {
        cwd: repoRoot,
        env: { ...process.env, VITE_API_BASE: server.baseUrl },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    vite = child;
    let viteOutput = '';
    child.stdout?.on('data', (chunk: Buffer) => { viteOutput += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { viteOutput += chunk.toString(); });

    await waitFor(async () => {
      try {
        const res = await fetch(`${webBase}/`);
        return res.status === 200 ? true : undefined;
      } catch {
        return undefined;
      }
    }, 30000).catch(() => {
      throw new Error(`vite did not serve ${webBase}/ within 30s.\n--- vite output ---\n${viteOutput}`);
    });

    browser = await launchFirefox();
    return { server, webBase, browser, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function stopVite(vite: ChildProcess | undefined): Promise<void> {
  if (!vite || vite.exitCode !== null || vite.signalCode !== null) return;
  vite.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => vite.once('exit', () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))
  ]);
  if (!exited) vite.kill('SIGKILL');
}
