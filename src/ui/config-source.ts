/**
 * 连接配置页 · 数据源。
 *
 * 「现在真正生效的是什么」这句话只有一个权威答案：**进程实际读到的环境变量**。
 * 这一层把答案取回来，交给页面渲染：
 *
 * - Electron 下走主进程桥（`window.labBridge.getConfig`）—— 主进程才是
 *   真正持有环境变量与文件系统访问权的那个进程；
 * - 没有桥时退回复用本进程的环境变量（浏览器预览、离线演示、单元测试）。
 *
 * 两条路都经过**同一套** `resolveEnv` → `toRuntimeConfig` → `buildConfigView`
 * → `runDoctor`，所以「页面上看到的」与「命令行自检出来的」是同一批结论。
 *
 * 凭据不出这一层：视图模型里的凭据位已经是「已配置（末 4 位）」，
 * 原始值只留在配置层的内存里。
 */
import { resolveEnv, type ResolvedEnv } from '../config/env.ts';
import { toRuntimeConfig, type RuntimeConfig } from '../config/runtime.ts';
import { runDoctor, UNKNOWN_PROBE, type DoctorProbe, type DoctorReport } from '../config/doctor.ts';
import { buildConfigView, type ConfigViewModel } from './config-view.ts';
import { readLabBridge } from './data-source.ts';

/** 配置页数据（凭据已脱敏） */
export interface ConfigBundle {
  /** 视图模型：生效参数、连接地址、凭据展示、缺项提示 */
  model: ConfigViewModel;
  /** 自检报告 */
  doctor: DoctorReport;
  /** 数据来源：主进程桥 / 本进程环境变量 */
  origin: 'bridge' | 'local';
}

/** 配置页数据源 */
export interface ConfigSource {
  /** 同步初值；没有就返回 null（页面进入加载态） */
  initial(): ConfigBundle | null;
  /** 异步取一份最新配置 */
  load(): Promise<ConfigBundle>;
  /** 跑一次自检（与 CLI `doctor` 同一套逻辑） */
  selfCheck(): Promise<DoctorReport>;
}

/** 本进程能读到的环境变量（浏览器里没有 `process`，返回空表） */
export function rendererEnv(): Record<string, string | undefined> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env ?? {};
}

/**
 * 用给定环境变量算出配置包。
 *
 * 探测器决定「文件存在性能不能核对」：Node 侧传 `nodeProbe()`，
 * 渲染进程传 `UNKNOWN_PROBE`（读不到就说读不到）。
 */
export function buildConfigBundle(
  env: Record<string, string | undefined>,
  probe: DoctorProbe,
  now: string,
): ConfigBundle {
  const resolved: ResolvedEnv = resolveEnv(env);
  const runtime: RuntimeConfig = toRuntimeConfig(resolved);
  return {
    model: buildConfigView(resolved, runtime),
    doctor: runDoctor(resolved, runtime, probe, now),
    origin: 'local',
  };
}

/**
 * 本机环境变量数据源。
 *
 * 浏览器预览、单元测试、以及还没接主进程桥的桌面端都走这一条。
 */
export function createLocalConfigSource(
  env: Record<string, string | undefined> = rendererEnv(),
  probe: DoctorProbe = UNKNOWN_PROBE,
  now: () => string = () => new Date().toISOString(),
): ConfigSource {
  return {
    initial: () => buildConfigBundle(env, probe, now()),
    load: async () => buildConfigBundle(env, probe, now()),
    selfCheck: async () => buildConfigBundle(env, probe, now()).doctor,
  };
}

/**
 * 默认数据源：优先主进程桥，退回本机环境变量。
 *
 * 主进程桥返回的是**已经脱敏**的配置包 —— 渲染进程拿不到明文凭据，
 * 这是刻意的：渲染进程是「看得见界面」的那一层，不该握着钥匙。
 */
export function createConfigSource(
  env: Record<string, string | undefined> = rendererEnv(),
  probe: DoctorProbe = UNKNOWN_PROBE,
  now: () => string = () => new Date().toISOString(),
): ConfigSource {
  const local = createLocalConfigSource(env, probe, now);
  const bridge = readLabBridge();

  if (!bridge?.getConfig) {
    return local;
  }

  return {
    initial: () => null,
    load: async () => {
      try {
        return await bridge.getConfig!();
      } catch {
        // 桥断了就退回本机环境变量，并如实标明来源。
        return local.load();
      }
    },
    selfCheck: async () => {
      try {
        const bundle = await bridge.getConfig!();
        return bundle.doctor;
      } catch {
        return local.selfCheck();
      }
    },
  };
}
