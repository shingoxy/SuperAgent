import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 裁剪 zod/v4/locales 中未使用的多国语言包，仅保留 en 与 zh-CN，使单文件 UI 远低于 500 KB 目标
function pruneUnusedZodLocales(): Plugin {
  const keepFiles = new Set(['index.js', 'en.js', 'zh-CN.js']);
  return {
    name: 'prune-unused-zod-locales',
    enforce: 'pre',
    load(id) {
      const normalized = id.replace(/\\/g, '/');
      const idx = normalized.indexOf('/zod/v4/locales/');
      if (idx === -1) return null;
      const file = normalized.slice(idx + '/zod/v4/locales/'.length);
      if (keepFiles.has(file)) return null;
      return 'export default function() { return {}; }';
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'src/ui'),
  plugins: [pruneUnusedZodLocales(), react(), viteSingleFile()],
  esbuild: {
    legalComments: 'none',
  },
  build: {
    target: 'es2023',
    outDir: path.resolve(__dirname, 'dist'),
    // 保留 esbuild 生成的 dist/mcp-server.mjs 和 dist/hook-lifecycle.mjs
    emptyOutDir: false,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/ui/deck.html'),
    },
  },
});
