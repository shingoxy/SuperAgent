import { execFile, spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import {
  TEAM_MEMORY_API_VERSION,
  TEAM_MEMORY_MODE,
  TeamMemoryError,
  type TeamMemoryHealth,
  type TeamMemoryRuntimeConfig,
} from './team-memory-types.js';

const LOOPBACK_HOST = '127.0.0.1';

// 仅保留子进程运行所需的最小系统变量，明确排除 ZERO_HOME、代理和多余凭证
export function buildMinimalPythonEnv(
  baseEnv: NodeJS.ProcessEnv,
  extras: Readonly<Record<string, string>>,
): Record<string, string> {
  const allowKeys =
    process.platform === 'win32'
      ? [
          'SystemRoot',
          'SYSTEMROOT',
          'WINDIR',
          'COMSPEC',
          'PATH',
          'Path',
          'PATHEXT',
          'TEMP',
          'TMP',
          'USERPROFILE',
          'LOCALAPPDATA',
          'APPDATA',
          'HOMEDRIVE',
          'HOMEPATH',
          'PROCESSOR_ARCHITECTURE',
          'NUMBER_OF_PROCESSORS',
          'OS',
        ]
      : ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'];

  const env: Record<string, string> = {};
  for (const key of allowKeys) {
    const val = baseEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONUTF8 = '1';
  env.ZERO_MODE = TEAM_MEMORY_MODE;
  for (const [k, v] of Object.entries(extras)) {
    env[k] = v;
  }
  return env;
}

// 严格按 Windows 进程树仅终止由本管理器创建的子进程句柄，绝不按名称误杀
export async function killOwnedChildTree(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  const pid = child.pid;
  const exitPromise = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('exit', () => resolve());
  });

  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    await new Promise<void>((resolve) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 5_000 },
        () => resolve(),
      );
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // 进程可能已退出
    }
  }

  await Promise.race([
    exitPromise,
    new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
  ]);

  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略已退出
    }
  }
}

export interface LoopbackHttpResponse {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  readonly socketId?: unknown;
  readonly socketReusable?: boolean;
}

// 受控单连接回环 Agent：锁定时严禁新建 TCP 连接，确保 Bearer 只落在已完成 /health 校验的原连接上
export class StrictPinnedLoopbackAgent extends http.Agent {
  allowNewConnection = true;

  constructor() {
    super({ keepAlive: true, maxSockets: 1 });
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: import('node:stream').Duplex) => void,
  ): import('node:stream').Duplex | null | undefined {
    if (!this.allowNewConnection) {
      const err = new TeamMemoryError(
        'instance_mismatch',
        '已校验回环连接已断开，拒绝在未重新校验的新连接上发送凭证',
        { detail: 'verified_socket_closed' },
      );
      if (callback) {
        callback(err, undefined as unknown as import('node:stream').Duplex);
        return undefined;
      }
      throw err;
    }
    return (
      super.createConnection as unknown as (
        opts: http.ClientRequestArgs,
        cb?: (err: Error | null, stream: import('node:stream').Duplex) => void,
      ) => import('node:stream').Duplex | null | undefined
    )(options, callback);
  }
}

