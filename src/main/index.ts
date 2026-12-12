/**
 * Electron 主进程入口。
 *
 * 这个应用是**桌面常驻小工具**：装在检验科工位机上，开机就在托盘上待命，
 * 窗口关了也不退出 —— 技术组长要的是「上午回传高峰时它自己盯着」，
 * 不是「一个要人守着的窗口」。
 *
 * 装配顺序：
 *
 * ```
 * ElectronPlatform（真 Electron）
 *        ↓ 注入
 * DesktopApp（单实例 / 关窗不退出 / 定时巡检 / 托盘）
 *        ↓ 依赖
 * RunStore（事件流索引）──▶ 一轮巡检 = 读索引 → 算四个数字 → 刷托盘 + 推快照
 * ```
 *
 * 业务模块（引擎 / 队列 / 时间轴 / 判定 / 出站 / 模型）**不 import electron**，
 * 可以脱离窗口服务器单测；主进程只是把它们装到桌面形态上。
 */
import { app, ipcMain } from 'electron';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { computeDeskStats } from '../core/desk-stats.ts';
import { RunStore } from '../engine/store.ts';
import { RunLogger } from '../engine/logger.ts';
import { submitSignoff } from '../engine/signoff.ts';
import { resolveEnv } from '../config/env.ts';
import { loadDotEnvFile } from '../config/dotenv.ts';
import { toRuntimeConfig } from '../config/runtime.ts';
import { nodeProbe } from '../config/doctor-node.ts';
import { runDoctor } from '../config/doctor.ts';
import { mergeDoctorReports, runNodeChecks } from '../cli/node-checks.ts';
import { attachSourceTraces } from '../export/traceability.ts';
import { buildConfigBundle } from '../ui/config-source.ts';
import { OutboundClient } from '../outbound/client.ts';
import { ResidentLoop } from './resident-loop.ts';
import { DesktopApp } from './app-core.ts';
import { ElectronPlatform } from './electron-platform.ts';
import { resolveInspectInterval } from './inspect.ts';
import { buildSnapshot, registerIpcHandlers } from './ipc.ts';
import { findEnvFile, resolveDataDir, resolveEnvFileCandidates, resolveProjectRoot } from './paths.ts';
import type { SnapshotPush } from './protocol.ts';

/**
 * 项目根目录。
 *
 * 不用 `app.getAppPath()`：直接跑一个脚本时它给的是**脚本所在目录**，
 * 拼 preload 路径会多一层 `dist/main`。`resolveProjectRoot` 按「往上找
 * 带 package.json 的目录」定位，三种跑法都对。
 */
const projectRoot = resolveProjectRoot();

/** 数据根目录：事件流、快照都落这里 */
function resolveRuntimeDataDir(): string {
  return resolveDataDir({
    fromEnv: process.env.LAB_DATA_DIR,
    packaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    projectRoot,
  });
}

