import { describe, expect, it } from 'vitest';
import {
  classifyModifiedFile,
  evaluateAuditRisk,
  extractModuleDir,
  formatRiskLevelLabel,
} from '../../src/core/audit-risk.js';
import { evaluateAutoLlmAuditDecision } from '../../src/core/auto-audit.js';
import type {
  AuditEvidence,
  AuditRecord,
  CommandEvidence,
  ConversationSummary,
  ErrorEvidence,
} from '../../src/core/types.js';

function makeCmd(overrides: Partial<CommandEvidence> = {}): CommandEvidence {
  return {
    stepIndex: 4,
    toolName: 'run_command',
    command: 'pnpm test',
    summary: 'Run unit tests',
    exitCode: 0,
    status: 'DONE',
    isError: false,
    truncated: false,
    createdAt: '2026-12-13T10:00:00Z',
    outputPreview: 'ok',
    ...overrides,
  };
}

function makeErr(overrides: Partial<ErrorEvidence> = {}): ErrorEvidence {
  return {
    stepIndex: 2,
    toolName: 'run_command',
    status: 'ERROR',
    message: 'Type error fixed',
    createdAt: '2026-12-13T09:59:00Z',
    ...overrides,
  };
}

function makeEvidence(overrides: Partial<AuditEvidence> = {}): AuditEvidence {
  return {
    conversationId: 'conv-risk-1',
    fileExists: true,
    totalSteps: 6,
    lastStepIndex: 5,
    commands: [makeCmd()],
    modifiedFiles: [],
    errors: [],
    truncatedStepsCount: 0,
    lastUserInput: '请完成任务并验证',
    lastAssistantReply: '已完成，测试通过',
    claimRisks: [],
    suggestedVerdict: 'pass_offline',
    ...overrides,
  };
}

function makeConv(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  const now = Date.now();
  return {
    conversationId: 'conv-risk-1',
    title: '风险分级测试对话',
    preview: '完成功能改动',
    stepCount: 6,
    lastModifiedTime: new Date(now).toISOString(),
    lastModifiedMs: now,
    workspaceUris: [],
    workspacePaths: ['e:\\SuperAgent'],
    status: 'CASCADE_RUN_STATUS_IDLE',
    source: 'cascade',
    projectId: 'proj-1',
    agentName: 'worker',
    parentConversationId: '',
    nestingDepth: 0,
    notFullyIdle: false,
    killed: false,
    lastUserInputTime: new Date(now - 60_000).toISOString(),
    lastUserInputMs: now - 60_000,
    lastUserInputStepIndex: 0,
    groupId: '',
    ...overrides,
  };
}

function makeAudit(overrides: Partial<AuditRecord> = {}): AuditRecord {
  const now = new Date().toISOString();
  return {
    id: 'aud_test_1',
    ticketId: null,
    conversationId: 'conv-risk-1',
    verdict: 'pass_offline',
    evidence: makeEvidence({ modifiedFiles: ['src/features/helper.ts'] }),
    notes: '[自动对拍] 改 1 文件 · 跑 1 命令',
    auditedAt: now,
    auditTier: 'rule_auto',
    deepStatus: 'none',
    riskLevel: 'low',
    riskScore: 15,
    riskReasons: ['局部 1 个非核心文件微调且已验证通过'],
    findings: [],
    ...overrides,
  };
}

