import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractAuditEvidence,
  extractChapterHandoffSummary,
  extractLiveActionSnapshot,
  parseTranscriptLine,
  extractTurnDigestFromReply,
  readConversationThreadMessages,
  readTailSummary,
  readTranscriptIncremental,
  unwrapTranscriptArg,
} from '../../src/core/transcript.js';

const tempDirs: string[] = [];

it('区分后台工具、子会话、审批与异常，不因静默时长报警', () => {
  const opts = { isConversationActive: true, nowMs: Date.parse('2026-12-18T01:00:00Z') };
  const step = (step_index: number, status: string, content = '', type = 'GENERIC') =>
    parseTranscriptLine(JSON.stringify({step_index, status, content, type, created_at:'2026-12-18T00:00:00Z'}))!;
  const tool = extractLiveActionSnapshot('a', [
    step(1,'RUNNING','Tool is running as a background task with task id: a/task-1'),
    step(2,'DONE','','PLANNER_RESPONSE'),
  ], null, opts);
  expect(tool).toMatchObject({isStalled:false, runtimeHint:'后台工具执行中', backgroundSteps:[1]});
  const newTurn = extractLiveActionSnapshot('a',[step(3,'DONE','','USER_INPUT'),step(4,'ERROR')],tool,opts);
  expect(newTurn).toMatchObject({backgroundSteps:[],isStalled:true,runtimeHint:'步骤报错后尚未恢复'});
  const other = extractLiveActionSnapshot('a', [step(3,'DONE','Task id "b/task-1" finished','SYSTEM_MESSAGE')],tool,opts);
  expect(other.backgroundSteps).toEqual([1]);
  const done = extractLiveActionSnapshot('a', [step(4,'DONE','Task id "a/task-1" finished','SYSTEM_MESSAGE')],other,opts);
  expect(done).toMatchObject({isStalled:false,backgroundSteps:[]});
  expect(extractLiveActionSnapshot('a',[],{...done,isStalled:true},{...opts,hasActiveChild:true}))
    .toMatchObject({isStalled:false,runtimeHint:'子 Agent 执行中'});
  expect(extractLiveActionSnapshot('a',[],done,{...opts,hostStatus:'CASCADE_RUN_STATUS_RUNNING'}))
    .toMatchObject({isStalled:false,runtimeHint:'Agent 运行中，暂无新输出'});
  expect(extractLiveActionSnapshot('a',[step(5,'PENDING_APPROVAL')],done,opts))
    .toMatchObject({isStalled:true,runtimeHint:'等待工具审批'});
  const error = extractLiveActionSnapshot('a',[step(5,'ERROR')],done,opts);
  expect(error.isStalled).toBe(true);
  expect(extractLiveActionSnapshot('a',[],error,{...opts,hostStepCount:7}).isStalled).toBe(false);
  expect(extractLiveActionSnapshot('a',[step(6,'RUNNING')],error,opts).isStalled).toBe(false);
});

