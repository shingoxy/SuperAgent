import path from 'node:path';
import { decodeFileUriToPath } from './paths.js';
import { isMacLocalPath } from './mac-media.js';

// 先按统一的文件边界切分，再由各入口筛选类型，避免同一行的媒体吞掉后面的文档。
// 第 2 组为目标，首尾组用于保留 Markdown 链接以外的标点。
export const macFilePattern = /(!?\[[^\]\r\n]{0,256}\]\s*\(\s*<?|(?<=^|[\s(<\x60"'：，；、,;]))((?:file:\/\/(?:localhost)?)?\/(?!\/)(?:(?![\s，；、,;]\/)[^<>"|:\\\r\n\x60*?]){1,1024}?\.(?:7z|[a-z][a-z0-9]{1,9}))(?=$|[>\s)\]，。；、,;！"'\x60])(>?\s*\))?/gi;
const mediaExt = /\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/i;

function macMediaPath(target: string): string | null {
  if (!mediaExt.test(target)) return null;
  const file = decodeFileUriToPath(target);
  return isMacLocalPath(file) ? path.posix.normalize(file) : null;
}

function windowsChatPath(target: string): string | null {
  const file = path.win32.normalize(decodeFileUriToPath(target));
  if (!/^[a-z]:\\/i.test(file) || /[:\x00-\x1f<>"|?*\u202a-\u202e\u2066-\u2069]/.test(file.slice(2))) return null;
  return file;
}

// 只归一化去重键，文件系统操作仍使用原始路径。
export function fileKey(file: string): string {
  if (process.platform === 'darwin') return file.normalize('NFC');
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

// 仅解析这份答复显式引用的本地图片和视频，不遍历文件夹，不将路径作为客户端读取参数。
export function reportAttachments(body: string) {
  const files = new Map<string, { name: string; file: string }>();
  const pattern = /(?:^|[\s(<\x60"'：])((?:file:\/\/\/(?:[a-z](?::|%3a)[\\/])?|[a-z]:[\\/])[^<>"|\r\n\x60*?]{1,1024}?\.(?:png|jpe?g|webp|gif|mp4|mov|webm))(?=$|[>\s)\]，。；、,;！"'\x60])/gi;
  const mac = process.platform === 'darwin';
  for (const match of body.matchAll(mac ? macFilePattern : pattern)) {
    const file = mac ? macMediaPath(match[2]!) : path.normalize(decodeFileUriToPath(match[1]!));
    if (!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file)) continue;
    const key = fileKey(file);
    if (mac && files.has(key)) continue;
    files.set(key, { name: path.basename(file), file });
    if (files.size >= 24) break;
  }
  return [...files.values()];
}

// 只识别显式本地路径。解析回复时不查询文件系统，也不访问云盘内容。
export function mediaReply(raw: string) {
  const localMedia: { name: string; file: string; kind: '视频' | '图片' }[] = [];
  const seen = new Set<string>();
  const pattern = /(!?\[[^\]\r\n]{0,256}\]\s*\(\s*<?)?((?:file:\/\/\/)?[a-z](?::|%3a)[\\/][^<>"|\r\n\x60*?]{1,1024}?\.(?:png|jpe?g|webp|gif|mp4|mov|webm))(?=$|[>\s)\]，。；、,;！"'\x60])(>?\s*\))?/gi;
  const mac = process.platform === 'darwin';
  const replaced = raw.replace(mac ? macFilePattern : pattern, (whole: string, prefix: string, target: string, suffix: string, start: number) => {
    if (localMedia.length >= 24 || (!mac && start && /[a-z0-9/\\%]/i.test(raw[start - 1]!))) return whole;
    const file = mac ? macMediaPath(target) : windowsChatPath(target);
    if (!file) return whole;
    const name = mac ? path.posix.basename(file) : path.win32.basename(file);
    const kind = /\.(mp4|mov|webm)$/i.test(name) ? '视频' : '图片';
    const key = mac ? fileKey(file) : file;
    if (!seen.has(key)) {
      seen.add(key);
      localMedia.push({ name, file, kind });
    }
    return kind + '「' + name + '」' + (!prefix && suffix ? suffix : '');
  });
  const truncated = replaced.length > 2400;
  return {
    text: truncated ? replaced.slice(0, 2400) : replaced,
    ...(localMedia.length ? { localMedia } : {}),
    ...(truncated ? { truncated: true, totalChars: replaced.length } : {}),
  };
}
