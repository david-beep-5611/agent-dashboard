export type OpencodeCommandKind = 'tui' | 'host' | 'ignore';

// The one place that changes with the OpenCode version (from `opencode --help`, v2.6.1, plus older names).
export const OPENCODE_SUBCOMMANDS: Readonly<Record<string, OpencodeCommandKind>> = {
  mini: 'tui',
  attach: 'tui',
  serve: 'host',
  run: 'host',
  acp: 'host',
  web: 'host',
  upgrade: 'ignore',
  update: 'ignore',
  uninstall: 'ignore',
  api: 'ignore',
  debug: 'ignore',
  auth: 'ignore',
  mcp: 'ignore',
  plugin: 'ignore',
  models: 'ignore',
  stats: 'ignore',
  session: 'ignore',
  service: 'ignore',
  reload: 'ignore',
  machine: 'ignore',
  pair: 'ignore'
};

// Processes that merely mention "opencode" without being an opencode command.
const EXCLUSION_RE = /agent-monitor|agent-hook-forwarder|rg\s+.*opencode|ps\s+-eo|which\s+opencode/i;

// Flags that consume the next token as their value.
const VALUE_FLAGS = new Set(['-s', '--session', '-p', '--prompt', '--server', '--log-level']);

export function classifyOpencodeCommand(command: string): OpencodeCommandKind {
  if (EXCLUSION_RE.test(command)) return 'ignore';

  const tokens = command.trim().split(/\s+/);
  const executable = tokens[0] ?? '';
  if (executable !== 'opencode' && !executable.endsWith('/bin/opencode')) return 'ignore';

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];

    if (
      token === '--help' ||
      token === '-h' ||
      token === '--version' ||
      token === '-v' ||
      token === '--completions' ||
      token.startsWith('--completions=')
    ) {
      return 'ignore';
    }

    if (VALUE_FLAGS.has(token)) {
      i++; // separate value token: skip it too
      continue;
    }

    if (
      token.startsWith('--session=') ||
      token.startsWith('--prompt=') ||
      token.startsWith('--server=') ||
      token.startsWith('--log-level=')
    ) {
      continue; // --flag=value form: skip only this token
    }

    if (token.startsWith('-')) continue; // other flag

    return OPENCODE_SUBCOMMANDS[token] ?? 'tui';
  }

  return 'tui';
}

export function sessionIdFromCommand(command: string): string | undefined {
  const match = command.match(/(?:^|\s)(?:-s|--session)\s+(ses_[A-Za-z0-9]+)\b/i);
  return match ? match[1] : undefined;
}
