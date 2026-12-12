/**
 * 主进程的 IPC 处理器（通道名与载荷形状见 `protocol.ts`）。
 *
 * 渲染进程只认四件事：一份标本清单快照、运行期配置、危急值签字回执、
 * 以及「打开异常清单」这条指令。这里把它们统一登记一次 ——
 * 桌面应用入口与真机冒烟脚本**调同一个函数**，不会出现
 * 「正式应用能跑、冒烟脚本跑不通」这种两套装配。
 *
 * `ipcMain` 从外面注入，所以这一层不 import electron，也能单测。
 */
import type { RunRepository } from '../engine/store.ts';
import { submitSignoff } from '../engine/signoff.ts';
import type { ConfigBundle } from '../ui/config-source.ts';
import { IPC } from './protocol.ts';
import type { SignoffPayload, SnapshotPush } from './protocol.ts';

/**
 * IPC 登记口（Electron 的 `ipcMain` 满足这个形状）。
 *
 * 自己声明一个最小接口，好处是这一层能脱离 electron 单测。
 */
export interface IpcRegistrar {
  /** 同步通道：渲染进程要「立刻拿到一份」的场合 */
  on(channel: string, listener: (event: { returnValue?: unknown }) => void): void;
  /** 异步通道：invoke / handle 一对 */
  handle(channel: string, listener: (event: unknown, payload: unknown) => unknown): void;
  /** 摘掉已登记的异步通道（可选） */
  removeHandler?(channel: string): void;
}

/** 一份标本清单快照 */
export function buildSnapshot(runs: unknown[], at: string): SnapshotPush {
  return { at, runs, attributions: {} };
}

/** 登记 IPC 需要的依赖 */
export interface IpcDeps {
  /** 运行索引（渲染进程不碰事件流，只拿它的投影） */
  store: RunRepository;
  /** 取运行期配置包（凭据已脱敏） */
  configBundle: () => ConfigBundle | Promise<ConfigBundle>;
  /** 当前时刻（可注入，便于测试） */
  now?: () => string;
}

/**
 * 登记全部 IPC 处理器。
 *
 * 返回一个「注销」函数：主进程退出前把通道摘掉，
 * 免得同一进程里再装配一次时旧处理器还在。
 */
export function registerIpcHandlers(ipc: IpcRegistrar, deps: IpcDeps): () => void {
  const now = deps.now ?? (() => new Date().toISOString());

  ipc.on(IPC.SNAPSHOT_SYNC, (event) => {
    event.returnValue = buildSnapshot(deps.store.list() as unknown[], now());
  });

  ipc.handle(IPC.SNAPSHOT, () => buildSnapshot(deps.store.list() as unknown[], now()));

  ipc.handle(IPC.CONFIG, () => deps.configBundle());

  ipc.handle(IPC.SIGN_OFF, (_event, payload) => {
    const request = payload as SignoffPayload | undefined;
    if (!request || typeof request.run_id !== 'string' || !request.receipt) {
      return {
        ok: false,
        error_code: 'SIGNOFF_PAYLOAD_INVALID',
        message: '签字回执内容不完整，未提交',
        state: null,
        confirmed_by: [],
        signed_at: null,
        threshold_source: null,
      };
    }
    return submitSignoff(deps.store, request.run_id, request.receipt);
  });

  return () => {
    ipc.removeHandler?.(IPC.SNAPSHOT);
    ipc.removeHandler?.(IPC.CONFIG);
    ipc.removeHandler?.(IPC.SIGN_OFF);
  };
}
