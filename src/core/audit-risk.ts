import type { AuditEvidence, AuditRiskAssessment, AuditRiskLevel } from './types.js';

export type ModifiedFileCategory = 'doc_or_asset' | 'style' | 'test' | 'core_arch' | 'logic';

const DOC_OR_ASSET_RE = /\.(md|mdx|txt|rst|adoc|png|jpe?g|webp|gif|svg|ico|log)$/i;
const STYLE_ONLY_RE = /\.(css|scss|less)$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const CORE_ARCH_BASENAME_RE =
  /^(?:package\.json|pnpm-lock\.yaml|tsconfig(?:\.[^.]+)?\.json|vite\.config\.[^.]+|vitest\.config\.[^.]+|plugin\.json|mcp_config\.json|hooks\.json|CMakeLists\.txt|Makefile|.*\.vcxproj(?:\.filters)?|.*\.sln|.*\.ld|db\.ts|server\.ts|dispatch\.ts|state-machine\.ts|watcher\.ts|auto-audit\.ts|audit-risk\.ts|router\.ts|aw\d+_build_config\.h)$/i;
const CORE_ARCH_PATH_RE =
  /(?:^|\/)(?:migrations?|schema|inc|plugin-template|scripts\/build-[^/]+\.mjs)(?:\/|$)/i;

function normalizeRelPath(filePath: string): string {
  return filePath.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
}

// 归类变更文件：区分纯文档/资源、样式、测试、架构核心契约与普通业务代码
export function classifyModifiedFile(filePath: string): ModifiedFileCategory {
  const norm = normalizeRelPath(filePath);
  if (!norm) return 'doc_or_asset';
  if (TEST_FILE_RE.test(norm)) return 'test';
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  // 核心架构/构建文件名（如 CMakeLists.txt、plugin-template/*.md）优先于泛扩展名文档判定
  if (CORE_ARCH_BASENAME_RE.test(base) || CORE_ARCH_PATH_RE.test(norm)) {
    return 'core_arch';
  }
  if (DOC_OR_ASSET_RE.test(norm)) return 'doc_or_asset';
  if (STYLE_ONLY_RE.test(norm)) return 'style';
  return 'logic';
}

// 提取非测试源码所属顶层模块目录，用于识别跨模块改动
export function extractModuleDir(filePath: string): string {
  const norm = normalizeRelPath(filePath).replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '');
  const slashIdx = norm.lastIndexOf('/');
  if (slashIdx <= 0) return '.';
  // 先去掉文件名，避免 flat 目录（如 src/app.ts 与 src/service.ts）被误判成两个不同模块
  const dir = norm.slice(0, slashIdx);
  const srcMatch = dir.match(
    /(?:^|\/)((?:src|packages|apps|lib|app|backend|frontend)(?:\/[^/]+)?)/i,
  );
  if (srcMatch?.[1]) {
    return srcMatch[1].toLowerCase();
  }
  const parts = dir.split('/').filter(Boolean);
  return (parts[0] ?? '.').toLowerCase();
}

export function formatRiskLevelLabel(riskLevel: AuditRiskLevel): string {
  switch (riskLevel) {
    case 'high':
      return '高风险';
    case 'medium':
      return '中风险';
    case 'low':
      return '低风险';
    case 'none':
      return '无风险';
  }
}

export interface EvaluateAuditRiskContext {
  readonly ticketId?: string | null;
  readonly pendingExternal?: readonly string[];
}

