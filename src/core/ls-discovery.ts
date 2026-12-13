import fs from 'node:fs';
import path from 'node:path';

export interface ResolvedLsEndpoint {
  readonly address: string;
  readonly csrfToken: string;
  readonly source: 'env' | 'daemon_hub';
  readonly pid?: number;
  readonly lsVersion?: string;
}

export interface ResolveLsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly daemonDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly forceRefresh?: boolean;
  readonly verifyReachable?: boolean;
  readonly timeoutMs?: number;
}

interface CachedEndpoint {
  readonly endpoint: ResolvedLsEndpoint;
  readonly expiresAt: number;
}

interface HubMetadata {
  readonly pid: number;
  readonly httpPort: number;
  readonly csrfToken: string;
  readonly lsVersion?: string;
}

const CACHE_TTL_MS = 30_000;
const MAX_HUB_CANDIDATES = 15;
const HUB_FILE_PATTERN = /^hub_\d+\.json$/;

const endpointCache = new Map<string, CachedEndpoint>();

// 清除进程内 Language Server 端点缓存（测试或热重载时使用）
export function clearLsEndpointCache(): void {
  endpointCache.clear();
}

// 检查进程 PID 是否存活；Windows/POSIX 下无权限发信号（EPERM）同样视为存活
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function parseHubFile(filePath: string): HubMetadata | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      pid?: unknown;
      httpPort?: unknown;
      csrfToken?: unknown;
      lsVersion?: unknown;
    };
    const pid = typeof raw.pid === 'number' ? raw.pid : Number.NaN;
    const httpPort = typeof raw.httpPort === 'number' ? raw.httpPort : Number.NaN;
    const csrfToken = typeof raw.csrfToken === 'string' ? raw.csrfToken.trim() : '';
    const lsVersion = typeof raw.lsVersion === 'string' ? raw.lsVersion.trim() : undefined;
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) || httpPort <= 0 || !csrfToken) {
      return null;
    }
    return { pid, httpPort, csrfToken, lsVersion };
  } catch {
    return null;
  }
}

async function probeHubEndpoint(
  address: string,
  csrfToken: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`http://${address}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ pageSize: 1 }),
      signal: controller.signal,
    });
    return res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 解析当前可用的 Antigravity Language Server 地址与 CSRF Token：优先环境变量，缺失时自动探测 daemon/hub_*.json
export async function resolveLanguageServerEndpoint(
  opts: ResolveLsOptions = {},
): Promise<ResolvedLsEndpoint | null> {
  const env = opts.env ?? process.env;
  const envAddr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envCsrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (envAddr && envCsrf) {
    return {
      address: envAddr,
      csrfToken: envCsrf,
      source: 'env',
    };
  }

  const daemonDir = opts.daemonDir?.trim();
  if (!daemonDir || !fs.existsSync(daemonDir)) {
    return null;
  }

  const now = Date.now();
  if (!opts.forceRefresh) {
    const cached = endpointCache.get(daemonDir);
    if (
      cached &&
      cached.expiresAt > now &&
      (cached.endpoint.pid === undefined || isPidAlive(cached.endpoint.pid))
    ) {
      return cached.endpoint;
    }
  }

  let files: Array<{ readonly fullPath: string; readonly mtimeMs: number }> = [];
  try {
    files = fs
      .readdirSync(daemonDir)
      .filter((name) => HUB_FILE_PATTERN.test(name))
      .map((name) => {
        const fullPath = path.join(daemonDir, name);
        const stat = fs.statSync(fullPath);
        return { fullPath, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_HUB_CANDIDATES);
  } catch {
    return null;
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const verifyReachable = opts.verifyReachable !== false;
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 800);

  for (const item of files) {
    const hub = parseHubFile(item.fullPath);
    if (!hub) continue;
    if (!isPidAlive(hub.pid)) continue;

    const address = `127.0.0.1:${hub.httpPort}`;
    if (verifyReachable) {
      const ok = await probeHubEndpoint(address, hub.csrfToken, fetchFn, timeoutMs);
      if (!ok) continue;
    }

    const endpoint: ResolvedLsEndpoint = {
      address,
      csrfToken: hub.csrfToken,
      source: 'daemon_hub',
      pid: hub.pid,
      lsVersion: hub.lsVersion,
    };
    endpointCache.set(daemonDir, {
      endpoint,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    return endpoint;
  }

  endpointCache.delete(daemonDir);
  return null;
}
