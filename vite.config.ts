import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 裁剪前端 UI 未用到的 Zod JSON Schema 序列化器与冗余多语言/英文详尽提示词，确保单文件 UI 远低于 500 KB 上限
function pruneUnusedZodLocales(): Plugin {
  return {
    name: 'prune-unused-zod-locales',
    enforce: 'pre',
    load(id) {
      const normalized = id.replace(/\\/g, '/');
      if (normalized.endsWith('/zod/v4/core/to-json-schema.js')) {
        return 'export class JSONSchemaGenerator {} export function toJSONSchema() { return {}; }';
      }
      const idx = normalized.indexOf('/zod/v4/locales/');
      if (idx === -1) return null;
      const file = normalized.slice(idx + '/zod/v4/locales/'.length);
      if (file === 'index.js') return null;
      if (file === 'en.js') {
        return "export default function() { return { localeError: () => 'Invalid input' }; }";
      }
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
