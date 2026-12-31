import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { extractReportDeliverables, parseStructuredDigest, readLocalDocumentPreview } from '../../src/core/deliverables.js';
import { mediaReply } from '../../src/core/media-links.js';
import { buildVisualAuditPromptSection, computeVideoSampleTimestamps, prepareVisualAuditInputs } from '../../src/core/visual-audit.js';
import { getVisualSnapshotStats } from '../../src/core/media.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

it('prepares image and video sheet inputs, blocks unauthorized external paths, and builds honest prompts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-visual-audit-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-visual-outside-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const img = path.join(dir, 'hero.png');
  const outsideImg = path.join(outsideDir, 'private.png');
  const vid = path.join(dir, 'scene.mp4');
  const missing = path.join(dir, 'missing.png');
  fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  fs.writeFileSync(outsideImg, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  fs.writeFileSync(vid, Buffer.from('0000001866747970', 'hex'));

  const targets = [
    { key: 'image:0:hero.png', name: 'hero.png', path: img, kind: 'image' as const },
    { key: 'video:1:scene.mp4', name: 'scene.mp4', path: vid, kind: 'video' as const },
    { key: 'image:2:missing.png', name: 'missing.png', path: missing, kind: 'image' as const },
    { key: 'image:3:private.png', name: 'private.png', path: outsideImg, kind: 'image' as const },
    { key: 'image:4:b.png', name: 'b.png', path: img, kind: 'image' as const },
    { key: 'image:5:c.png', name: 'c.png', path: img, kind: 'image' as const },
  ];

  const { prepared, unavailable } = await prepareVisualAuditInputs(targets, {
    allowedRoots: [dir],
    probeDurationSec: async () => 10,
    extractImageJpeg: async () => Buffer.from('ffd8ffe0', 'hex'),
    extractVideoSheetJpeg: async () => ({ jpeg: Buffer.from('ffd8ffe1', 'hex'), timestampsSec: [0.5, 2, 4, 6, 8, 9.5] }),
  });

  expect(prepared).toHaveLength(3);
  expect(prepared[1]?.frameTimestampsSec).toEqual([0.5, 2, 4, 6, 8, 9.5]);
  expect(unavailable.map((u) => u.name)).toEqual(['missing.png', 'private.png', 'c.png']);
  expect(unavailable.find((u) => u.name === 'private.png')?.reason).toContain('白名单授权目录');

  const prompt = buildVisualAuditPromptSection(prepared, unavailable);
  expect(prompt).toContain('多手、多脚');
  expect(prompt).toContain('图文逻辑');
  expect(prompt).toContain('visual_unavailable');
  expect(prompt).toContain('实际有效 6 帧（0.5s / 2s / 4s / 6s / 8s / 9.5s）');

  // 白名单显式授权后允许读取外部目录
  const allowed = await prepareVisualAuditInputs([targets[3]!], {
    allowedRoots: [outsideDir],
    extractImageJpeg: async () => Buffer.from('ffd8ffe0', 'hex'),
  });
  expect(allowed.prepared).toHaveLength(1);

  // 短视频按可用时长缩减采样帧数，长视频取 6 个精确中点时间点
  expect(computeVideoSampleTimestamps(0.5)).toEqual([0.25]);
  expect(computeVideoSampleTimestamps(180)).toEqual([15, 45, 75, 105, 135, 165]);
});

