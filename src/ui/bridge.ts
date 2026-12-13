import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod/v4';
import type {
  ConversationThreadPayload,
  DeckLiveState,
  DeckUserSettings,
  MemoryKind,
  MemoryStats,
  MemorySyncReport,
  MessageAttachmentInput,
  ModelOption,
  ProjectInfo,
  ProjectMemoryRecord,
  RoleModelSettings,
  TicketControlAction,
  TicketDetailPayload,
  TicketRecord,
} from '../core/types.js';

export type DeckSurface = 'global' | 'aux_pane' | 'inline';

export interface UiDispatchTicketInput {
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
  readonly mode: 'direct_rpc' | 'shell_fallback' | 'bound';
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
  readonly attachments?: readonly MessageAttachmentInput[];
}

export interface UiSendChatResult {
  readonly mode: 'created_conversation' | 'sent_existing' | 'busy' | 'unavailable';
  readonly conversationId: string | null;
  readonly delivered: boolean;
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
  readonly models?: Partial<RoleModelSettings>;
  readonly includeCodex?: boolean;
}

export interface UiSettingsControlResult {
  readonly settings: DeckUserSettings;
  readonly availableModels?: readonly ModelOption[];
  readonly migratedDb?: boolean;
  readonly syncReport?: MemorySyncReport | null;
  readonly stats?: MemoryStats;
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
  connect(): Promise<{
    readonly capabilities: HostCapabilitiesSummary;
    readonly surfaceHint: DeckSurface;
  }>;
  disconnect(): void;
  getLiveState(viewHint?: DeckSurface): Promise<DeckLiveState>;
  getTicketDetail(query: {
    readonly ticketId?: string;
    readonly conversationId?: string;
    readonly projectId?: string;
  }): Promise<TicketDetailPayload>;
  getConversationThread(params: {
    readonly conversationId: string;
    readonly maxMessages?: number;
  }): Promise<ConversationThreadPayload>;
  controlTicket(params: {
    readonly action: TicketControlAction;
    readonly ticketId?: string;
    readonly conversationId?: string;
    readonly attentionId?: string;
    readonly note?: string;
  }): Promise<Record<string, unknown>>;
  dispatchTicket(params: UiDispatchTicketInput): Promise<UiDispatchTicketResult>;
  sendSuperAgentMessage(params: UiSendChatInput): Promise<UiSendChatResult>;
  controlMemory(params: UiMemoryControlInput): Promise<UiMemoryControlResult>;
  controlSettings(params: UiSettingsControlInput): Promise<UiSettingsControlResult>;
  sendMessageToAgent(text: string): Promise<boolean>;
  attachContextToAgent(label: string, text: string): Promise<boolean>;
  openWorkspaceFolder(localPath: string): Promise<boolean>;
}

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

function localPathToFileUri(localPath: string): string {
  const unified = localPath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(unified)) {
    return `file:///${encodeURI(unified)}`;
  }
  return `file://${encodeURI(unified.startsWith('/') ? unified : `/${unified}`)}`;
}

function applyThemeContext(ctx: Partial<McpUiHostContext> | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

export function createMcpAppBridge(callbacks: BridgeCallbacks = {}): DeckBridge {
  const app = new App({ name: 'SuperAgent Deck', version: '0.1.0' }, {});
  let connected = false;
  let inFlightLiveState: Promise<DeckLiveState> | null = null;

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
      if (connected) {
        connected = false;
        void app.close();
      }
    },

    async getLiveState(viewHint?: DeckSurface): Promise<DeckLiveState> {
      // 合并并发轮询，保证在 24 并发上限内安全运行
      if (inFlightLiveState) return inFlightLiveState;
      inFlightLiveState = app
        .callServerTool({
          name: 'ui_get_live_state',
          arguments: viewHint ? { viewHint } : {},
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

    async controlTicket(params): Promise<Record<string, unknown>> {
      const res = await app.callServerTool({
        name: 'ui_ticket_control',
        arguments: { ...params },
      });
      if (res.isError) {
        throw new Error('ui_ticket_control 操作失败');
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
