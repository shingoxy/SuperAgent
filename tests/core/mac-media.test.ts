import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractReportDeliverables } from '../../src/core/deliverables.js';
import { mediaReply, reportAttachments } from '../../src/core/media-links.js';
import { assertLocalPath, performLocalMediaAction, performReportMediaAction } from '../../src/core/media.js';
import { mediaToolPath } from '../../src/core/mac-media.js';
import { parseProjectJson, matchProjectByWorkspacePaths } from '../../src/core/projects.js';
import { resolvePaths } from '../../src/core/paths.js';

// Windows CI 也能走 Darwin 分支。伪文件和系统命令不接触用户文件、剪贴板或 Finder。
const { files, execute, realPaths } = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  execute: vi.fn(async (_cmd: string, _args: string[]) => {}),
  realPaths: new Map<string, string>(),
}));
vi.mock('node:path', async (importOriginal) => {
  const p = await importOriginal<typeof import('node:path')>();
  return { ...p, default: p.posix };
});
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: (cmd: string) => {
    if (cmd !== '/sbin/mount') throw new Error('禁止执行命令');
    return '/dev/disk4s1 on /Volumes/Edit Disk (apfs, local, nodev)\n' +
      '//demo@server/share on /Volumes/Edit Disk/network (smbfs, nodev, nosuid)\n';
  },
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, default: {
    constants: fs.constants,
    existsSync: (file: string) => files.has(file),
    accessSync: (file: string) => { if (!files.has(file)) throw Error('ENOENT'); },
    realpathSync: { native: (file: string) => realPaths.get(file) ?? file },
    statSync: (file: string) => ({ isFile: () => files.has(file) }),
    openSync: (file: string) => file,
    readSync: (file: string, buf: Buffer) => files.get(file)!.copy(buf),
    closeSync: () => {},
  } };
});

const dir = '/Users/demo/项目 A';
const image = dir + "/O'Brien $(echo hello) #1.png";
const video = dir + '/剪辑 (2).MOV';
const deps = { execMac: execute };
const png = Buffer.from('89504e470d0a1a0a', 'hex');

beforeAll(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  files.clear();
  realPaths.clear();
  execute.mockClear();
  files.set(image, png);
  files.set(video, Buffer.from('0000001866747970', 'hex'));
});

describe('macOS 工作区与交付物', () => {
  it('识别项目 URI、子目录与默认插件目录', () => {
    const paths = resolvePaths({ homeDir: '/Users/demo', env: {}, argv: [] });
    expect(paths.dataDir).toBe('/Users/demo/.gemini/antigravity/plugin_data/superagent-deck');
    const project = parseProjectJson({
      projectResources: { resources: [{ folderUri: 'file:///Users/demo/项目%20A' }] },
    }, 'p')!;
    expect(matchProjectByWorkspacePaths([project], [dir + '/src'])?.id).toBe('p');
    expect(matchProjectByWorkspacePaths([project], [dir + 'B'])).toBeNull();
    expect(matchProjectByWorkspacePaths([{ ...project, folderPaths: ['/Users/demo/Café'] }],
      ['/Users/demo/Cafe\u0301/src'])?.id).toBe('p');
  });

  it('同一行识别图片、视频、文档、产物并保持附件序号和聊天脱敏', () => {
    const raw = '![预览](file:///Users/demo/项目%20A/%E6%A0%B7%E5%9B%BE.png) ' + video +
      ' file://localhost/Users/demo/项目%20A/对照.md /tmp/pack.zip /Users/demo/项目 A/样图.png';
    expect(reportAttachments(raw).map(x => x.name)).toEqual(['样图.png', '剪辑 (2).MOV']);
    const output = extractReportDeliverables(raw);
    expect(output.map(x => x.kind)).toEqual(['image', 'video', 'document', 'artifact']);
    expect(output.map(x => x.path)).toEqual([dir + '/样图.png', video, dir + '/对照.md', '/tmp/pack.zip']);
    expect(output.slice(0, 2).map(x => x.attachmentIndex)).toEqual([0, 1]);
    const reply = mediaReply('成片 [视频](<' + video + '>)，请确认');
    expect(reply.text).toBe('成片 视频「剪辑 (2).MOV」，请确认');
    expect(reply.localMedia?.[0]?.file).toBe(video);
    expect(mediaReply(image).localMedia?.[0]?.file).toBe(image);
    expect(extractReportDeliverables('/tmp/v1.0 final.7z')[0]?.name).toBe('v1.0 final.7z');
  });

  it('拒绝远端 URL、网络路径、路径穿越和伪扩展名', () => {
    for (const raw of [
      'https://site/img.png', 'file://host/a.png', '//server/pic.png', 'smb://share/a.png',
      'file:////share/pic.png', 'file:///%2Fshare/pic.png', '/Users/test/../a.jpg',
      'file:///Users/%2e%2e/secrets.txt', '/dev/fd/3.png', '/net/server/img.png',
      'file:///Users/demo/bad%00.png', 'file:///Users/demo/%E2%80%AE.png', '/tmp/pic.png.app',
      'C:/Users/demo/a.png', '/tmp/readme.txt?next=/tmp/b.png',
    ]) {
      expect(reportAttachments(raw), raw).toEqual([]);
      expect(extractReportDeliverables(raw), raw).toEqual([]);
      expect(mediaReply(raw).localMedia, raw).toBeUndefined();
    }
  });

  it('挂载点按最长目录匹配，本地盘可用，子网络挂载与未知卷拒绝', () => {
    expect(() => assertLocalPath('/Volumes/Edit Disk/video.mp4')).not.toThrow();
    expect(() => assertLocalPath('/Volumes/Edit Disk/network/clip.mp4')).toThrow('网络卷');
    expect(() => assertLocalPath('/Volumes/Edit Disk2/photo.png')).toThrow('网络卷');
    expect(() => assertLocalPath('/System/Volumes/Data/Volumes/unknown/file.png')).toThrow();
    expect(() => assertLocalPath('/./Volumes/unknown/file.png')).toThrow();
  });

  it('图形宿主 PATH 缺失时能找到两个 Homebrew 安装目录', () => {
    files.set('/opt/homebrew/bin/ffmpeg', png);
    files.set('/usr/local/bin/ffprobe', png);
    expect(mediaToolPath('ffmpeg')).toBe('/opt/homebrew/bin/ffmpeg');
    expect(mediaToolPath('ffprobe')).toBe('/usr/local/bin/ffprobe');
  });
});

