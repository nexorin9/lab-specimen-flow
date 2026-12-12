/**
 * 主进程 ↔ 渲染进程的 IPC 约定（纯 TS，不 import electron）。
 *
 * 渲染进程**不碰**事件流与运行引擎 —— 它只向主进程要三样东西：
 * 一份标本清单快照、运行期配置、危急值签字回执的提交结果。
 *
 * 通道名集中在这里，主进程、preload、渲染进程三处都从这里取，
 * 避免「改了一处忘了另一处」。
 */
import type { SignoffOutcome, SignoffReceipt } from '../core/types.ts';

/** IPC 通道名 */
export const IPC = {
  /** 主进程 → 渲染进程：巡检后推送一份新快照 */
  REFRESH: 'lab:refresh',
  /** 渲染进程 → 主进程（同步）：首帧要立刻有一份快照，不能先空一屏 */
  SNAPSHOT_SYNC: 'lab:snapshot-sync',
  /** 渲染进程 → 主进程（异步）：拉一份最新快照 */
  SNAPSHOT: 'lab:snapshot',
  /** 渲染进程 → 主进程（异步）：取运行期实际配置与自检报告 */
  CONFIG: 'lab:config',
  /** 渲染进程 → 主进程（异步）：提交危急值双人核对签字 */
  SIGN_OFF: 'lab:signoff',
  /** 主进程 → 渲染进程：打开《标本流转异常清单》抽屉（托盘菜单「导出异常清单」用） */
  OPEN_ANOMALY: 'lab:open-anomaly',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

/** 推送快照的载荷 */
export interface SnapshotPush {
  /** 快照生成时刻（ISO 8601） */
  at: string;
  /** 运行记录（每条一份标本的一次结果运行） */
  runs: unknown[];
  /** 失败归因表（运行 ID → 归因结论） */
  attributions: Record<string, unknown>;
}

/** 提交签字回执的载荷 */
export interface SignoffPayload {
  run_id: string;
  receipt: SignoffReceipt;
}

/** 提交签字回执的结果 */
export type SignoffResponse = SignoffOutcome;
