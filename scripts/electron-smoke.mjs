/**
 * Electron 真机冒烟 · 驱动脚本（Node 侧）。
 *
 * 它做三件事：
 * 1. 起一个只读的本机静态服务，把**真渲染产物**（`dist/`）喂给 Electron ——
 *    界面必须真跑起来，「推送到了界面」这句话才不是空话；
 * 2. 用真 Electron 跑 `dist/main/smoke.cjs`（冒烟主进程）；
 * 3. 把冒烟报告读出来，按结果给退出码。
 *
 * 用法：`npm run app:smoke`
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from './lib/static-server.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(projectRoot, 'data', 'smoke');
const resultPath = join(dataDir, 'smoke-result.json');
const smokeBundle = join(projectRoot, 'dist', 'main', 'smoke.cjs');
const electronBinary = join(projectRoot, 'node_modules', '.bin', 'electron');

/** 渲染产物不存在就先看一眼，给出明确提示而不是让 Electron 白屏 */
function ensureRendererBuilt() {
  const indexHtml = join(projectRoot, 'dist', 'index.html');
  if (!existsSync(indexHtml)) {
    console.error('缺少渲染产物 dist/index.html：请先执行 npm run build:renderer');
    process.exit(1);
  }
}

async function main() {
  ensureRendererBuilt();
  if (!existsSync(smokeBundle)) {
    console.error('缺少主进程冒烟产物 dist/main/smoke.cjs：请先执行 npm run build:main');
    process.exit(1);
  }
  if (!existsSync(electronBinary)) {
    console.error('缺少 Electron 可执行文件：npm install 后若仍缺，请执行 node node_modules/electron/install.js');
    process.exit(1);
  }

  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });

  const server = await serveStatic(join(projectRoot, 'dist'), 4188);
  console.log(`渲染进程静态服务：${server.url}`);

  const child = spawn(electronBinary, [smokeBundle], {
    cwd: projectRoot,
    env: {
      ...process.env,
      LAB_DEV_SERVER_URL: server.url,
      LAB_SMOKE_PROFILE_DIR: join(dataDir, 'profile'),
      LAB_SMOKE_DATA_DIR: join(dataDir, 'data'),
      LAB_SMOKE_RESULT: resultPath,
      LAB_SMOKE_SECONDARY_MARKER: join(dataDir, 'smoke-secondary.json'),
      LAB_SMOKE_SCREENSHOT: join(projectRoot, 'docs', 'screenshots', 'desktop-app-1440.png'),
      LAB_INSPECT_INTERVAL_MS: process.env.LAB_INSPECT_INTERVAL_MS ?? '1000',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const exitCode = await new Promise((done) => {
    child.on('exit', (code) => done(code ?? -1));
    setTimeout(() => {
      child.kill('SIGKILL');
      done(-2);
    }, 120_000);
  });

  await server.close();

  let report = null;
  try {
    report = JSON.parse(readFileSync(resultPath, 'utf8'));
  } catch {
    report = null;
  }

  console.log('\n===== 冒烟报告 =====');
  if (!report) {
    console.error('没有拿到冒烟报告（Electron 可能没起来）');
    console.error(stderr.slice(-2000));
    process.exit(1);
  }
  for (const item of report.checks ?? []) {
    console.log(`${item.ok ? '通过' : '不通过'} · ${item.name} · ${item.detail}`);
  }
  console.log(`角标 = ${report.badge}，巡检轮数 = ${report.rounds}`);
  console.log(`退出码 = ${exitCode}`);
  process.exit(report.ok && exitCode === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