describe('audit-risk deterministic classifier & evaluator', () => {
  it('classifies docs/assets, styles, tests, core/arch contracts, and regular logic files', () => {
    expect(classifyModifiedFile('')).toBe('doc_or_asset');
    expect(classifyModifiedFile('"docs/PHASE2_PLAN.md"')).toBe('doc_or_asset');
    expect(classifyModifiedFile('assets/screenshot.png')).toBe('doc_or_asset');
    expect(classifyModifiedFile('build/output.log')).toBe('doc_or_asset');

    expect(classifyModifiedFile('src/ui/styles.css')).toBe('style');
    expect(classifyModifiedFile('themes/dark.scss')).toBe('style');

    expect(classifyModifiedFile('tests/core/router.test.ts')).toBe('test');
    expect(classifyModifiedFile('src/__tests__/foo.ts')).toBe('test');
    expect(classifyModifiedFile('src\\features\\calc.spec.tsx')).toBe('test');

    expect(classifyModifiedFile('package.json')).toBe('core_arch');
    expect(classifyModifiedFile('tsconfig.ui.json')).toBe('core_arch');
    expect(classifyModifiedFile('vite.config.ts')).toBe('core_arch');
    expect(classifyModifiedFile('src/core/db.ts')).toBe('core_arch');
    expect(classifyModifiedFile('src/mcp/server.ts')).toBe('core_arch');
    expect(classifyModifiedFile('src/core/router.ts')).toBe('core_arch');
    expect(classifyModifiedFile('CMakeLists.txt')).toBe('core_arch');
    expect(classifyModifiedFile('inc/aw86008_build_config.h')).toBe('core_arch');
    expect(classifyModifiedFile('plugin-template/agents/auditor.md')).toBe('core_arch');
    expect(classifyModifiedFile('scripts/build-plugin.mjs')).toBe('core_arch');

    expect(classifyModifiedFile('src/features/calc.ts')).toBe('logic');
    expect(classifyModifiedFile('src/ui/App.tsx')).toBe('logic');
  });

  it('extracts normalized top-level module directories cleanly', () => {
    expect(extractModuleDir('e:\\SuperAgent\\src\\core\\db.ts')).toBe('src/core');
    expect(extractModuleDir('src/ui/components/DetailDrawer.tsx')).toBe('src/ui');
    expect(extractModuleDir('src/app.ts')).toBe('src');
    expect(extractModuleDir('packages/sdk/index.ts')).toBe('packages/sdk');
    expect(extractModuleDir('features/auth/login.ts')).toBe('features');
    expect(extractModuleDir('README.md')).toBe('.');
  });

  it('formats risk level labels in Chinese', () => {
    expect(formatRiskLevelLabel('none')).toBe('无风险');
    expect(formatRiskLevelLabel('low')).toBe('低风险');
    expect(formatRiskLevelLabel('medium')).toBe('中风险');
    expect(formatRiskLevelLabel('high')).toBe('高风险');
  });

  it('returns none for pure read-only Q&A and low for docs/styles only', () => {
    const qaRisk = evaluateAuditRisk(
      makeEvidence({ modifiedFiles: [], commands: [], suggestedVerdict: 'info_only' }),
    );
    expect(qaRisk.riskLevel).toBe('none');
    expect(qaRisk.riskScore).toBe(0);
    expect(qaRisk.shouldAutoDeepAudit).toBe(false);

    const docsRisk = evaluateAuditRisk(
      makeEvidence({ modifiedFiles: ['README.md', 'docs/SUMMARY.md'], commands: [] }),
    );
    expect(docsRisk.riskLevel).toBe('low');
    expect(docsRisk.riskScore).toBe(10);
    expect(docsRisk.shouldAutoDeepAudit).toBe(false);
    expect(docsRisk.substantiveFiles).toHaveLength(0);

    const cssRisk = evaluateAuditRisk(
      makeEvidence({ modifiedFiles: ['src/ui/styles.css'], commands: [] }),
    );
    expect(cssRisk.riskLevel).toBe('low');
    expect(cssRisk.riskScore).toBe(15);
    expect(cssRisk.shouldAutoDeepAudit).toBe(false);
  });

  it('skips small verified local changes while flagging unverified local edits as medium trigger', () => {
    const verifiedLocal = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts', 'src/features/b.ts', 'tests/features/a.test.ts'],
        commands: [makeCmd()],
      }),
    );
    expect(verifiedLocal.riskLevel).toBe('low');
    expect(verifiedLocal.shouldAutoDeepAudit).toBe(false);
    expect(verifiedLocal.moduleDirs).toEqual(['src/features']);

    const unverifiedLocal = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts'],
        commands: [],
      }),
    );
    expect(unverifiedLocal.riskLevel).toBe('medium');
    expect(unverifiedLocal.riskScore).toBe(55);
    expect(unverifiedLocal.shouldAutoDeepAudit).toBe(true);

    const recoveredMidTurn = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts'],
        errors: [makeErr()],
        commands: [
          makeCmd({ stepIndex: 2, command: 'pnpm typecheck', exitCode: 1, isError: true }),
          makeCmd({ stepIndex: 4, command: 'pnpm typecheck', exitCode: 0, isError: false }),
        ],
      }),
    );
    expect(recoveredMidTurn.riskLevel).toBe('medium');
    expect(recoveredMidTurn.riskScore).toBe(35);
    expect(recoveredMidTurn.shouldAutoDeepAudit).toBe(false);
  });

  it('triggers high risk for contradictions, failures, claimRisks, core files, cross-module, or >=3 logic files', () => {
    const contradiction = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts'],
        suggestedVerdict: 'contradiction',
        claimRisks: ['宣称测试通过但最后一条命令 exit=1'],
      }),
    );
    expect(contradiction.riskLevel).toBe('high');
    expect(contradiction.riskScore).toBeGreaterThanOrEqual(90);
    expect(contradiction.shouldAutoDeepAudit).toBe(true);

    const failedCmd = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts'],
        commands: [makeCmd({ exitCode: 2, isError: true })],
      }),
    );
    expect(failedCmd.riskLevel).toBe('high');
    expect(failedCmd.shouldAutoDeepAudit).toBe(true);

    const coreArch = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/core/db.ts'],
      }),
    );
    expect(coreArch.riskLevel).toBe('high');
    expect(coreArch.riskScore).toBeGreaterThanOrEqual(75);
    expect(coreArch.shouldAutoDeepAudit).toBe(true);

    const crossModule = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/ui/App.tsx', 'src/mcp/live-state.ts'],
      }),
    );
    expect(crossModule.riskLevel).toBe('high');
    expect(crossModule.riskScore).toBeGreaterThanOrEqual(70);
    expect(crossModule.moduleDirs).toEqual(['src/ui', 'src/mcp']);
    expect(crossModule.shouldAutoDeepAudit).toBe(true);

    const multiLogic = evaluateAuditRisk(
      makeEvidence({
        modifiedFiles: ['src/features/a.ts', 'src/features/b.ts', 'src/features/c.ts'],
      }),
    );
    expect(multiLogic.riskLevel).toBe('high');
    expect(multiLogic.riskScore).toBeGreaterThanOrEqual(65);
    expect(multiLogic.shouldAutoDeepAudit).toBe(true);
  });
});

