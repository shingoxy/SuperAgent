import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type {
  TeamMemoryDiagnosticStatus,
  TeamMemoryUserConfig,
} from '../core/team-memory-types.js';
import type {
  AuditorCleanupPolicy,
  AutoAuditPolicy,
  BridgeDeliveryRecord,
  ConversationThreadPayload,
  DeckBridgeStatus,
  DeckLiveState,
  DeckThemeMode,
  DeckUserSettings,
  MemoryKind,
  MemoryStats,
  MemorySyncReport,
  MessageAttachmentInput,
  ModelOption,
  ProjectInfo,
  ProjectMemoryRecord,
  RoleModelSettings,
  RoutePlanResult,
  TicketControlAction,
  TicketDetailPayload,
  TicketRecord,
  WatcherPolicy,
} from '../core/types.js';

export type DeckSurface = 'global' | 'aux_pane' | 'inline';

export interface UiDispatchTicketInput {
  readonly accessMode?: 'read' | 'write';
  readonly projectId?: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly pinned?: boolean;
  readonly heartbeatIntervalMin?: number;
  readonly role?: 'worker' | 'superagent';
  readonly bindTicketId?: string;
  readonly conversationId?: string;
  readonly targetConversationId?: string;
  readonly deliverPrompt?: boolean;
  readonly forceInterrupt?: boolean;
  readonly attachments?: readonly MessageAttachmentInput[];
}

export interface UiDispatchTicketResult {
  readonly mode: 'direct_rpc' | 'shell_fallback' | 'bound' | 'queued';
  readonly ticket: TicketRecord;
  readonly conversationId: string | null;
  readonly project: ProjectInfo;
  readonly pwshSnippet?: string;
  readonly fallbackReason?: string;
  readonly deliveredToConversation?: boolean;
  readonly deliveryError?: string;
  readonly targetBusy?: boolean;
  readonly targetRunState?: string;
  readonly lsSource?: 'env' | 'daemon_hub' | 'none';
  readonly attachmentCount?: number;
  readonly attachmentPaths?: readonly string[];
}

export interface UiSendChatInput {
  readonly message: string;
  readonly conversationId?: string;
  readonly projectId?: string;
  readonly targetConversationId?: string;
  readonly model?: string;
  readonly role?: 'superagent' | 'auditor';
  readonly previousConversationId?: string;
  readonly forceInterrupt?: boolean;
  readonly dedupeKey?: string;
  readonly enqueueOnBusy?: boolean;
  readonly attachments?: readonly MessageAttachmentInput[];
}

export interface UiSendChatResult {
  readonly mode: 'created_conversation' | 'sent_existing' | 'busy' | 'unavailable';
  readonly conversationId: string | null;
  readonly delivered: boolean;
  readonly queued?: boolean;
  readonly deduplicated?: boolean;
  readonly deliveryId?: string;
  readonly title?: string;
  readonly error?: string;
  readonly targetBusy?: boolean;
  readonly targetRunState?: string;
  readonly lsSource: 'env' | 'daemon_hub' | 'none';
  readonly attachmentCount?: number;
  readonly attachmentPaths?: readonly string[];
}

export interface UiMemoryControlInput {
  readonly action: 'save' | 'archive' | 'sync';
  readonly projectId?: string;
  readonly memoryId?: string;
  readonly kind?: MemoryKind;
  readonly title?: string;
  readonly content?: string;
  readonly factKey?: string;
  readonly includeCodex?: boolean;
}

export interface UiMemoryControlResult {
  readonly stats?: MemoryStats;
  readonly memory?: ProjectMemoryRecord;
  readonly report?: MemorySyncReport;
}

