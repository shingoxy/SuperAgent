import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_BRIDGE_LOG_MAX_BYTES = 512 * 1024;

export interface BridgeLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly source: 'watcher' | 'server' | 'hook';
  readonly event: string;
  readonly deliveryId?: string | null;
  readonly direction?: string | null;
  readonly triggerType?: string | null;
  readonly status?: string | null;
  readonly detail?: string | null;
}

export function resolveBridgeLogPath(dataDir: string): string {
  return path.join(dataDir, 'bridge.log');
}

// 脱敏并截断单条日志详情，绝不写入 CSRF Token、Bearer 凭证或完整私密消息原文
export function sanitizeBridgeLogText(raw: string): string {
  const collapsed = String(raw || '')
    .replace(/(x-antigravity-csrf-token\s*[:=]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]')
    .replace(/(Authorization\s*[:=]\s*Bearer\s+)[^\s,;'"&]+/gi, '$1[REDACTED]')
    .replace(/\b(csrf(?:_?token)?|token|secret|password|api_?key)\s*[:=]\s*(['"]?)[^\s,;'"&]+\2/gi, '$1=[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > 240 ? `${collapsed.slice(0, 237)}...` : collapsed;
}

// 写入单行结构化 bridge.log，达到阈值自动轮转为 bridge.log.1；严格 fail-open 不影响主流程与 Hook 放行
export function appendBridgeLog(
  dataDir: string,
  entry: BridgeLogEntry,
  opts: { readonly maxBytes?: number; readonly nowIso?: string } = {},
): boolean {
  try {
    const logPath = resolveBridgeLogPath(dataDir);
    const maxBytes = Math.max(256, opts.maxBytes ?? DEFAULT_BRIDGE_LOG_MAX_BYTES);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    try {
      const st = fs.statSync(logPath);
      if (st.size >= maxBytes) {
        const backupPath = `${logPath}.1`;
        fs.rmSync(backupPath, { force: true });
        fs.renameSync(logPath, backupPath);
      }
    } catch {
      // 文件不存在或暂不可读时继续追加新文件
    }

    const ts = opts.nowIso ?? new Date().toISOString();
    const parts = [
      `[${ts}]`,
      `[${entry.level.toUpperCase()}]`,
      `[${entry.source}]`,
      sanitizeBridgeLogText(entry.event),
      entry.deliveryId ? `delivery=${entry.deliveryId}` : null,
      entry.direction ? `dir=${entry.direction}` : null,
      entry.triggerType ? `trigger=${entry.triggerType}` : null,
      entry.status ? `status=${entry.status}` : null,
      entry.detail ? `detail="${sanitizeBridgeLogText(entry.detail)}"` : null,
    ].filter(Boolean);

    fs.appendFileSync(logPath, `${parts.join(' ')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
