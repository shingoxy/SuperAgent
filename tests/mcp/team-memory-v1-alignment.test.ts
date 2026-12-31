import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildMinimalPythonEnv,
  killOwnedChildTree,
  probeTeamMemoryHealth,
  requestLoopbackHttp,
} from '../../src/core/team-memory-process.js';
import {
  createScopedRequestGate,
  createTeamMemoryService,
} from '../../src/core/team-memory.js';
import {
  TEAM_MEMORY_API_VERSION,
  TEAM_MEMORY_MODE,
  type TeamMemoryClientCapabilities,
  type TeamMemoryHealth,
  type TeamMemoryRecord,
  type TeamMemoryReferences,
} from '../../src/core/team-memory-types.js';
import { createSuperAgentServer } from '../../src/mcp/server.js';
import type { ProjectInfo } from '../../src/core/types.js';

const ZM_REPO = 'E:\\ZeroMemory';
const ZM_PYTHON = path.join(ZM_REPO, '.venv', 'Scripts', 'python.exe');
const ZM_PYTHONPATH = path.join(ZM_REPO, 'src');
const HAS_ZM_VENV =
  fs.existsSync(ZM_PYTHON) && fs.existsSync(path.join(ZM_PYTHONPATH, 'zero_memory', 'team.py'));

const sha256Hex = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

const randomToken = (): string => crypto.randomBytes(32).toString('base64url');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function isPortListening(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}

async function pickFreeLoopbackPort(preferred = 18781): Promise<number> {
  if (!(await isPortListening(preferred))) return preferred;
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('no port')); return; }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

