/**
 * 主进程打包（esbuild）。
 *
 * 渲染进程走 Vite，主进程不走 —— 主进程是 Node 侧代码，
 * 用 esbuild 打成 CommonJS 给 Electron 跑最省事：
 *
 * - `electron` 保持 external（它由 Electron 运行时提供，不能打进包）；
 * - 目标 `node20`，与 README 写的 Node ≥20 对齐；
 * - 产物落 `dist/main/`（`.gitignore` 已排除，属于构建产物）。
 *
 * 一条命令跑两个入口：
 * - `dist/main/index.cjs` —— 桌面应用主进程；
 * - `dist/main/preload.cjs` —— 渲染进程的桥。
 */
import { build } from 'esbuild';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(projectRoot, 'dist', 'main');

const entries = [
  { in: join(projectRoot, 'src', 'main', 'index.ts'), out: join(outDir, 'index.cjs') },
  { in: join(projectRoot, 'src', 'main', 'preload.ts'), out: join(outDir, 'preload.cjs') },
  // 真机冒烟脚本：跑在真 Electron 里，验托盘 / 单实例 / 关窗不退出 / 巡检
  { in: join(projectRoot, 'scripts', 'electron-smoke-main.ts'), out: join(outDir, 'smoke.cjs') },
];

if (!existsSync(join(projectRoot, 'node_modules', 'esbuild'))) {
  console.error('缺少 esbuild：请先在项目目录执行 npm install');
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

for (const entry of entries) {
  await build({
    entryPoints: [entry.in],
    outfile: entry.out,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['electron'],
    sourcemap: false,
    logLevel: 'warning',
    banner: {
      js: '/* 由 scripts/build-main.mjs 生成，勿手改；源文件在 src/main/ */',
    },
  });
  console.log(`主进程产物：${entry.out.replace(`${projectRoot}/`, '')}`);
}
