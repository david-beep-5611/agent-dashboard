// Runs the real scripts/agent-hook-forwarder.mjs as Claude Code would: payload on stdin,
// provider `claude`, the hook endpoint as the second argument.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const forwarderPath = join(repoRoot, 'scripts', 'agent-hook-forwarder.mjs');

export interface ForwarderResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ForwarderRun {
  done: Promise<ForwarderResult>;
  kill(signal?: NodeJS.Signals): void;
}

export function runForwarder(endpoint: string, payload: Record<string, unknown>): ForwarderRun {
  const env = { ...process.env };
  delete env.GROK_HOOK_EVENT;
  delete env.AGENT_MONITOR_TOKEN;

  const child = spawn(process.execPath, [forwarderPath, 'claude', endpoint], {
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

  const done = new Promise<ForwarderResult>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });

  // The forwarder may exit before it reads stdin (it never does on a normal run).
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(payload));

  return {
    done,
    kill(signal: NodeJS.Signals = 'SIGTERM'): void {
      child.kill(signal);
    }
  };
}
