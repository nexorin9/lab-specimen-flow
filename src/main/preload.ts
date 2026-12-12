/**
 * preload —— 渲染进程与主进程之间唯一的桥。
 *
 * 渲染进程**不碰**事件流与运行引擎（那是主进程的事），
 * 它只认四样东西：一份标本清单快照、运行期配置、签字回执提交、快照推送订阅。
 *
 * 安全边界：
 * - `contextIsolation: true` + `nodeIntegration: false`（见 `electron-platform.ts`）；
 * - 这里只暴露**具体的几件事**，不把 `ipcRenderer` / `fs` / `process` 整包端出去；
 * - 推给渲染进程的快照**不含患者标识**（患者标识只在主进程内存里的绑定结果中）。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { SignoffReceipt } from '../core/types.ts';
import { IPC } from './protocol.ts';
import type { SignoffPayload } from './protocol.ts';

/** 暴露给渲染进程的桥（形状与 `src/ui/data-source.ts` 的 LabBridge 一致） */
export interface LabBridge {
  /** 同步取一份快照（首帧就有数据，不先空一屏） */
  initialSnapshot(): unknown;
  /** 异步取一份最新快照 */
  loadSnapshot(): Promise<unknown>;
  /** 取运行期实际配置与自检报告（凭据已脱敏） */
  getConfig(): Promise<unknown>;
  /** 提交危急值双人核对签字 */
  submitSignoff(runId: string, receipt: SignoffReceipt): Promise<unknown>;
  /** 订阅主进程推送的新快照；返回取消订阅函数 */
  onSnapshot(handler: (snapshot: unknown) => void): () => void;
  /** 订阅「打开异常清单」指令（托盘菜单「导出异常清单」触发） */
  onOpenAnomaly(handler: () => void): () => void;
}

const bridge: LabBridge = {
  initialSnapshot: () => ipcRenderer.sendSync(IPC.SNAPSHOT_SYNC),
  loadSnapshot: () => ipcRenderer.invoke(IPC.SNAPSHOT),
  getConfig: () => ipcRenderer.invoke(IPC.CONFIG),
  submitSignoff: (runId: string, receipt: SignoffReceipt) =>
    ipcRenderer.invoke(IPC.SIGN_OFF, { run_id: runId, receipt } satisfies SignoffPayload),
  onSnapshot: (handler: (snapshot: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown): void => handler(payload);
    ipcRenderer.on(IPC.REFRESH, listener);
    return () => {
      ipcRenderer.off(IPC.REFRESH, listener);
    };
  },
  onOpenAnomaly: (handler: () => void) => {
    const listener = (): void => handler();
    ipcRenderer.on(IPC.OPEN_ANOMALY, listener);
    return () => {
      ipcRenderer.off(IPC.OPEN_ANOMALY, listener);
    };
  },
};

contextBridge.exposeInMainWorld('labBridge', bridge);
