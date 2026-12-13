import fs from 'node:fs';
import path from 'node:path';
import { listConversationSummaries } from './antigravity-read.js';
import type { LedgerStore } from './db.js';
import { createOutsideProject, loadProjects } from './projects.js';
import type { MemorySyncReport, ProjectInfo, ResolvedPaths } from './types.js';

export interface ParsedCodexRollout {
  readonly threadId: string;
  readonly updatedAt: string;
  readonly cwd: string;
  readonly gitBranch: string;
  readonly title: string;
  readonly content: string;
}

const TOPIC_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'what',
  'todo', 'fix', 'feat', 'test', 'tests', 'update', 'check', 'run', 'file', 'files',
  '什么', '这个', '那个', '我们', '现在', '目前', '已经', '需要', '进行', '完成', '一下', '情况',
]);

// 零 LLM 提取文本关键词/主题标签，用于 session_catalog 快速路由匹配
export function extractTopicsFromText(text: string): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const topics = new Set<string>();

  for (const token of cleaned.match(/[a-zA-Z0-9][a-zA-Z0-9_.-]{2,}/g) ?? []) {
    const low = token.toLowerCase();
    if (!TOPIC_STOP_WORDS.has(low) && !/^\d+$/.test(low)) {
      topics.add(token.slice(0, 32));
    }
    if (topics.size >= 8) break;
  }

  for (const cjk of cleaned.match(/[\u4e00-\u9fff]{2,6}/g) ?? []) {
    if (!TOPIC_STOP_WORDS.has(cjk)) {
      topics.add(cjk);
    }
    if (topics.size >= 8) break;
  }

  return [...topics];
}

function normalizeMatchPath(raw: string): string {
  return raw
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/^\/\/\?\//, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function cleanRolloutSlugTitle(filename: string, body: string): string {
  const base = filename.replace(/\.md$/i, '');
  const m = base.match(/^\d{4}-\d{2}-\d{2}T[\d-]+-[A-Za-z0-9]+-(.+)$/);
  const slug = m?.[1] ? m[1].replace(/[_-]+/g, ' ').trim() : base;
  const firstSentence = body
    .split(/[\r\n。！？]+/)
    .map((s) => s.trim())
    .find(Boolean);
  if (firstSentence && firstSentence.length <= 64) {
    return `${slug} · ${firstSentence}`.slice(0, 96);
  }
  return slug.slice(0, 96);
}

// 解析 ~/.codex/memories_v2/rollout_summaries/*.md 结构化头部与摘要正文
export function parseCodexRolloutSummary(raw: string, filename: string): ParsedCodexRollout | null {
  const lines = raw.split(/\r?\n/);
  let threadId = '';
  let updatedAt = '';
  let cwd = '';
  let gitBranch = '';
  let bodyStart = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      bodyStart = i + 1;
      break;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      bodyStart = i;
      break;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'thread_id') threadId = val;
    else if (key === 'updated_at') updatedAt = val;
    else if (key === 'cwd') cwd = val.replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '');
    else if (key === 'git_branch') gitBranch = val;
    bodyStart = i + 1;
  }

  const body = lines.slice(bodyStart).join('\n').trim();
  if (!body) return null;

  const prefixParts: string[] = [];
  if (cwd) prefixParts.push(`工作区: ${cwd}`);
  if (gitBranch) prefixParts.push(`分支: ${gitBranch}`);
  if (updatedAt) prefixParts.push(`更新时间: ${updatedAt.slice(0, 19)}`);

  const content =
    prefixParts.length > 0 ? `[${prefixParts.join(' | ')}]\n${body.slice(0, 1400)}` : body.slice(0, 1500);

  return {
    threadId,
    updatedAt,
    cwd,
    gitBranch,
    title: cleanRolloutSlugTitle(filename, body),
    content,
  };
}

// 依据本地文件夹路径（最长前缀优先）或显式项目名，将路径/文本确定性归属到目标项目
export function matchProjectForPathOrText(
  projects: readonly ProjectInfo[],
  rawCwd: string,
  filename: string,
  body: string,
): ProjectInfo | null {
  const realProjects = projects.filter((p) => !p.isSystem && !p.isOutsideProject);
  const normCwd = normalizeMatchPath(rawCwd);

  if (normCwd) {
    const pathCandidates: Array<{ readonly project: ProjectInfo; readonly normPath: string }> = [];
    for (const project of realProjects) {
      for (const fp of project.folderPaths) {
        const np = normalizeMatchPath(fp);
        if (np) pathCandidates.push({ project, normPath: np });
      }
    }
    pathCandidates.sort((a, b) => b.normPath.length - a.normPath.length);

    for (const cand of pathCandidates) {
      if (normCwd === cand.normPath || normCwd.startsWith(`${cand.normPath}/`)) {
        return cand.project;
      }
    }

    const childMatches = pathCandidates.filter((cand) =>
      cand.normPath.startsWith(`${normCwd}/`),
    );
    const uniqueProjects = new Map(childMatches.map((c) => [c.project.id, c.project]));
    if (uniqueProjects.size === 1) {
      return [...uniqueProjects.values()][0]!;
    }
  }

  const hay = `${normCwd} ${filename} ${body.slice(0, 400)}`.toLowerCase();
  const byNameLen = [...realProjects].sort((a, b) => b.name.length - a.name.length);
  for (const project of byNameLen) {
    if (project.name.trim().length < 3) continue;
    if (hay.includes(project.name.toLowerCase())) {
      return project;
    }
  }

  return null;
}

