// The scratch project for the live Claude tests, and its cleanup.
//
// Everything here that touches ~/.claude or ~/.claude.json takes a `home`
// parameter (default os.homedir()) so the offline tests can pass a temp dir.
// See the Machine safety exception in AGENTS.md: the cleanup removes only what
// the scratch project created, and never restores a whole file from a backup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// tests/live/scratch.ts sits two levels below the repository root.
const repoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

const HOOK_EVENTS = [
  'PermissionRequest',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'SessionEnd',
  'SubagentStop'
] as const;

const PROBE_AGENT = [
  '---',
  'name: probe',
  'description: Runs one tiny shell command when asked.',
  'tools: Bash',
  '---',
  'Run exactly the shell command you are given with the Bash tool, then report done.',
  ''
].join('\n');

// The arguments that start Claude in the scratch project. The permission mode is
// explicit so that the run does not depend on the user's own default mode.
export function claudeArgs(): string[] {
  return ['--model', 'haiku', '--setting-sources', 'project,local', '--permission-mode', 'default'];
}

export const HOOK_LOG_NAME = 'hook-events.log';

// A shell command for a hook that appends `<epoch ms> <hook_event_name>` to
// `logFile`. It reads stdin as JSON and writes no other field. It never fails and
// prints nothing. The script sits inside double quotes for the shell and inside a
// JSON string in settings.json, so it uses single quotes and no `$`, backtick or
// backslash.
export function hookLogCommand(logFile: string): string {
  const script = [
    "let s='';",
    "process.stdin.on('error',()=>{});",
    "process.stdin.on('data',c=>{s+=c});",
    "process.stdin.on('end',()=>{try{",
    'const n=JSON.parse(s).hook_event_name;',
    "const ok=typeof n==='string'&&n.length>0&&!/[^A-Za-z]/.test(n);",
    "require('fs').appendFileSync(process.argv[1],Date.now()+' '+(ok?n:'?')+String.fromCharCode(10))",
    '}catch(e){}})'
  ].join('');
  return `node -e "${script}" "${logFile}"`;
}

export interface Scratch {
  dir: string;
  id: string;
  cleanup(): Promise<void>;
  assertNoTraces(): void;
}

export interface CreateScratchOptions {
  forwarderUrl: string;
  home?: string;
}

// Claude names a project's folder under ~/.claude/projects/ after its absolute
// path, with every non-alphanumeric character replaced by a dash.
export function encodeProjectPath(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, '-');
}

export async function createScratch(opts: CreateScratchOptions): Promise<Scratch> {
  const home = opts.home ?? os.homedir();
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-monitor-live-'));
  const id = path.basename(dir);

  const forwarder = path.join(repoRoot, 'scripts', 'agent-hook-forwarder.mjs');
  const command = `node "${forwarder}" claude "${opts.forwarderUrl}"`;
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    const entries: unknown[] = [{ type: 'command', command, timeout: event === 'PermissionRequest' ? 600 : 5 }];
    // Every event except PermissionRequest also logs its name, for the failure report.
    if (event !== 'PermissionRequest') {
      entries.push({ type: 'command', command: hookLogCommand(path.join(dir, HOOK_LOG_NAME)), timeout: 5 });
    }
    hooks[event] = [{ matcher: '*', hooks: entries }];
  }
  fs.mkdirSync(path.join(dir, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify({ hooks }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, '.claude', 'agents', 'probe.md'), PROBE_AGENT);

  return {
    dir,
    id,
    async cleanup(): Promise<void> {
      const errors: unknown[] = [];
      const step = (fn: () => void): void => {
        try {
          fn();
        } catch (error) {
          errors.push(error);
        }
      };
      step(() => {
        const folderName = encodeProjectPath(dir);
        // Only the scratch project's own folder, and only when it carries the id.
        if (!folderName.includes(id)) throw new Error(`refusing to delete a project folder without the scratch id: ${folderName}`);
        fs.rmSync(path.join(home, '.claude', 'projects', folderName), { recursive: true, force: true });
      });
      step(() => {
        removeProjectEntry(path.join(home, '.claude.json'), dir);
      });
      step(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      });
      if (errors.length > 0) throw errors[0];
    },
    assertNoTraces(): void {
      const problems: string[] = [];
      const projectsDir = path.join(home, '.claude', 'projects');
      if (fs.existsSync(projectsDir)) {
        for (const name of fs.readdirSync(projectsDir)) {
          if (name.includes(id)) problems.push(`projects/ still has an entry for the scratch id: ${name}`);
        }
      }
      const claudeJson = path.join(home, '.claude.json');
      if (fs.existsSync(claudeJson)) {
        const text = fs.readFileSync(claudeJson, 'utf8');
        if (text.includes(dir) || text.includes(id)) problems.push('.claude.json still mentions the scratch project');
      }
      if (fs.existsSync(dir)) problems.push(`the scratch dir still exists: ${dir}`);
      if (problems.length > 0) throw new Error(`Scratch traces left behind (${id}):\n- ${problems.join('\n- ')}`);
    }
  };
}

export interface RemoveProjectEntryHooks {
  // Runs after the temp file is written and before the size/mtime check.
  // Exists so tests can play the part of another writer. `attempt` starts at 1.
  beforeRename?(attempt: number): void;
}

const MAX_ATTEMPTS = 3;

// Deletes only `projects[projectPath]` from a ~/.claude.json-shaped file.
//
// Other Claude sessions write this file at the same time, so the write goes
// through a temp file plus rename, and only when the original's size and mtime
// are unchanged since the read. Otherwise the whole read-modify-write starts
// again, up to 3 attempts. It never restores the file from a backup. A write
// that lands between the check and the rename can still be lost.
export function removeProjectEntry(claudeJsonPath: string, projectPath: string, hooks: RemoveProjectEntryHooks = {}): boolean {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let before: fs.Stats;
    let text: string;
    try {
      before = fs.statSync(claudeJsonPath);
      text = fs.readFileSync(claudeJsonPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const parsed = JSON.parse(text) as { projects?: Record<string, unknown> };
    const projects = parsed.projects;
    if (!projects || typeof projects !== 'object' || !Object.prototype.hasOwnProperty.call(projects, projectPath)) {
      return false;
    }
    delete projects[projectPath];

    const tmp = path.join(path.dirname(claudeJsonPath), `.${path.basename(claudeJsonPath)}.${process.pid}.${attempt}.tmp`);
    const trailingNewline = text.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(tmp, `${JSON.stringify(parsed, null, detectIndent(text))}${trailingNewline}`, { mode: before.mode & 0o777 });
    try {
      fs.chmodSync(tmp, before.mode & 0o777);
      hooks.beforeRename?.(attempt);
      const now = fs.statSync(claudeJsonPath);
      if (now.size === before.size && now.mtimeMs === before.mtimeMs) {
        fs.renameSync(tmp, claudeJsonPath);
        return true;
      }
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    fs.rmSync(tmp, { force: true });
  }
  throw new Error(`could not remove the project entry from ${path.basename(claudeJsonPath)}: the file kept changing during ${MAX_ATTEMPTS} attempts`);
}

// The indent of the first indented line (so the rewrite changes only the removed
// entry), or 0 for a one-line file.
function detectIndent(text: string): string | number {
  const match = /^\{\r?\n([ \t]+)\S/.exec(text);
  return match ? match[1] : 0;
}