async function runPython(
  args: readonly string[],
  envExtras: Readonly<Record<string, string>>,
  timeoutMs = 15_000,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      ZM_PYTHON,
      [...args],
      {
        env: buildMinimalPythonEnv(process.env, { PYTHONPATH: ZM_PYTHONPATH, ...envExtras }),
        windowsHide: true,
        timeout: timeoutMs,
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'string') {
          reject(err);
          return;
        }
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err ? 1 : 0;
        resolve({ code: exitCode, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function startTeamServer(
  teamRoot: string,
  port: number,
  instanceId: string,
): Promise<{ readonly child: ChildProcess; readonly health: TeamMemoryHealth }> {
  const child = spawn(
    ZM_PYTHON,
    ['-m', 'zero_memory.team', 'serve', '--root', teamRoot, '--port', String(port)],
    {
      env: buildMinimalPythonEnv(process.env, {
        PYTHONPATH: ZM_PYTHONPATH,
        TEAM_ROOT: teamRoot,
        TEAM_PORT: String(port),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    },
  );
  child.stdout?.resume();
  child.stderr?.resume();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`ZeroMemory serve exited early: code=${child.exitCode}`);
    }
    try {
      const health = await probeTeamMemoryHealth(port, instanceId, 1000);
      return { child, health };
    } catch {
      await sleep(150);
    }
  }
  await killOwnedChildTree(child);
  throw new Error('ZeroMemory serve startup timeout');
}

async function rawTeamCall<T = Record<string, unknown>>(
  port: number,
  method: 'GET' | 'POST',
  route: string,
  token?: string | null,
  body?: unknown,
): Promise<{ readonly status: number; readonly data: T }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  const res = await requestLoopbackHttp({
    port,
    method,
    path: route,
    headers,
    body: payload,
    timeoutMs: 3_000,
  });
  return { status: res.statusCode, data: JSON.parse(res.body) as T };
}

function createDeckFixture(deckProjectA: string, deckProjectB: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-deck-tm-v1-'));
  const dataDir = path.join(root, 'plugin_data');
  const projectsDir = path.join(root, 'projects');
  const summariesDbPath = path.join(root, 'conversation_summaries.db');
  const brainDir = path.join(root, 'brain');
  const daemonDir = path.join(root, 'daemon');
  const codexMemoriesV2Dir = path.join(root, 'codex_v2');

  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(codexMemoriesV2Dir, { recursive: true });

  fs.writeFileSync(
    path.join(projectsDir, 'proj-a.json'),
    JSON.stringify({
      id: deckProjectA,
      name: 'DemoA',
      projectResources: { resources: [{ folderUri: 'file:///d%3A/Projects/DemoA' }] },
    }),
  );
  fs.writeFileSync(
    path.join(projectsDir, 'proj-b.json'),
    JSON.stringify({
      id: deckProjectB,
      name: 'DemoB',
      projectResources: { resources: [{ folderUri: 'file:///d%3A/Projects/DemoB' }] },
    }),
  );
  fs.writeFileSync(
    path.join(daemonDir, 'hub_59997.json'),
    JSON.stringify({ pid: process.pid, httpPort: 59997, csrfToken: 'v1-fixture-ls', lsVersion: '2.40.0' }),
  );

  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "", source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0, battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "", not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false, last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1, app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob, group_id text NOT NULL DEFAULT ""
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED,
      last_step_created_at UNINDEXED, archived UNINDEXED, user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED, title, workspace, project, user_body, agent_body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
  db.close();

  return { root, dataDir, projectsDir, summariesDbPath, brainDir, daemonDir, codexMemoriesV2Dir };
}

function assertNoTokenLeak(serialized: string, tokens: readonly string[]): void {
  for (const tok of tokens) {
    if (tok && serialized.includes(tok)) {
      throw new Error('token leaked into v1-draft alignment evidence');
    }
  }
}

describe.skipIf(!HAS_ZM_VENV)('ZeroMemory Team Memory v1-draft frozen contract alignment', () => {
  const ownedChildren: ChildProcess[] = [];
  const tempDirs: string[] = [];

  afterAll(async () => {
    while (ownedChildren.length > 0) {
      await killOwnedChildTree(ownedChildren.pop()!);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      for (let i = 0; i < 5; i += 1) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(150); }
      }
    }
  });

  it(
    'covers Z-01..Z-06, B03/B06/B08, C06/C09, D06/D07/D10/D12 against real isolated ZeroMemory and Deck entries',
    async () => {
      const teamRoot = path.join(os.tmpdir(), `zm-antigravity-v1-${crypto.randomUUID().replaceAll('-', '')}`);
      tempDirs.push(teamRoot);
      const port = await pickFreeLoopbackPort(18781);
      const deckProjectA = 'proj-v1-demo-a';
      const deckProjectB = 'proj-v1-demo-b';
      const projects: ProjectInfo[] = [
        {
          id: deckProjectA,
          name: 'DemoA',
          folderPaths: ['D:\\Projects\\DemoA'],
          folderUris: ['file:///d%3A/Projects/DemoA'],
          isSystem: false,
          isOutsideProject: false,
        },
        {
          id: deckProjectB,
          name: 'DemoB',
          folderPaths: ['D:\\Projects\\DemoB'],
          folderUris: ['file:///d%3A/Projects/DemoB'],
          isSystem: false,
          isOutsideProject: false,
        },
      ];

      const tokens = {
        reader: randomToken(),
        writer: randomToken(),
        readerBoth: randomToken(),
        reviewerNoRead: randomToken(),
        readAndReview: randomToken(),
        hubProposeOnly: randomToken(),
        hubRevocableReview: randomToken(),
        author: randomToken(),
        shengou: randomToken(),
      };
      const allSecrets = Object.values(tokens);

      const initRes = await runPython(
        ['-m', 'zero_memory.team', 'init', '--root', teamRoot],
        { TEAM_ROOT: teamRoot, TEAM_PORT: String(port) },
      );
      expect(initRes.code, initRes.stderr).toBe(0);
      const instanceId = fs.readFileSync(path.join(teamRoot, 'instance'), 'utf8').trim();

      const buildClients = (hubCanReview: boolean) => ({
        [sha256Hex(tokens.reader)]: {
          principal: 'zhiqiu-reader',
          grants: [{ spaceId: 'antigravity', projectScope: ['demo-a'], capabilities: ['read'] }],
        },
        [sha256Hex(tokens.readerBoth)]: {
          principal: 'zhiqiu-reader-ab',
          grants: [{ spaceId: 'antigravity', projectScope: ['demo-a', 'demo-b'], capabilities: ['read'] }],
        },
        [sha256Hex(tokens.writer)]: {
          principal: 'zhiqiu-writer',
          grants: [{ spaceId: 'antigravity', projectScope: ['demo-a'], capabilities: ['propose'] }],
        },
        [sha256Hex(tokens.reviewerNoRead)]: {
          principal: 'fixture-rev-noread',
          grants: [{ spaceId: 'antigravity', projectScope: ['demo-a'], capabilities: ['review'] }],
        },
        [sha256Hex(tokens.readAndReview)]: {
          principal: 'fixture-read-rev',
          grants: [{ spaceId: 'antigravity', projectScope: ['demo-a'], capabilities: ['read', 'review'] }],
        },
        [sha256Hex(tokens.hubProposeOnly)]: {
          principal: 'fixture-hub-prop',
          grants: [{ spaceId: 'hub', projectScope: ['demo-a'], capabilities: ['propose'] }],
        },
        [sha256Hex(tokens.hubRevocableReview)]: {
          principal: 'fixture-hub-rev-opt',
          grants: [
            {
              spaceId: 'hub',
              projectScope: ['demo-a'],
              capabilities: hubCanReview ? ['propose', 'review'] : ['propose'],
            },
          ],
        },
        [sha256Hex(tokens.author)]: {
          principal: 'fixture-author',
          grants: [
            { spaceId: 'antigravity', projectScope: '*', capabilities: ['propose', 'sensitive'] },
            { spaceId: 'codex', projectScope: ['demo-a'], capabilities: ['propose'] },
            { spaceId: 'dsh', projectScope: ['demo-a'], capabilities: ['propose'] },
            { spaceId: 'muse', projectScope: ['demo-a'], capabilities: ['propose'] },
            { spaceId: 'hub', projectScope: ['demo-a'], capabilities: ['propose'] },
          ],
        },
        [sha256Hex(tokens.shengou)]: {
          principal: 'shengou',
          grants: [
            { spaceId: 'antigravity', projectScope: '*', capabilities: ['read', 'review', 'human', 'revoke', 'sensitive'] },
            { spaceId: 'codex', projectScope: ['demo-a'], capabilities: ['read', 'review', 'human', 'revoke', 'sensitive'] },
            { spaceId: 'dsh', projectScope: ['demo-a'], capabilities: ['read', 'review', 'human', 'revoke', 'sensitive'] },
            { spaceId: 'muse', projectScope: ['demo-a'], capabilities: ['read', 'review', 'human', 'revoke', 'sensitive'] },
            { spaceId: 'hub', projectScope: ['demo-a'], capabilities: ['read', 'review', 'human', 'revoke', 'sensitive'] },
          ],
        },
      });
      fs.writeFileSync(path.join(teamRoot, 'clients.json'), JSON.stringify(buildClients(true), null, 2), 'utf8');

      const s1 = await startTeamServer(teamRoot, port, instanceId);
      ownedChildren.push(s1.child);
      expect(s1.health.mode).toBe(TEAM_MEMORY_MODE);
      expect(s1.health.apiVersion).toBe(TEAM_MEMORY_API_VERSION);

      const readerCaps = await rawTeamCall<TeamMemoryClientCapabilities>(port, 'GET', '/team/v1/capabilities', tokens.reader);
      expect(readerCaps.status).toBe(200);

      // ==================== Z-01: Proposal 跨字段约束 (422) & 合法字段 ====================
      const z01Cases = [
        {
          name: 'engineering_evidence missing evidenceRefs',
          body: {
            memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-bad-ev',
            type: 'lesson_learned', sourceAgent: 'zhiqiu', source: 'engineering_evidence',
            evidenceRefs: [], content: 'missing evidence',
          },
        },
        {
          name: 'human_decision_log missing projectId',
          body: {
            memorySpaceId: 'antigravity', projectId: null, requestId: 'z01-bad-hdl-p',
            type: 'human_decision_log', sourceAgent: 'zhiqiu', taskId: 't-1', content: 'missing project',
          },
        },
        {
          name: 'human_decision_log missing taskId',
          body: {
            memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-bad-hdl-t',
            type: 'human_decision_log', sourceAgent: 'zhiqiu', content: 'missing task',
          },
        },
        {
          name: 'supersedes without expectedVersion',
          body: {
            memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-bad-sup-1',
            type: 'lesson_learned', sourceAgent: 'zhiqiu', supersedes: '0123456789abcdef0123456789abcdef', content: 'pair 1',
          },
        },
        {
          name: 'expectedVersion without supersedes',
          body: {
            memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-bad-sup-2',
            type: 'lesson_learned', sourceAgent: 'zhiqiu', expectedVersion: 1, content: 'pair 2',
          },
        },
        {
          name: 'validTo <= validFrom',
          body: {
            memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-bad-int',
            type: 'lesson_learned', sourceAgent: 'zhiqiu',
            validFrom: '2026-12-31T10:00:00Z', validTo: '2026-12-31T09:00:00Z', content: 'bad interval',
          },
        },
      ];
      const z01Results: Array<{ name: string; status: number; detail: unknown }> = [];
      for (const tc of z01Cases) {
        const res = await rawTeamCall<{ detail?: string }>(port, 'POST', '/team/v1/propose', tokens.writer, tc.body);
        expect(res.status, `${tc.name}: ${JSON.stringify(res.data)}`).toBe(422);
        z01Results.push({ name: tc.name, status: res.status, detail: res.data.detail });
      }
      const validDecision = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/propose', tokens.writer, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'z01-ok-hdl',
        type: 'human_decision_log', sourceAgent: 'zhiqiu', sourceModel: 'gemini-v1-a',
        sourceThreadId: 'thread-v1-1', taskId: 'task-v1-1', content: '合成决策记录与原因',
      });
      expect(validDecision.status, JSON.stringify(validDecision.data)).toBe(200);
      expect(validDecision.data.sourceThreadId).toBe('thread-v1-1');
      expect(validDecision.data.taskId).toBe('task-v1-1');

      // 准备样本（含 global、demo-a、demo-b、敏感项、四跨空间）
      const seedConfirmed = async (
        spaceId: string,
        projectId: string | null,
        reqPrefix: string,
        content: string,
        extra: Record<string, unknown> = {},
      ): Promise<TeamMemoryRecord> => {
        const p = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/propose', tokens.author, {
          memorySpaceId: spaceId, projectId, requestId: `${reqPrefix}-p`,
          type: extra.type ?? 'lesson_learned', source: 'engineering_evidence',
          sourceAgent: 'zhiqiu', sourceModel: extra.sourceModel ?? 'synthetic-v1',
          evidenceRefs: [`fixture:${reqPrefix}`], content,
          ...extra,
        });
        expect(p.status, JSON.stringify(p.data)).toBe(200);
        const c = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/decide', tokens.shengou, {
          memorySpaceId: spaceId, projectId, requestId: `${reqPrefix}-c`,
          memoryId: p.data.memoryId, expectedVersion: 1, action: 'confirm',
          reason: '合成人审（v1-draft 对齐）', humanConfirmed: true,
        });
        expect(c.status, JSON.stringify(c.data)).toBe(200);
        return c.data;
      };

      const memGlobal = await seedConfirmed('antigravity', null, 'v1-global', 'V1_GLOBAL_RULE 复位公共规范');
      const memDemoA = await seedConfirmed('antigravity', 'demo-a', 'v1-demo-a', 'V1_DEMOA_FACT 复位校验读 0xF454');
      const memDemoB = await seedConfirmed('antigravity', 'demo-b', 'v1-demo-b', 'V1_DEMOB_SECRET 项目 B 隔离样本');
      const memSensitive = await seedConfirmed('antigravity', 'demo-a', 'v1-sens', 'V1_SENSITIVE_ONLY', { sensitive: true });
      await seedConfirmed('codex', 'demo-a', 'v1-cx', 'V1_SPACE_CODEX');
      await seedConfirmed('dsh', 'demo-a', 'v1-dsh', 'V1_SPACE_DSH');
      await seedConfirmed('muse', 'demo-a', 'v1-muse', 'V1_SPACE_MUSE');
      await seedConfirmed('hub', 'demo-a', 'v1-hub', 'V1_SPACE_HUB', { type: 'engineering_rule' });

      // ==================== B03: 四个跨空间均返回 403 ====================
      const crossSpaceStatuses: Record<string, number> = {};
      for (const sp of ['codex', 'dsh', 'muse', 'hub'] as const) {
        const res = await rawTeamCall(port, 'POST', '/team/v1/search', tokens.reader, {
          memorySpaceId: sp, projectId: 'demo-a',
        });
        expect(res.status, `space ${sp}`).toBe(403);
        crossSpaceStatuses[sp] = res.status;
      }

      // ==================== Z-02 / B06: versions & list 权限语义 ====================
      const listNoReview = await rawTeamCall(port, 'POST', '/team/v1/list', tokens.reader, {
        memorySpaceId: 'antigravity', projectId: 'demo-a',
      });
      expect(listNoReview.status).toBe(403);
      const verReviewNoRead = await rawTeamCall(port, 'POST', '/team/v1/versions', tokens.reviewerNoRead, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId,
      });
      expect(verReviewNoRead.status).toBe(403);
      const verMissing = await rawTeamCall(port, 'POST', '/team/v1/versions', tokens.reader, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoB.memoryId,
      });
      expect(verMissing.status).toBe(404);
      const verSensDeniedRead = await rawTeamCall(port, 'POST', '/team/v1/versions', tokens.reader, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memSensitive.memoryId,
      });
      expect(verSensDeniedRead.status).toBe(403);
      const verSensDeniedReadRev = await rawTeamCall(port, 'POST', '/team/v1/versions', tokens.readAndReview, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memSensitive.memoryId,
      });
      expect(verSensDeniedReadRev.status).toBe(403);
      const detailOkForReader = await rawTeamCall(port, 'POST', '/team/v1/detail', tokens.reader, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId,
      });
      expect(detailOkForReader.status).toBe(200);
      const verReadNoReview = await rawTeamCall(port, 'POST', '/team/v1/versions', tokens.reader, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId,
      });
      expect(verReadNoReview.status).toBe(404);
      const verReadRevOk = await rawTeamCall<{ items: TeamMemoryRecord[] }>(port, 'POST', '/team/v1/versions', tokens.readAndReview, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId,
      });
      expect(verReadRevOk.status).toBe(200);
      expect(verReadRevOk.data.items.length).toBe(2);
      const verSensOk = await rawTeamCall<{ items: TeamMemoryRecord[] }>(port, 'POST', '/team/v1/versions', tokens.shengou, {
        memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memSensitive.memoryId,
      });
      expect(verSensOk.status).toBe(200);
      expect(verSensOk.data.items.length).toBe(2);

      // ==================== Z-03: 真实 MCP stdio 错误与 status=null 语义 ====================
      const mcpSvc = createTeamMemoryService({
        enabled: true,
        protocol: 'mcp',
        port,
        instanceId,
        pinnedRuntimeInstanceId: null,
        endpointLocked: false,
        allowLocalStart: false,
        pythonExecutable: ZM_PYTHON,
        pythonPath: ZM_PYTHONPATH,
        teamRoot,
        projectMap: { [deckProjectA]: 'demo-a' },
        requireExplicitProjectMap: true,
        sourceAgent: 'zhiqiu',
        sourceModel: 'synthetic-v1',
        timeoutMs: 5_000,
        startupTimeoutMs: 10_000,
        writeEnabled: false,
        readToken: tokens.reader,
        writeToken: null,
      });
      let mcpZ03Evidence: Record<string, unknown> = {};
      try {
        // detail 查不存在/跨项目 ID -> status=null, detail='not_found'
        const mcpNotFound = await mcpSvc.reader.detail({ projectId: 'demo-a', memoryId: memDemoB.memoryId });
        expect(mcpNotFound.ok).toBe(false);
        expect(mcpNotFound.error).toMatchObject({ code: 'not_found', status: null, detail: 'not_found' });

        // 原始 MCP client 验证越权 403 与参数错误 isError=true 无 structuredContent
        const rawTx = new StdioClientTransport({
          command: ZM_PYTHON,
          args: ['-m', 'zero_memory.team', 'mcp', '--port', String(port)],
          env: buildMinimalPythonEnv(process.env, {
            PYTHONPATH: ZM_PYTHONPATH,
            TEAM_PORT: String(port),
            TEAM_INSTANCE_ID: instanceId,
            TEAM_TOKEN: tokens.reader,
          }),
          stderr: 'pipe',
        });
        (rawTx.stderr as { resume?: () => void } | null)?.resume?.();
        const rawClient = new Client({ name: 'v1-z03-mcp', version: '1.0.0' }, {});
        await rawClient.connect(rawTx);
        try {
          const forbidden = await rawClient.callTool({
            name: 'team_search',
            arguments: { payload: { memorySpaceId: 'antigravity', projectId: 'demo-b' } },
          });
          expect(forbidden.isError).toBeFalsy();
          expect(forbidden.structuredContent).toEqual({ detail: 'forbidden' });

          const notFound = await rawClient.callTool({
            name: 'team_detail',
            arguments: { payload: { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoB.memoryId } },
          });
          expect(notFound.isError).toBeFalsy();
          expect(notFound.structuredContent).toEqual({ detail: 'not_found' });

          const badParam = await rawClient.callTool({
            name: 'team_recall',
            arguments: { payload: { memorySpaceId: 'antigravity', projectId: 'demo-a', budget: 0 } },
          });
          expect(badParam.isError).toBe(true);
          expect(badParam.structuredContent).toBeUndefined();

          mcpZ03Evidence = {
            forbiddenRaw: { isError: Boolean(forbidden.isError), structuredContent: forbidden.structuredContent },
            notFoundRaw: { isError: Boolean(notFound.isError), structuredContent: notFound.structuredContent },
            adapterNotFoundError: mcpNotFound.error,
            badParamRaw: { isError: Boolean(badParam.isError), hasStructuredContent: badParam.structuredContent !== undefined },
          };
        } finally {
          await rawClient.close().catch(() => {});
          await rawTx.close().catch(() => {});
        }
      } finally {
        await mcpSvc.close();
      }

      // ==================== Z-04: Hub 三类提议权限 & 撤权后幂等回执边界 ====================
      for (const restrictedType of ['lesson_learned', 'project_knowledge', 'handover_summary'] as const) {
        const denied = await rawTeamCall(port, 'POST', '/team/v1/propose', tokens.hubProposeOnly, {
          memorySpaceId: 'hub', projectId: 'demo-a', requestId: `z04-deny-${restrictedType}`,
          type: restrictedType, sourceAgent: 'zhiqiu', content: 'hub restricted',
        });
        expect(denied.status, restrictedType).toBe(403);
      }
      const archOk = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/propose', tokens.hubProposeOnly, {
        memorySpaceId: 'hub', projectId: 'demo-a', requestId: 'z04-arch-ok',
        type: 'architecture_decision', sourceAgent: 'zhiqiu', content: 'hub arch ok',
      });
      expect(archOk.status).toBe(200);

      const hubBeforeRevoke = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/propose', tokens.hubRevocableReview, {
        memorySpaceId: 'hub', projectId: 'demo-a', requestId: 'z04-idem-1',
        type: 'lesson_learned', sourceAgent: 'zhiqiu', content: 'hub lesson with review',
      });
      expect(hubBeforeRevoke.status).toBe(200);

      // 移除 review 保留 propose 并重启服务
      await killOwnedChildTree(ownedChildren.pop()!);
      await sleep(300);
      fs.writeFileSync(path.join(teamRoot, 'clients.json'), JSON.stringify(buildClients(false), null, 2), 'utf8');
      const s2 = await startTeamServer(teamRoot, port, instanceId);
      ownedChildren.push(s2.child);
      expect(s2.health.instanceId).toBe(s1.health.instanceId);
      expect(s2.health.runtimeInstanceId).not.toBe(s1.health.runtimeInstanceId);

      const hubRetryOld = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/propose', tokens.hubRevocableReview, {
        memorySpaceId: 'hub', projectId: 'demo-a', requestId: 'z04-idem-1',
        type: 'lesson_learned', sourceAgent: 'zhiqiu', content: 'hub lesson with review',
      });
      expect(hubRetryOld.status).toBe(200);
      expect(hubRetryOld.data.memoryId).toBe(hubBeforeRevoke.data.memoryId);
      const hubNewReqDenied = await rawTeamCall(port, 'POST', '/team/v1/propose', tokens.hubRevocableReview, {
        memorySpaceId: 'hub', projectId: 'demo-a', requestId: 'z04-idem-new',
        type: 'lesson_learned', sourceAgent: 'zhiqiu', content: 'hub lesson without review',
      });
      expect(hubNewReqDenied.status).toBe(403);

      // ==================== C06 / C09 / B08 / D10 / D06 / D12 ====================
      const deckFx = createDeckFixture(deckProjectA, deckProjectB);
      tempDirs.push(deckFx.root);
      const capturedPrompts: string[] = [];
      const deck = createSuperAgentServer({
        dataDir: deckFx.dataDir,
        projectsDir: deckFx.projectsDir,
        summariesDbPath: deckFx.summariesDbPath,
        brainDir: deckFx.brainDir,
        daemonDir: deckFx.daemonDir,
        codexMemoriesV2Dir: deckFx.codexMemoriesV2Dir,
        env: {},
        resolveTrustedCaller: () => ({ source: 'host_callback', role: 'superagent' }),
        teamMemory: {
          enabled: true,
          protocol: 'http',
          port,
          instanceId,
          allowLocalStart: false,
          projectMap: { [deckProjectA]: 'demo-a', [deckProjectB]: 'demo-b' },
          requireExplicitProjectMap: true,
          sourceAgent: 'zhiqiu',
          sourceModel: 'gemini-model-alpha',
          readToken: tokens.reader,
          writeEnabled: false,
        },
        fetchImpl: async (url, init) => {
          const u = String(url);
          const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
          if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
            const parts = body.prompt as Array<{ text?: string }> | undefined;
            capturedPrompts.push(String(parts?.[0]?.text ?? ''));
            return new Response(JSON.stringify({ conversation: { id: `conv-v1-${capturedPrompts.length}` } }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      });
      const [cTx, sTx] = InMemoryTransport.createLinkedPair();
      const deckClient = new Client({ name: 'deck-v1-client', version: '1.0.0' }, {});
      await Promise.all([deck.mcpServer.connect(sTx), deckClient.connect(cTx)]);

      const svcRead = createTeamMemoryService({
        enabled: true,
        protocol: 'http',
        port,
        instanceId,
        pinnedRuntimeInstanceId: null,
        endpointLocked: false,
        allowLocalStart: false,
        pythonExecutable: null,
        pythonPath: null,
        teamRoot: null,
        projectMap: { [deckProjectA]: 'demo-a', [deckProjectB]: 'demo-b' },
        requireExplicitProjectMap: true,
        sourceAgent: 'zhiqiu',
        sourceModel: 'gemini-model-alpha',
        timeoutMs: 3_000,
        startupTimeoutMs: 5_000,
        writeEnabled: true,
        readToken: tokens.readerBoth,
        writeToken: tokens.writer,
      });

      let recallReqEvidence: Record<string, unknown> = {};
      let recallRespEvidence: Record<string, unknown> = {};
      let contextBlockEvidence = '';
      let invalidatedRefEvidence: Record<string, unknown> = {};
      let offlineDegradedEvidence: Record<string, unknown> = {};
      let projectSwitchEvidence: Record<string, unknown> = {};

      try {
        // 正常 recall & 真实 Deck 上下文组装
        recallReqEvidence = {
          memorySpaceId: 'antigravity',
          projectId: 'demo-a',
          query: '复位',
          budget: 1200,
          limit: 10,
          offset: 0,
        };
        const rawNormalRecall = await rawTeamCall<TeamMemoryReferences>(
          port, 'POST', '/team/v1/recall', tokens.reader, recallReqEvidence,
        );
        expect(rawNormalRecall.status).toBe(200);
        recallRespEvidence = rawNormalRecall.data as unknown as Record<string, unknown>;

        const deckRecall = await deckClient.callTool({
          name: 'memory_recall',
          arguments: { projectId: deckProjectA, query: '复位', budgetChars: 1200 },
        });
        contextBlockEvidence = String((deckRecall.structuredContent as { contextBlock: string }).contextBlock ?? '');
        expect(contextBlockEvidence).toContain('V1_GLOBAL_RULE');
        expect(contextBlockEvidence).toContain('V1_DEMOA_FACT');
        expect(contextBlockEvidence).not.toContain('V1_DEMOB_SECRET');
        expect(contextBlockEvidence).not.toContain('V1_SENSITIVE_ONLY');

        // B08: 项目级只读 verifyReferences 同时验证 global + project（撤销 global 后保留 project）
        const bothValid = await svcRead.reader.verifyReferences(deckProjectA, projects, [
          { memorySpaceId: 'antigravity', projectId: null, memoryId: memGlobal.memoryId, version: memGlobal.version },
          { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId, version: memDemoA.version },
        ]);
        expect(bothValid.ok).toBe(true);
        expect(bothValid.validItems.length).toBe(2);

        await rawTeamCall(port, 'POST', '/team/v1/revoke', tokens.shengou, {
          memorySpaceId: 'antigravity', projectId: null, requestId: 'b08-global-revoke',
          memoryId: memGlobal.memoryId, expectedVersion: memGlobal.version,
          action: 'revoke', reason: 'B08 global 撤销隔离测试',
        });
        const afterGlobalRevoke = await svcRead.reader.verifyReferences(deckProjectA, projects, [
          { memorySpaceId: 'antigravity', projectId: null, memoryId: memGlobal.memoryId, version: memGlobal.version },
          { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId, version: memDemoA.version },
        ]);
        expect(afterGlobalRevoke.ok).toBe(false);
        expect(afterGlobalRevoke.droppedIds).toEqual([memGlobal.memoryId]);
        expect(afterGlobalRevoke.validItems.map((x) => x.memoryId)).toEqual([memDemoA.memoryId]);

        // C06: Tier 1 显式 validTo 到期停止使用
        const shortEnd = new Date(Date.now() + 2_000).toISOString();
        const t1Expiring = await seedConfirmed('antigravity', 'demo-a', 'c06-exp', 'V1_TIER1_EXPIRING', { validTo: shortEnd });
        const beforeExp = await svcRead.reader.recall({ projectId: 'demo-a', query: 'V1_TIER1_EXPIRING' });
        expect(beforeExp.items.some((x) => x.memoryId === t1Expiring.memoryId)).toBe(true);
        await sleep(Math.max(200, Date.parse(shortEnd) + 300 - Date.now()));
        const afterExpRecall = await svcRead.reader.recall({ projectId: 'demo-a', query: 'V1_TIER1_EXPIRING' });
        expect(afterExpRecall.items).toEqual([]);
        const afterExpVerify = await svcRead.reader.verifyReferences(deckProjectA, projects, [
          { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: t1Expiring.memoryId, version: t1Expiring.version },
        ]);
        expect(afterExpVerify.ok).toBe(false);
        expect(afterExpVerify.droppedIds).toContain(t1Expiring.memoryId);

        // C09: 引用校验期间发生版本变化（v2 -> conflict v3）
        const c09Src = await seedConfirmed('antigravity', 'demo-a', 'c09-ver', 'V1_C09_VERSION_CHANGE');
        const c09Conflict = await rawTeamCall<TeamMemoryRecord>(port, 'POST', '/team/v1/decide', tokens.shengou, {
          memorySpaceId: 'antigravity', projectId: 'demo-a', requestId: 'c09-conflict',
          memoryId: c09Src.memoryId, expectedVersion: c09Src.version,
          action: 'conflict', reason: 'C09 版本变化测试',
        });
        expect(c09Conflict.status).toBe(200);
        const c09Check = await svcRead.reader.verifyReferences(deckProjectA, projects, [
          { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: c09Src.memoryId, version: c09Src.version },
          { memorySpaceId: 'antigravity', projectId: 'demo-a', memoryId: memDemoA.memoryId, version: memDemoA.version },
        ]);
        expect(c09Check.ok).toBe(false);
        expect(c09Check.droppedIds).toContain(c09Src.memoryId);
        expect(c09Check.validItems.map((x) => x.memoryId)).toEqual([memDemoA.memoryId]);
        invalidatedRefEvidence = {
          globalRevokedDropped: afterGlobalRevoke.droppedIds,
          tier1ExpiredDropped: afterExpVerify.droppedIds,
          versionChangedDropped: c09Check.droppedIds,
          retainedValidProjectIds: c09Check.validItems.map((x) => x.memoryId),
        };

        // D10: 模型切换后仍写入并召回 antigravity 空间
        const pAlpha = await svcRead.writer!.propose({
          projectId: 'demo-a', requestId: 'd10-alpha', type: 'lesson_learned',
          sourceModel: 'gemini-model-alpha', content: 'V1_D10_SWITCH 模型 Alpha 记录',
        });
        const pBeta = await svcRead.writer!.propose({
          projectId: 'demo-a', requestId: 'd10-beta', type: 'lesson_learned',
          sourceModel: 'gemini-model-beta', content: 'V1_D10_SWITCH 模型 Beta 记录',
        });
        expect(pAlpha.memorySpaceId).toBe('antigravity');
        expect(pAlpha.sourceModel).toBe('gemini-model-alpha');
        expect(pBeta.memorySpaceId).toBe('antigravity');
        expect(pBeta.sourceModel).toBe('gemini-model-beta');

        // D06: 真实回环下使用 createScopedRequestGate 切换项目，丢弃旧项目结果
        const gate = createScopedRequestGate();
        const tA = gate.begin(deckProjectA);
        const pA = svcRead.reader.recallForDeckProject(deckProjectA, projects, {
          query: 'V1_DEMOA_FACT', strategy: 'baseline', signal: tA.signal,
        });
        const tB = gate.begin(deckProjectB);
        const pB = svcRead.reader.recallForDeckProject(deckProjectB, projects, {
          query: 'V1_DEMOB_SECRET', strategy: 'baseline', signal: tB.signal,
        });
        const [rA, rB] = await Promise.all([pA, pB]);
        expect(gate.isCurrent(tA.gen, tA.scopeKey)).toBe(false);
        expect(gate.isCurrent(tB.gen, tB.scopeKey)).toBe(true);
        expect(rB.ok).toBe(true);
        expect(rB.items[0]?.content).toContain('V1_DEMOB_SECRET');
        projectSwitchEvidence = {
          oldGateCurrent: gate.isCurrent(tA.gen, tA.scopeKey),
          oldOutcomeCode: rA.ok ? 'late_result_ignored_by_gate' : rA.error?.code,
          newGateCurrent: gate.isCurrent(tB.gen, tB.scopeKey),
          newProjectId: rB.projectId,
          newHitCount: rB.items.length,
        };

        // D12: 停止服务后验证 Deck 普通本地工作继续可用且优雅降级
        await killOwnedChildTree(ownedChildren.pop()!);
        await sleep(300);

        const offlineRecall = await deckClient.callTool({
          name: 'memory_recall',
          arguments: { projectId: deckProjectA, query: '复位', budgetChars: 1200 },
        });
        const offlineTm = (offlineRecall.structuredContent as { teamMemory: { ok: boolean; degraded: boolean; diagnostic: { state: string }; error?: { code: string } } }).teamMemory;
        expect(offlineTm.ok).toBe(false);
        expect(offlineTm.degraded).toBe(true);
        expect(offlineTm.diagnostic.state).toBe('degraded_offline');
        offlineDegradedEvidence = offlineTm;

        const offlineDetail = await deckClient.callTool({
          name: 'ui_get_ticket_detail',
          arguments: { projectId: deckProjectA },
        });
        expect((offlineDetail.structuredContent as { project?: { id: string } }).project?.id).toBe(deckProjectA);

        const offlineDispatch = await deckClient.callTool({
          name: 'ticket_dispatch',
          arguments: { projectId: deckProjectA, title: '离线工单验证', prompt: '确认离线不阻断派单' },
        });
        expect(offlineDispatch.isError).not.toBe(true);
        expect((offlineDispatch.structuredContent as { mode: string }).mode).toBe('direct_rpc');
      } finally {
        await svcRead.close().catch(() => {});
        await deckClient.close().catch(() => {});
        await deck.close().catch(() => {});
      }

      const evidence = {
        generatedAt: new Date().toISOString(),
        port,
        instanceIdPrefix: instanceId.slice(0, 8),
        health1: {
          ...s1.health,
          instanceId: '<instance-redacted-match>',
        },
        health2: {
          instanceIdSameAs1: s2.health.instanceId === s1.health.instanceId,
          runtimeInstanceIdChanged: s2.health.runtimeInstanceId !== s1.health.runtimeInstanceId,
          runtimeId1Prefix: s1.health.runtimeInstanceId.slice(0, 8),
          runtimeId2Prefix: s2.health.runtimeInstanceId.slice(0, 8),
          status: s2.health.status,
          ready: s2.health.ready,
        },
        readerCapabilities: readerCaps.data,
        z01CrossFieldResults: z01Results,
        b03CrossSpaceStatuses: crossSpaceStatuses,
        b06VersionsListStatuses: {
          listNoReview: listNoReview.status,
          versionsReviewNoRead: verReviewNoRead.status,
          versionsMissingOrCrossProject: verMissing.status,
          versionsSensitiveReadOnly: verSensDeniedRead.status,
          versionsSensitiveReadReviewNoSensitive: verSensDeniedReadRev.status,
          detailReadableByReader: detailOkForReader.status,
          versionsReadOnlyOnReadable: verReadNoReview.status,
          versionsReadReviewOk: verReadRevOk.status,
          versionsSensitiveAuthorizedOk: verSensOk.status,
        },
        z03McpStdioEvidence: mcpZ03Evidence,
        z04HubPermissionsEvidence: {
          proposeOnlyLessonLearned: 403,
          proposeOnlyProjectKnowledge: 403,
          proposeOnlyHandoverSummary: 403,
          proposeOnlyArchDecision: archOk.status,
          retryOldAfterReviewRemoved: hubRetryOld.status,
          retrySameMemoryId: hubRetryOld.data.memoryId === hubBeforeRevoke.data.memoryId,
          newRequestAfterReviewRemoved: hubNewReqDenied.status,
        },
        recallRequest: recallReqEvidence,
        recallResponse: recallRespEvidence,
        deckContextBlock: contextBlockEvidence,
        invalidatedRefEvidence,
        offlineDegradedEvidence,
        projectSwitchEvidence,
        d10ModelSwitchSpace: 'antigravity',
        d12DeckContinuedAfterStop: true,
        syntheticHumanReviewNote: '所有 confirm/revoke/conflict 均由隔离夹具 shengou 令牌模拟（合成人审），未调用任何云端模型。',
      };
      const serialized = JSON.stringify(evidence, null, 2);
      assertNoTokenLeak(serialized, allSecrets);
      const outDir = path.resolve(process.cwd(), 'tmp');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'team-memory-v1-alignment-evidence.json'), serialized, 'utf8');
    },
    60_000,
  );
});
