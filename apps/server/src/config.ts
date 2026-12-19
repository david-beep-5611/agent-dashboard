import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { parseApprovalTimeoutMs } from './util/approvalTimeout.js';

if (existsSync('.env')) loadEnvFile('.env');

export const serverConfig = {
  host: process.env.AGENT_MONITOR_HOST ?? '127.0.0.1',
  port: Number(process.env.AGENT_MONITOR_PORT ?? 8787),
  token: process.env.AGENT_MONITOR_TOKEN ?? '',
  dataDir: process.env.AGENT_MONITOR_DATA_DIR ?? join(process.cwd(), '.agent-monitor'),
  pollMs: Number(process.env.AGENT_MONITOR_POLL_MS ?? 2500),
  // 0 关闭进程/提供商发现；hooks 仍然有效（系统测试和 e2e 测试使用）
  discovery: process.env.AGENT_MONITOR_DISCOVERY !== '0',
  // <= 0 表示永久保留，不清理历史
  historyDays: Number(process.env.AGENT_MONITOR_HISTORY_DAYS ?? 14),
  // How long a held approval hook waits for a dashboard decision before it is denied.
  // 0 (or negative) means no timeout: it waits until someone answers.
  approvalTimeoutMs: {
    claude: parseApprovalTimeoutMs(process.env.AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS, 0),
    // No OpenCode approval flow exists yet; this applies once one does.
    opencode: parseApprovalTimeoutMs(process.env.AGENT_MONITOR_OPENCODE_APPROVAL_TIMEOUT_MS, 0),
    grok: Number(process.env.AGENT_MONITOR_APPROVAL_TIMEOUT_MS ?? 570_000)
  }
};

mkdirSync(serverConfig.dataDir, { recursive: true });
