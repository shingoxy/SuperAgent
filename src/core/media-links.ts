import path from 'node:path';
import { decodeFileUriToPath } from './paths.js';

// 仅解析这份答复显式引用的本地图片和视频，不遍历文件夹，不将路径作为客户端读取参数。
export function reportAttachments(body: string) {
  const files = new Map<string, { name: string; file: string }>();
  const pattern = /(?:^|[\s(<\x60"'：])((?:file:\/\/\/(?:[a-z](?::|%3a)[\\/])?|[a-z]:[\\/])[^<>"|\r\n\x60*?]{1,1024}?\.(?:png|jpe?g|webp|gif|mp4|mov|webm))(?=$|[>\s)\]，。；、,;！"'\x60])/gi;
  for (const match of body.matchAll(pattern)) {
    const file = path.normalize(decodeFileUriToPath(match[1]!));
    if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file)) continue;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    files.set(key, { name: path.basename(file), file });
    if (files.size >= 24) break;
  }
  return [...files.values()];
}

// 只识别显式本地盘符路径。解析回复时不查询文件系统，也不访问 OneDrive 内容。
export function mediaReply(raw: string) {
  const localMedia: { name: string; file: string; kind: '视频' | '图片' }[] = [];
  const pattern = /(!?\[[^\]\r\n]{0,256}\]\s*\(\s*<?)?((?:file:\/\/\/)?[a-z](?::|%3a)[\\/][^<>"|\r\n\x60*?]{1,1024}?\.(?:png|jpe?g|webp|gif|mp4|mov|webm))(?=$|[>\s)\]，。；、,;！"'\x60])(>?\s*\))?/gi;
  const replaced = raw.replace(pattern, (whole: string, prefix: string, target: string, suffix: string, start: number) => {
    if (localMedia.length >= 24 || (start && /[a-z0-9/\\%]/i.test(raw[start - 1]!))) return whole;
    const file = path.win32.normalize(decodeFileUriToPath(target));
    if (!/^[a-z]:\\/i.test(file) || /[:\x00-\x1f<>"|?*\u202a-\u202e\u2066-\u2069]/.test(file.slice(2))) return whole;
    const name = path.win32.basename(file);
    const kind = /\.(mp4|mov|webm)$/i.test(name) ? '视频' : '图片';
    if (!localMedia.some((m) => m.file === file)) localMedia.push({ name, file, kind });
    return kind + '「' + name + '」' + (!prefix && suffix ? suffix : '');
  });
  const truncated = replaced.length > 2400;
  return {
    text: truncated ? replaced.slice(0, 2400) : replaced,
    ...(localMedia.length ? { localMedia } : {}),
    ...(truncated ? { truncated: true, totalChars: replaced.length } : {}),
  };
}