function makeTempFile(name = 'transcript.jsonl'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-tx-test-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('transcript incremental reader & evidence extractor', () => {
  it('unwraps doubly JSON-encoded tool call arguments', () => {
    expect(unwrapTranscriptArg('"E:\\\\SuperAgent\\\\README.md"')).toBe(
      'E:\\SuperAgent\\README.md',
    );
    expect(unwrapTranscriptArg('10000')).toBe(10000);
    expect(unwrapTranscriptArg('plain-text')).toBe('plain-text');
  });

  it('handles partial lines without advancing byte_offset and resets on shrink', () => {
    const file = makeTempFile();
    const line1 = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-13T02:20:00Z',
      content: '<USER_REQUEST>\nRun pnpm test\n</USER_REQUEST>',
    });
    const line2 = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-13T02:20:05Z',
      model: 'gemini-4-neon',
      input_tokens: 1200,
      output_tokens: 100,
      tool_calls: [
        {
          name: 'run_command',
          args: { CommandLine: '"pnpm test"', toolSummary: '"Run unit tests"' },
        },
      ],
    });

    // 写入第 1 行 + 第 2 行的不完整前半段（无换行符）
    const half = line2.slice(0, 40);
    fs.writeFileSync(file, `${line1}\n${half}`, 'utf8');

    const r1 = readTranscriptIncremental(file, null, 'conv-1');
    expect(r1.newSteps).toHaveLength(1);
    expect(r1.nextCursor.byteOffset).toBe(Buffer.byteLength(`${line1}\n`, 'utf8'));

    // 再次读取同一半行，不推进游标
    const r1b = readTranscriptIncremental(file, r1.nextCursor, 'conv-1');
    expect(r1b.newSteps).toHaveLength(0);
    expect(r1b.nextCursor.byteOffset).toBe(r1.nextCursor.byteOffset);

    // 补全第 2 行 + 坏行 + 第 3 行
    const line3 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-13T02:20:10Z',
      content: 'Command exited with code 0.\nAll passed.',
    });
    fs.appendFileSync(file, `${line2.slice(40)}\n{corrupted-json\n${line3}\n`, 'utf8');

    const r2 = readTranscriptIncremental(file, r1b.nextCursor, 'conv-1');
    expect(r2.newSteps).toHaveLength(2);
    expect(r2.newSteps[0]?.toolCalls?.[0]?.args.CommandLine).toBe('pnpm test');

    const snap = extractLiveActionSnapshot('conv-1', r2.newSteps, null, {
      isConversationActive: true,
      nowMs: Date.parse('2026-12-13T02:25:00Z'),
      stallThresholdSec: 180,
    });
    expect(snap.toolName).toBe('run_command');
    expect(snap.summary).toBe('Run unit tests');
    expect(snap.isStalled).toBe(false);
    expect(snap.silentSeconds).toBe(290);

    // 模拟文件被截断重写（尺寸变小），游标应归零并重新读取
    fs.writeFileSync(file, `${line1}\n`, 'utf8');
    const r3 = readTranscriptIncremental(file, r2.nextCursor, 'conv-1');
    expect(r3.reset).toBe(true);
    expect(r3.newSteps).toHaveLength(1);
  });

  it('extracts commands, modified files, tail summary, and unverified claim risks', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T02:00:00Z',
        content: '<USER_REQUEST>\nFix bug and test\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T02:00:05Z',
        tool_calls: [{ name: 'edit_file', args: { Path: '"src/foo.ts"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T02:00:06Z',
        content: 'Edited src/foo.ts',
        truncated_fields: ['content'],
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T02:00:10Z',
        content: '问题已修复并全部通过验证！',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const ev = extractAuditEvidence('conv-unverified', file);
    expect(ev.modifiedFiles).toEqual(['src/foo.ts']);
    expect(ev.commands).toHaveLength(0);
    expect(ev.truncatedStepsCount).toBe(1);
    expect(ev.claimRisks).toHaveLength(1);
    expect(ev.claimRisks.some((r) => r.includes('truncated_fields'))).toBe(false);
    expect(ev.suggestedVerdict).toBe('incomplete');

    const tail = readTailSummary(file);
    expect(tail.fileExists).toBe(true);
    expect(tail.lastStepIndex).toBe(3);
    expect(tail.lastAssistantReply).toContain('全部通过');
  });

  it('flags contradiction when a file is modified after the last passing command and final reply claims pass', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T03:00:00Z',
        content: '<USER_REQUEST>\nFix and verify\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T03:00:05Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T03:00:10Z',
        content: 'Command exited with code 0.\nAll passed.',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T03:00:15Z',
        tool_calls: [{ name: 'edit_file', args: { Path: '"src/core/calc.ts"' } }],
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T03:00:16Z',
        content: 'Edited src/core/calc.ts',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T03:00:20Z',
        content: '已修复并全部通过验证！',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const ev = extractAuditEvidence('conv-post-edit', file);
    expect(ev.modifiedFiles).toEqual(['src/core/calc.ts']);
    expect(ev.commands).toHaveLength(1);
    expect(ev.claimRisks.some((r) => r.includes('最后一次修改文件后未再执行验证命令'))).toBe(true);
    expect(ev.suggestedVerdict).toBe('contradiction');
  });

  it('extracts info_only audit and turn digest with actionNeeded for read-only planning conversations', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T04:30:00Z',
        content: '<USER_REQUEST>\n制定 Phase 2 实施计划\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T04:30:05Z',
        tool_calls: [{ name: 'read_file', args: { Path: '"README.md"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T04:30:06Z',
        content: 'Read README.md',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T04:30:10Z',
        content: [
          '已完整阅读文档并整理出 Phase 2 三条候选路线草案。',
          '- 产出：docs 路线对比与风险清单。',
          '- 你更倾向选项 1 还是选项 2？请确认是否立即开工。',
        ].join('\n'),
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const ev = extractAuditEvidence('conv-plan-only', file);
    expect(ev.modifiedFiles).toEqual([]);
    expect(ev.commands).toEqual([]);
    expect(ev.claimRisks).toEqual([]);
    expect(ev.suggestedVerdict).toBe('info_only');

    const digest = extractTurnDigestFromReply(ev.lastAssistantReply, {
      title: '制定 Phase 2 实施计划',
    });
    expect(digest.whatGenerated).toContain('Phase 2 三条候选路线草案');
    expect(digest.actionNeeded).toContain('选项 1 还是选项 2');
    expect(digest.needsUserAction).toBe(true);
  });

  it('does not falsely flag narrative mentions, markdown headings/code/URLs, or recovered errors as needsUserAction', () => {
    const reply = [
      '### 为什么会出现这个问题？',
      '```ts',
      'const prompt = "请确认选项 1 还是选项 2？";',
      '```',
      '- 修复同一项目下存在其他并发活跃会话时，仍能识别近期未确认对话并生成 turnDigest 高亮到 待你确认。',
      '- 支持方案 A 零 Token 对拍与 `foo?: string` 参数配置。',
      '- 参考 https://example.com/help?confirm=1&mode=a 获取更多背景。',
      '所有修改已部署并完成离线验证，无待办事项。',
    ].join('\n');

    const digest = extractTurnDigestFromReply(reply, {
      title: '完成修复与验证',
      modifiedFiles: ['src/core/transcript.ts'],
      commands: [
        {
          stepIndex: 2,
          toolName: 'run_command',
          command: 'pnpm test',
          summary: 'Run tests (initial failure)',
          exitCode: 1,
          status: 'ERROR',
          isError: true,
          truncated: false,
          createdAt: '2026-12-13T06:00:00Z',
          outputPreview: '1 failed',
        },
        {
          stepIndex: 5,
          toolName: 'run_command',
          command: 'pnpm test',
          summary: 'Run tests (recovered pass)',
          exitCode: 0,
          status: 'DONE',
          isError: false,
          truncated: false,
          createdAt: '2026-12-13T06:02:00Z',
          outputPreview: 'all passed',
        },
      ],
      errors: [
        {
          stepIndex: 2,
          toolName: 'run_command',
          status: 'ERROR',
          message: 'initial failure before fix',
          createdAt: '2026-12-13T06:00:00Z',
        },
      ],
    });

    expect(digest.needsUserAction).toBe(false);
    expect(digest.actionNeeded).toBe('');
    expect(digest.whatGenerated).toContain('修改 1 文件');
  });

  it('limits extractAuditEvidence to latest user turn when latestTurnOnly is enabled', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T05:00:00Z',
        content: '<USER_REQUEST>\n第一轮改动\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T05:00:05Z',
        tool_calls: [{ name: 'edit_file', args: { Path: '"src/old.ts"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-13T05:00:06Z',
        content: 'Command exited with code 1.',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T05:00:10Z',
        content: '第一轮完成。',
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T06:00:00Z',
        content: '<USER_REQUEST>\n第二轮仅做说明\n</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T06:00:05Z',
        content: '第二轮已完成分析，已将结果同步说明，无文件修改。',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const fullEv = extractAuditEvidence('conv-2turn', file);
    expect(fullEv.modifiedFiles).toEqual(['src/old.ts']);
    expect(fullEv.errors).toHaveLength(1);

    const latestEv = extractAuditEvidence('conv-2turn', file, { latestTurnOnly: true });
    expect(latestEv.modifiedFiles).toEqual([]);
    expect(latestEv.commands).toEqual([]);
    expect(latestEv.errors).toEqual([]);
    expect(latestEv.suggestedVerdict).toBe('info_only');
    expect(latestEv.lastAssistantReply).toContain('第二轮已完成分析');
  });

  it('suppresses 20 recovered or non-command errors when suggestedVerdict is pass_offline', () => {
    const errors = Array.from({ length: 20 }, (_, i) => ({
      stepIndex: 100 + i,
      toolName: 'read_file',
      status: 'ERROR',
      message: `transient read failure ${i}`,
      createdAt: '2026-12-13T06:10:00Z',
    }));
    const digest = extractTurnDigestFromReply('最终产物已完成并顺利通过全部测试验证。', {
      title: '长对话自愈任务',
      modifiedFiles: ['src/app.ts'],
      commands: [
        {
          stepIndex: 90,
          toolName: 'run_command',
          command: 'pnpm test',
          summary: 'Run tests',
          exitCode: 0,
          status: 'DONE',
          isError: false,
          truncated: false,
          createdAt: '2026-12-13T06:09:00Z',
          outputPreview: 'all passed',
        },
      ],
      errors,
      suggestedVerdict: 'pass_offline',
    });

    expect(digest.needsUserAction).toBe(false);
    expect(digest.actionNeeded).toBe('');
    expect(digest.recoveredErrorCount).toBe(20);
  });

  it('extracts multi-turn conversation messages and dispatch project links cleanly', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T07:00:00Z',
        content: [
          '<USER_REQUEST>',
          '[SuperAgent 自由沟通模式 · 请自主判断用户意图]',
          '规则：先判断聊天还是派活。',
          '关联背景项目：DemoApp (projectId=proj-1)',
          '',
          '---',
          '请帮我把 DemoApp 的登录按钮对齐一下',
          '</USER_REQUEST>',
        ].join('\n'),
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T07:00:05Z',
        content: '收到，已拆单派给 DemoApp 执行修复。',
        tool_calls: [
          {
            name: 'mcp_superagent-deck_core_ticket_dispatch',
            args: {
              projectId: '"proj-1"',
              title: '"修复登录按钮对齐"',
            },
          },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T07:00:08Z',
        content: JSON.stringify({
          mode: 'direct_rpc',
          ticketId: 'tkt_demo_1',
          projectId: 'proj-1',
          projectName: 'DemoApp',
          title: '修复登录按钮对齐',
          conversationId: 'conv-worker-8888',
        }),
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const res = readConversationThreadMessages(file, {
      resolveProjectName: (id) => (id === 'proj-1' ? 'DemoApp' : null),
    });

    expect(res.fileExists).toBe(true);
    expect(res.inferredRole).toBe('superagent');
    expect(res.linkedProjectIds).toEqual(['proj-1']);
    expect(res.dispatchLinks).toHaveLength(1);
    expect(res.dispatchLinks[0]).toMatchObject({
      ticketId: 'tkt_demo_1',
      projectId: 'proj-1',
      projectName: 'DemoApp',
      targetConversationId: 'conv-worker-8888',
    });
    expect(res.messages.map((m) => m.role)).toEqual(['user', 'dispatch', 'assistant']);
    expect(res.messages[0]?.text).toBe('请帮我把 DemoApp 的登录按钮对齐一下');
  });

  it('keeps audit ownership and ignores project names quoted only in ranking results', () => {
    const file = makeTempFile();
    const knownProjects = [{ id: 'sa', name: 'SuperAgent' }, { id: 'wx', name: 'wx-minigame' }, { id: 'demo', name: 'Demo Project' }];
    const rows = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '[独立审核 Agent 二审回传 · SuperAgent]\n- 二审意见：wx-minigame 排名不正确' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'SuperAgent 的路由结果 SuperAgent(44分) > wx-minigame(43分) > Demo Project(42)' },
    ];
    fs.writeFileSync(file, rows.map((r, step_index) => JSON.stringify({ ...r, step_index, status: 'DONE' })).join('\n') + '\n');
    const result = readConversationThreadMessages(file, { knownProjects });
    expect(result.messages.map(m => m.projectTags)).toEqual([[knownProjects[0]], [knownProjects[0]]]);
    expect(result.linkedProjectIds).toEqual(['sa']);
    fs.appendFileSync(file, JSON.stringify({ ...rows[0], content: '请继续 wx-minigame', step_index: 2 }) + '\n');
    expect(readConversationThreadMessages(file, { knownProjects }).messages.at(-1)?.projectTags).toEqual([knownProjects[1]]);
  });

  it('recovers the actual step when a single line exceeds the initial tail window', () => {
    const file = makeTempFile();
    fs.writeFileSync(file, JSON.stringify({ step_index: 73, type: 'MODEL', content: 'x'.repeat(50000) }) + '\n');
    expect(readTailSummary(file, 16384).lastStepIndex).toBe(73);
    fs.appendFileSync(file, '\n  \r\n');
    expect(readTailSummary(file, 16384).lastStepIndex).toBe(73);
  });

  it('folds intermediate tool-call chatter into one clean assistant reply with turnCount, projectTags, and handoff summary', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T07:10:00Z',
        content: '<USER_REQUEST>\n帮我看下 AlphaApp 最近怎么样\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T07:10:02Z',
        content: '我先检索一下 AlphaApp 记忆与工单进度。',
        tool_calls: [{ name: 'project_inspect', args: { query: '"AlphaApp"' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T07:10:04Z',
        content: '{"ok":true}',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T07:10:08Z',
        content: '**AlphaApp 结论**：离线单测全部通过，无阻塞项。',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const res = readConversationThreadMessages(file, {
      knownProjects: [{ id: 'p-alpha', name: 'AlphaApp' }],
    });
    expect(res.turnCount).toBe(1);
    expect(res.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(res.messages[1]?.text).toBe('**AlphaApp 结论**：离线单测全部通过，无阻塞项。');
    expect(res.messages[1]?.toolStepsCount).toBe(1);
    expect(res.messages[1]?.intermediateNotes?.length).toBeGreaterThanOrEqual(1);
    expect(res.messages[1]?.projectTags).toEqual([{ id: 'p-alpha', name: 'AlphaApp' }]);

    const handoff = extractChapterHandoffSummary(file);
    expect(handoff).toContain('帮我看下 AlphaApp 最近怎么样');
    expect(handoff).toContain('AlphaApp 结论');
  });

  it('does not trigger L1 contradiction when only doc_or_asset files are written after the last passing command', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T01:00:00Z',
        content: '<USER_REQUEST>\n实现并总结结果\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T01:00:05Z',
        tool_calls: [{ name: 'edit_file', args: { Path: '"src/core/calc.ts"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T01:00:10Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test"' } }],
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-14T01:00:15Z',
        content: 'Command exited with code 0.\nAll passed.',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T01:00:20Z',
        tool_calls: [{ name: 'write_file', args: { Path: '"docs/RESULT.md"' } }],
        content: '已修复并全部通过验证！',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const ev = extractAuditEvidence('conv-trailing-doc', file);
    expect(ev.modifiedFiles).toEqual(['src/core/calc.ts', 'docs/RESULT.md']);
    expect(ev.claimRisks).not.toContain('最后一次修改文件后未再执行验证命令，请重新运行构建或测试确认最终修改');
    expect(ev.suggestedVerdict).toBe('pass_offline');
  });

  it('extracts structured dispatchKind, assignmentId, and failure errors from nested ticket_dispatch outputs', () => {
    const file = makeTempFile();
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T02:00:00Z',
        content: '<USER_REQUEST>\n同时派发两个任务和一个失败尝试\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T02:00:02Z',
        content: '正在派发两个项目与复用会话…',
        tool_calls: [
          {
            name: 'ticket_dispatch',
            args: { projectId: '"proj-1"', title: '"新开任务"' },
          },
          {
            name: 'ticket_dispatch',
            args: {
              projectId: '"proj-2"',
              title: '"复用空闲会话"',
              targetConversationId: '"conv-reuse-2"',
            },
          },
          {
            name: 'ticket_dispatch',
            args: { projectId: '"proj-3"', title: '"失败派发"' },
          },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-14T02:00:04Z',
        content: JSON.stringify({
          mode: 'direct_rpc',
          ticket: { id: 'tkt_new_1', title: '新开任务' },
          assignment: { id: 'asg_new_1', conversationId: 'conv-new-1' },
          project: { id: 'proj-1', name: 'Alpha' },
          conversationId: 'conv-new-1',
          deliveredToConversation: true,
        }),
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-14T02:00:05Z',
        content: JSON.stringify({
          mode: 'direct_rpc',
          ticket: { id: 'tkt_reuse_2', title: '复用空闲会话' },
          assignment: { id: 'asg_reuse_2', conversationId: 'conv-reuse-2' },
          project: { id: 'proj-2', name: 'Beta' },
          conversationId: 'conv-reuse-2',
          deliveredToConversation: true,
        }),
      },
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-14T02:00:06Z',
        content: 'ticket_dispatch 失败: 目标会话正在执行中',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T02:00:08Z',
        content: '已完成前两项派发，第三项已回报失败。',
      },
    ];
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const res = readConversationThreadMessages(file, {
      resolveProjectName: (id) => ({ 'proj-1': 'Alpha', 'proj-2': 'Beta', 'proj-3': 'Gamma' }[id] ?? null),
    });
    expect(res.dispatchLinks).toHaveLength(3);
    expect(res.dispatchLinks[0]).toMatchObject({
      ticketId: 'tkt_new_1',
      assignmentId: 'asg_new_1',
      projectId: 'proj-1',
      projectName: 'Alpha',
      targetConversationId: 'conv-new-1',
      dispatchKind: 'new',
    });
    expect(res.dispatchLinks[1]).toMatchObject({
      ticketId: 'tkt_reuse_2',
      assignmentId: 'asg_reuse_2',
      projectId: 'proj-2',
      projectName: 'Beta',
      targetConversationId: 'conv-reuse-2',
      dispatchKind: 'reuse',
    });
    expect(res.dispatchLinks[2]).toMatchObject({
      projectId: 'proj-3',
      projectName: 'Gamma',
      dispatchKind: 'failed',
      targetConversationId: null,
    });
    expect(res.dispatchLinks[2]?.error).toContain('目标会话正在执行中');
  });
});
