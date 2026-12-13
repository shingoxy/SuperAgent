import { getConversationSummary } from '../core/antigravity-read.js';
import type { LedgerStore } from '../core/db.js';
import {
  resolveLanguageServerEndpoint,
  type ResolvedLsEndpoint,
} from '../core/ls-discovery.js';
import { buildMemoryContextBlock } from '../core/memory-context.js';
import { createOutsideProject, loadProjects } from '../core/projects.js';
import type {
  AssignmentRecord,
  ProjectInfo,
  ResolvedPaths,
  RoleModelSettings,
  TicketRecord,
} from '../core/types.js';

export interface TicketDispatchInput {
  readonly projectId?: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly environmentId?: string;
  readonly tags?: readonly string[];
  readonly pinned?: boolean;
  readonly priority?: number;
  readonly heartbeatIntervalMin?: number;
  readonly role?: 'worker' | 'superagent';
  readonly bindTicketId?: string;
  readonly conversationId?: string;
  readonly targetConversationId?: string;
  readonly deliverPrompt?: boolean;
}

export interface TicketDispatchResult {
  readonly mode: 'direct_rpc' | 'shell_fallback' | 'bound';
  readonly ticket: TicketRecord;
  readonly assignment: AssignmentRecord | null;
  readonly conversationId: string | null;
  readonly project: ProjectInfo;
  readonly endpointPath?: string;
  readonly requestBody?: Record<string, unknown>;
  readonly pwshSnippet?: string;
  readonly bashSnippet?: string;
  readonly fallbackReason?: string;
  readonly deliveredToConversation?: boolean;
  readonly deliveryError?: string;
  readonly lsSource?: 'env' | 'daemon_hub' | 'none';
}

export function buildWorkerDispatchPrompt(
  title: string,
  goal: string,
  ticketId: string,
  heartbeatIntervalMin = 5,
): string {
  return [
    goal.trim(),
    '',
    '---',
    `[SuperAgent Deck 工单契约 | ticketId=${ticketId} | title=${title} | heartbeat=${heartbeatIntervalMin}m]`,
    `1. 定时进度汇报：每完成一个关键子阶段或每隔约 ${heartbeatIntervalMin} 分钟，请主动调用 \`worker_report(conversationId, kind="progress", summary, progressPct, nextStep)\` 向 SuperAgent 上报阶段进展（逾期未报将被指挥台高亮告警）。`,
    '2. 人工拍板与交付汇总：遇到需人决断的分支时调用 `worker_ask_attention`（每次只问一个具体问题）；阶段完工/受阻时调用 `worker_report(kind="ready"|"blocked")` 提交完整交付汇总包，供平行独立审核官核验。',
    '3. 在 `worker_report` 与最终回复中，必须严格区分 `verifiedOffline`（已离线执行且看到通过的命令）与 `pendingExternal`（仍待真机/硬件/GPU/人工目视验收的项目），不得将离线构建或单测通过夸大为真机验收完成。',
  ].join('\n');
}

// 为总控统筹任务构造 /superagent 编排提示词，负责跨项目拆解、派发与汇总二审
export function buildSuperAgentDispatchPrompt(
  title: string,
  goal: string,
  ticketId: string,
  heartbeatIntervalMin = 5,
): string {
  return [
    goal.trim(),
    '',
    '---',
    `[SuperAgent 总控统筹工单 | ticketId=${ticketId} | title=${title} | heartbeat=${heartbeatIntervalMin}m]`,
    '请以 SuperAgent 总控身份按 `/superagent` 工作流推进本任务：',
    '1. 使用 `project_inspect` 与 `deck_overview` 核对涉及项目的精确 `projectId` 与现有进展（禁止编造 UUID）。',
    `2. 按子目标拆解并通过 \`ticket_dispatch(projectId, title, prompt, heartbeatIntervalMin=${heartbeatIntervalMin})\` 派发给对应项目 Worker。`,
    `3. 每隔约 ${heartbeatIntervalMin} 分钟及关键节点调用 \`worker_report(conversationId, kind="progress", summary, progressPct, nextStep)\` 汇报统筹进展；遇关键决策调用 \`worker_ask_attention\`。`,
    '4. 下游项目产出汇总后，交由 `ticket_audit_evidence` / `auditor` 完成交叉对拍，最终用 `worker_report(kind="ready")` 汇出完整结论（严格区分 `verifiedOffline` 与 `pendingExternal`）。',
  ].join('\n');
}

