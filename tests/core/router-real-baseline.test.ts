import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openLedgerDb } from '../../src/core/db.js';
import { resolvePaths } from '../../src/core/paths.js';
import { routeQueryAcrossProjects } from '../../src/core/router.js';

// 真实库路由基线回归（P3-1 调优后收紧：首选 21/22、前三 22/22、误报高置信 0）
// 依赖本机真实 superagent.db / projects / conversation_summaries.db，默认跳过；
// 显式设置 SA_ROUTE_EVAL_DB 才运行，且只读复制到临时库后评测，绝不写原库。
// 运行示例（PowerShell）：$env:SA_ROUTE_EVAL_DB='E:\SuperAgent-Memory-Antigravity\superagent.db'; pnpm vitest run tests/core/router-real-baseline.test.ts
const REAL_DB = process.env.SA_ROUTE_EVAL_DB?.trim() ?? '';

interface RouteEvalCase {
  readonly q: string;
  // 可接受的首选项目名；空数组表示期望非高置信（无项目 / 跨项目）
  readonly expect: readonly string[];
  readonly tag: string;
  // 基线时已知失败的缺口，留给 P3-1 修复；修复后应改为 false 收紧门禁
  readonly knownGap?: boolean;
}

const CASES: readonly RouteEvalCase[] = [
  { q: 'CM824 自动校准 FindBestGain 振动台 SR 容差还没验', expect: ['OISCal_2025'], tag: '术语' },
  { q: 'OISCal 的 Stage 5 重构进度怎么样了', expect: ['OISCal_2025'], tag: '项目名片段' },
  { q: 'PGA02 霍尔灵敏度 F454 原始 ADC 怎么对比', expect: ['AW86100_SoC_SDK_V1.0.1'], tag: '术语' },
  { q: 'AW86100 的测试固件 BIN 重新编一下', expect: ['AW86100_SoC_SDK_V1.0.1'], tag: '项目名片段' },
  { q: '晨安原理图烧录报错 -29 RET_ISP_FLASH_ERROR1', expect: ['AW86008外发资料'], tag: '术语' },
  { q: 'AW86008 外发资料里 V1.7.4 烧录复盘', expect: ['AW86008外发资料', 'AW86100_SoC_SDK_V1.0.1'], tag: '易混' },
  { q: 'Ref2VA 角色替换四段式时间轴提示词', expect: ['AI-GirlFriend', 'ComfyUI-Files'], tag: '跨项目术语' },
  { q: 'sfw-3-v2 换脸 2K 超分 RIFE 插帧结果复核', expect: ['AI-GirlFriend'], tag: '术语' },
  { q: 'ComfyUI 的 H3 latent upscaler 报错 no compatible', expect: ['ComfyUI-Files', 'AI-GirlFriend'], tag: '术语' },
  { q: 'LocalMiniDrama LightX2V 四步加速出片速度', expect: ['Local AI Video'], tag: '术语' },
  { q: 'mxj LoRA 训练 DiffSynth 参数调一下', expect: ['LoraTrainning'], tag: '术语' },
  { q: 'ZeroMemory 待审核 374 条候选怎么处理', expect: ['ZeroMemory'], tag: '项目名' },
  { q: '记忆提炼 DeepSeek backlog 交接', expect: ['ZeroMemory'], tag: '术语无项目名' },
  { q: 'dothinkey 烧录工具下载固件失败', expect: ['FirmwareDownload_Dothinkey'], tag: '目录名' },
  { q: '道歉老板小游戏微信发布审核', expect: ['wx-minigame'], tag: '纯中文语义' },
  { q: 'WinUI 版 OIS 校准工具界面卡顿', expect: ['OIS_Calibration_Tool_WinUI'], tag: '项目名片段' },
  { q: '鲁班猫4 PCB 走线检查', expect: ['鲁班猫4'], tag: '中文项目名' },
  { q: '安卓 L2TP VPN 连不上', expect: ['AndroidL2TP'], tag: '中英混合' },
  { q: 'Deck 事件桥 Outbox 补发和 risk_based 二审', expect: ['SuperAgent'], tag: '术语' },
  { q: '公众号文章排版再改改', expect: ['WeChartPublic'], tag: '纯中文语义' },
  { q: '项目总览看板 dashboard 重新生成', expect: ['On-Going Projects'], tag: '术语', knownGap: true },
  { q: 'CM8x4 固件逆向 Ghidra 函数识别', expect: ['CM8x4 Firmware Reverse'], tag: '项目名' },
  { q: '帮我看看最近有什么需要处理的', expect: [], tag: '无项目' },
  { q: '所有 OIS 相关项目的进度汇总一下', expect: [], tag: '跨项目' },
];

// P3-1 收紧门禁：仅保留外部源延迟导致的 On-Going Projects 缺锚点一条 knownGap
const BASELINE = { top1: 21, top3: 22, maxFalseHigh: 0 } as const;

describe.skipIf(!REAL_DB || !fs.existsSync(REAL_DB))('router real-db baseline regression', () => {
  it('keeps routing accuracy at or above the Phase 3 baseline without regressing passing cases', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-route-baseline-'));
    const tmpDb = path.join(tmpDir, 'superagent.db');
    try {
      const ro = new DatabaseSync(REAL_DB, { readOnly: true });
      ro.exec(`VACUUM INTO '${tmpDb.replace(/'/g, "''")}'`);
      ro.close();

      const store = openLedgerDb(tmpDb);
      const paths = resolvePaths({ dataDir: tmpDir, argv: [] });
      let top1 = 0;
      let top3 = 0;
      let falseHigh = 0;
      const regressed: string[] = [];
      const fixedGaps: string[] = [];
      const lines: string[] = [];

      try {
        for (const c of CASES) {
          const r = routeQueryAcrossProjects(store, paths, c.q, { limit: 3 });
          const names = r.candidates.map((x) => x.projectName);
          let ok: boolean;
          if (c.expect.length > 0) {
            const hit1 = names[0] !== undefined && c.expect.includes(names[0]);
            const hit3 = names.some((n) => c.expect.includes(n));
            if (hit1) top1 += 1;
            if (hit3) top3 += 1;
            if (r.confidence === 'high' && !hit1) falseHigh += 1;
            ok = hit1;
          } else {
            ok = r.confidence !== 'high';
            if (!ok) falseHigh += 1;
          }
          if (!ok && !c.knownGap) regressed.push(c.q);
          if (ok && c.knownGap) fixedGaps.push(c.q);
          lines.push(
            `[${ok ? 'OK' : 'XX'}${c.knownGap ? '·gap' : ''}] (${r.confidence}) <${c.tag}> ${c.q} => ${
              r.candidates.map((x) => `${x.projectName}(${x.score})`).join(' > ') || '—'
            }`,
          );
        }
      } finally {
        store.close();
      }

      // 输出明细便于对比 P3-1 前后变化
      console.info(
        [`top1=${top1}/22 top3=${top3}/22 falseHigh=${falseHigh}`, ...lines].join('\n'),
      );
      if (fixedGaps.length > 0) {
        console.info(`已修复的基线缺口（可将 knownGap 改为 false 收紧门禁）：\n- ${fixedGaps.join('\n- ')}`);
      }

      expect(regressed, '原本通过的用例出现回退').toEqual([]);
      expect(top1).toBeGreaterThanOrEqual(BASELINE.top1);
      expect(top3).toBeGreaterThanOrEqual(BASELINE.top3);
      expect(falseHigh).toBeLessThanOrEqual(BASELINE.maxFalseHigh);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
