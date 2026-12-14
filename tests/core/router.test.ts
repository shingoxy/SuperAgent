import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openLedgerDb, type LedgerStore } from '../../src/core/db.js';
import {
  detectCrossProjectIntent,
  extractQueryMatchTerms,
  routeQueryAcrossProjects,
} from '../../src/core/router.js';
import type { ConversationSummary, ProjectInfo, ResolvedPaths } from '../../src/core/types.js';

const tempDirs: string[] = [];

function createRouterTestEnv(): {
  readonly store: LedgerStore;
  readonly paths: ResolvedPaths;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-router-test-'));
  tempDirs.push(root);
  const paths: ResolvedPaths = {
    dataDir: root,
    superagentDbPath: path.join(root, 'superagent.db'),
    hookLogPath: path.join(root, 'hooks.log'),
    projectsDir: path.join(root, 'projects'),
    summariesDbPath: path.join(root, 'conversation_summaries.db'),
    brainDir: path.join(root, 'brain'),
    daemonDir: path.join(root, 'daemon'),
    codexMemoriesV2Dir: path.join(root, 'codex_v2'),
  };
  fs.mkdirSync(paths.projectsDir, { recursive: true });
  const store = openLedgerDb(paths.superagentDbPath);
  return { store, paths };
}

function makeProject(overrides: Partial<ProjectInfo> & { readonly id: string; readonly name: string }): ProjectInfo {
  return {
    folderPaths: [`D:\\Projects\\${overrides.name}`],
    folderUris: [],
    isSystem: false,
    isOutsideProject: false,
    ...overrides,
  };
}