function buildShellFallbacks(requestBody: Record<string, unknown>, ticketId: string): {
  readonly pwshSnippet: string;
  readonly bashSnippet: string;
} {
  const jsonText = JSON.stringify(requestBody);
  const singleQuotedJson = jsonText.replace(/'/g, "''");
  const pwshSnippet = [
    `$body = '${singleQuotedJson}'`,
    '$resp = Invoke-RestMethod -Method Post -Uri "http://$env:ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" -Headers @{ "Content-Type" = "application/json"; "Connect-Protocol-Version" = "1"; "x-antigravity-csrf-token" = $env:ANTIGRAVITY_CSRF_TOKEN } -Body $body',
    `$convId = $resp.conversation.id`,
    `# 获取 $convId 后请调用 ticket_dispatch(bindTicketId="${ticketId}", conversationId=$convId) 完成绑定`,
  ].join('\n');

  const bashQuoted = jsonText.replace(/'/g, "'\"'\"'");
  const bashSnippet = [
    `curl -sS -X POST "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Connect-Protocol-Version: 1" \\`,
    `  -H "x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN" \\`,
    `  -d '${bashQuoted}'`,
  ].join('\n');

  return { pwshSnippet, bashSnippet };
}

function findProject(projects: readonly ProjectInfo[], projectId: string): ProjectInfo | null {
  if (projectId === 'outside-of-project') return createOutsideProject();
  return projects.find((p) => p.id === projectId) ?? null;
}

function reconcileTicketProjectForConversation(
  store: LedgerStore,
  paths: ResolvedPaths,
  projects: readonly ProjectInfo[],
  ticket: TicketRecord,
  conversationId: string,
  fallbackProject: ProjectInfo,
): { readonly ticket: TicketRecord; readonly project: ProjectInfo } {
  if (ticket.projectId !== 'outside-of-project') {
    return { ticket, project: fallbackProject };
  }
  const conv = getConversationSummary(paths.summariesDbPath, conversationId);
  if (conv && conv.projectId && conv.projectId !== 'outside-of-project') {
    const matched = findProject(projects, conv.projectId);
    if (matched) {
      const updated = store.updateTicketProject(ticket.id, matched.id, matched.name) ?? ticket;
      return { ticket: updated, project: matched };
    }
  }
  return { ticket, project: fallbackProject };
}

interface HttpCallOutcome<T> {
  readonly ok: boolean;
  readonly status?: number;
  readonly retryable: boolean;
  readonly value?: T;
  readonly error?: string;
}

async function runWithLsEndpoint<T>(
  paths: ResolvedPaths,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch,
  call: (ls: ResolvedLsEndpoint) => Promise<HttpCallOutcome<T>>,
): Promise<{
  readonly ls: ResolvedLsEndpoint | null;
  readonly outcome: HttpCallOutcome<T> | null;
}> {
  let ls = await resolveLanguageServerEndpoint({
    env,
    daemonDir: paths.daemonDir,
    fetchImpl: fetchFn,
  });
  if (!ls) {
    return { ls: null, outcome: null };
  }

  let outcome = await call(ls);
  if (!outcome.ok && outcome.retryable && ls.source === 'daemon_hub') {
    const refreshed = await resolveLanguageServerEndpoint({
      env,
      daemonDir: paths.daemonDir,
      fetchImpl: fetchFn,
      forceRefresh: true,
    });
    if (refreshed) {
      ls = refreshed;
      outcome = await call(ls);
    }
  }

  return { ls, outcome };
}

async function postSendUserCascadeMessage(
  ls: ResolvedLsEndpoint,
  conversationId: string,
  text: string,
  fetchFn: typeof fetch,
): Promise<HttpCallOutcome<true>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(
      `http://${ls.address}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': ls.csrfToken,
        },
        body: JSON.stringify({
          cascadeId: conversationId,
          items: [{ text }],
          blocking: false,
        }),
        signal: controller.signal,
      },
    );
    if (res.ok) {
      return { ok: true, status: res.status, retryable: false, value: true };
    }
    const errText = (await res.text().catch(() => '')).slice(0, 160);
    return {
      ok: false,
      status: res.status,
      retryable: res.status === 401 || res.status === 403,
      error: `HTTP ${res.status}${errText ? `: ${errText}` : ''}`,
    };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// 派发工单：支持自动探测 Language Server、直接向已有会话投递消息及无 LS 降级入队
export async function dispatchTicket(
  store: LedgerStore,
  paths: ResolvedPaths,
  input: TicketDispatchInput,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly defaultModels?: RoleModelSettings;
  } = {},
): Promise<TicketDispatchResult> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchImpl ?? fetch;
  const projects = loadProjects(paths.projectsDir);

  // 分支 A：绑定已有对话 ID（若 deliverPrompt=true 则同时通过 SendUserCascadeMessage 推送任务正文）
  if (input.bindTicketId && input.conversationId) {
    const bindTicketId = input.bindTicketId.trim();
    const convId = input.conversationId.trim();
    const existing = store.getTicket(bindTicketId);
    if (!existing) {
      throw new Error(`未找到待绑定的工单: ${bindTicketId}`);
    }

    const baseProject = findProject(projects, existing.projectId) ?? {
      id: existing.projectId,
      name: existing.projectName,
      folderPaths: [],
      folderUris: [],
      isSystem: true,
      isOutsideProject: existing.projectId === 'outside-of-project',
    };
    const reconciled = reconcileTicketProjectForConversation(
      store,
      paths,
      projects,
      existing,
      convId,
      baseProject,
    );

    const assignment = store.upsertAssignmentForConversation({
      ticketId: reconciled.ticket.id,
      conversationId: convId,
      projectId: reconciled.ticket.projectId,
      status: 'running',
    });
    const updatedTicket = store.updateTicketStage(
      reconciled.ticket.id,
      'working/active',
      assignment.id,
    )!;

    if (input.deliverPrompt === true) {
      const hbMin = Math.max(1, Math.round(updatedTicket.heartbeatIntervalSec / 60));
      const useSuperAgent =
        input.role === 'superagent' || reconciled.ticket.projectId === 'outside-of-project';
      const promptText = useSuperAgent
        ? buildSuperAgentDispatchPrompt(updatedTicket.title, updatedTicket.goal, updatedTicket.id, hbMin)
        : buildWorkerDispatchPrompt(updatedTicket.title, updatedTicket.goal, updatedTicket.id, hbMin);

      const { ls, outcome } = await runWithLsEndpoint(paths, env, fetchFn, (endpoint) =>
        postSendUserCascadeMessage(endpoint, convId, promptText, fetchFn),
      );
      const deliveredToConversation = Boolean(outcome?.ok);
      const deliveryError = outcome?.ok
        ? undefined
        : outcome?.error ?? '未发现活跃 Antigravity Language Server（daemon/hub_*.json）';
      const lsSource: 'env' | 'daemon_hub' | 'none' = ls?.source ?? 'none';

      store.insertActivityEvent(convId, reconciled.ticket.projectId, 'dispatch', {
        mode: 'bound',
        ticketId: updatedTicket.id,
        deliveredToConversation,
        deliveryError,
        lsSource,
      });

      return {
        mode: 'bound',
        ticket: updatedTicket,
        assignment,
        conversationId: convId,
        project: reconciled.project,
        deliveredToConversation,
        ...(deliveryError ? { deliveryError } : {}),
        lsSource,
      };
    }

    store.insertActivityEvent(convId, reconciled.ticket.projectId, 'dispatch', {
      mode: 'bound',
      ticketId: updatedTicket.id,
    });
    return {
      mode: 'bound',
      ticket: updatedTicket,
      assignment,
      conversationId: convId,
      project: reconciled.project,
    };
  }

  const projectId = input.projectId?.trim();
  const title = input.title?.trim();
  const prompt = input.prompt?.trim();
  if (!projectId || !title || !prompt) {
    throw new Error(
      '创建并派发工单必须提供 projectId、title 与 prompt（或使用 bindTicketId + conversationId 绑定已有对话）',
    );
  }

  const project = findProject(projects, projectId);
  if (!project) {
    throw new Error(`未找到项目 ID: ${projectId}（请先用 project_inspect 查询有效项目）`);
  }

  const heartbeatIntervalMin = Math.max(1, Math.min(120, input.heartbeatIntervalMin ?? 5));
  const ticket = store.createTicket({
    projectId: project.id,
    projectName: project.name,
    title,
    goal: prompt,
    stage: 'working/queued',
    priority: input.priority ?? 0,
    pinned: input.pinned ?? false,
    heartbeatIntervalSec: heartbeatIntervalMin * 60,
  });

  const isSuperAgentRole = input.role === 'superagent';
  const tags = [
    ...new Set([
      ...(input.tags ?? []),
      'superagent-deck',
      ...(isSuperAgentRole ? ['superagent-orchestrate'] : []),
      ticket.id,
    ]),
  ];
  const memoryBlock = buildMemoryContextBlock(store, {
    query: `${title}\n${prompt}`,
    projectId: project.id,
    budgetChars: 1200,
  });
  const promptWithMemory = memoryBlock ? `${prompt}\n\n${memoryBlock}` : prompt;
  const fullPrompt = isSuperAgentRole
    ? buildSuperAgentDispatchPrompt(title, promptWithMemory, ticket.id, heartbeatIntervalMin)
    : buildWorkerDispatchPrompt(title, promptWithMemory, ticket.id, heartbeatIntervalMin);

  // 分支 B：指定目标已有会话 ID（直接注入指令到该对话并激活工单）
  const targetConvId = input.targetConversationId?.trim();
  if (targetConvId) {
    const reconciled = reconcileTicketProjectForConversation(
      store,
      paths,
      projects,
      ticket,
      targetConvId,
      project,
    );
    const assignment = store.upsertAssignmentForConversation({
      ticketId: reconciled.ticket.id,
      conversationId: targetConvId,
      projectId: reconciled.ticket.projectId,
      status: 'running',
    });
    const activeTicket = store.updateTicketStage(
      reconciled.ticket.id,
      'working/active',
      assignment.id,
    )!;

    const { ls, outcome } = await runWithLsEndpoint(paths, env, fetchFn, (endpoint) =>
      postSendUserCascadeMessage(endpoint, targetConvId, fullPrompt, fetchFn),
    );
    const delivered = Boolean(outcome?.ok);
    const deliveryError = outcome?.ok
      ? undefined
      : outcome?.error ?? '未发现活跃 Antigravity Language Server（daemon/hub_*.json）';
    const lsSource: 'env' | 'daemon_hub' | 'none' = ls?.source ?? 'none';

    store.insertActivityEvent(targetConvId, reconciled.ticket.projectId, 'dispatch', {
      mode: delivered ? 'direct_rpc' : 'bound',
      ticketId: activeTicket.id,
      title,
      deliveredToConversation: delivered,
      deliveryError,
      lsSource,
    });

    return {
      mode: delivered ? 'direct_rpc' : 'bound',
      ticket: activeTicket,
      assignment,
      conversationId: targetConvId,
      project: reconciled.project,
      endpointPath: '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
      deliveredToConversation: delivered,
      ...(deliveryError ? { deliveryError } : {}),
      lsSource,
    };
  }

  // 分支 C：新建对话并发送初始任务（优先 env，缺失时自动探测 daemon/hub_*.json）
  const selectedModel =
    input.model?.trim() ||
    (isSuperAgentRole ? opts.defaultModels?.superagent : opts.defaultModels?.worker) ||
    (isSuperAgentRole ? 'pro' : 'flash');
  const requestBody: Record<string, unknown> = {
    ...(project.id !== 'outside-of-project' ? { projectId: project.id } : {}),
    ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    title,
    tags,
    model: selectedModel,
    prompt: [{ text: fullPrompt }],
  };
  const endpointPath = '/product.v1.ConversationService/CreateConversation';

  const { ls, outcome } = await runWithLsEndpoint<{ readonly conversationId: string }>(
    paths,
    env,
    fetchFn,
    async (endpoint) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetchFn(`http://${endpoint.address}${endpointPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': endpoint.csrfToken,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        if (response.ok) {
          const json = (await response.json()) as { conversation?: { id?: string } };
          const convId = json.conversation?.id?.trim();
          if (convId) {
            return {
              ok: true,
              status: response.status,
              retryable: false,
              value: { conversationId: convId },
            };
          }
          return {
            ok: false,
            status: response.status,
            retryable: false,
            error: 'CreateConversation 未返回有效的 conversation.id',
          };
        }
        return {
          ok: false,
          status: response.status,
          retryable: response.status === 401 || response.status === 403,
          error: `ConversationService 返回 HTTP ${response.status}`,
        };
      } catch (err) {
        return {
          ok: false,
          retryable: true,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  );

  if (outcome?.ok && outcome.value) {
    const conversationId = outcome.value.conversationId;
    const assignment = store.upsertAssignmentForConversation({
      ticketId: ticket.id,
      conversationId,
      projectId: project.id,
      status: 'running',
    });
    const activeTicket = store.updateTicketStage(ticket.id, 'working/active', assignment.id)!;
    const lsSource = ls?.source ?? 'env';
    store.insertActivityEvent(conversationId, project.id, 'dispatch', {
      mode: 'direct_rpc',
      ticketId: ticket.id,
      title,
      deliveredToConversation: true,
      lsSource,
    });
    return {
      mode: 'direct_rpc',
      ticket: activeTicket,
      assignment,
      conversationId,
      project,
      endpointPath,
      requestBody,
      deliveredToConversation: true,
      lsSource,
    };
  }

  const reason =
    outcome?.error ??
    '未检测到环境变量或活跃 Antigravity Language Server（daemon/hub_*.json），已转为 shell_fallback';
  const lsSource: 'env' | 'daemon_hub' | 'none' = ls?.source ?? 'none';
  const { pwshSnippet, bashSnippet } = buildShellFallbacks(requestBody, ticket.id);
  store.insertActivityEvent(ticket.id, project.id, 'dispatch', {
    mode: 'shell_fallback',
    ticketId: ticket.id,
    reason,
    lsSource,
  });

  return {
    mode: 'shell_fallback',
    ticket,
    assignment: null,
    conversationId: null,
    project,
    endpointPath,
    requestBody,
    pwshSnippet,
    bashSnippet,
    fallbackReason: reason,
    lsSource,
  };
}

