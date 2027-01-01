import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResolvedPaths } from './types.js';

export interface PathOverrides {
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly projectsDir?: string;
  readonly summariesDbPath?: string;
  readonly brainDir?: string;
  readonly daemonDir?: string;
  readonly codexMemoriesV2Dir?: string;
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

// 从命令行参数提取 --data-dir / --data_dir 值
export function extractCliArgValue(
  argv: readonly string[],
  flagNames: readonly string[],
): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    for (const flag of flagNames) {
      if (arg.startsWith(`${flag}=`)) {
        const val = arg.slice(flag.length + 1).trim();
        if (val.length > 0) return val;
      } else if (arg === flag) {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          const val = next.trim();
          if (val.length > 0) return val;
        }
      }
    }
  }
  return undefined;
}

// 统一解析插件持久化数据目录与 Antigravity 只读数据源路径
export function resolvePaths(overrides: PathOverrides = {}): ResolvedPaths {
  const env = overrides.env ?? process.env;
  const argv = overrides.argv ?? process.argv.slice(2);
  const homeDir = overrides.homeDir ?? os.homedir();

  const cliDataDir = extractCliArgValue(argv, ['--data-dir', '--data_dir']);
  const envDataDir = env.PLUGIN_DATA?.trim() || undefined;
  const defaultDataDir = path.join(
    homeDir,
    '.gemini',
    'antigravity',
    'plugin_data',
    'superagent-deck',
  );
  const dataDir = path.resolve(overrides.dataDir ?? cliDataDir ?? envDataDir ?? defaultDataDir);

  const geminiDir = path.join(homeDir, '.gemini');
  const antigravityDir = path.join(geminiDir, 'antigravity');

  return {
    dataDir,
    superagentDbPath: path.join(dataDir, 'superagent.db'),
    hookLogPath: path.join(dataDir, 'hook-lifecycle.log'),
    projectsDir: path.resolve(overrides.projectsDir ?? path.join(geminiDir, 'config', 'projects')),
    summariesDbPath: path.resolve(
      overrides.summariesDbPath ?? path.join(antigravityDir, 'conversation_summaries.db'),
    ),
    brainDir: path.resolve(overrides.brainDir ?? path.join(antigravityDir, 'brain')),
    daemonDir: path.resolve(overrides.daemonDir ?? path.join(antigravityDir, 'daemon')),
    codexMemoriesV2Dir: path.resolve(
      overrides.codexMemoriesV2Dir ??
        path.join(homeDir, '.codex', 'memories_v2', 'rollout_summaries'),
    ),
  };
}

// 计算指定对话的 transcript.jsonl 路径
export function getTranscriptPath(brainDir: string, conversationId: string): string {
  if (!/^[\w-]+$/.test(conversationId)) throw new Error('无效的会话 ID');
  return path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

// 仅解码合法的 %XX 序列，避免畸形百分号抛出 URIError
function safeDecodePercent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

// 解码 file:/// URI（重点处理 Windows 盘符 %3A、中文、空格和 %26）
export function decodeFileUriToPath(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (!/^file:/i.test(trimmed)) return trimmed;

  let rest = trimmed.replace(/^file:\/\//i, '');
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice('localhost'.length);
  }

  // 判断是否为 UNC 路径（file://server/share/...）
  const isUnc = !rest.startsWith('/') && !/^[a-zA-Z](?::|%3A)/i.test(rest);
  const decoded = safeDecodePercent(rest);

  if (isUnc) {
    return `\\\\${decoded.replace(/\//g, '\\')}`;
  }

  // Windows 盘符形式：/d:/foo 或 d:/foo
  const winMatch = decoded.match(/^\/?([a-zA-Z]):(\/.*)?$/);
  if (winMatch) {
    const drive = winMatch[1]!.toUpperCase();
    const tail = (winMatch[2] ?? '/').replace(/\//g, '\\');
    return `${drive}:${tail}`;
  }

  return decoded;
}

// 规范化本地路径用于跨平台比较（统一斜杠，Windows 下忽略大小写与尾部斜杠）
export function normalizeFsPathForCompare(rawPath: string): string {
  const decoded = /^file:/i.test(rawPath) ? decodeFileUriToPath(rawPath) : rawPath;
  const unified = decoded.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!unified) return '';
  // Windows 盘符路径按大小写不敏感归一
  if (/^[a-zA-Z]:/.test(unified) || unified.startsWith('//')) {
    return unified.toLowerCase();
  }
  // Finder 和宿主项目 URI 可能使用不同的 Unicode 组合形式，仅用于匹配项目。
  return process.platform === 'darwin' ? unified.normalize('NFC') : unified;
}

// 解析 Antigravity 时间戳（兼容 "2026-12-13 02:21:44.4653419+00:00" 7 位小数秒）
export function parseAntigravityTimestamp(ts: string | null | undefined): number {
  if (!ts) return 0;
  const trimmed = ts.trim();
  if (!trimmed) return 0;
  // SQLite/Go 时间格式：把日期与时间之间的首个空格改为 T，并将超过 3 位的小数秒截断为毫秒
  const normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
    .replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

// 解析真实路径（穿透 Windows Junction / POSIX Symlink）判断模块是否作为 CLI 主入口直接执行
export function isDirectEntryModule(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (typeof argv1 !== 'string' || !argv1.trim()) return false;
  const resolveReal = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const entryReal = resolveReal(argv1);
  const moduleReal = resolveReal(fileURLToPath(metaUrl));
  return process.platform === 'win32'
    ? entryReal.toLowerCase() === moduleReal.toLowerCase()
    : entryReal === moduleReal;
}