export interface UiSettingsControlInput {
  readonly action: 'get' | 'update' | 'grant_memory_consent' | 'decline_memory_consent';
  readonly memoryStorageDir?: string | null;
  readonly masterConversationId?: string | null;
  readonly autoLlmAudit?: boolean;
  readonly autoTextSummary?: boolean;
  readonly summaryModel?: string;
  readonly visualAuditModel?: string | null;
  readonly autoVisualAuditForTickets?: boolean;
  readonly autoAuditProjectDirectTickets?: boolean;
  readonly authorizedMediaDirs?: readonly string[];
  readonly autoAuditPolicy?: AutoAuditPolicy;
  readonly maxAutoAuditsPerHour?: number;
  readonly maxAutoReviseRounds?: number;
  readonly watcherEnabled?: boolean;
  readonly auditorCleanupPolicy?: AuditorCleanupPolicy;
  readonly themeMode?: DeckThemeMode;
  readonly models?: Partial<RoleModelSettings>;
  readonly teamMemory?: TeamMemoryUserConfig;
  readonly includeCodex?: boolean;
}

export interface UiSettingsControlResult {
  readonly settings: DeckUserSettings;
  readonly availableModels?: readonly ModelOption[];
  readonly migratedDb?: boolean;
  readonly syncReport?: MemorySyncReport | null;
  readonly stats?: MemoryStats;
  readonly teamMemoryStatus?: TeamMemoryDiagnosticStatus;
  readonly teamMemoryEffective?: TeamMemoryUserConfig;
}

export interface UiRoutePreviewInput {
  readonly query: string;
  readonly projectId?: string;
  readonly limit?: number;
}

export interface UiRoutePreviewResult {
  readonly route: RoutePlanResult;
}

export interface UiBridgeControlInput {
  readonly action: 'status' | 'set_enabled' | 'update_policy' | 'retry' | 'flush' | 'list_deliveries';
  readonly enabled?: boolean;
  readonly policy?: Partial<WatcherPolicy>;
  readonly deliveryId?: string;
  readonly limit?: number;
}

export interface UiBridgeControlResult {
  readonly bridgeStatus: DeckBridgeStatus;
  readonly policy: WatcherPolicy;
  readonly deliveries: readonly BridgeDeliveryRecord[];
}

export interface HostCapabilitiesSummary {
  readonly canCallTools: boolean;
  readonly canMessage: boolean;
  readonly canUpdateContext: boolean;
}

export interface BridgeCallbacks {
  readonly onToolInput?: (args: Record<string, unknown> | undefined) => void;
  readonly onToolResult?: (structured: Record<string, unknown> | undefined, toolName?: string) => void;
  readonly onToolCancelled?: (reason?: string) => void;
  readonly onHostContextChanged?: (ctx: Partial<McpUiHostContext>) => void;
}

export interface DeckBridge {
  mediaReview?(input: import('../core/types.js').MediaRequest): Promise<import('../core/types.js').MediaResponse>;
  textResults?(input: import('../core/types.js').ResultRequest): Promise<import('../core/types.js').ResultResponse>;
  connect(): Promise<{
    readonly capabilities: HostCapabilitiesSummary;
    readonly surfaceHint: DeckSurface;
  }>;
  disconnect(): void;
  getLiveState(viewHint?: DeckSurface, forceRefresh?: boolean): Promise<DeckLiveState>;
  getTicketDetail(query: {
    readonly ticketId?: string;
    readonly conversationId?: string;
    readonly projectId?: string;
  }): Promise<TicketDetailPayload>;
  getConversationThread(params: {
    readonly conversationId: string;
    readonly maxMessages?: number;
  }): Promise<ConversationThreadPayload>;
  readFullMessage?(params: {
    readonly conversationId: string;
    readonly messageId: string;
    readonly offset?: number;
  }): Promise<{
    readonly id: string;
    readonly text: string;
    readonly offset: number;
    readonly nextOffset: number;
    readonly truncated: boolean;
    readonly totalChars: number;
  } | null>;
  controlTicket(params: {
    readonly action: TicketControlAction;
    readonly expectedFinishedAt?: string;
    readonly ticketId?: string;
    readonly projectId?: string;
    readonly conversationId?: string;
    readonly attentionId?: string;
    readonly note?: string;
    readonly model?: string;
    readonly visualOnly?: boolean;
  }): Promise<Record<string, unknown>>;
  dispatchTicket(params: UiDispatchTicketInput): Promise<UiDispatchTicketResult>;
  sendSuperAgentMessage(params: UiSendChatInput): Promise<UiSendChatResult>;
  controlMemory(params: UiMemoryControlInput): Promise<UiMemoryControlResult>;
  controlSettings(params: UiSettingsControlInput): Promise<UiSettingsControlResult>;
  controlBridge(params: UiBridgeControlInput): Promise<UiBridgeControlResult>;
  previewRoute(params: UiRoutePreviewInput): Promise<UiRoutePreviewResult>;
  sendMessageToAgent(text: string): Promise<boolean>;
  attachContextToAgent(label: string, text: string): Promise<boolean>;
  openWorkspaceFolder(localPath: string): Promise<boolean>;
}

