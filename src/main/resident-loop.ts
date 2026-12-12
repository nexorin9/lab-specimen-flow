/**
 * 常驻摄取与回传循环 —— 桌面应用的「自己盯着」那一段。
 *
 * 桌面常驻小工具的形态承诺是：**上午回传高峰时它自己盯着**。
 * 这份承诺由本模块兑现 —— 主进程把它挂起来，它按固定节拍做三件事：
 *
 * ```
 *   ① 拾取投递目录里的新材料（仪器导出表）
 *        ↓ 解析 → 规范化 → 绑定 → 裁决 → 状态机推进
 *   ② 收 MLLP 采集口推来的报文（前置机）
 *        ↓ 同一条摄取主路径
 *   ③ 把「结果已产出」的标本回传 LIS（带幂等键 + 回执号）
 *        ↓ 拿不到回执号就重试；重试用完转「待人工处理」
 * ```
 *
 * **为什么单独成文件**：主进程（`src/main/index.ts`）只做「窗口 + 托盘 + 巡检」；
 * 摄取与回传是业务逻辑，**不 import electron**，因此可以脱离窗口服务器单测
 * （与引擎 / 队列 / 时间轴同一条纪律）。主进程只负责把它起起来、停下来。
 *
 * **不做的事**（都是别处的责任，这里只调用）：
 * - 危急值的**双人核对签字**在界面上做（`src/ui/views/CriticalConfirmDrawer.tsx`）；
 *   本模块只负责签字回执到达后把通知发出去。
 * - 失败归因交给 `ModelGateway`；归因判不出时流水线照常跑。
 * - 取数失败不静默：每一轮拾取的结果（收到几条 / 拒了几条 / 失败几）都回报给调用方。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { readFileDrop } from '../adapters/filedrop/reader.ts';
import { MllpServer } from '../adapters/hl7/mllp.ts';
import type { NormalizedObservation } from '../adapters/types.ts';
import { loadCriticalValueList } from '../critical/list.ts';
import type { CriticalContext } from '../adjudicate/verdict.ts';
import { ingestObservation } from '../engine/ingest.ts';
import { submitSignoff } from '../engine/signoff.ts';
import type { RunStore } from '../engine/store.ts';
import { dispatchCriticalNotice, dispatchForWriteback } from '../outbound/dispatch.ts';
import type { OutboundClient } from '../outbound/client.ts';
import type { RunLogger } from '../engine/logger.ts';
import type { SpecimenRun } from '../core/types.ts';

/** 一轮拾取的结果（回报给调用方，便于托盘 / 日志显示） */
export interface PickupOutcome {
  /** 本轮新读到的文件数 */
  files: number;
  /** 摄取到的观测条数 */
  observations: number;
  /** 拒判条数（审核态不一致等） */
  rejected: number;
  /** 摄取失败的条数与原因 */
  failures: { source: string; reason: string }[];
  /** 本轮真正发起写回的条数 */
  writebacks: number;
  /** 写回成功条数（拿到回执号） */
  writebacks_succeeded: number;
}

/** 循环参数 */
export interface ResidentLoopOptions {
  /** 事件流仓储（唯一事实来源） */
  store: RunStore;
  /** 出站客户端；null = 未配置 LIS 端点，本轮回传一步都不走 */
  client: OutboundClient | null;
  /** 仪器导出表的投递目录；null = 不做文件拾取 */
  dropDir?: string | null;
  /** 院内危急值清单路径；null / 读不到 = 不出危急值判定 */
  criticalListPath?: string | null;
  /** 结构化运行日志 */
  logger?: RunLogger;
  /** 可注入时钟（测试用固定时钟） */
  clock?: () => string;
}

/** 一次写回的成败（供上层落日志 / 刷界面） */
export interface WritebackOutcome {
  run_id: string;
  specimen_no: string;
  analyzer_id: string;
  /** 是否真的发起了外发（幂等拦下时为 false） */
  dispatched: boolean;
  /** 是否拿到回执号 */
  success: boolean;
  receipt_no: string | null;
  error_code: string | null;
  error_class: string | null;
  evidence_span: string | null;
}

/**
 * 已处理文件的指纹。
 *
 * **为什么要记指纹**：投递目录里的文件会被反复看到（每轮巡检都扫一遍）。
 * 同一个文件只看一次，否则同一条标本会被反复摄取 —— 幂等键会挡住第二次写回，
 * 但事件流里会多出一串重复的步骤与状态变更，事后回放就乱了。
 *
 * 指纹取「路径 + 大小 + 修改时间」三项：内容改了大小就变，改了内容但大小相同
 * 靠修改时间兜住；文件被替换成同大小同时间戳是极小概率的现场事故，
 * 真发生了也会被幂等键挡住写回，只是事件流多几行。
 */
interface FileFingerprint {
  size: number;
  mtimeMs: number;
}

/** 采集口与投递目录的联合配置 */
export interface ResidentListenerOptions {
  /** MLLP 监听地址；null = 不起采集口 */
  host?: string | null;
  /** MLLP 监听端口 */
  port?: number;
}

