import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendBridgeLog,
  resolveBridgeLogPath,
  sanitizeBridgeLogText,
} from '../../src/core/bridge-log.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bridge-log rotation and sanitization', () => {
  it('redacts tokens/credentials and truncates overly long error lines', () => {
    const raw =
      'HTTP 401 x-antigravity-csrf-token=secret-abc-999 Authorization=Bearer tok-xyz token="foo123" ' +
      'x'.repeat(280);
    const clean = sanitizeBridgeLogText(raw);
    expect(clean).not.toContain('secret-abc-999');
    expect(clean).not.toContain('tok-xyz');
    expect(clean).not.toContain('foo123');
    expect(clean).toContain('[REDACTED]');
    expect(clean.length).toBeLessThanOrEqual(240);
  });

  it('rotates bridge.log to bridge.log.1 once maxBytes is reached and stays fail-open on invalid paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-blog-'));
    tempDirs.push(dir);

    for (let i = 0; i < 6; i += 1) {
      const ok = appendBridgeLog(
        dir,
        {
          level: 'warn',
          source: 'watcher',
          event: `delivery_retry_${i}`,
          deliveryId: `bdlv-${i}`,
          direction: 'to_commander',
          status: 'pending',
          detail: 'target_busy:RUNNING csrf=mysecret',
        },
        { maxBytes: 300, nowIso: '2026-12-14T05:00:00Z' },
      );
      expect(ok).toBe(true);
    }

    const logPath = resolveBridgeLogPath(dir);
    const backupPath = `${logPath}.1`;
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.existsSync(backupPath)).toBe(true);
    const mainText = fs.readFileSync(logPath, 'utf8');
    const bakText = fs.readFileSync(backupPath, 'utf8');
    expect(mainText + bakText).not.toContain('mysecret');
    expect(mainText + bakText).toContain('[REDACTED]');

    // 当 dataDir 为已有普通文件导致 mkdir/append 失败时必须静默返回 false 而不抛异常
    const blockingFile = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'x', 'utf8');
    const failed = appendBridgeLog(blockingFile, {
      level: 'error',
      source: 'hook',
      event: 'hook_Stop_fail_open',
      detail: 'simulated failure',
    });
    expect(failed).toBe(false);
  });
});
