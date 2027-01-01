import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LocalMediaAction } from './types.js';

const run = promisify(execFile);

// 从 Dock 启动的宿主未必继承终端的 Homebrew 路径。优先使用显式 PATH。
export function mediaToolPath(tool: 'ffmpeg' | 'ffprobe'): string {
  if (process.platform !== 'darwin') return tool;
  const dirs = [...(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of dirs) {
    if (!dir.startsWith('/')) continue;
    const file = path.posix.join(dir, tool);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* 继续查找下一个可执行文件 */ }
  }
  return tool;
}

// 解析报告时只做词法检查，不访问文件。真实路径在读取或系统操作前再次检查。
export function isMacLocalPath(file: string): boolean {
  return /^\/(?!\/)/.test(file) && !/[:\\\x00-\x1f<>"|?*\u202a-\u202e\u2066-\u2069]/.test(file) &&
    !file.split('/').includes('..') &&
    !/^\/(?:System\/Volumes\/Data\/)?(?:dev|net|Network|automount)(?:\/|$)/i.test(path.posix.normalize(file));
}

// /Volumes 同时包含本地移动硬盘和网络卷。仅在触及挂载目录时查询，不能确认来源就拒绝。
let volumes: { expires: number; entries: { root: string; local: boolean }[] } | undefined;
export function assertMacLocalPath(file: string) {
  if (!isMacLocalPath(file)) throw new Error('仅支持本机普通媒体路径');
  const target = path.posix.normalize(file).replace(/^\/System\/Volumes\/Data(?=\/)/i, '').normalize('NFC');
  if (!/^\/Volumes\//i.test(target)) return;
  if (!volumes || Date.now() >= volumes.expires) {
    let listing: string;
    try {
      listing = execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 2000, maxBuffer: 256 * 1024 });
    } catch {
      throw new Error('无法确认本机挂载目录');
    }
    const entries = [];
    for (const line of listing.split('\n')) {
      const match = line.match(/ on (\/Volumes\/.+) \(([^()]*)\)$/i);
      if (match) entries.push({ root: match[1]!.normalize('NFC'), local: match[2]!.split(/,\s*/).includes('local') });
    }
    volumes = { expires: Date.now() + 10_000, entries: entries.sort((a, b) => b.root.length - a.root.length) };
  }
  const mount = volumes.entries.find(({ root }) => target === root || target.startsWith(root + '/'));
  if (!mount?.local) throw new Error('不支持网络卷或无法确认来源的挂载目录');
}

// 固定 JXA 脚本只接收独立参数。文件用 NSURL，图片用解码后的 NSImage，路径用 NSString。
const clipboardScript = `ObjC.import('AppKit');
function run(argv) {
  var file = $(argv[1]);
  var item = file;
  if (argv[0] === 'copy_file') {
    item = $.NSURL.fileURLWithPath(file);
  } else if (argv[0] === 'copy_image') {
    item = $.NSImage.alloc.initWithContentsOfFile(file);
    if (!item || !item.isValid) throw Error('image');
  }
  var board = $.NSPasteboard.generalPasteboard;
  board.clearContents;
  if (!board.writeObjects($.NSArray.arrayWithObject(item))) throw Error('pasteboard');
}`;

export type MacExec = (executable: string, args: string[]) => Promise<void>;

const execMac: MacExec = async (executable, args) => {
  await run(executable, args, { shell: false, timeout: 8000, maxBuffer: 64 * 1024 });
};

export async function macMediaAction(file: string, op: LocalMediaAction, execute = execMac) {
  if (op === 'open' || op === 'reveal') {
    try {
      await execute('/usr/bin/open', op === 'reveal' ? ['-R', file] : [file]);
    } catch {
      throw new Error(op === 'reveal' ? 'Finder 无法定位该文件' : '系统无法打开该文件');
    }
    return;
  }
  try {
    await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', clipboardScript, op, file]);
  } catch {
    throw new Error(op === 'copy_image' ? '无法复制图片画面，请尝试复制文件' : '无法写入 Mac 剪贴板');
  }
}