describe('macOS 系统操作', () => {
  it('仅以独立参数交给 open 和 Finder，失败时明确提示', async () => {
    await performLocalMediaAction(image, 'open', deps);
    expect(execute).toHaveBeenLastCalledWith('/usr/bin/open', [image]);
    await expect(performLocalMediaAction(video, 'reveal', deps)).resolves.toContain('Finder');
    expect(execute).toHaveBeenLastCalledWith('/usr/bin/open', ['-R', video]);
    execute.mockRejectedValueOnce(Error('denied'));
    await expect(performLocalMediaAction(video, 'open', deps)).rejects.toThrow('系统无法打开');
  });

  it('以固定脚本写入文件引用、图片和文本，路径不进入脚本', async () => {
    for (const op of ['copy_image', 'copy_file', 'copy_path'] as const) {
      await performLocalMediaAction(image, op, deps);
      const [bin, args] = execute.mock.calls.at(-1)!;
      expect(bin).toBe('/usr/bin/osascript');
      expect(args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
      expect(args.slice(4)).toEqual([op, image]);
      const script = args[3]!;
      expect(script).not.toContain(image);
      const board = { clearContents: 0, writeObjects: vi.fn(() => true) };
      const bridge = Object.assign((value: string) => value, {
        NSPasteboard: { generalPasteboard: board },
        NSImage: { alloc: { initWithContentsOfFile: (v: string) => ({ isValid: true, image: v }) } },
        NSURL: { fileURLWithPath: (v: string) => ({ file: v }) },
        NSArray: { arrayWithObject: (o: unknown) => [o] },
      });
      runInNewContext(script + '\nrun(argv)', { ObjC: { import: () => {} }, $: bridge, argv: args.slice(4) });
      expect(board.writeObjects).toHaveBeenCalledWith([
        op === 'copy_image' ? { isValid: true, image } : op === 'copy_file' ? { file: image } : image,
      ]);
    }
    execute.mockRejectedValueOnce(Error('denied'));
    await expect(performLocalMediaAction(image, 'copy_file', deps)).rejects.toThrow('剪贴板');
  });

  it('禁止复制视频画面、伪造图片和真实路径指向网络卷的媒体，文件移走后仍能复制原路径', async () => {
    await expect(performLocalMediaAction(video, 'copy_image', deps)).rejects.toThrow('视频');
    files.set(image, Buffer.from('invalid'));
    await expect(performLocalMediaAction(image, 'open', deps)).rejects.toThrow('文件头');
    realPaths.set(image, '/Volumes/remote/x.png');
    await expect(performLocalMediaAction(image, 'copy_path', deps)).rejects.toThrow('网络卷');
    await expect(performLocalMediaAction('/tmp/../a.png', 'copy_path', deps)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    files.delete(video);
    await expect(performReportMediaAction(video, 0, 'copy_path', undefined, deps)).resolves.toEqual({ notice: '已复制路径' });
    expect(execute.mock.calls.at(-1)?.[1].at(-1)).toBe(video);
  });
});
