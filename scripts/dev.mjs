/**
 * 开发态一条命令起全栈：`npm run dev`。
 *
 * 院内装机走的是**打包产物**（`npm run package` → `release/`），但开发与排障
 * 不该每次都打包：装一台 Electron 打包产物要几分钟，改一行 CSS 再等几分钟，
 * 没人愿意这么干。所以这里给一条**免打包**的开发路径：
 *
 * ```
 * esbuild 主进程（dist/main/index.cjs）
 *        ↓
 * vite dev server（渲染进程，http://127.0.0.1:5173）
 *        ↓  LAB_DEV_SERVER_URL
 * Electron 真窗口
 * ```
 *
 * 三点说明：
 *
 * - **主进程仍然是 TS**，Electron 不认识 TS，所以先用 esbuild 现场打一次
 *   （几十毫秒，比打包小两个数量级）。这跟 `npm run build:main` 是同一条命令。
 * - **渲染进程走 vite dev server**，热更新保留；主进程不热更新（Node 侧模块
 *   要重打），改完主进程代码重跑这条命令即可。
 * - **不联网**：vite dev server 只监听本机 127.0.0.1，不引用任何公网 CDN。
 *
 * 退出：关掉应用窗口后进程会留在托盘（桌面常驻是产品形态要求），
 * 在托盘图标上「退出」，或在本终端按 Ctrl+C —— 两种都会把 vite 子进程带走。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** vite dev server 端口：与 vite.config.ts 的 server.port 对齐 */
const DEV_PORT = Number.parseInt(process.env.LAB_DEV_PORT ?? '5173', 10);
const DEV_HOST = '127.0.0.1';
const DEV_URL = `http://${DEV_HOST}:${DEV_PORT}`;

/** 等待端口就绪（最多 waitMs 毫秒） */
function waitForPort(port, host, waitMs) {
  const deadline = Date.now() + waitMs;
  return new Promise((done) => {
    const attempt = () => {
      const socket = createConnection({ port, host });
      socket.once('connect', () => {
        socket.destroy();
        done(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() >= deadline) done(false);
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

/** 起一个子进程，透传输出 */
function run(command, args, options = {}) {
  return spawn(command, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    ...options,
  });
}

const children = [];

function shutdown(code) {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  process.exit(code ?? 0);
}

async function main() {
  // 1) 主进程：Electron 跑不了 TS，先用 esbuild 打一次
  const mainBundle = join(projectRoot, 'dist', 'main', 'index.cjs');
  const preloadBundle = join(projectRoot, 'dist', 'main', 'preload.cjs');
  if (!existsSync(mainBundle) || !existsSync(preloadBundle)) {
    console.log('[dev] 首次运行：先打主进程产物 dist/main/*.cjs');
    const built = await new Promise((done) => {
      const child = run(process.execPath, [join(projectRoot, 'scripts', 'build-main.mjs')]);
      child.on('exit', (code) => done(code ?? 1));
    });
    if (built !== 0) {
      console.error('[dev] 主进程构建失败：请检查 scripts/build-main.mjs 的输出');
      process.exit(built);
    }
  }

  // 2) 渲染进程：vite dev server（只监听本机）
  const viteBin = join(projectRoot, 'node_modules', '.bin', 'vite');
  if (!existsSync(viteBin)) {
    console.error('[dev] 缺少 vite：请先在项目目录执行 npm install');
    process.exit(1);
  }
  console.log(`[dev] 起 vite dev server：${DEV_URL}`);
  const vite = run(viteBin, [], { env: { ...process.env, FORCE_COLOR: '1' } });
  children.push(vite);

  const ready = await waitForPort(DEV_PORT, DEV_HOST, 30_000);
  if (!ready) {
    console.error(`[dev] vite dev server 未在 30 秒内就绪（端口 ${DEV_PORT}）`);
    shutdown(1);
    return;
  }

  // 3) Electron：真窗口 + 真托盘，渲染进程指到 dev server
  const electronBin = join(projectRoot, 'node_modules', '.bin', 'electron');
  if (!existsSync(electronBin)) {
    console.error('[dev] 缺少 Electron：npm install 后若仍缺，请执行 node node_modules/electron/install.js');
    shutdown(1);
    return;
  }
  console.log('[dev] 起 Electron 窗口（托盘常驻，关窗不退出）');
  const electron = run(electronBin, [mainBundle], {
    env: {
      ...process.env,
      LAB_DEV_SERVER_URL: DEV_URL,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    },
  });
  children.push(electron);

  electron.on('exit', (code) => {
    console.log('[dev] Electron 已退出，dev server 一并收掉');
    shutdown(code ?? 0);
  });

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