it('extracts deliverables without cross-dir filename collisions, defaults missing status conservatively, and secures doc previews', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-deliv-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-deliv-other-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(other, { recursive: true, force: true }));
  const md = path.join(dir, 'summary.md');
  const binMd = path.join(dir, 'binary.md');
  const outsideMd = path.join(other, 'secret.md');
  const pngA = path.join(dir, 'shot.png');
  const pngB = path.join(other, 'shot.png');
  fs.writeFileSync(md, '# 报告\n内容正常', 'utf8');
  fs.writeFileSync(binMd, Buffer.from([0x61, 0x00, 0x62]));
  fs.writeFileSync(outsideMd, 'external', 'utf8');
  fs.writeFileSync(pngA, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  fs.writeFileSync(pngB, Buffer.from('89504e470d0a1a0a00000000', 'hex'));

  // 同名图片位于两个目录时不得按文件名串台挂载错误审核结果
  const dup = extractReportDeliverables(`图A：${pngA}\n图B：${pngB}`, [], [{
    id: 'r1', resultId: null, ticketId: null, conversationId: 'c1',
    targetKey: 'other:key', targetName: 'shot.png', kind: 'image', sceneType: 'graphic',
    status: 'defect', summary: '错配测试', issues: [], model: 'flash', auditorConversationId: null, auditedAt: new Date().toISOString(),
  }]);
  expect(dup.every((d) => d.review === null)).toBe(true);

  const deliverables = extractReportDeliverables(`图：${pngA}\n文档：${md}`, ['src/core/app.ts']);
  expect(deliverables.map((d) => d.kind)).toEqual(['image', 'document', 'code']);

  // 缺失 completionStatus 时保守兜底为 partial，绝不默认 completed
  expect(parseStructuredDigest('{"headline":"未提供完成状态"}', 'flash')?.completionStatus).toBe('partial');
  const parsed = parseStructuredDigest('```json\n{"completionStatus":"partial","headline":"完成核心","completed":["接口"],"pending":["真机"],"nextDecision":"继续吗"}\n```', 'flash');
  expect(parsed).toMatchObject({ completionStatus: 'partial', headline: '完成核心', model: 'flash', source: 'llm' });

  const preview = readLocalDocumentPreview(md, [dir]);
  expect(preview.text).toContain('内容正常');
  expect(() => readLocalDocumentPreview(pngA, [dir])).toThrow('仅支持预览本地');
  expect(() => readLocalDocumentPreview(outsideMd, [dir])).toThrow('白名单授权目录');
  expect(() => readLocalDocumentPreview(binMd, [dir])).toThrow('二进制内容');

  const long = '字'.repeat(2600);
  const reply = mediaReply(long);
  expect(reply.truncated).toBe(true);
  expect(reply.totalChars).toBe(2600);
  expect(reply.text.length).toBe(2400);
});

it('R5: feeds verified snapshot bytes instead of replaced original file and rejects hardlinked documents', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-r5-snap-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const img = path.join(dir, 'frame.png');
  const bytesA = Buffer.from('89504e470d0a1a0a4141414141414141', 'hex');
  const bytesB = Buffer.from('89504e470d0a1a0a4242424242424242', 'hex');
  fs.writeFileSync(img, bytesA);

  let seenPath = '';
  let seenBytes = Buffer.alloc(0);
  const res = await prepareVisualAuditInputs(
    [{ key: 'image:0:frame.png', name: 'frame.png', path: img, kind: 'image' }],
    {
      allowedRoots: [dir],
      extractImageJpeg: async (file) => {
        seenPath = file;
        // 模拟检查并生成快照之后、FFmpeg 打开之前原路径被替换
        fs.writeFileSync(img, bytesB);
        seenBytes = fs.readFileSync(file);
        return seenBytes;
      },
    },
  );
  expect(res.unavailable).toHaveLength(0);
  expect(res.prepared).toHaveLength(1);
  expect(seenPath).not.toBe(fs.realpathSync.native(img));
  expect(seenBytes.equals(bytesA)).toBe(true);
  expect(Buffer.from(res.prepared[0]!.attachment.dataBase64, 'base64').equals(bytesA)).toBe(true);
  expect(fs.existsSync(seenPath)).toBe(false);
  expect(getVisualSnapshotStats()).toEqual({ activeCount: 0, activeBytes: 0 });

  // 文档预览拒绝硬链接
  const doc = path.join(dir, 'note.md');
  const docLink = path.join(dir, 'note-hardlink.md');
  fs.writeFileSync(doc, '# hardlink test', 'utf8');
  fs.linkSync(doc, docLink);
  expect(() => readLocalDocumentPreview(docLink, [dir])).toThrow('独立的普通文件');
});
