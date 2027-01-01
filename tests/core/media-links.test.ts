import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mediaReply, reportAttachments } from '../../src/core/media-links.js';
import { extractReportDeliverables } from '../../src/core/deliverables.js';

describe('macOS 本地媒体链接', () => {
  beforeAll(() => vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } })));
  afterAll(() => vi.unstubAllGlobals());
  it('只归一化 NFC/NFD 去重键，保留首个原始路径、附件序号和大小写差异', () => {
    const first = '/Users/demo/Cafe\u0301';
    const second = first.normalize('NFC');
    const body = [first + '.png', 'file://' + encodeURI(second) + '.png', '/Users/demo/other.mp4',
      first + '.md', second + '.md'].join('\n');
    const media = [first + '.png', '/Users/demo/other.mp4'];
    expect(reportAttachments(body).map(x => x.file)).toEqual(media);
    expect(mediaReply(body).localMedia?.map(x => x.file)).toEqual(media);
    const items = extractReportDeliverables(body, [first + '.ts', second + '.ts', '/Users/demo/café.ts']);
    expect(items.map(x => x.kind)).toEqual(['image', 'video', 'document', 'code', 'code']);
    expect(items.slice(0, 2).map(x => x.attachmentIndex)).toEqual([0, 1]);
    expect(items[2]?.name).toBe('Cafe\u0301.md');
    expect(items[3]?.path).toBe(first + '.ts');
  });
});

describe('Windows 本地媒体链接', () => {
  beforeAll(() => vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } })));
  afterAll(() => vi.unstubAllGlobals());
  it('识别带空格、中文、括号与代码标签的 OneDrive 链接，正文不暴露目录', () => {
    const result = mediaReply('成片 [`片头.mp4`](file:///D:/OneDrive/3D Printing/片头 (2).mp4)，请确认');
    expect(result.text).toBe('成片 视频「片头 (2).mp4」，请确认');
    expect(result.localMedia).toEqual([{ name: '片头 (2).mp4', kind: '视频', file: 'D:\\OneDrive\\3D Printing\\片头 (2).mp4' }]);
  });
  it('解析长消息尾部的图片、视频，去重并解码 URI', () => {
    const result = mediaReply('x'.repeat(2600) + '\n![图](file:///e%3A/test/a%20b.png)\nE:\\test\\a b.png\nD:/test/clip.MOV');
    expect(result.localMedia?.map((m) => m.name)).toEqual(['a b.png', 'clip.MOV']);
    expect(result.text.length).toBeLessThanOrEqual(2400);
  });
  it('不生成网络、非媒体或双扩展名链接', () => {
    for (const text of ['[图](https://server/pic.png)', 'file://server/share/a.png', 'C:/tmp/x.png.exe', 'D:/tmp/x.cmd', 'C:/tmp/x.png:evil.mp4']) {
      expect(mediaReply(text).localMedia).toBeUndefined();
    }
  });
});
