import type { MessageAttachmentInput } from '../core/types.js';

export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export interface UiAttachmentItem extends MessageAttachmentInput {
  readonly id: string;
  readonly isImage: boolean;
  readonly previewUrl?: string;
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error(`无法读取文件 "${file.name}"`));
      }
    };
    reader.onerror = () => {
      reject(new Error(`读取文件 "${file.name}" 失败`));
    };
    reader.readAsDataURL(file);
  });
}

// 将用户选择/粘贴/拖拽的 File 列表转为带预览与纯 base64 的附件条目
export async function readFilesToAttachments(
  files: FileList | readonly File[],
  existingCount = 0,
): Promise<readonly UiAttachmentItem[]> {
  const list = Array.from(files);
  if (list.length === 0) return [];
  if (existingCount + list.length > MAX_ATTACHMENTS) {
    throw new Error(`单次最多附加 ${MAX_ATTACHMENTS} 个图片或附件`);
  }

  const out: UiAttachmentItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i]!;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `附件 "${file.name}" (${formatAttachmentSize(file.size)}) 超过 ${Math.round(
          MAX_ATTACHMENT_BYTES / (1024 * 1024),
        )} MB 上限`,
      );
    }

    const dataUrl = await readFileAsDataUrl(file);
    const commaIdx = dataUrl.indexOf(',');
    const metaHeader = commaIdx > 0 ? dataUrl.slice(0, commaIdx) : '';
    const parsedMime = /^data:([^;]+);base64$/i.exec(metaHeader)?.[1] ?? '';
    const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
    if (!dataBase64) {
      throw new Error(`附件 "${file.name || '未命名文件'}" 内容为空`);
    }

    const mimeType = file.type?.trim() || parsedMime || 'application/octet-stream';
    const isImage = mimeType.toLowerCase().startsWith('image/');
    const fallbackExt = isImage ? mimeType.split('/')[1] || 'png' : 'bin';
    const name = file.name?.trim() || `clipboard_${Date.now()}_${i + 1}.${fallbackExt}`;

    out.push({
      id: `att_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      mimeType,
      dataBase64,
      sizeBytes: file.size || Math.floor((dataBase64.length * 3) / 4),
      isImage,
      ...(isImage ? { previewUrl: dataUrl } : {}),
    });
  }

  return out;
}

// 同时兼容剪贴板 files 与 items（Chromium 截图粘贴通常位于 clipboardData.items）
export function extractFilesFromClipboard(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const collected: File[] = [];
  const seenKeys = new Set<string>();

  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (item && item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          const key = `${f.name}:${f.size}:${f.type}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            collected.push(f);
          }
        }
      }
    }
  }

  if (clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const f = clipboardData.files[i];
      if (f) {
        const key = `${f.name}:${f.size}:${f.type}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          collected.push(f);
        }
      }
    }
  }

  return collected;
}

export function toAttachmentPayloads(
  items: readonly UiAttachmentItem[],
): readonly MessageAttachmentInput[] {
  return items.map((item) => ({
    name: item.name,
    mimeType: item.mimeType,
    dataBase64: item.dataBase64,
    ...(typeof item.sizeBytes === 'number' ? { sizeBytes: item.sizeBytes } : {}),
  }));
}
