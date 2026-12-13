import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distPluginDir = path.join(rootDir, 'dist-plugin');
const targetPluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'superagent-deck');

if (!fs.existsSync(distPluginDir)) {
  throw new Error('未找到 dist-plugin/，请先运行 pnpm run build:plugin');
}

console.log('[deploy-local] 运行严格插件校验...');
execFileSync('agy', ['plugin', 'validate', '--strict', distPluginDir], {
  stdio: 'inherit',
});

// 就地同步插件目录而不删除根目录本身，避免 Windows 下运行中的 MCP 进程占用 cwd 导致 EPERM
function syncDirInPlace(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const srcEntries = fs.readdirSync(src, { withFileTypes: true });
  const expectedNames = new Set(srcEntries.map((entry) => entry.name));

  for (const existing of fs.readdirSync(dest, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) {
      fs.rmSync(path.join(dest, existing.name), { recursive: true, force: true });
    }
  }

  for (const entry of srcEntries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      if (fs.existsSync(destPath) && !fs.statSync(destPath).isDirectory()) {
        fs.rmSync(destPath, { force: true });
      }
      syncDirInPlace(srcPath, destPath);
    } else if (entry.isFile()) {
      if (fs.existsSync(destPath) && fs.statSync(destPath).isDirectory()) {
        fs.rmSync(destPath, { recursive: true, force: true });
      }
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 仅同步插件代码目录，绝不触碰 plugin_data/superagent-deck/superagent.db 或 config.json
syncDirInPlace(distPluginDir, targetPluginDir);

console.log(`[deploy-local] 已同步插件至: ${targetPluginDir}`);
console.log('[deploy-local] 请在 Antigravity 中检查/启停: [SuperAgent Deck](customization://superagent-deck)');
console.log('[deploy-local] 如需热重启已运行的 MCP Server，可调用 LanguageServerService/RefreshMcpServers: {"serverName": "superagent-deck_core"}');