// 固定回环 127.0.0.1 请求：默认 agent=false 忽略环境代理；传入 expectedSocket 时强制校验复用原连接
export function requestLoopbackHttp(opts: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly agent?: http.Agent | false;
  readonly expectedSocket?: unknown;
  readonly signal?: AbortSignal;
}): Promise<LoopbackHttpResponse> {
  if (opts.signal?.aborted) {
    return Promise.reject(
      new TeamMemoryError('cancelled', '团队记忆请求已取消', {
        degraded: true,
        detail: 'aborted',
      }),
    );
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    return Promise.reject(
      new TeamMemoryError('misconfigured', `无效的回环端口: ${opts.port}`),
    );
  }
  if (!opts.path.startsWith('/')) {
    return Promise.reject(
      new TeamMemoryError('misconfigured', `无效的请求路径: ${opts.path}`),
    );
  }

  const reqHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) {
    reqHeaders['Content-Length'] = String(Buffer.byteLength(opts.body, 'utf8'));
  }

  return new Promise<LoopbackHttpResponse>((resolve, reject) => {
    let settled = false;
    let usedSocket: import('node:net').Socket | undefined = undefined;
    let onAbort: (() => void) | undefined;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (onAbort && opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      fn();
    };

    const req = http.request(
      {
        hostname: LOOPBACK_HOST,
        port: opts.port,
        path: opts.path,
        method: opts.method,
        agent: opts.agent ?? false,
        headers: reqHeaders,
        timeout: opts.timeoutMs,
      },
      (res) => {
        usedSocket = res.socket;
        const statusCode = res.statusCode ?? 0;
        // 严禁跟随重定向，避免将 Bearer 或探活流向未知地址
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          done(() =>
            reject(
              new TeamMemoryError(
                'protocol_error',
                `团队记忆服务返回重定向 (${statusCode})，已拒绝`,
                { status: statusCode, detail: 'redirect_rejected' },
              ),
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('error', (err) => {
          done(() =>
            reject(
              new TeamMemoryError('offline', `读取团队记忆响应失败: ${err.message}`, {
                degraded: true,
                detail: 'response_error',
              }),
            ),
          );
        });
        res.on('end', () => {
          const connHeader = String(res.headers.connection ?? '').toLowerCase();
          const socketReusable = Boolean(
            usedSocket &&
              !usedSocket.destroyed &&
              usedSocket.writable &&
              !usedSocket.writableEnded &&
              !usedSocket.readableEnded &&
              connHeader !== 'close',
          );
          done(() =>
            resolve({
              statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
              socketId: usedSocket,
              socketReusable,
            }),
          );
        });
      },
    );

    if (opts.expectedSocket !== undefined) {
      req.on('socket', (sock) => {
        if (sock !== opts.expectedSocket || sock.destroyed) {
          req.destroy(
            new TeamMemoryError(
              'instance_mismatch',
              '目标连接与 /health 已校验连接不一致，已中止发送凭证',
              { detail: 'verified_socket_mismatch' },
            ),
          );
        }
      });
    }

    req.on('timeout', () => {
      req.destroy();
      done(() =>
        reject(
          new TeamMemoryError('timeout', `连接团队记忆服务超时 (${opts.timeoutMs}ms)`, {
            degraded: true,
            detail: 'timeout',
          }),
        ),
      );
    });

    req.on('error', (err: Error & { code?: string }) => {
      if (err instanceof TeamMemoryError) {
        done(() => reject(err));
        return;
      }
      const detail =
        err.code === 'ECONNREFUSED' ? 'connection_refused' : err.code ?? 'network_error';
      done(() =>
        reject(
          new TeamMemoryError('offline', `团队记忆服务不可达 (${detail})`, {
            degraded: true,
            detail,
          }),
        ),
      );
    });

    if (opts.signal) {
      onAbort = () => {
        const cancelErr = new TeamMemoryError('cancelled', '团队记忆请求已取消', {
          degraded: true,
          detail: 'aborted',
        });
        req.destroy(cancelErr);
        done(() => reject(cancelErr));
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (opts.body !== undefined) {
      req.write(opts.body, 'utf8');
    }
    req.end();
  });
}

// 严格校验无认证 GET /health 返回体，任何缺字段/模式/协议/instanceId 错配均立即拒绝
export function validateTeamMemoryHealth(
  raw: unknown,
  expectedInstanceId: string,
): TeamMemoryHealth {
  if (!expectedInstanceId || !expectedInstanceId.trim()) {
    throw new TeamMemoryError(
      'misconfigured',
      '缺少预置的 teamMemory.instanceId，禁止向未知实例发送凭证',
      { detail: 'missing_instance_id' },
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TeamMemoryError('protocol_error', '健康检查响应不是合法 JSON 对象', {
      detail: 'invalid_health_payload',
    });
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  const apiVersion = obj.apiVersion;
  const instanceId = obj.instanceId;
  const runtimeInstanceId = obj.runtimeInstanceId;
  const status = obj.status;
  const ready = obj.ready;

  if (
    typeof mode !== 'string' ||
    typeof apiVersion !== 'string' ||
    typeof instanceId !== 'string' ||
    typeof runtimeInstanceId !== 'string' ||
    runtimeInstanceId.trim().length === 0 ||
    (status !== 'ok' && status !== 'unavailable') ||
    typeof ready !== 'boolean'
  ) {
    throw new TeamMemoryError('instance_mismatch', '健康检查缺少必要字段或类型不合法', {
      detail: 'invalid_health_fields',
    });
  }
  if (mode !== TEAM_MEMORY_MODE) {
    throw new TeamMemoryError('instance_mismatch', `服务模式不匹配: ${mode}`, {
      detail: 'mode_mismatch',
    });
  }
  if (apiVersion !== TEAM_MEMORY_API_VERSION) {
    throw new TeamMemoryError('instance_mismatch', `协议版本不匹配: ${apiVersion}`, {
      detail: 'api_version_mismatch',
    });
  }
  if (instanceId !== expectedInstanceId) {
    throw new TeamMemoryError('instance_mismatch', '团队记忆实例 ID 与预置值不一致', {
      detail: 'instance_id_mismatch',
    });
  }
  if (status !== 'ok' || !ready) {
    throw new TeamMemoryError('storage_unavailable', '团队记忆服务尚未就绪或存储不可用', {
      status: 503,
      detail: 'storage_unavailable',
      degraded: true,
    });
  }

  return {
    mode: TEAM_MEMORY_MODE,
    apiVersion: TEAM_MEMORY_API_VERSION,
    instanceId,
    runtimeInstanceId,
    status: 'ok',
    ready: true,
  };
}

export async function probeTeamMemoryHealth(
  port: number,
  expectedInstanceId: string,
  timeoutMs: number,
  opts: {
    readonly pinnedRuntimeInstanceId?: string | null;
    readonly agent?: http.Agent | false;
  } = {},
): Promise<TeamMemoryHealth> {
  const res = await requestLoopbackHttp({
    port,
    method: 'GET',
    path: '/health',
    timeoutMs,
    agent: opts.agent,
  });
  if (res.statusCode === 503) {
    throw new TeamMemoryError('storage_unavailable', '团队记忆服务返回 503', {
      status: 503,
      detail: 'storage_unavailable',
      degraded: true,
    });
  }
  if (res.statusCode !== 200) {
    throw new TeamMemoryError('instance_mismatch', `健康检查状态异常: HTTP ${res.statusCode}`, {
      status: res.statusCode,
      detail: 'unexpected_health_status',
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new TeamMemoryError('instance_mismatch', '健康检查响应不是有效 JSON（端口可能被其他服务占用）', {
      status: res.statusCode,
      detail: 'non_json_health',
    });
  }
  const health = validateTeamMemoryHealth(parsed, expectedInstanceId);
  if (
    opts.pinnedRuntimeInstanceId &&
    health.runtimeInstanceId !== opts.pinnedRuntimeInstanceId
  ) {
    throw new TeamMemoryError(
      'instance_mismatch',
      '运行实例标识 runtimeInstanceId 与受信任绑定值不一致，拒绝发送凭证',
      { detail: 'runtime_instance_id_mismatch' },
    );
  }
  return health;
}

// 在同一专用回环 Keep-Alive socket 上先做无认证 /health 校验；发 Bearer 前锁定连接，严禁新建未校验连接
export async function requestLoopbackVerified(opts: {
  readonly port: number;
  readonly expectedInstanceId: string;
  readonly pinnedRuntimeInstanceId?: string | null;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly agent: StrictPinnedLoopbackAgent;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly response: LoopbackHttpResponse;
  readonly health: TeamMemoryHealth;
  readonly sameSocketReused: boolean;
}> {
  if (opts.signal?.aborted) {
    throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
      degraded: true,
      detail: 'aborted',
    });
  }
  opts.agent.allowNewConnection = true;
  let healthRes: LoopbackHttpResponse;
  try {
    healthRes = await requestLoopbackHttp({
      port: opts.port,
      method: 'GET',
      path: '/health',
      headers: { Connection: 'keep-alive' },
      timeoutMs: opts.timeoutMs,
      agent: opts.agent,
      signal: opts.signal,
    });
  } catch (err) {
    const canRetryIdleReset =
      err instanceof TeamMemoryError &&
      err.code === 'offline' &&
      (err.detail === 'ECONNRESET' || err.detail === 'EPIPE' || /hang up/i.test(err.message));
    if (!canRetryIdleReset) throw err;
    // 仅在无认证 /health 遇到空闲复用连接被对端关闭时重探一次，仍未发送任何 Bearer 字节
    healthRes = await requestLoopbackHttp({
      port: opts.port,
      method: 'GET',
      path: '/health',
      headers: { Connection: 'keep-alive' },
      timeoutMs: opts.timeoutMs,
      agent: opts.agent,
      signal: opts.signal,
    });
  }
  if (healthRes.statusCode === 503) {
    throw new TeamMemoryError('storage_unavailable', '团队记忆服务返回 503', {
      status: 503,
      detail: 'storage_unavailable',
      degraded: true,
    });
  }
  if (healthRes.statusCode !== 200) {
    throw new TeamMemoryError('instance_mismatch', `健康检查状态异常: HTTP ${healthRes.statusCode}`, {
      status: healthRes.statusCode,
      detail: 'unexpected_health_status',
    });
  }
  let healthJson: unknown;
  try {
    healthJson = JSON.parse(healthRes.body);
  } catch {
    throw new TeamMemoryError('instance_mismatch', '健康检查响应不是有效 JSON', {
      status: healthRes.statusCode,
      detail: 'non_json_health',
    });
  }
  const health = validateTeamMemoryHealth(healthJson, opts.expectedInstanceId);
  if (
    opts.pinnedRuntimeInstanceId &&
    health.runtimeInstanceId !== opts.pinnedRuntimeInstanceId
  ) {
    throw new TeamMemoryError(
      'instance_mismatch',
      '运行实例标识 runtimeInstanceId 与受信任绑定值不一致，拒绝发送凭证',
      { detail: 'runtime_instance_id_mismatch' },
    );
  }

  const verifiedSocket = healthRes.socketId;
  const connHdr = String(healthRes.headers.connection ?? '').toLowerCase();
  const socketObj = verifiedSocket as import('node:net').Socket | undefined;
  const socketStillAlive = Boolean(
    verifiedSocket &&
      healthRes.socketReusable !== false &&
      connHdr !== 'close' &&
      socketObj &&
      !socketObj.destroyed &&
      socketObj.writable &&
      !socketObj.writableEnded &&
      !socketObj.readableEnded,
  );
  if (!socketStillAlive) {
    throw new TeamMemoryError(
      'instance_mismatch',
      '已校验回环连接已断开或声明关闭，拒绝在未重新校验的新连接上发送凭证',
      { detail: 'verified_socket_closed' },
    );
  }

  if (opts.signal?.aborted) {
    throw new TeamMemoryError('cancelled', '团队记忆请求已在发送凭证前取消', {
      degraded: true,
      detail: 'aborted',
    });
  }
  opts.agent.allowNewConnection = false;
  let response: LoopbackHttpResponse;
  try {
    response = await requestLoopbackHttp({
      port: opts.port,
      method: opts.method,
      path: opts.path,
      headers: opts.headers,
      body: opts.body,
      timeoutMs: opts.timeoutMs,
      agent: opts.agent,
      expectedSocket: verifiedSocket,
      signal: opts.signal,
    });
  } finally {
    opts.agent.allowNewConnection = true;
  }
  const sameSocketReused = Boolean(verifiedSocket && response.socketId === verifiedSocket);
  if (!sameSocketReused) {
    throw new TeamMemoryError(
      'instance_mismatch',
      '认证请求实际连接与已校验 /health 连接不一致',
      { detail: 'verified_socket_mismatch' },
    );
  }
  return { response, health, sameSocketReused };
}

// 单实例按需启动与探活管理器（仅管理本次创建的服务子进程句柄，支持绑定受信 runtimeInstanceId）
export class TeamMemoryProcessManager {
  private readonly config: TeamMemoryRuntimeConfig;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private ownedChild: ChildProcess | null = null;
  private ownedRuntimeInstanceId: string | null = null;
  private startingPromise: Promise<TeamMemoryHealth> | null = null;

  constructor(config: TeamMemoryRuntimeConfig, baseEnv: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.baseEnv = baseEnv;
  }

  get ownsProcess(): boolean {
    return Boolean(this.ownedChild && this.ownedChild.exitCode === null);
  }

  get ownedPid(): number | null {
    return this.ownedChild?.pid ?? null;
  }

  get effectivePinnedRuntimeId(): string | null {
    return this.config.pinnedRuntimeInstanceId ?? this.ownedRuntimeInstanceId;
  }

  assertOwnedProcessAlive(): void {
    if (this.ownedChild && this.ownedChild.exitCode !== null) {
      throw new TeamMemoryError('instance_mismatch', '受控自启的团队记忆进程已退出，拒绝信任同端口新进程', {
        detail: 'owned_process_exited',
      });
    }
  }

  async probe(agent?: http.Agent | false): Promise<TeamMemoryHealth> {
    if (!this.config.instanceId) {
      throw new TeamMemoryError(
        'misconfigured',
        '缺少预置 teamMemory.instanceId，拒绝探活发送凭证',
        { detail: 'missing_instance_id' },
      );
    }
    this.assertOwnedProcessAlive();
    return probeTeamMemoryHealth(
      this.config.port,
      this.config.instanceId,
      this.config.timeoutMs,
      { pinnedRuntimeInstanceId: this.effectivePinnedRuntimeId, agent },
    );
  }

  async ensureReady(): Promise<TeamMemoryHealth> {
    if (this.startingPromise) {
      return this.startingPromise;
    }
    const promise = this.ensureReadyInternal().finally(() => {
      if (this.startingPromise === promise) {
        this.startingPromise = null;
      }
    });
    this.startingPromise = promise;
    return promise;
  }

  private async ensureReadyInternal(): Promise<TeamMemoryHealth> {
    try {
      return await this.probe();
    } catch (err) {
      const canStart =
        err instanceof TeamMemoryError &&
        err.code === 'offline' &&
        err.detail === 'connection_refused' &&
        this.config.allowLocalStart;
      if (!canStart) {
        throw err;
      }
    }

    if (
      !this.config.pythonExecutable ||
      !this.config.teamRoot ||
      !path.isAbsolute(this.config.teamRoot)
    ) {
      throw new TeamMemoryError(
        'misconfigured',
        'allowLocalStart 已开启，但缺少 pythonExecutable 或绝对路径 teamRoot',
        { detail: 'invalid_launch_config' },
      );
    }

    const extras: Record<string, string> = {
      TEAM_ROOT: this.config.teamRoot,
      TEAM_PORT: String(this.config.port),
    };
    if (this.config.pythonPath) {
      extras.PYTHONPATH = this.config.pythonPath;
    }

    const child = spawn(
      this.config.pythonExecutable,
      [
        '-m',
        'zero_memory.team',
        'serve',
        '--root',
        this.config.teamRoot,
        '--port',
        String(this.config.port),
      ],
      {
        env: buildMinimalPythonEnv(this.baseEnv, extras),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      },
    );
    // 吞掉 stdout/stderr 管道以防缓冲区满阻塞，且绝不泄露至协议输出
    child.stdout?.resume();
    child.stderr?.resume();
    this.ownedChild = child;

    let spawnErrorMessage: string | null = null;
    child.once('error', (err) => {
      spawnErrorMessage = err.message;
    });
    child.once('exit', () => {
      if (this.ownedChild === child) {
        this.ownedChild = null;
      }
    });

    const deadline = Date.now() + this.config.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnErrorMessage !== null) {
        throw new TeamMemoryError('offline', `无法启动本地团队记忆服务: ${spawnErrorMessage}`, {
          degraded: true,
          detail: 'spawn_failed',
        });
      }
      try {
        const info = await this.probe();
        if (!this.ownedRuntimeInstanceId) {
          this.ownedRuntimeInstanceId = info.runtimeInstanceId;
        }
        return info;
      } catch (err) {
        if (err instanceof TeamMemoryError && err.code === 'instance_mismatch') {
          await this.stop();
          throw err;
        }
        if (child.exitCode !== null && child.exitCode !== 0) {
          throw new TeamMemoryError(
            'offline',
            `本地团队记忆服务提前退出 (code=${child.exitCode})`,
            { degraded: true, detail: 'process_exited' },
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
      }
    }

    await this.stop();
    throw new TeamMemoryError(
      'timeout',
      `等待本地团队记忆服务就绪超时 (${this.config.startupTimeoutMs}ms)`,
      { degraded: true, detail: 'startup_timeout' },
    );
  }

  async stop(): Promise<void> {
    const child = this.ownedChild;
    this.ownedChild = null;
    this.ownedRuntimeInstanceId = null;
    await killOwnedChildTree(child);
  }
}