export interface SendSuperAgentMessageInput {
  readonly message: string;
  readonly conversationId?: string;
  readonly projectId?: string;
  readonly model?: string;
  readonly role?: 'superagent' | 'auditor';
}

export interface SendSuperAgentMessageResult {
  readonly mode: 'created_conversation' | 'sent_existing' | 'unavailable';
  readonly conversationId: string | null;
  readonly delivered: boolean;
  readonly title?: string;
  readonly error?: string;
  readonly lsSource: 'env' | 'daemon_hub' | 'none';
}

// 首轮对话采用克制的意图识别提示：先理解聊天、背景同步、进度查询还是明确派单，绝不强行建单
export function buildSuperAgentChatFirstTurnPrompt(
  message: string,
  contextProject?: ProjectInfo | null,
  memoryContextBlock?: string,
  defaultModels?: RoleModelSettings,
): string {
  const headerLines = [
    '[SuperAgent 自由沟通模式 · 请自主判断用户意图]',
    '规则：用户的消息可能是普通聊天、项目背景/约束说明、进度询问或真正需要行动的任务。',
    '- 若为聊天、背景情况同步、状态询问或讨论：直接自然回应并记住背景，不要强行创建工单或向子项目派活；',
    '- 若用户同步了新的背景约束、关键拍板或纠正了旧状态：请调用 `memory_save` 沉淀到项目长期记忆；需要深查历史时先调 `memory_recall`；',
    '- 若明确需要调查、修改代码或执行任务：结合项目记忆与会话索引先定位目标项目；仅当命中唯一高置信历史会话时才复用 `targetConversationId`，否则新开 Worker 对话或简短向用户确认后调用 `ticket_dispatch`；',
    '- 若意图介于两者之间：先回应或分析，再简短询问用户是否需要正式拆单派发。',
  ];
  if (defaultModels) {
    headerLines.push(
      `默认模型配置：SuperAgent大脑=${defaultModels.superagent} · 派活Worker=${defaultModels.worker} · 独立审核=${defaultModels.auditor}（调用 ticket_dispatch 时可按任务需要显式传 model 覆盖）。`,
    );
  }
  if (contextProject) {
    headerLines.push(`关联背景项目：${contextProject.name} (projectId=${contextProject.id})`);
  }
  if (memoryContextBlock?.trim()) {
    headerLines.push('', memoryContextBlock.trim());
  }
  return `${headerLines.join('\n')}\n\n---\n${message.trim()}`;
}