// 轻量运行时校验替代 bridge.ts 单处 zod/v4 依赖，兼容 SDK safeParse 约定
const ToggleAuxPaneResultSchema = {
  safeParse(data: unknown) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { success: true as const, data: {} as { isError?: boolean } };
    }
    const rec = data as Record<string, unknown>;
    return {
      success: true as const,
      data: {
        ...rec,
        ...(typeof rec.isError === 'boolean' ? { isError: rec.isError } : {}),
      },
    };
  },
} as unknown as Parameters<App['request']>[1];

export function localPathToFileUri(localPath: string): string {
  const unified = localPath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(unified)) {
    return `file:///${encodeURI(unified)}`;
  }
  return 'file://' + (unified.startsWith('/') ? unified : '/' + unified)
    .split('/').map(encodeURIComponent).join('/');
}

const appliedHostVarKeys = new Set<string>();
let currentAppliedTheme: 'light' | 'dark' | null = null;
let currentDeckThemeMode: DeckThemeMode = 'system';
let lastObservedHostTheme: 'light' | 'dark' =
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

export function resolveEffectiveDeckTheme(
  mode: DeckThemeMode,
  hostTheme: 'light' | 'dark',
): 'ice' | 'space' | 'aurora' {
  if (mode === 'ice' || mode === 'space' || mode === 'aurora') return mode;
  return hostTheme === 'dark' ? 'space' : 'ice';
}

// 应用 Deck 三主题选择：默认跟随宿主/系统明暗，手选主题优先且不被宿主变更事件覆盖
export function applyDeckThemeSelection(
  mode: DeckThemeMode,
  overrideHostTheme?: 'light' | 'dark' | null,
): 'ice' | 'space' | 'aurora' {
  currentDeckThemeMode = mode;
  if (overrideHostTheme === 'light' || overrideHostTheme === 'dark') {
    lastObservedHostTheme = overrideHostTheme;
  }
  const effective = resolveEffectiveDeckTheme(mode, lastObservedHostTheme);
  const docTheme: 'light' | 'dark' = effective === 'ice' ? 'light' : 'dark';
  if (typeof document !== 'undefined') {
    const docEl = document.documentElement;
    if (mode !== 'system') {
      clearAppliedHostVars(docEl);
      docEl.setAttribute('data-deck-theme-lock', 'manual');
    } else {
      docEl.removeAttribute('data-deck-theme-lock');
    }
    applyDocumentTheme(docTheme);
    docEl.classList.toggle('dark', docTheme === 'dark');
    docEl.setAttribute('data-deck-theme', effective);
  }
  currentAppliedTheme = docTheme;
  return effective;
}

// 解析宿主 CSS 颜色（#hex / rgb / rgba）的相对亮度 [0, 1]，用于自动识别暗/亮色主题
export function parseCssColorLuminance(value: string): number | null {
  const raw = value.trim();
  if (!raw) return null;
  let r: number;
  let g: number;
  let b: number;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(raw);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3 || h.length === 4) {
      r = parseInt(h[0]! + h[0]!, 16);
      g = parseInt(h[1]! + h[1]!, 16);
      b = parseInt(h[2]! + h[2]!, 16);
    } else if (h.length === 6 || h.length === 8) {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    } else {
      return null;
    }
  } else {
    const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i.exec(raw);
    if (!rgb) return null;
    r = Math.min(255, Number(rgb[1]));
    g = Math.min(255, Number(rgb[2]));
    b = Math.min(255, Number(rgb[3]));
  }
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function clearAppliedHostVars(docEl: HTMLElement): void {
  for (const key of appliedHostVarKeys) {
    docEl.style.removeProperty(key);
  }
  appliedHostVarKeys.clear();
  for (let i = docEl.style.length - 1; i >= 0; i -= 1) {
    const prop = docEl.style.item(i);
    if (prop && prop.startsWith('--color-')) {
      docEl.style.removeProperty(prop);
    }
  }
}

