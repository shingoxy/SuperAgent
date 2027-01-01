import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeFileUriToPath,
  isDirectEntryModule,
  normalizeFsPathForCompare,
  parseAntigravityTimestamp,
  resolvePaths,
} from '../../src/core/paths.js';
import {
  createOutsideProject,
  loadProjects,
  matchProjectByWorkspacePaths,
  parseProjectJson,
} from '../../src/core/projects.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-paths-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('paths & decodeFileUriToPath', () => {
  it('decodes Windows drive URIs with Chinese characters, spaces, and %26', () => {
    const uri = 'file:///d%3A/WorkDir/%E6%96%87%E6%A1%A3/1.%20R%26D%20Files/2027/1.%20%E6%B5%8B%E8%AF%95';
    const decoded = decodeFileUriToPath(uri);
    expect(decoded).toBe('D:\\WorkDir\\文档\\1. R&D Files\\2027\\1. 测试');
    expect(normalizeFsPathForCompare(decoded)).toBe(
      normalizeFsPathForCompare('d:/WorkDir/文档/1. R&D Files/2027/1. 测试'),
    );
  });

  it('handles malformed percent encoding without throwing', () => {
    const decoded = decodeFileUriToPath('file:///e%3A/broken%ZZpath');
    expect(decoded).toBe('E:\\broken%ZZpath');
  });

  it('parses Antigravity 7-digit fractional timestamps', () => {
    const ms = parseAntigravityTimestamp('2026-12-13 02:21:44.4653419+00:00');
    expect(ms).toBe(Date.parse('2026-12-13T02:21:44.465Z'));
    expect(parseAntigravityTimestamp('')).toBe(0);
  });

  it('resolves dataDir priority: overrides > CLI > PLUGIN_DATA > default', () => {
    const p1 = resolvePaths({
      homeDir: 'C:\\Users\\demo',
      argv: ['--data-dir=D:\\cli-data'],
      env: { PLUGIN_DATA: 'D:\\env-data' },
    });
    expect(p1.dataDir).toBe(path.resolve('D:\\cli-data'));

    const p2 = resolvePaths({
      homeDir: 'C:\\Users\\demo',
      argv: [],
      env: { PLUGIN_DATA: 'D:\\env-data' },
    });
    expect(p2.dataDir).toBe(path.resolve('D:\\env-data'));
  });

  it('matches direct entry module through Windows junction / symlink paths', () => {
    const root = makeTempDir();
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'junction-link');
    fs.mkdirSync(realDir, { recursive: true });
    const entryFile = path.join(realDir, 'mcp-server.mjs');
    const otherFile = path.join(realDir, 'other.mjs');
    fs.writeFileSync(entryFile, '// entry', 'utf8');
    fs.writeFileSync(otherFile, '// other', 'utf8');
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const viaLink = path.join(linkDir, 'mcp-server.mjs');
    expect(isDirectEntryModule(pathToFileURL(entryFile).href, viaLink)).toBe(true);
    expect(isDirectEntryModule(pathToFileURL(viaLink).href, entryFile)).toBe(true);
    expect(isDirectEntryModule(pathToFileURL(entryFile).href, otherFile)).toBe(false);
    expect(isDirectEntryModule(pathToFileURL(entryFile).href, undefined)).toBe(false);
  });
});

describe('projects loader', () => {
  it('parses folderUri, gitFolder, sidecar empty resources, and skips broken JSON', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'a.json'),
      JSON.stringify({
        id: 'proj-a',
        name: '中文示例项目',
        projectResources: {
          resources: [
            {
              gitFolder: {
                folderUri: 'file:///d%3A/Projects/%E4%B8%AD%E6%96%87%E7%A4%BA%E4%BE%8B%E9%A1%B9%E7%9B%AE',
              },
            },
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'b.json'),
      JSON.stringify({
        id: 'proj-b',
        name: 'example-plugin/daemon',
        projectResources: {},
        sidecar: { sidecarId: 'example-plugin/daemon' },
      }),
    );
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not-valid-json');

    const projects = loadProjects(dir);
    expect(projects).toHaveLength(2);
    const mainProj = projects.find((p) => p.id === 'proj-a')!;
    expect(mainProj.isSystem).toBe(false);
    expect(mainProj.folderPaths).toEqual(['D:\\Projects\\中文示例项目']);

    const sidecarProj = projects.find((p) => p.id === 'proj-b')!;
    expect(sidecarProj.isSystem).toBe(true);
    expect(sidecarProj.sidecarId).toBe('example-plugin/daemon');

    const matched = matchProjectByWorkspacePaths(projects, ['d:/Projects/中文示例项目/subdir']);
    expect(matched?.id).toBe('proj-a');

    expect(createOutsideProject().isOutsideProject).toBe(true);
    expect(parseProjectJson(null, 'x')).toBeNull();
  });

  it.runIf(process.env.SA_REAL_PROJECTS_SMOKE === '1')('smoke-reads real local Antigravity projects directory in read-only mode', () => {
    const realDir = resolvePaths().projectsDir;
    const projects = loadProjects(realDir);
    expect(projects.length).toBeGreaterThanOrEqual(20);
    expect(projects.some((p) => p.name === 'SuperAgent')).toBe(true);
  });
});
