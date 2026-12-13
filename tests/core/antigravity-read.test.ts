import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getConversationSummary,
  listConversationSummaries,
  sanitizeFtsQuery,
  searchConversationsFts,
} from '../../src/core/antigravity-read.js';
import { resolvePaths } from '../../src/core/paths.js';

const tempDirs: string[] = [];

function createMockSummariesDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-read-test-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob,
      group_id text NOT NULL DEFAULT ""
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title,
      workspace,
      project,
      user_body,
      agent_body,
      tokenize = 'unicode61 remove_diacritics 2',
      prefix = '1 2 3'
    );
  `);

  db.prepare(
    `INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'conv-active',
    '修复校准流程',
    '正在运行单元测试',
    42,
    '2026-12-13 02:21:44.4653419+00:00',
    '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
    'CASCADE_RUN_STATUS_RUNNING',
    'proj-demo',
    '',
    1,
    0,
    '2026-12-13 02:20:00.0000000+00:00',
  );

  db.prepare(
    `INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, project_id, agent_name, parent_conversation_id, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'conv-child',
    '',
    'research subagent',
    10,
    '2026-12-13 02:19:00.0000000+00:00',
    '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
    'CASCADE_RUN_STATUS_IDLE',
    'proj-demo',
    'research',
    'conv-active',
    0,
    0,
    '2026-12-13 02:18:00.0000000+00:00',
  );

  db.prepare(
    `INSERT INTO conversations_fts (
      conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time,
      step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets,
      title, workspace, project, user_body, agent_body
    ) VALUES (?, 0, 0, 10, '2026-12-13T02:21:44Z', 42, '2026-12-13T02:21:44Z', 0, '[]', '[]', ?, ?, ?, ?, ?)`,
  ).run(
    'conv-active',
    '',
    'DemoProject',
    'DemoProject',
    '请检查 RunCalibration 与 C++ (test): OR -bar',
    '已完成 RunCalibration 单元测试',
  );

  db.close();
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('antigravity-read adapter', () => {
  it('queries active conversations and sanitizes special characters in FTS5', () => {
    const dbPath = createMockSummariesDb();

    const active = listConversationSummaries(dbPath, { activeOnly: true });
    expect(active).toHaveLength(1);
    expect(active[0]?.conversationId).toBe('conv-active');
    expect(active[0]?.workspacePaths).toEqual(['D:\\Projects\\DemoGroup\\DemoProject']);

    const withChildren = listConversationSummaries(dbPath, { includeSubagents: true });
    expect(withChildren).toHaveLength(2);

    expect(getConversationSummary(dbPath, 'conv-active')?.stepCount).toBe(42);

    const sanitized = sanitizeFtsQuery('RunCalibration C++ (test): "foo"* OR -bar');
    expect(sanitized).toBe('"RunCalibration" "C" "test" "foo" "bar"');

    const hits = searchConversationsFts(dbPath, 'RunCalibration (test): OR -bar');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe('修复校准流程');
    expect(hits[0]?.projectId).toBe('proj-demo');
  });

  it('smoke-reads real conversation_summaries.db in read-only mode', () => {
    const realDbPath = resolvePaths().summariesDbPath;
    if (!fs.existsSync(realDbPath)) return;
    const recent = listConversationSummaries(realDbPath, { limit: 5 });
    expect(recent.length).toBeGreaterThan(0);
    const hits = searchConversationsFts(realDbPath, 'SuperAgent', { limit: 3 });
    expect(hits.length).toBeGreaterThanOrEqual(0);
  });
});