export interface HostThemeContextInput {
  readonly theme?: McpUiHostContext['theme'];
  readonly styles?: {
    readonly variables?: Readonly<Record<string, string | undefined>>;
  };
}

// 同步宿主明/暗主题并剔除跨主题切换后残留的过时内联 CSS 变量，防止主界面切夜间模式后看板不变色
export function applyThemeContext(
  ctx: HostThemeContextInput | undefined,
): 'light' | 'dark' | null {
  if (typeof document === 'undefined') return null;
  const docEl = document.documentElement;
  const vars = ctx?.styles?.variables;

  let resolvedTheme: 'light' | 'dark' | null = null;
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
    resolvedTheme = ctx.theme;
  } else if (vars) {
    const bgSample = vars['--color-background-primary'] ?? vars['--color-background-secondary'];
    const lum = typeof bgSample === 'string' ? parseCssColorLuminance(bgSample) : null;
    if (lum !== null) {
      resolvedTheme = lum < 0.4 ? 'dark' : 'light';
    }
  }

  const prevAttr = docEl.getAttribute('data-theme');
  const prevTheme: 'light' | 'dark' | null =
    currentAppliedTheme ?? (prevAttr === 'dark' || prevAttr === 'light' ? prevAttr : null);

  if (resolvedTheme) {
    lastObservedHostTheme = resolvedTheme;
  }

  // 若用户已手动锁定主题（冰晶/深空/极光），记录宿主变化供切回“跟随系统”使用，但绝不覆盖手选配色
  if (currentDeckThemeMode !== 'system') {
    applyDeckThemeSelection(currentDeckThemeMode, lastObservedHostTheme);
    return resolvedTheme ?? currentAppliedTheme;
  }

  if (resolvedTheme) {
    if (prevTheme && resolvedTheme !== prevTheme) {
      clearAppliedHostVars(docEl);
    }
    applyDocumentTheme(resolvedTheme);
    docEl.classList.toggle('dark', resolvedTheme === 'dark');
    docEl.setAttribute('data-deck-theme', resolvedTheme === 'dark' ? 'space' : 'ice');
    currentAppliedTheme = resolvedTheme;
  }

  if (vars) {
    const targetTheme = resolvedTheme ?? currentAppliedTheme;
    const filtered: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(vars)) {
      if (typeof v !== 'string') continue;
      if (targetTheme && k.startsWith('--color-background-')) {
        const lum = parseCssColorLuminance(v);
        if (lum !== null) {
          const contradicts =
            (targetTheme === 'dark' && lum >= 0.45) || (targetTheme === 'light' && lum < 0.45);
          if (contradicts) {
            docEl.style.removeProperty(k);
            appliedHostVarKeys.delete(k);
            continue;
          }
        }
      }
      filtered[k] = v;
      appliedHostVarKeys.add(k);
    }
    applyHostStyleVariables(filtered as Parameters<typeof applyHostStyleVariables>[0]);
  }

  return resolvedTheme ?? currentAppliedTheme;
}