function makeConv(
  overrides: Partial<ConversationSummary> & {
    readonly conversationId: string;
    readonly projectId: string;
  },
): ConversationSummary {
  const now = Date.now();
  return {
    title: '测试会话',
    preview: '',
    stepCount: 4,
    lastModifiedTime: new Date(now).toISOString(),
    lastModifiedMs: now,
    workspaceUris: [],
    workspacePaths: [],
    status: 'CASCADE_RUN_STATUS_IDLE',
    source: 'cascade',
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('router multi-signal deterministic cross-project scorer', () => {
  it('extracts discriminating ASCII terms and CJK bigrams while filtering generic stop words', () => {
    const { asciiTerms, cjkBigrams } = extractQueryMatchTerms(
      'please check AW86008 烧录错误码 in the project status',
    );
    expect(asciiTerms).toContain('aw86008');
    expect(asciiTerms).not.toContain('please');
    expect(asciiTerms).not.toContain('project');
    expect(cjkBigrams).toContain('烧录');
    expect(cjkBigrams).toContain('错误');
  });

  it('handles 20+ bilingual routing queries, disambiguation, and anti-interruption gates', () => {
    const { store, paths } = createRouterTestEnv();
    try {
      const nowMs = Date.UTC(2026, 11, 13, 12, 0, 0);
      const projects: ProjectInfo[] = [
        makeProject({
          id: 'proj-ois',
          name: 'OISCal_2025',
          folderPaths: ['D:\\Projects\\OIS_Tester\\OISCal_2025'],
        }),
        makeProject({
          id: 'proj-aw100',
          name: 'AW86100_SoC_SDK_V1.0.1',
          folderPaths: ['D:\\Projects\\AW86100_SoC_SDK_V1.0.1'],
        }),
        makeProject({
          id: 'proj-aw008',
          name: 'AW86008_Tools',
          folderPaths: ['D:\\Projects\\AW86008外发资料'],
        }),
        makeProject({
          id: 'proj-drama',
          name: 'MiniDramaSuite',
          folderPaths: ['E:\\Local AI Video\\LocalMiniDrama'],
        }),
        makeProject({
          id: 'proj-macro',
          name: '局部微距相机',
          folderPaths: ['D:\\Projects\\MacroCam'],
        }),
        makeProject({
          id: 'proj-generic',
          name: 'MobileHost',
          folderPaths: ['D:\\Projects\\app'],
        }),
        makeProject({
          id: 'proj-sys',
          name: 'daemon-internal',
          isSystem: true,
          folderPaths: [],
        }),
        makeProject({
          id: 'outside-of-project',
          name: 'outside',
          isOutsideProject: true,
          folderPaths: [],
        }),
      ];

      // 预置工单、长期记忆与会话目录
      const tktOis = store.createTicket({
        projectId: 'proj-ois',
        projectName: 'OISCal_2025',
        title: 'Stage 5 FindBestGain',
        goal: '验证 CM824 SR 计算',
      });

      store.saveMemory({
        projectId: 'proj-aw008',
        projectName: 'AW86008_Tools',
        kind: 'pitfall',
        factKey: 'isp-err-29',
        title: '晨安 ISP 烧录错误码 -29 排查',
        content: 'RET_ISP_FLASH_ERROR1 (-29) 需核对 get_tick_ms 时钟配置与原理图拉高',
      });
      store.saveMemory({
        projectId: 'proj-ois',
        projectName: 'OISCal_2025',
        kind: 'decision',
        factKey: 'cm824-sr',
        title: 'CM824 FindBestGain SR 容差门禁',
        content: 'D06 固定输入 SR 容差由 OISCalibrationEngine 统一收口',
      });
      store.saveMemory({
        projectId: 'proj-drama',
        projectName: 'MiniDramaSuite',
        kind: 'project_brief',
        factKey: 'brief-drama',
        title: '四步加速视频生成概览',
        content: 'LightX2V GPU 加速工作流',
      });

      store.upsertSessionCatalogEntry({
        conversationId: '11111111-aaaa-4bbb-8ccc-000000000001',
        projectId: 'proj-aw100',
        projectName: 'AW86100_SoC_SDK_V1.0.1',
        title: 'Hall PGA02 灵敏度标定',
        preview: '对比 0xF454 原始 ADC 码值与电流音',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 12,
        lastModifiedTime: new Date(nowMs - 60 * 60 * 1000).toISOString(),
        lastModifiedMs: nowMs - 60 * 60 * 1000,
        notFullyIdle: false,
        topics: ['PGA02', '0xF454', 'Hall'],
        indexedAt: new Date(nowMs).toISOString(),
      });
      store.upsertSessionCatalogEntry({
        conversationId: '22222222-aaaa-4bbb-8ccc-000000000002',
        projectId: 'proj-aw100',
        projectName: 'AW86100_SoC_SDK_V1.0.1',
        title: '历史基线记录',
        preview: '旧版固件备份',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 5,
        lastModifiedTime: new Date(nowMs - 8 * 60 * 60 * 1000).toISOString(),
        lastModifiedMs: nowMs - 8 * 60 * 60 * 1000,
        notFullyIdle: false,
        topics: ['backup'],
        indexedAt: new Date(nowMs).toISOString(),
      });

      const recentConvs: ConversationSummary[] = [
        makeConv({
          conversationId: '11111111-aaaa-4bbb-8ccc-000000000001',
          projectId: 'proj-aw100',
          title: 'Hall PGA02 灵敏度标定',
          preview: '对比 0xF454 原始 ADC',
          lastModifiedMs: nowMs - 60 * 60 * 1000,
          notFullyIdle: false,
        }),
        makeConv({
          conversationId: '33333333-bbbb-4ccc-8ddd-000000000003',
          projectId: 'proj-ois',
          title: 'OIS 运行中主任务',
          preview: '正在修改 OISCalibrationEngine',
          lastModifiedMs: nowMs - 10_000,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          notFullyIdle: true,
        }),
        makeConv({
          conversationId: '44444444-cccc-4ddd-8eee-000000000004',
          projectId: 'proj-aw008',
          title: '晨安烧录排查-1',
          lastModifiedMs: nowMs - 30 * 60 * 1000,
          notFullyIdle: false,
        }),
        makeConv({
          conversationId: '55555555-cccc-4ddd-8eee-000000000005',
          projectId: 'proj-aw008',
          title: '晨安烧录排查-2',
          lastModifiedMs: nowMs - 50 * 60 * 1000,
          notFullyIdle: false,
        }),
        makeConv({
          conversationId: '66666666-dddd-4eee-8fff-000000000006',
          projectId: 'proj-macro',
          title: '对焦曲线校准',
          lastModifiedMs: nowMs - 45 * 60 * 1000,
          notFullyIdle: false,
        }),
      ];

      // 1) 空项目列表返回 none
      expect(
        routeQueryAcrossProjects(store, paths, '任意查询', { projects: [], recentConvs, nowMs })
          .confidence,
      ).toBe('none');

      // 2) explicitProjectId 直接锁定高置信，包括受显式指定的系统项目
      const byExplicit = routeQueryAcrossProjects(store, paths, '查看进度', {
        projects,
        explicitProjectId: 'proj-macro',
        recentConvs,
        nowMs,
      });
      expect(byExplicit.confidence).toBe('high');
      expect(byExplicit.candidates[0]?.projectId).toBe('proj-macro');
      expect(byExplicit.safeIdleConversationId).toBe('66666666-dddd-4eee-8fff-000000000006');

      const byExplicitSys = routeQueryAcrossProjects(store, paths, '守护进程状态', {
        projects,
        explicitProjectId: 'proj-sys',
        recentConvs,
        nowMs,
      });
      expect(byExplicitSys.candidates[0]?.projectId).toBe('proj-sys');

      // 3) 显式工单号 tkt_... 命中所属项目
      const byTicket = routeQueryAcrossProjects(store, paths, `请继续处理 ${tktOis.id}`, {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byTicket.confidence).toBe('high');
      expect(byTicket.candidates[0]?.projectId).toBe('proj-ois');
      expect(byTicket.candidates[0]?.reasons.some((r) => r.includes(tktOis.id))).toBe(true);

      // 4) 完整 UUID 会话 ID 命中
      const byFullUuid = routeQueryAcrossProjects(
        store,
        paths,
        '继续 66666666-dddd-4eee-8fff-000000000006 的工作',
        { projects, recentConvs, nowMs },
      );
      expect(byFullUuid.confidence).toBe('high');
      expect(byFullUuid.candidates[0]?.projectId).toBe('proj-macro');
      expect(byFullUuid.safeIdleConversationId).toBe('66666666-dddd-4eee-8fff-000000000006');

      // 5) 8 位短会话前缀命中
      const byShortUuid = routeQueryAcrossProjects(store, paths, '复盘会话 11111111 结果', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byShortUuid.confidence).toBe('high');
      expect(byShortUuid.candidates[0]?.projectId).toBe('proj-aw100');

      // 6) 完整英文项目名直接点名
      const byExactEn = routeQueryAcrossProjects(store, paths, '检查 OISCal_2025 当前构建', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byExactEn.confidence).toBe('high');
      expect(byExactEn.candidates[0]?.projectId).toBe('proj-ois');

      // 7) 下划线/分隔符项目特征词分段匹配
      const bySegment = routeQueryAcrossProjects(store, paths, '看看 aw86100 那边的参数', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(bySegment.candidates[0]?.projectId).toBe('proj-aw100');
      expect(['high', 'medium']).toContain(bySegment.confidence);

      // 8) 中文项目名精确匹配
      const byCnName = routeQueryAcrossProjects(store, paths, '局部微距相机 对焦效果如何', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byCnName.confidence).toBe('high');
      expect(byCnName.candidates[0]?.projectId).toBe('proj-macro');

      // 9) 下划线规范化空格匹配
      const byNormSpace = routeQueryAcrossProjects(store, paths, 'check oiscal 2025 build', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byNormSpace.confidence).toBe('high');
      expect(byNormSpace.candidates[0]?.projectId).toBe('proj-ois');

      // 10) 本地文件夹末级目录名匹配（当项目显示名不同）
      const byFolderBase = routeQueryAcrossProjects(store, paths, '检查 LocalMiniDrama 工作流', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byFolderBase.confidence).toBe('high');
      expect(byFolderBase.candidates[0]?.projectId).toBe('proj-drama');

      // 11) 泛化目录名（如 app）不得误匹配
      const byGenericFolder = routeQueryAcrossProjects(store, paths, 'check app configuration', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byGenericFolder.candidates.some((c) => c.projectId === 'proj-generic')).toBe(false);

      // 12) FTS5 + 2-gram 记忆检索命中
      const byMemory = routeQueryAcrossProjects(store, paths, '为什么报 RET_ISP_FLASH_ERROR1 烧录错误码', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byMemory.candidates[0]?.projectId).toBe('proj-aw008');
      expect(byMemory.candidates[0]?.reasons.some((r) => r.includes('条记忆'))).toBe(true);

      // 13) session_catalog topics / title 语义命中
      const byCatalog = routeQueryAcrossProjects(store, paths, '对比 0xF454 PGA02 Hall 码值', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byCatalog.candidates[0]?.projectId).toBe('proj-aw100');
      expect(byCatalog.candidates[0]?.reasons.some((r) => r.includes('个会话'))).toBe(true);

      // 14) 中文语义仅命中 CM824 FindBestGain 决策记忆
      const byDecisionMem = routeQueryAcrossProjects(store, paths, 'CM824 FindBestGain SR 容差门禁状态', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byDecisionMem.candidates[0]?.projectId).toBe('proj-ois');

      // 15) LightX2V 命中的同时不包含被排除的 outside-of-project
      const byLightX2v = routeQueryAcrossProjects(store, paths, 'LightX2V GPU 加速工作流', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(byLightX2v.candidates[0]?.projectId).toBe('proj-drama');
      expect(byLightX2v.candidates.some((c) => c.projectId === 'outside-of-project')).toBe(false);

      // 16) 显式同时点名两个项目 => ambiguous
      const twoExplicit = routeQueryAcrossProjects(
        store,
        paths,
        '对比 OISCal_2025 和 局部微距相机 两个项目进度',
        { projects, recentConvs, nowMs },
      );
      expect(twoExplicit.confidence).toBe('ambiguous');
      expect(twoExplicit.safeIdleConversationId).toBeNull();
      expect(twoExplicit.ambiguityReason).toContain('相关性接近');

      // 17) 无关闲聊 => none
      const irrelevant = routeQueryAcrossProjects(store, paths, '今天晚饭吃什么比较好', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(irrelevant.confidence).toBe('none');
      expect(irrelevant.candidates).toHaveLength(0);

      // 18) 防打断门禁：目标项目有 RUNNING 会话 => 绝不返回 safeIdleConversationId
      const runningProjectRoute = routeQueryAcrossProjects(store, paths, '继续推进 OISCal_2025', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(runningProjectRoute.confidence).toBe('high');
      expect(runningProjectRoute.safeIdleConversationId).toBeNull();
      expect(runningProjectRoute.ambiguityReason).toContain('运行中会话');

      // 19) 防打断门禁：<2h 内有 2 个并行空闲会话 => 不猜复用，safeIdleConversationId 为 null
      const concurrentIdleRoute = routeQueryAcrossProjects(store, paths, '查看 AW86008_Tools', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(concurrentIdleRoute.confidence).toBe('high');
      expect(concurrentIdleRoute.safeIdleConversationId).toBeNull();
      expect(concurrentIdleRoute.ambiguityReason).toContain('并行空闲会话');

      // 20) 防打断门禁：唯一近期空闲会话（另一会话相距 >2h 且 0 running 且 openTicket<=1）=> 安全复用最新空闲会话
      const safeIdleRoute = routeQueryAcrossProjects(
        store,
        paths,
        '继续 AW86100_SoC_SDK_V1.0.1 调试',
        { projects, recentConvs, nowMs },
      );
      expect(safeIdleRoute.confidence).toBe('high');
      expect(safeIdleRoute.safeIdleConversationId).toBe('11111111-aaaa-4bbb-8ccc-000000000001');

      // 21) 跨项目意图识别：绝不返回 high，避免错误锁死单个项目
      expect(detectCrossProjectIntent('所有 OISCal 相关项目进度汇总')).toBe(true);
      expect(detectCrossProjectIntent('OISCal_2025 的 Stage 5 进度')).toBe(false);
      const crossRoute = routeQueryAcrossProjects(store, paths, '汇总所有 AW86100 相关项目的进度', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(crossRoute.confidence).not.toBe('high');
      expect(crossRoute.safeIdleConversationId).toBeNull();

      // 22) 排除「深度审核 ·」衍生会话标题，防止审计会话干扰常规业务会话匹配
      const auditTrapConvs: ConversationSummary[] = [
        ...recentConvs,
        makeConv({
          conversationId: '77777777-eeee-4fff-8000-000000000007',
          projectId: 'proj-macro',
          title: '深度审核 · MobileHost 微信发布审核',
          preview: '审核发布日志',
          lastModifiedMs: nowMs - 60_000,
          notFullyIdle: false,
        }),
      ];
      const excludeAuditRoute = routeQueryAcrossProjects(store, paths, '微信小程序审核结论', {
        projects,
        recentConvs: auditTrapConvs,
        nowMs,
      });
      expect(
        excludeAuditRoute.candidates.some(
          (c) =>
            c.projectId === 'proj-macro' && c.reasons.some((r) => r.includes('深度审核')),
        ),
      ).toBe(false);
    } finally {
      store.close();
    }
  });

  it('ignores 1-2 digit numeric error codes when matching ISO date timestamps in unrelated rollouts', () => {
    const { store, paths } = createRouterTestEnv();
    try {
      const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
      const projects: ProjectInfo[] = [
        makeProject({ id: 'proj-ai', name: 'AI-GirlFriend', folderPaths: ['E:\\AI-GirlFriend'] }),
        makeProject({ id: 'proj-aw008', name: 'AW86008外发资料', folderPaths: ['D:\\Projects\\AW86008外发资料'] }),
      ];

      store.saveMemory({
        projectId: 'proj-ai',
        projectName: 'AI-GirlFriend',
        kind: 'codex_rollout',
        factKey: 'codex:ai-upscaler',
        title: 'comfyui minimax h3 upscaler guidance',
        content: '[工作区: E:\\AI-GirlFriend | 更新时间: 2026-11-29T07:13:21]\n排查 ComfyUI 工作流报错问题。',
      });
      store.saveMemory({
        projectId: 'proj-ai',
        projectName: 'AI-GirlFriend',
        kind: 'codex_rollout',
        factKey: 'codex:ai-extra',
        title: 'wallpaper workflow notes',
        content: '完全无关的历史记录。',
      });
      store.saveMemory({
        projectId: 'proj-aw008',
        projectName: 'AW86008外发资料',
        kind: 'codex_rollout',
        factKey: 'codex:aw008-v174',
        title: 'ezviz aw86008 v174 flash package',
        content: '核对晨安 V1.7.4 烧录专用库、原理图确认与固件包校验。',
      });

      const recentConvs: ConversationSummary[] = [
        makeConv({
          conversationId: 'aaaa1111-0000-4000-8000-000000000001',
          projectId: 'proj-ai',
          title: '近期视觉生成会话',
          lastModifiedMs: nowMs - 30 * 60 * 1000,
        }),
        makeConv({
          conversationId: 'bbbb2222-0000-4000-8000-000000000002',
          projectId: 'proj-aw008',
          title: '萤石库',
          lastModifiedMs: nowMs - 10 * 24 * 60 * 60 * 1000,
        }),
      ];

      const { asciiTerms } = extractQueryMatchTerms('晨安原理图烧录报错 -29');
      expect(asciiTerms).not.toContain('29');

      const routed = routeQueryAcrossProjects(store, paths, '晨安原理图烧录报错 -29', {
        projects,
        recentConvs,
        nowMs,
      });
      expect(routed.candidates[0]?.projectName).toBe('AW86008外发资料');
    } finally {
      store.close();
    }
  });
});
