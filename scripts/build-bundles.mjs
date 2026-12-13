import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 注入 createRequire 以兼容打包进单文件 ESM 的 CJS 依赖
const ESM_REQUIRE_BANNER = `import { createRequire as __saCreateRequire } from 'node:module';
const require = __saCreateRequire(import.meta.url);`;

async function buildBundle(entryRel, outfileRel) {
  const entryPath = path.join(rootDir, entryRel);
  if (!fs.existsSync(entryPath)) {
    console.log(`[build-bundles] 跳过尚不存在的入口: ${entryRel}`);
    return;
  }
  const outPath = path.join(rootDir, outfileRel);
  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: false,
    minify: false,
    external: ['node:*'],
    banner: {
      js: ESM_REQUIRE_BANNER,
    },
  });
  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`[build-bundles] 已生成 ${outfileRel} (${sizeKb} KB)`);
}

await buildBundle('src/mcp/server.ts', 'dist/mcp-server.mjs');
await buildBundle('src/hooks/lifecycle.ts', 'dist/hook-lifecycle.mjs');
