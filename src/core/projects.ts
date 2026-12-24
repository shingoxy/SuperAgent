import fs from 'node:fs';
import path from 'node:path';
import { recordIoMetric } from './io-metrics.js';
import { decodeFileUriToPath, normalizeFsPathForCompare } from './paths.js';
import type { ProjectInfo } from './types.js';

const projectsCache = new Map<
  string,
  { readonly signature: string; readonly projects: readonly ProjectInfo[] }
>();

interface RawProjectResource {
  readonly folderUri?: string;
  readonly gitFolder?: {
    readonly folderUri?: string;
  };
}

interface RawProjectJson {
  readonly id?: string;
  readonly name?: string;
  readonly projectResources?: {
    readonly resources?: readonly RawProjectResource[];
  };
  readonly sidecar?: {
    readonly sidecarId?: string;
  };
}

export function createOutsideProject(): ProjectInfo {
  return {
    id: 'outside-of-project',
    name: '未归属项目',
    folderPaths: [],
    folderUris: [],
    isSystem: true,
    isOutsideProject: true,
  };
}

// 解析单个 Antigravity 项目配置文件
export function parseProjectJson(raw: unknown, fallbackId: string): ProjectInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as RawProjectJson;
  const id = (typeof data.id === 'string' && data.id.trim()) || fallbackId;
  const name = (typeof data.name === 'string' && data.name.trim()) || id;
  const resources = Array.isArray(data.projectResources?.resources)
    ? data.projectResources.resources
    : [];

  const folderUris: string[] = [];
  const folderPaths: string[] = [];
  const seenPaths = new Set<string>();

  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    const uri = res.folderUri ?? res.gitFolder?.folderUri;
    if (typeof uri !== 'string' || !uri.trim()) continue;
    folderUris.push(uri);
    const decoded = decodeFileUriToPath(uri);
    const key = normalizeFsPathForCompare(decoded);
    if (decoded && !seenPaths.has(key)) {
      seenPaths.add(key);
      folderPaths.push(decoded);
    }
  }

  const sidecarId =
    typeof data.sidecar?.sidecarId === 'string' && data.sidecar.sidecarId.trim()
      ? data.sidecar.sidecarId.trim()
      : undefined;

  const isSystem = Boolean(sidecarId || id === 'default-cli-project' || folderPaths.length === 0);

  return {
    id,
    name,
    folderPaths,
    folderUris,
    isSystem,
    isOutsideProject: false,
    ...(sidecarId ? { sidecarId } : {}),
  };
}

// 计算项目目录成员文件名 + size/mtime 轻量签名，供缓存在不重读 JSON 的前提下感知外部改动
export function getProjectsSignature(projectsDir: string): string {
  if (!fs.existsSync(projectsDir)) {
    projectsCache.delete(projectsDir);
    return 'missing';
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(projectsDir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    projectsCache.delete(projectsDir);
    return 'error';
  }
  const sigParts: string[] = [];
  for (const fileName of entries) {
    const fullPath = path.join(projectsDir, fileName);
    try {
      const st = fs.statSync(fullPath);
      sigParts.push(`${fileName}:${st.size}:${st.mtimeMs}`);
    } catch {
      sigParts.push(`${fileName}:err`);
    }
  }
  return sigParts.join('|');
}

// 只读加载 ~/.gemini/config/projects/*.json（目录成员 stat 未变化时直接命中内存缓存）
export function loadProjects(projectsDir: string): ProjectInfo[] {
  const signature = getProjectsSignature(projectsDir);
  if (signature === 'missing' || signature === 'error') {
    return [];
  }
  const cached = projectsCache.get(projectsDir);
  if (cached && cached.signature === signature) {
    recordIoMetric('projectsCacheHits');
    return [...cached.projects];
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(projectsDir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }

  const projects: ProjectInfo[] = [];
  for (const fileName of entries) {
    const fullPath = path.join(projectsDir, fileName);
    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      const parsed = JSON.parse(content) as unknown;
      const fallbackId = fileName.replace(/\.json$/i, '');
      const project = parseProjectJson(parsed, fallbackId);
      if (project) {
        projects.push(project);
      }
    } catch {
      // 单个配置文件损坏不影响其余项目加载
    }
  }

  const sorted = projects.sort((a, b) => {
    if (a.isSystem !== b.isSystem) return a.isSystem ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  if (projectsCache.size >= 32) {
    const oldest = projectsCache.keys().next().value;
    if (oldest) projectsCache.delete(oldest);
  }
  projectsCache.set(projectsDir, { signature, projects: sorted });
  return [...sorted];
}

// 根据工作区路径反查所属项目（优先精确匹配，其次前缀归属）
export function matchProjectByWorkspacePaths(
  projects: readonly ProjectInfo[],
  workspacePaths: readonly string[],
): ProjectInfo | null {
  const normalizedTargets = workspacePaths
    .map(normalizeFsPathForCompare)
    .filter((p) => p.length > 0);
  if (normalizedTargets.length === 0) return null;

  for (const target of normalizedTargets) {
    for (const proj of projects) {
      for (const fp of proj.folderPaths) {
        if (normalizeFsPathForCompare(fp) === target) {
          return proj;
        }
      }
    }
  }

  for (const target of normalizedTargets) {
    for (const proj of projects) {
      for (const fp of proj.folderPaths) {
        const normProj = normalizeFsPathForCompare(fp);
        if (!normProj) continue;
        if (target.startsWith(`${normProj}/`) || normProj.startsWith(`${target}/`)) {
          return proj;
        }
      }
    }
  }

  return null;
}
