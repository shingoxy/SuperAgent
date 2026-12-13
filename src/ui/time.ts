// 将 ISO 时间戳或毫秒数统一格式化为本机时区 24 小时制 HH:mm:ss
export function formatLocalClockTime(isoOrMs: string | number | undefined): string {
  if (isoOrMs === undefined || isoOrMs === null || isoOrMs === '') {
    return '--:--:--';
  }
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
