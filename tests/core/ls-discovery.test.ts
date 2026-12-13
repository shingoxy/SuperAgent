import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearLsEndpointCache,
  isPidAlive,
  resolveLanguageServerEndpoint,
} from '../../src/core/ls-discovery.js';

const tempDirs: string[] = [];

function makeDaemonDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ls-disc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearLsEndpointCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Language Server auto-discovery', () => {
  it('prefers explicit env vars over daemon hub files', async () => {
    const daemonDir = makeDaemonDir();
    fs.writeFileSync(
      path.join(daemonDir, 'hub_49000.json'),
      JSON.stringify({ pid: process.pid, httpPort: 49000, csrfToken: 'hub-tok' }),
    );
    const fetchSpy = vi.fn();
    const resolved = await resolveLanguageServerEndpoint({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
        ANTIGRAVITY_CSRF_TOKEN: 'env-tok',
      },
      daemonDir,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(resolved).toEqual({
      address: '127.0.0.1:41234',
      csrfToken: 'env-tok',
      source: 'env',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('picks newest alive & reachable hub JSON, skipping dead PIDs and non-200 ports', async () => {
    const daemonDir = makeDaemonDir();
    const now = Date.now() / 1000;

    // 1. 死 PID 的最新文件：应被 isPidAlive 过滤
    const deadPath = path.join(daemonDir, 'hub_51001.json');
    fs.writeFileSync(
      deadPath,
      JSON.stringify({ pid: 999_999_999, httpPort: 51001, csrfToken: 'dead-tok' }),
    );
    fs.utimesSync(deadPath, now + 30, now + 30);

    // 2. 存活 PID 但端口返回 401（模拟 PID 复用或旧令牌失效）：应被探测跳过
    const stalePortPath = path.join(daemonDir, 'hub_51002.json');
    fs.writeFileSync(
      stalePortPath,
      JSON.stringify({ pid: process.pid, httpPort: 51002, csrfToken: 'stale-tok' }),
    );
    fs.utimesSync(stalePortPath, now + 20, now + 20);

    // 3. 存活且 ListConversations 返回 200 的有效文件
    const goodPath = path.join(daemonDir, 'hub_51003.json');
    fs.writeFileSync(
      goodPath,
      JSON.stringify({
        pid: process.pid,
        httpPort: 51003,
        csrfToken: 'good-tok',
        lsVersion: '2.40.0',
      }),
    );
    fs.utimesSync(goodPath, now + 10, now + 10);

    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(999_999_999)).toBe(false);

    const probedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      probedUrls.push(u);
      if (u.includes(':51002/')) {
        return new Response('unauthorized', { status: 401 });
      }
      if (u.includes(':51003/')) {
        return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const first = await resolveLanguageServerEndpoint({
      env: {},
      daemonDir,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(first).toEqual({
      address: '127.0.0.1:51003',
      csrfToken: 'good-tok',
      source: 'daemon_hub',
      pid: process.pid,
      lsVersion: '2.40.0',
    });
    expect(probedUrls).toHaveLength(2);

    // 命中共存缓存：不重复发 HTTP 探测
    const cached = await resolveLanguageServerEndpoint({
      env: {},
      daemonDir,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(cached?.address).toBe('127.0.0.1:51003');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // forceRefresh=true 时重新探测
    await resolveLanguageServerEndpoint({
      env: {},
      daemonDir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      forceRefresh: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