function deriveChatTitle(message: string): string {
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine || 'SuperAgent 对话').slice(0, 36);
}

// 与 SuperAgent 自由对话/同步项目情况（不写入 tickets 或 assignments，是否派单由 SuperAgent 自主决定）
export async function sendSuperAgentMessage(
  store: LedgerStore,
  paths: ResolvedPaths,
  input: SendSuperAgentMessageInput,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly defaultModels?: RoleModelSettings;
  } = {},
): Promise<SendSuperAgentMessageResult> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchImpl ?? fetch;
  const message = input.message.trim();
  if (!message) {
    throw new Error('消息内容不能为空');
  }

  const projects = loadProjects(paths.projectsDir);
  const rawProjectId = input.projectId?.trim();
  const contextProject =
    rawProjectId && rawProjectId !== 'outside-of-project'
      ? findProject(projects, rawProjectId)
      : null;

  const existingConvId = input.conversationId?.trim();
  if (existingConvId) {
    const followUpText = contextProject
      ? `[背景项目：${contextProject.name}]\n${message}`
      : message;
    const { ls, outcome } = await runWithLsEndpoint(paths, env, fetchFn, (endpoint) =>
      postSendUserCascadeMessage(endpoint, existingConvId, followUpText, fetchFn),
    );
    const delivered = Boolean(outcome?.ok);
    const error = outcome?.ok
      ? undefined
      : outcome?.error ?? '未发现活跃 Antigravity Language Server（daemon/hub_*.json）';
    const lsSource: 'env' | 'daemon_hub' | 'none' = ls?.source ?? 'none';

    store.insertActivityEvent(existingConvId, contextProject?.id ?? null, 'chat', {
      mode: 'sent_existing',
      delivered,
      preview: message.slice(0, 80),
      lsSource,
    });

    return {
      mode: delivered ? 'sent_existing' : 'unavailable',
      conversationId: existingConvId,
      delivered,
      ...(error ? { error } : {}),
      lsSource,
    };
  }

  const isAuditorRole = input.role === 'auditor';
  const chosenModel =
    input.model?.trim() ||
    (isAuditorRole ? opts.defaultModels?.auditor : opts.defaultModels?.superagent) ||
    'pro';
  const memoryContextBlock = isAuditorRole
    ? ''
    : buildMemoryContextBlock(store, {
        query: message,
        projectId: contextProject?.id,
        budgetChars: 1600,
      });
  const title = deriveChatTitle(message);
  const requestBody: Record<string, unknown> = {
    ...(contextProject ? { projectId: contextProject.id } : {}),
    title,
    tags: isAuditorRole ? ['superagent-deck', 'superagent-audit'] : ['superagent-deck', 'superagent-chat'],
    model: chosenModel,
    prompt: [
      {
        text: isAuditorRole
          ? `[独立只读证据审核模式 · 指定模型=${chosenModel}]\n${
              contextProject ? `目标项目：${contextProject.name} (projectId=${contextProject.id})\n` : ''
            }\n${message}`
          : buildSuperAgentChatFirstTurnPrompt(
              message,
              contextProject,
              memoryContextBlock,
              opts.defaultModels,
            ),
      },
    ],
  };

  const { ls, outcome } = await runWithLsEndpoint<{ readonly conversationId: string }>(
    paths,
    env,
    fetchFn,
    async (endpoint) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetchFn(
          `http://${endpoint.address}/product.v1.ConversationService/CreateConversation`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': endpoint.csrfToken,
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal,
          },
        );
        if (res.ok) {
          const json = (await res.json()) as { conversation?: { id?: string } };
          const convId = json.conversation?.id?.trim();
          if (convId) {
            return {
              ok: true,
              status: res.status,
              retryable: false,
              value: { conversationId: convId },
            };
          }
          return {
            ok: false,
            status: res.status,
            retryable: false,
            error: 'CreateConversation 未返回有效的 conversation.id',
          };
        }
        return {
          ok: false,
          status: res.status,
          retryable: res.status === 401 || res.status === 403,
          error: `ConversationService 返回 HTTP ${res.status}`,
        };
      } catch (err) {
        return {
          ok: false,
          retryable: true,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  );

  const lsSource: 'env' | 'daemon_hub' | 'none' = ls?.source ?? 'none';
  if (outcome?.ok && outcome.value) {
    const convId = outcome.value.conversationId;
    store.insertActivityEvent(convId, contextProject?.id ?? null, 'chat', {
      mode: 'created_conversation',
      title,
      delivered: true,
      lsSource,
    });
    return {
      mode: 'created_conversation',
      conversationId: convId,
      delivered: true,
      title,
      lsSource,
    };
  }

  return {
    mode: 'unavailable',
    conversationId: null,
    delivered: false,
    error: outcome?.error ?? '未发现活跃 Antigravity Language Server（daemon/hub_*.json）',
    lsSource,
  };
}
