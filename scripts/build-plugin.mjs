import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const templateDir = path.join(rootDir, 'plugin-template');
const distDir = path.join(rootDir, 'dist');
const outPluginDir = path.join(rootDir, 'dist-plugin');

const REQUIRED_DIST_FILES = ['mcp-server.mjs', 'hook-lifecycle.mjs', 'deck.html'];
// 单文件 UI 体积保护线：react-dom + ext-apps 强制拉入的 zod/v4 基础底噪约 500 KB，650 KB 仍远低于 Antigravity 10 MiB 平台上限
const MAX_DECK_HTML_BYTES = 650 * 1024;
const FORBIDDEN_TOP_NAMES = new Set(['node_modules', 'src', 'tests']);

function assertGateChecks() {
  for (const name of REQUIRED_DIST_FILES) {
    const full = path.join(distDir, name);
    if (!fs.existsSync(full)) {
      throw new Error(`缺少构建产物 ${full}，请先运行 pnpm run build`);
    }
  }

  const deckPath = path.join(distDir, 'deck.html');
  const deckBytes = fs.statSync(deckPath).size;
  if (deckBytes >= MAX_DECK_HTML_BYTES) {
    throw new Error(`dist/deck.html 体积 (${deckBytes} B) 超过 650 KB 预算`);
  }

  const deckHtml = fs.readFileSync(deckPath, 'utf8');
  if (/<script[^>]+src=["']https?:\/\//i.test(deckHtml) || /<link[^>]+href=["']https?:\/\//i.test(deckHtml)) {
    throw new Error('dist/deck.html 检测到外部 http(s) script/link 引用，违反 MCP App CSP 约束');
  }
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function verifyCleanPluginOutput(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (FORBIDDEN_TOP_NAMES.has(entry.name) || /\.db(-wal|-shm)?$/i.test(entry.name)) {
      throw new Error(`dist-plugin 发现禁止打包条目: ${entry.name}`);
    }
    if (entry.isDirectory()) {
      verifyCleanPluginOutput(path.join(dir, entry.name));
    }
  }
}

assertGateChecks();

fs.rmSync(outPluginDir, { recursive: true, force: true });
copyDirRecursive(templateDir, outPluginDir);

const pluginDistDir = path.join(outPluginDir, 'dist');
fs.mkdirSync(pluginDistDir, { recursive: true });
for (const name of REQUIRED_DIST_FILES) {
  const srcFile = path.join(distDir, name);
  const dstFile = path.join(pluginDistDir, name);
  fs.copyFileSync(srcFile, dstFile);
  const kb = (fs.statSync(dstFile).size / 1024).toFixed(1);
  console.log(`[build-plugin] 打包 dist/${name} (${kb} KB)`);
}

verifyCleanPluginOutput(outPluginDir);
console.log(`[build-plugin] 已生成纯净插件目录: ${outPluginDir}`);