describe('evaluateAutoLlmAuditDecision policy, state & hourly quota gating', () => {
  const now = Date.now();

  it('enforces prerequisites, off policy, and SQLite durable deepStatus deduplication', () => {
    const conv = makeConv({ lastModifiedMs: now - 5_000 });
    const highAudit = makeAudit({
      evidence: makeEvidence({ modifiedFiles: ['src/core/db.ts'] }),
      auditedAt: new Date(now).toISOString(),
    });

    expect(
      evaluateAutoLlmAuditDecision({
        conv,
        latestAudit: highAudit,
        ackMs: 0,
        lastDispatchedMs: 0,
        hasLsEndpoint: false,
        memoryConsent: 'granted',
        nowMs: now,
      }).skipReason,
    ).toBe('disabled');

    expect(
      evaluateAutoLlmAuditDecision({
        conv,
        latestAudit: highAudit,
        ackMs: 0,
        lastDispatchedMs: 0,
        hasLsEndpoint: true,
        memoryConsent: 'granted',
        autoAuditPolicy: 'off',
        nowMs: now,
      }).skipReason,
    ).toBe('policy_off');

    for (const deepStatus of ['queued', 'running', 'completed'] as const) {
      expect(
        evaluateAutoLlmAuditDecision({
          conv,
          latestAudit: makeAudit({
            deepStatus,
            evidence: makeEvidence({ modifiedFiles: ['src/core/db.ts'] }),
            auditedAt: new Date(now).toISOString(),
          }),
          ackMs: 0,
          lastDispatchedMs: 0,
          hasLsEndpoint: true,
          memoryConsent: 'granted',
          autoAuditPolicy: 'risk_based',
          nowMs: now,
        }).skipReason,
      ).toBe('already_audited');
    }
  });

  it('distinguishes risk_based vs all_code_changes and enforces maxAutoAuditsPerHour quota', () => {
    const conv = makeConv({ lastModifiedMs: now - 5_000 });
    const smallVerifiedAudit = makeAudit({
      evidence: makeEvidence({ modifiedFiles: ['src/features/a.ts'] }),
      auditedAt: new Date(now).toISOString(),
    });
    const docsAudit = makeAudit({
      evidence: makeEvidence({ modifiedFiles: ['README.md'], commands: [] }),
      auditedAt: new Date(now).toISOString(),
    });
    const highAudit = makeAudit({
      evidence: makeEvidence({ modifiedFiles: ['src/core/server.ts'] }),
      auditedAt: new Date(now).toISOString(),
    });

    // 无项目聊天不自动触发重型严格审核
    const freeChat = evaluateAutoLlmAuditDecision({
      conv: { ...conv, projectId: 'outside-of-project' },
      projectIsOutsideProject: true,
      ticketId: null,
      latestAudit: highAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      nowMs: now,
    });
    expect(freeChat.trigger).toBe(false);
    expect(freeChat.skipReason).toBe('free_chat_manual_only');

    // 项目内直接发起的「项目工单」默认仅做轻量整理+规则对拍；开启开关后才自动触发严审与视觉先审
    const projectDirectDefault = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: null,
      latestAudit: highAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      nowMs: now,
    });
    expect(projectDirectDefault.trigger).toBe(false);
    expect(projectDirectDefault.skipReason).toBe('project_direct_manual_only');

    const projectDirectHigh = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: null,
      latestAudit: highAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      autoAuditProjectDirectTickets: true,
      nowMs: now,
    });
    expect(projectDirectHigh.trigger).toBe(true);

    const projectDirectVisual = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: null,
      hasVisualDeliverables: true,
      autoVisualAuditForTickets: true,
      autoAuditProjectDirectTickets: true,
      latestAudit: docsAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      nowMs: now,
    });
    expect(projectDirectVisual.trigger).toBe(true);

    const projectDirectLow = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: null,
      latestAudit: smallVerifiedAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      autoAuditProjectDirectTickets: true,
      nowMs: now,
    });
    expect(projectDirectLow.trigger).toBe(false);
    expect(projectDirectLow.skipReason).toBe('low_risk');

    // 受管派发工单：risk_based 跳过低风险局部已验证改动，但放行核心/高风险或含视觉交付物
    const riskLow = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      latestAudit: smallVerifiedAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      nowMs: now,
    });
    expect(riskLow.trigger).toBe(false);
    expect(riskLow.skipReason).toBe('low_risk');

    const visualTicket = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      hasVisualDeliverables: true,
      autoVisualAuditForTickets: true,
      latestAudit: docsAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      nowMs: now,
    });
    expect(visualTicket.trigger).toBe(true);

    // all_code_changes 对小源码改动也会触发，但纯文档仍免检
    const allCodeSmall = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      latestAudit: smallVerifiedAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'all_code_changes',
      nowMs: now,
    });
    expect(allCodeSmall.trigger).toBe(true);

    const allCodeDocs = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      latestAudit: docsAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'all_code_changes',
      nowMs: now,
    });
    expect(allCodeDocs.trigger).toBe(false);
    expect(allCodeDocs.skipReason).toBe('low_risk');

    // 高风险在配额未满时触发，配额打满时熔断
    const highPass = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      latestAudit: highAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      maxAutoAuditsPerHour: 3,
      autoAuditsLastHour: 2,
      nowMs: now,
    });
    expect(highPass.trigger).toBe(true);
    expect(highPass.risk?.riskLevel).toBe('high');

    const highQuotaCut = evaluateAutoLlmAuditDecision({
      conv,
      ticketId: 'tkt_1',
      latestAudit: highAudit,
      ackMs: 0,
      lastDispatchedMs: 0,
      hasLsEndpoint: true,
      memoryConsent: 'granted',
      autoAuditPolicy: 'risk_based',
      maxAutoAuditsPerHour: 3,
      autoAuditsLastHour: 3,
      nowMs: now,
    });
    expect(highQuotaCut.trigger).toBe(false);
    expect(highQuotaCut.skipReason).toBe('quota_exceeded');
  });
});