/**
 * 常驻摄取与回传循环。
 *
 * 一句话：**材料进来 → 判定 → 回传 LIS**，三段都在这里，跑在主进程里。
 */
export class ResidentLoop {
  private readonly store: RunStore;
  private readonly client: OutboundClient | null;
  private readonly dropDir: string | null;
  private readonly criticalListPath: string | null;
  private readonly logger: RunLogger | undefined;
  private readonly clock: () => string;

  /** 已处理文件的指纹（路径 → 指纹） */
  private readonly seenFiles = new Map<string, FileFingerprint>();

  /** MLLP 采集口；起起来之后才有 */
  private mllp: MllpServer | null = null;

  /** 危急值清单上下文：加载一次，缺清单时为 null（阈值来源缺失） */
  private critical: CriticalContext | null = null;

  constructor(options: ResidentLoopOptions) {
    this.store = options.store;
    this.client = options.client;
    this.dropDir = options.dropDir?.trim() ? options.dropDir.trim() : null;
    this.criticalListPath = options.criticalListPath?.trim() ? options.criticalListPath.trim() : null;
    this.logger = options.logger;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * 加载院内危急值清单。
   *
   * 清单读不到时**不静默**：清单为 null，危急值那一关就判不出来，
   * 标本会因「阈值来源缺失」被拒判而不是被误放行。
   */
  loadCritical(): CriticalContext | null {
    if (!this.criticalListPath) {
      this.critical = null;
      return null;
    }
    const loaded = loadCriticalValueList({ path: this.criticalListPath, now: this.clock() });
    if (!loaded.ok) {
      this.logger?.warn({
        event: 'critical.list_unavailable',
        error_code: loaded.error_code ?? 'CRITICAL_LIST_ERROR',
        message: `院内危急值清单读不到（${loaded.reason}）：危急值判定不产出，标本按「阈值来源缺失」处理`,
      });
      this.critical = {
        list: null,
        list_error: {
          error_code: loaded.error_code ?? 'CRITICAL_LIST_ERROR',
          reason: loaded.reason,
        },
      };
      return this.critical;
    }
    this.critical = { list: loaded.list, list_error: null };
    return this.critical;
  }

  /** 当前危急值上下文（界面的「挂起待确认」判定用同一份） */
  criticalContext(): CriticalContext | null {
    return this.critical;
  }

  /**
   * 起 MLLP 采集口。
   *
   * 只绑本机地址 —— 前置机投递口开在非本机地址上，等于把院内网的一段
   * 直接暴露给谁都能连的端口（`MllpServer` 构造时就会拒非回环地址）。
   */
  async startListener(options: ResidentListenerOptions): Promise<void> {
    if (this.mllp) return;
    const server = new MllpServer({
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 5157,
      advance: async (context) => {
        // 采集口推来的报文走**同一条摄取主路径**：报文 → 解析 → 绑定 → 裁决 → 落事件流
        const runs = this.ingestObservations(context.parsed.observations, []);
        // 推进成功就算数（返回 false 才会进待补传队列）
        void runs;
        return true;
      },
      onError: (error) => {
        this.logger?.warn({
          event: 'mllp.error',
          error_code: error.error_code,
          message: error.message,
        });
      },
    });
    await server.start();
    this.mllp = server;
  }

  /** 停采集口（待补传队列保留，恢复后仍能补） */
  async stopListener(): Promise<void> {
    if (!this.mllp) return;
    await this.mllp.stop();
    this.mllp = null;
  }

  /** 采集口健康快照（每分钟一张，供界面显示） */
  listenerHealth(): ReturnType<MllpServer['healthSnapshot']> | null {
    return this.mllp ? this.mllp.healthSnapshot() : null;
  }

  /** 采集口实际监听地址（端口传 0 时由系统分配，这里返回真实端口；未启动时为 null） */
  listenerAddress(): { host: string; port: number } | null {
    return this.mllp ? this.mllp.listenAddress() : null;
  }

  /**
   * 拾取投递目录里的新材料。
   *
   * 只读**本轮新出现或改过**的文件（指纹比对），其余跳过。
   *
   * 写回是真实出站调用，所以本方法是异步的：返回时本轮的写回已经跑完，
   * 调用方拿到的条数与「出站调用次数」是一一对应的。
   */
  async pickupDropDir(): Promise<PickupOutcome> {
    const outcome: PickupOutcome = {
      files: 0,
      observations: 0,
      rejected: 0,
      failures: [],
      writebacks: 0,
      writebacks_succeeded: 0,
    };
    if (!this.dropDir || !existsSync(this.dropDir)) return outcome;

    let entries: string[] = [];
    try {
      entries = readdirSync(this.dropDir);
    } catch (error) {
      outcome.failures.push({
        source: this.dropDir,
        reason: `投递目录读不到：${(error as Error).message}`,
      });
      return outcome;
    }

    for (const name of entries) {
      if (!/\.(csv|xlsx)$/i.test(name)) continue;
      const path = join(this.dropDir, name);
      let size = 0;
      let mtimeMs = 0;
      try {
        const stat = statSync(path);
        size = stat.size;
        mtimeMs = stat.mtimeMs;
      } catch (error) {
        outcome.failures.push({ source: name, reason: `文件读不到：${(error as Error).message}` });
        continue;
      }
      const previous = this.seenFiles.get(path);
      if (previous && previous.size === size && previous.mtimeMs === mtimeMs) continue;
      this.seenFiles.set(path, { size, mtimeMs });

      outcome.files += 1;
      let observations: NormalizedObservation[] = [];
      try {
        observations = readFileDrop(path).observations;
      } catch (error) {
        // 读表失败（文件被占用 / 缺列 / 编码错）如实记下，不静默跳过
        outcome.failures.push({
          source: name,
          reason: (error as Error).message,
        });
        this.logger?.warn({
          event: 'filedrop.read_failed',
          error_code: (error as { code?: string }).code ?? '',
          message: `${name} 读取失败：${(error as Error).message}`,
        });
        continue;
      }
      const runs = this.ingestObservations(observations, []);
      outcome.observations += observations.length;
      outcome.rejected += observations.filter((item) => item.rejection !== null).length;
      for (const result of await this.dispatchRuns(runs)) {
        outcome.writebacks += 1;
        if (result.success) outcome.writebacks_succeeded += 1;
      }
    }
    return outcome;
  }

  /**
   * 摄取一批观测：建运行 → 记步骤 → 推进状态 → 裁决 → 落事件流。
   *
   * 返回真正建成的运行（拒判的也在里面，状态是「待人工处理」）。
   */
  ingestObservations(
    observations: readonly NormalizedObservation[],
    rawLines: readonly string[],
  ): SpecimenRun[] {
    const runs: SpecimenRun[] = [];
    for (const observation of observations) {
      try {
        runs.push(ingestObservation(this.store, observation, [...rawLines], this.critical));
      } catch (error) {
        this.logger?.warn({
          event: 'ingest.failed',
          specimen_no: observation.specimen_no,
          message: `摄取失败：${(error as Error).message}`,
        });
      }
    }
    return runs;
  }

  /**
   * 把「结果已产出」的运行回传 LIS。
   *
   * 幂等由事件流台账兜底：同一份标本的同一版结果，写回次数恒为 1。
   */
  async dispatchRuns(runs: readonly SpecimenRun[]): Promise<WritebackOutcome[]> {
    const outcomes: WritebackOutcome[] = [];
    if (!this.client) return outcomes;
    for (const run of runs) {
      if (run.state !== '结果已产出') continue;
      const outcome = await dispatchForWriteback(run, {
        client: this.client,
        store: this.store,
        ...(this.logger ? { logger: this.logger } : {}),
        clock: this.clock,
      });
      outcomes.push({
        run_id: run.run_id,
        specimen_no: run.specimen_no,
        analyzer_id: run.analyzer_id,
        dispatched: outcome.dispatched,
        success: outcome.success,
        receipt_no: outcome.receipt_no,
        error_code: outcome.error_code,
        error_class: outcome.error_class,
        evidence_span: outcome.evidence_span,
      });
    }
    return outcomes;
  }

  /**
   * 危急值签字回执到达后：发通知 + 回传结果。
   *
   * **闸门在出站层最前面**：无双人核对签字时 `/critical-values` 一次都不会被调用。
   * 本方法只在签字成功（`submitSignoff` 通过）之后才被调用。
   */
  async notifySignedOffCritical(runId: string): Promise<WritebackOutcome | null> {
    if (!this.client) return null;
    const notice = await dispatchCriticalNotice(runId, {
      client: this.client,
      store: this.store,
      clock: this.clock,
    });
    const record = this.store.get(runId);
    if (!record) return null;
    return {
      run_id: runId,
      specimen_no: record.specimen_no,
      analyzer_id: record.analyzer_id,
      dispatched: notice.sent,
      success: notice.success,
      receipt_no: notice.receipt_no,
      error_code: notice.error_code,
      error_class: notice.error_class,
      evidence_span: notice.evidence_span,
    };
  }

  /**
   * 提交危急值双人核对签字回执（界面抽屉调它）。
   *
   * 签字成功后**顺手把通知发出去** —— 否则签完字标本停在「危急值已通知」，
   * LIS 那边一直收不到通知，等于签字白签。
   */
  async submitSignoffAndNotify(
    runId: string,
    receipt: Parameters<typeof submitSignoff>[2],
  ): Promise<{ ok: boolean; message: string; error_code: string | null; notified: boolean }> {
    const outcome = submitSignoff(this.store, runId, receipt);
    if (!outcome.ok) {
      return { ok: false, message: outcome.message, error_code: outcome.error_code, notified: false };
    }
    const notified = await this.notifySignedOffCritical(runId);
    return {
      ok: true,
      message: outcome.message,
      error_code: null,
      notified: notified?.success === true,
    };
  }

  /** 已处理文件数（界面 / 日志用） */
  seenFileCount(): number {
    return this.seenFiles.size;
  }
}