// 零 Token 确定性风险评估：依据变更面、架构路径命中、测试通过状态与 L1 硬风险给出分级与二审触发建议
export function evaluateAuditRisk(
  evidence: AuditEvidence,
  _context: EvaluateAuditRiskContext = {},
): AuditRiskAssessment {
  const modifiedFiles = evidence.modifiedFiles ?? [];
  const commands = evidence.commands ?? [];
  const lastCmd = commands.length > 0 ? commands[commands.length - 1] : undefined;
  const lastCmdFailed = Boolean(
    lastCmd && ((lastCmd.exitCode !== null && lastCmd.exitCode !== 0) || lastCmd.isError),
  );
  const hasPassedVerification = commands.some((c) => c.exitCode === 0 && !c.isError);
  const hasHardRisk =
    evidence.suggestedVerdict === 'contradiction' ||
    evidence.suggestedVerdict === 'failed' ||
    evidence.claimRisks.length > 0 ||
    lastCmdFailed;

  const coreFiles: string[] = [];
  const logicFiles: string[] = [];
  const testFiles: string[] = [];
  const styleFiles: string[] = [];
  const moduleDirSet = new Set<string>();

  for (const rawFile of modifiedFiles) {
    const clean = normalizeRelPath(rawFile);
    if (!clean) continue;
    const cat = classifyModifiedFile(clean);
    if (cat === 'core_arch') {
      coreFiles.push(clean);
      logicFiles.push(clean);
      moduleDirSet.add(extractModuleDir(clean));
    } else if (cat === 'logic') {
      logicFiles.push(clean);
      moduleDirSet.add(extractModuleDir(clean));
    } else if (cat === 'test') {
      testFiles.push(clean);
    } else if (cat === 'style') {
      styleFiles.push(clean);
    }
  }

  const substantiveFiles = [...logicFiles, ...testFiles];
  const moduleDirs = [...moduleDirSet];
  const reasons: string[] = [];
  let score = 0;

  if (hasHardRisk) {
    if (evidence.suggestedVerdict === 'contradiction') {
      score = Math.max(score, 90);
      reasons.push('L1 检出声明与实测矛盾');
    }
    if (evidence.suggestedVerdict === 'failed' || lastCmdFailed) {
      score = Math.max(score, 85);
      reasons.push('末条关键命令执行失败');
    }
    for (const r of evidence.claimRisks.slice(0, 2)) {
      score = Math.max(score, 80);
      if (!reasons.includes(r)) reasons.push(r);
    }
  }

  if (coreFiles.length > 0) {
    score = Math.max(score, 75);
    const preview = coreFiles.slice(0, 2).map((f) => f.slice(f.lastIndexOf('/') + 1)).join(', ');
    reasons.push(`触及核心架构/契约文件 (${preview}${coreFiles.length > 2 ? ' 等' : ''})`);
  }

  if (moduleDirs.length >= 2) {
    score = Math.max(score, 70);
    reasons.push(`跨 ${moduleDirs.length} 个源码模块改动 (${moduleDirs.slice(0, 3).join(' / ')})`);
  } else if (logicFiles.length >= 3) {
    score = Math.max(score, 65);
    reasons.push(`较大范围代码改动 (${logicFiles.length} 个源码文件)`);
  }

  // 1) 高风险分支（硬风险 / 核心架构 / 跨模块 / >=3 源码文件）
  if (hasHardRisk || coreFiles.length > 0 || moduleDirs.length >= 2 || logicFiles.length >= 3) {
    return {
      riskLevel: 'high',
      riskScore: Math.min(100, score),
      riskReasons: reasons,
      shouldAutoDeepAudit: true,
      substantiveFiles,
      moduleDirs,
    };
  }

  // 2) 无代码改动（纯问答或纯文档/样式微调）
  if (substantiveFiles.length === 0) {
    if (modifiedFiles.length === 0) {
      return {
        riskLevel: 'none',
        riskScore: 0,
        riskReasons: ['纯只读调研/问答（0 文件改动）'],
        shouldAutoDeepAudit: false,
        substantiveFiles: [],
        moduleDirs: [],
      };
    }
    return {
      riskLevel: 'low',
      riskScore: styleFiles.length > 0 ? 15 : 10,
      riskReasons: [styleFiles.length > 0 ? '仅样式/文档资源微调（免自动二审）' : '仅文档/静态资源调整（免自动二审）'],
      shouldAutoDeepAudit: false,
      substantiveFiles: [],
      moduleDirs: [],
    };
  }

  // 3) 局部 1-2 个非核心源码（或仅测试）改动：看是否具备明确 exit=0 验证且无中间报错
  if (!hasPassedVerification) {
    return {
      riskLevel: 'medium',
      riskScore: 55,
      riskReasons: ['修改代码缺少明确的 exit=0 构建/测试通过记录'],
      shouldAutoDeepAudit: true,
      substantiveFiles,
      moduleDirs,
    };
  }

  if (evidence.errors.length > 0) {
    return {
      riskLevel: 'medium',
      riskScore: 35,
      riskReasons: [`执行中曾出现 ${evidence.errors.length} 处报错（后续已验证通过）`],
      shouldAutoDeepAudit: false,
      substantiveFiles,
      moduleDirs,
    };
  }

  return {
    riskLevel: 'low',
    riskScore: 15,
    riskReasons: [`局部 ${substantiveFiles.length} 个非核心文件微调且已验证通过`],
    shouldAutoDeepAudit: false,
    substantiveFiles,
    moduleDirs,
  };
}
