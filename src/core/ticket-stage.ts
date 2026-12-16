import type { TicketStage } from './types.js';

// 前端和账本共用开放阶段定义，避免浏览器加载依赖 Node 的状态机模块。
const OPEN_STAGES: ReadonlySet<TicketStage> = new Set([
  'person/attention',
  'person/blocked',
  'person/review',
  'working/active',
  'working/queued',
  'idle',
]);

export function isOpenStage(stage: TicketStage): boolean {
  return OPEN_STAGES.has(stage);
}