// 冷启动/手动触发全量记忆与会话扫描：扫描全部项目、所有顶级会话索引并只读导入 Codex memories_v2
export function syncAllLocalMemoriesAndSessions(
  store: LedgerStore,
  paths: ResolvedPaths,
  opts: { readonly includeCodex?: boolean; readonly nowMs?: number } = {},
): MemorySyncReport {
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString();
  const loadedProjects = loadProjects(paths.projectsDir);
  const outside = createOutsideProject();
  const projectMap = new Map<string, ProjectInfo>();
  for (const p of loadedProjects) {
    projectMap.set(p.id, p);
  }
  projectMap.set(outside.id, outside);

  // 1) 全量同步 Antigravity 顶级会话至 session_catalog
  const conversations = listConversationSummaries(paths.summariesDbPath, {
    includeSubagents: false,
    limit: 500,
  });
  let sessionsIndexed = 0;

  for (const c of conversations) {
    let proj: ProjectInfo | null =
      c.projectId && c.projectId !== 'outside-of-project'
        ? (projectMap.get(c.projectId) ?? null)
        : null;

    if (!proj) {
      proj = matchProjectForPathOrText(
        loadedProjects,
        c.workspacePaths[0] ?? '',
        c.title,
        c.preview,
      );
    }

    const finalProject = proj ?? outside;
    const topics = extractTopicsFromText(`${c.title} ${c.preview}`);
    store.upsertSessionCatalogEntry({
      conversationId: c.conversationId,
      projectId: finalProject.id,
      projectName: finalProject.name,
      title: c.title.trim() || c.preview.trim().slice(0, 48) || '未命名会话',
      preview: c.preview.trim().slice(0, 240),
      status: c.status,
      stepCount: c.stepCount,
      lastModifiedTime: c.lastModifiedTime,
      lastModifiedMs: c.lastModifiedMs,
      notFullyIdle: c.notFullyIdle,
      topics,
      indexedAt: nowIso,
    });
    sessionsIndexed += 1;
  }

  // 2) 只读导入本机 ~/.codex/memories_v2/rollout_summaries/*.md 历史记忆（幂等防重）
  let codexFilesScanned = 0;
  let codexRolloutsSaved = 0;
  if (opts.includeCodex !== false && paths.codexMemoriesV2Dir && fs.existsSync(paths.codexMemoriesV2Dir)) {
    const entries = fs
      .readdirSync(paths.codexMemoriesV2Dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      codexFilesScanned += 1;
      const fullPath = path.join(paths.codexMemoriesV2Dir, entry.name);
      let raw = '';
      try {
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseCodexRolloutSummary(raw, entry.name);
      if (!parsed) continue;

      const matched = matchProjectForPathOrText(
        loadedProjects,
        parsed.cwd,
        entry.name,
        parsed.content,
      );
      const targetProjId = matched?.id ?? 'global';
      const targetProjName = matched?.name ?? '跨项目全局';

      store.saveMemory({
        projectId: targetProjId,
        projectName: targetProjName,
        kind: 'codex_rollout',
        factKey: `codex:${entry.name}`,
        title: parsed.title,
        content: parsed.content,
        verificationTier: 'system_indexed',
        sourceType: 'codex_v2',
        sourceConversationId: parsed.threadId || null,
        sourceRef: entry.name,
        evidence: `cwd=${parsed.cwd || 'unknown'} updated=${parsed.updatedAt || 'unknown'}`,
      });
      codexRolloutsSaved += 1;
    }
  }

  // 3) 为每个项目合成 L1 常驻 project_brief（项目档案 + 近期会话目录 + 历史线索）
  let briefsUpdated = 0;
  const allTickets = store.listTickets();

  for (const project of projectMap.values()) {
    const projSessions = store.listSessionCatalog({ projectId: project.id, limit: 10 });
    const projTickets = allTickets.filter((t) => t.projectId === project.id);
    if (project.isOutsideProject && projSessions.length === 0 && projTickets.length === 0) {
      continue;
    }
    if (project.isSystem && projSessions.length === 0 && projTickets.length === 0) {
      continue;
    }

    const codexMemories = store.listMemories({
      projectId: project.id,
      status: 'active',
      kind: 'codex_rollout',
      limit: 2,
    });

    const lines: string[] = [];
    if (project.folderPaths[0]) {
      lines.push(`本地路径: ${project.folderPaths[0]}`);
    }
    lines.push(
      `累计索引会话: ${projSessions.length} | 关联工单: ${projTickets.length}${
        codexMemories.length > 0 ? ` | 近期 Codex 记忆: ${codexMemories[0]!.title}` : ''
      }`,
    );

    if (projSessions.length > 0) {
      lines.push('近期会话:');
      for (const s of projSessions.slice(0, 5)) {
        const tag = s.notFullyIdle ? '[运行中]' : '';
        lines.push(
          `- ${s.title} (${s.conversationId.slice(0, 8)}) ${tag}${
            s.lastModifiedTime ? ` · ${s.lastModifiedTime.slice(0, 10)}` : ''
          }`.trim(),
        );
      }
    }

    if (projTickets.length > 0) {
      lines.push('受管工单:');
      for (const t of projTickets.slice(0, 3)) {
        lines.push(`- [${t.stage}] ${t.title} (${t.id})`);
      }
    }

    const briefContent = lines.join('\n').slice(0, 900);
    store.saveMemory({
      projectId: project.id,
      projectName: project.name,
      kind: 'project_brief',
      factKey: 'system:project_brief',
      title: `${project.name} 项目记忆档案`,
      content: briefContent,
      verificationTier: 'system_indexed',
      sourceType: 'antigravity_conv',
    });
    briefsUpdated += 1;
  }

  store.setMetaValue('last_memory_sync_at', nowIso);

  return {
    syncedAt: nowIso,
    projectsScanned: projectMap.size,
    sessionsIndexed,
    briefsUpdated,
    codexFilesScanned,
    codexRolloutsSaved,
  };
}