export function createMcpAppBridge(callbacks: BridgeCallbacks = {}): DeckBridge {
  const app = new App({ name: 'SuperAgent Deck', version: '1.1.1' }, {});
  let connected = false;
  let inFlightLiveState: Promise<DeckLiveState> | null = null;
  let removeSystemThemeListener: (() => void) | null = null;

  // 在 connect() 之前注册全部通知监听，避免丢失首帧 toolinput / toolresult
  app.ontoolinput = (params) => {
    callbacks.onToolInput?.(params.arguments);
  };
  app.ontoolresult = (result) => {
    const toolName = app.getHostContext()?.toolInfo?.tool?.name;
    callbacks.onToolResult?.(
      result.structuredContent as Record<string, unknown> | undefined,
      toolName,
    );
  };
  app.ontoolcancelled = (params) => {
    callbacks.onToolCancelled?.(params.reason);
  };
  app.onhostcontextchanged = (ctx) => {
    applyThemeContext(ctx);
    callbacks.onHostContextChanged?.(ctx);
  };

  return {
    async connect() {
      await app.connect();
      connected = true;
      const hostCtx = app.getHostContext();
      applyThemeContext(hostCtx);
      const mql =
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)')
          : null;
      if (!hostCtx?.theme && !hostCtx?.styles?.variables?.['--color-background-primary'] && !hostCtx?.styles?.variables?.['--color-background-secondary'] && mql) {
        applyThemeContext({ theme: mql.matches ? 'dark' : 'light' });
      }
      if (mql && !removeSystemThemeListener) {
        const onSystemThemeChange = (e: MediaQueryListEvent) => {
          applyThemeContext({ theme: e.matches ? 'dark' : 'light' });
        };
        mql.addEventListener?.('change', onSystemThemeChange);
        removeSystemThemeListener = () => mql.removeEventListener?.('change', onSystemThemeChange);
      }

      const caps = app.getHostCapabilities();
      const capabilities: HostCapabilitiesSummary = {
        canCallTools: caps?.serverTools !== undefined || caps === undefined,
        canMessage: Boolean(caps?.message),
        canUpdateContext: Boolean(caps?.updateModelContext),
      };

      const toolName = hostCtx?.toolInfo?.tool?.name;
      const isWideViewport = typeof window !== 'undefined' ? window.innerWidth >= 820 : true;
      const surfaceHint: DeckSurface =
        toolName === 'deck_overview'
          ? 'inline'
          : !capabilities.canMessage && !capabilities.canUpdateContext
            ? 'global'
            : isWideViewport
              ? 'global'
              : 'aux_pane';

      return { capabilities, surfaceHint };
    },

    disconnect() {
      removeSystemThemeListener?.();
      removeSystemThemeListener = null;
      if (connected) {
        connected = false;
        void app.close();
      }
    },

    async getLiveState(viewHint?: DeckSurface, forceRefresh?: boolean): Promise<DeckLiveState> {
      // 合并并发轮询，保证在 24 并发上限内安全运行
      if (inFlightLiveState) {
        if (!forceRefresh) return inFlightLiveState;
        await inFlightLiveState.catch(() => undefined);
      }
      inFlightLiveState = app
        .callServerTool({
          name: 'ui_get_live_state',
          arguments: { ...(viewHint ? { viewHint } : {}), ...(forceRefresh ? {forceRefresh} : {}) },
        })
        .then((res) => {
          if (res.isError || !res.structuredContent) {
            throw new Error('ui_get_live_state 返回异常');
          }
          return res.structuredContent as unknown as DeckLiveState;
        })
        .finally(() => {
          inFlightLiveState = null;
        });
      return inFlightLiveState;
    },

    async getTicketDetail(query): Promise<TicketDetailPayload> {
      const res = await app.callServerTool({
        name: 'ui_get_ticket_detail',
        arguments: { ...query },
      });
      if (res.isError || !res.structuredContent) {
        throw new Error('ui_get_ticket_detail 返回异常');
      }
      return res.structuredContent as unknown as TicketDetailPayload;
    },

    async getConversationThread(params): Promise<ConversationThreadPayload> {
      const res = await app.callServerTool({
        name: 'ui_get_conversation_thread',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        throw new Error('ui_get_conversation_thread 返回异常');
      }
      return res.structuredContent as unknown as ConversationThreadPayload;
    },

    async readFullMessage(params) {
      const res = await app.callServerTool({
        name: 'ui_get_conversation_thread',
        arguments: {
          conversationId: params.conversationId,
          fullMessageId: params.messageId,
          ...(typeof params.offset === 'number' && params.offset > 0 ? { fullMessageOffset: params.offset } : {}),
        },
      });
      if (res.isError || !res.structuredContent) {
        throw new Error('无法加载完整消息');
      }
      return (res.structuredContent as {
        fullMessage?: {
          id: string;
          text: string;
          offset: number;
          nextOffset: number;
          truncated: boolean;
          totalChars: number;
        };
      }).fullMessage ?? null;
    },

    async controlTicket(params): Promise<Record<string, unknown>> {
      const res = await app.callServerTool({
        name: 'ui_ticket_control',
        arguments: { ...params },
      });
      if (res.isError) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_ticket_control 操作失败');
      }
      return (res.structuredContent ?? {}) as Record<string, unknown>;
    },

    async dispatchTicket(params: UiDispatchTicketInput): Promise<UiDispatchTicketResult> {
      const res = await app.callServerTool({
        name: 'ticket_dispatch',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ticket_dispatch 派发失败');
      }
      return res.structuredContent as unknown as UiDispatchTicketResult;
    },

    async sendSuperAgentMessage(params: UiSendChatInput): Promise<UiSendChatResult> {
      const res = await app.callServerTool({
        name: 'ui_send_message',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_send_message 发送失败');
      }
      return res.structuredContent as unknown as UiSendChatResult;
    },

    async controlMemory(params: UiMemoryControlInput): Promise<UiMemoryControlResult> {
      const res = await app.callServerTool({
        name: 'ui_memory_control',
        arguments: { ...params },
      });
      if (res.isError) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_memory_control 操作失败');
      }
      return (res.structuredContent ?? {}) as unknown as UiMemoryControlResult;
    },

    async controlSettings(params: UiSettingsControlInput): Promise<UiSettingsControlResult> {
      const res = await app.callServerTool({
        name: 'ui_settings_control',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_settings_control 操作失败');
      }
      return res.structuredContent as unknown as UiSettingsControlResult;
    },

    async controlBridge(params: UiBridgeControlInput): Promise<UiBridgeControlResult> {
      const res = await app.callServerTool({
        name: 'ui_bridge_control',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_bridge_control 操作失败');
      }
      return res.structuredContent as unknown as UiBridgeControlResult;
    },

    async textResults(input) {
      const args = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      const res = await app.callServerTool({ name: 'ui_text_results', arguments: args });
      if (res.isError || !res.structuredContent) {
        const part = res.content?.find(p => p.type === 'text');
        throw new Error(part?.type === 'text' ? String(part.text) : '无法读取文字成果');
      }
      return res.structuredContent;
    },

    async mediaReview(input) {
      // 部分宿主将 undefined 序列化成 null，导致可选参数校验失败。
      const args = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      const res = await app.callServerTool({ name: 'ui_media_review', arguments: args });
      if (res.isError || !res.structuredContent) {
        const part = res.content?.find((p) => p.type === 'text');
        throw new Error(part?.type === 'text' ? String(part.text) : '无法读取成果');
      }
      return res.structuredContent;
    },

    async previewRoute(params: UiRoutePreviewInput): Promise<UiRoutePreviewResult> {
      const res = await app.callServerTool({
        name: 'ui_route_preview',
        arguments: { ...params },
      });
      if (res.isError || !res.structuredContent) {
        const textMsg = res.content?.find(
          (item): item is { type: 'text'; text: string } =>
            item.type === 'text' && typeof (item as { text?: unknown }).text === 'string',
        )?.text;
        throw new Error(textMsg || 'ui_route_preview 调用失败');
      }
      return res.structuredContent as unknown as UiRoutePreviewResult;
    },

    async sendMessageToAgent(text: string): Promise<boolean> {
      const res = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      return !res.isError;
    },

    async attachContextToAgent(label: string, text: string): Promise<boolean> {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text,
            _meta: {
              'com.google.antigravity/ui': { label },
            },
          },
        ],
      });
      return true;
    },

    async openWorkspaceFolder(localPath: string): Promise<boolean> {
      try {
        const req = {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: {
            tabType: 'fileView',
            uri: localPathToFileUri(localPath),
          },
        } as unknown as Parameters<App['request']>[0];
        const res = await app.request(req, ToggleAuxPaneResultSchema);
        return !res.isError;
      } catch {
        return false;
      }
    },
  };
}