/** preload 脚本路径 */
function resolvePreloadPath(): string {
  const candidates = [
    join(projectRoot, 'dist', 'main', 'preload.cjs'),
    join(projectRoot, 'src', 'main', 'preload.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * 来源材料根目录 —— 用来核对「这条异常是从哪份材料、哪一行来的」。
 *
 * 现场就一处：仪器导出表的投递目录（`LAB_DROP_DIR`）。
 * 没配时，界面上会明写「未核对原文」，而不是假装核过了。
 */
function resolveMaterialRoots(): string[] {
  const roots: string[] = [];
  const dropDir = process.env.LAB_DROP_DIR?.trim();
  if (dropDir) roots.push(resolve(dropDir));
  return roots;
}

/** 渲染进程入口：开发态走 vite dev server，生产态走打包产物 */
function resolveRendererTarget(): { devServerUrl: string | null; rendererFile: string | null } {
  const devServerUrl = process.env.LAB_DEV_SERVER_URL ?? null;
  if (devServerUrl) return { devServerUrl, rendererFile: null };
  return { devServerUrl: null, rendererFile: join(projectRoot, 'dist', 'index.html') };
}

/** 主进程日志（带前缀，方便在工作站上认出来源） */
function log(level: 'info' | 'warn' | 'error', message: string): void {
  const line = `[主进程][${level}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/** 只取主机名：路径与凭据都不进日志 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '（地址无法解析）';
  }
}

function main(): void {
  // `.env`：桌面应用是双击启动的，现场不会先在终端 export 一堆变量 ——
  // 院内惯例是把配置写进程序旁边的 `.env`。真实环境变量优先，.env 只补缺的。
  //
  // 打包后项目根是只读的 asar，所以按「显式路径 → 可执行文件旁 → userData →
  // 项目根」找（见 src/main/paths.ts 的 resolveEnvFileCandidates）。
  const envCandidates = resolveEnvFileCandidates({
    explicit: process.env.LAB_ENV_FILE,
    exeDir: dirname(process.execPath),
    userDataDir: app.getPath('userData'),
    projectRoot,
  });
  const envFile = findEnvFile(envCandidates);
  if (envFile.path) {
    const dotenv = loadDotEnvFile(envFile.path);
    log(
      'info',
      `.env 已从 ${envFile.path} 读入 ${dotenv.loaded.length} 个变量位（${dotenv.skipped.length} 个由真实环境变量覆盖）`,
    );
  } else {
    log('warn', `未找到 .env（已尝试：${envCandidates.join('、')}）；可复制 .env.example 后重填`);
  }

  const platform = new ElectronPlatform();
  const dataDir = resolveRuntimeDataDir();
  log('info', `数据目录：${dataDir}`);
  const store = new RunStore({ rootDir: dataDir, retainEvents: false });

  // 索引重建：进程重启后从 append-only 事件流把运行索引还原出来
  const restored = store.restoreWithDiagnostics();
  log(
    'info',
    `事件流索引重建完成：事件 ${restored.restored} 条、截断行 ${restored.torn_lines} 条、跳过 ${restored.skipped_lines} 条`,
  );
  // 长时间运行守卫：内存里不留事件副本，只留索引投影。
  // 桌面应用连开几天，内存占用只随「在跑标本数」走，不随「历史事件数」走。
  log(
    'info',
    `内存内保留事件副本 ${store.retainedEventCount()} 条（事件只落盘，需要时按 run_id 从 JSONL 读回）`,
  );

  const interval = resolveInspectInterval(process.env.LAB_INSPECT_INTERVAL_MS);
  if (interval.warning) log('warn', interval.warning);
  log('info', `后台巡检间隔：${interval.intervalMs}ms（来源：${interval.source}）`);

  // ── 常驻摄取与回传：材料进来 → 判定 → 写回 LIS ────────────────────
  // 这一段跑在主进程里，不另开服务面：
  //   · 出站客户端：LIS 端点没配就不建（client = null），本轮一步都不外发；
  //   · 投递目录：每轮巡检拾取**新出现或改过**的导出表（指纹比对，不重复摄取）；
  //   · MLLP 采集口：只在显式配了端口时起，避免默认占端口。
  const runtime = toRuntimeConfig(resolveEnv(process.env));
  const outboundClient = runtime.outbound.baseUrl
    ? new OutboundClient({
        baseUrl: runtime.outbound.baseUrl,
        ...(runtime.outbound.apiKey ? { apiKey: runtime.outbound.apiKey } : {}),
        timeoutMs: runtime.outbound.timeoutMs,
        maxAttempts: runtime.outbound.maxAttempts,
        retryBaseMs: runtime.outbound.retryBaseMs,
      })
    : null;
  const residentLogger = new RunLogger({ rootDir: dataDir });
  const resident = new ResidentLoop({
    store,
    client: outboundClient,
    dropDir: process.env.LAB_DROP_DIR ?? null,
    criticalListPath: process.env.LAB_CRITICAL_LIST ?? null,
    logger: residentLogger,
  });
  resident.loadCritical();
  log(
    'info',
    outboundClient
      ? `出站写回已就绪（端点主机 ${hostOf(runtime.outbound.baseUrl)}；凭据只进内存，不落日志）`
      : '未配置 LAB_LIS_BASE_URL：本轮不发起任何写回（材料仍会被摄取与判定）',
  );

  /**
   * 一轮常驻摄取：拾取投递目录 → 判定 → 写回。
   *
   * 失败只记日志，不打断界面刷新；上一轮没跑完就跳过这一轮（不叠加）。
   */
  let residentRoundRunning = false;
  async function triggerResidentRound(): Promise<void> {
    if (residentRoundRunning) return;
    residentRoundRunning = true;
    try {
      const outcome = await resident.pickupDropDir();
      if (outcome.files > 0) {
        log(
          'info',
          `投递目录本轮拾取 ${outcome.files} 个文件 · 摄取 ${outcome.observations} 条 · 拒判 ${outcome.rejected} 条 · 写回 ${outcome.writebacks} 条（拿到回执号 ${outcome.writebacks_succeeded} 条）`,
        );
      }
      for (const failure of outcome.failures) {
        log('warn', `投递目录材料读取失败：${failure.source} · ${failure.reason}`);
      }
    } catch (error) {
      log('error', `常驻摄取本轮出错：${(error as Error).message}`);
    } finally {
      residentRoundRunning = false;
    }
  }

  // MLLP 采集口：只在**显式配了端口**时起（不配就不占端口，前置机投递走投递目录那条路）
  const mllpPort = Number(process.env.MLLP_BIND_PORT ?? '');
  if (Number.isInteger(mllpPort) && mllpPort > 0) {
    const mllpHost = process.env.MLLP_BIND_HOST ?? '127.0.0.1';
    void resident
      .startListener({ host: mllpHost, port: mllpPort })
      .then(() => log('info', `MLLP 采集口已启动：${mllpHost}:${mllpPort}`))
      .catch((error) =>
        log(
          'warn',
          `MLLP 采集口启动失败（${(error as Error).message}）；投递目录那条路不受影响`,
        ),
      );
  } else {
    log('info', '未配置 MLLP_BIND_PORT：采集口未启动（前置机投递请走投递目录）');
  }

  const renderer = resolveRendererTarget();

  const app_ = new DesktopApp({
    platform,
    inspectIntervalMs: interval.intervalMs,
    window: {
      preloadPath: resolvePreloadPath(),
      devServerUrl: renderer.devServerUrl,
      rendererFile: renderer.rendererFile,
      title: '检验标本流转与回传',
      width: 1440,
      height: 900,
    },
    inspect: (): { stats: ReturnType<typeof computeDeskStats>; snapshot: SnapshotPush } => {
      // 摄取与写回是真实出站调用（异步），这一轮先发起、不阻塞界面刷新；
      // 本轮摄取的标本在**下一轮**巡检出现在清单里。
      void triggerResidentRound();
      const runs = store.list();
      const stats = computeDeskStats(runs, Date.now());
      // 来源可回溯结论：只有主进程能看文件系统，由它核对原文后随快照推给界面
      const traced = attachSourceTraces(runs, { material_roots: resolveMaterialRoots() });
      return { stats, snapshot: buildSnapshot(traced as unknown[], new Date().toISOString()) };
    },
  });

  // IPC：渲染进程只认这几条通道（见 protocol.ts）。
  // 登记逻辑与真机冒烟脚本共用同一个函数（src/main/ipc.ts）。
  registerIpcHandlers(ipcMain, {
    store,
    configBundle: () => {
      const resolved = resolveEnv(process.env);
      const runtime = toRuntimeConfig(resolved);
      return buildConfigBundle(process.env, nodeProbe(), new Date().toISOString());
    },
  });

  // 窗口全关掉时**不退出**：托盘常驻是产品的形态要求，不是 bug。
  // 订阅了这个事件，Electron 就不再走「窗口全关 → 退出应用」的默认行为。
  app.on('window-all-closed', () => {
    log('info', '全部窗口已关闭，程序继续在托盘常驻');
  });

  // macOS：点 Dock 图标重新开窗
  app.on('activate', () => {
    app_.showMainWindow();
  });

  app.whenReady().then(() => {
    const isPrimary = app_.bootstrap();
    if (!isPrimary) return;
    log('info', '桌面常驻已启动（托盘常驻 · 关窗不退出 · 单实例）');
  });
}

/**
 * 装机自检：`LabSpecimenFlow --doctor`。
 *
 * 装机现场最常见的三个问题：`.env` 没填对、MLLP 端口没放行、投递目录不可写。
 * 这三项都能在**不开界面**的情况下查出来，所以打包产物自带一个自检入口：
 *
 * ```
 * LabSpecimenFlow.exe --doctor --out C:\temp\doctor.txt
 * ```
 *
 * 报告同时写到**终端**与**文件**（文件默认落在数据目录），现场截图发回信息科
 * 即可定位。检查项与界面「连接配置」页、以及开发态 `npm run cli -- doctor`
 * **同一套逻辑**（`src/config/doctor.ts` + `src/cli/node-checks.ts`）。
 */
async function runDoctorSelfCheck(argv: string[]): Promise<void> {
  const resolved = resolveEnv(process.env);
  const runtime = toRuntimeConfig(resolved);
  const now = new Date().toISOString();

  const base = runDoctor(resolved, runtime, nodeProbe(), now);
  const extra = await runNodeChecks(resolved, runtime, { timeoutMs: 3000 });
  const report = mergeDoctorReports(base, extra);

  const mark: Record<string, string> = { pass: '通过', fail: '不通过', warn: '未核对' };
  const lines: string[] = ['标本流转 · 配置与连通性自检', `时刻：${report.at}`];
  for (const check of report.checks) {
    const code = check.error_code ? ` [${check.error_code}]` : '';
    lines.push(`  ${mark[check.status]}  ${check.label}${code}`);
    lines.push(`        ${check.detail}`);
  }
  lines.push(
    `  合计  ${report.passed} 项通过 · ${report.failed} 项不通过 · ${report.warned} 项未核对`,
  );

  const outIndex = argv.indexOf('--out');
  const outPath =
    outIndex >= 0 && argv[outIndex + 1]
      ? resolve(argv[outIndex + 1])
      : join(resolveRuntimeDataDir(), 'doctor-report.txt');
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    lines.push(`  报告文件  ${outPath}`);
  } catch (error) {
    lines.push(`  报告文件写入失败：${(error as Error).message}`);
  }

  console.log(lines.join('\n'));
  app.exit(report.failed > 0 ? 1 : 0);
}

if (process.argv.includes('--doctor')) {
  void runDoctorSelfCheck(process.argv);
} else {
  main();
}
