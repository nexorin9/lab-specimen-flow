/**
 * 数据源 —— 渲染进程拿运行数据的两道门。
 *
 * 渲染进程**不直接碰**事件流与运行引擎（那是主进程的事），
 * 它只向数据源要一份「标本清单快照」：
 *
 * - `initial()`：**同步**给出主进程已经推过来的最近一次快照。
 *   Electron 的 preload 把它挂在 `window` 上，渲染进程第一帧就有数据，
 *   不会出现「先空一屏再刷出来」。
 * - `load()`：**异步**拉最新一份（浏览器下走 HTTP 读快照文件）。
 *
 * 快照里装的是运行引擎的索引投影（`RunRecord`）——
 * 患者标识从来不在里面（它只存在于内存中的绑定结果），
 * 所以渲染进程拿到快照就等于拿到了可直接上屏的字段。
 */
import type { RunRecord, SignoffOutcome, SignoffReceipt } from '../core/types.ts';
import type { ConfigBundle } from './config-source.ts';
import type { AnomalyAttribution } from './types.ts';

/**
 * 一份标本清单快照。
 *
 * `attributions` 是**可选**的失败归因表（键为运行 ID）：
 * 模型网关给出结论时由主进程一并推过来，
 * 异常清单的「失败类别 / 置信度」两列就是从它来的；
 * 没有它时那两列如实显示「未归因」与「—」，**不猜**。
 */
export interface SpecimenSnapshot {
  /** 快照生成时刻（ISO 8601） */
  at: string;
  /** 运行记录（每条一份标本的一次结果运行） */
  runs: RunRecord[];
  /** 失败归因表（运行 ID → 归因结论）；没跑过模型就是空的 */
  attributions?: Record<string, AnomalyAttribution>;
}

/** 数据源：渲染进程与运行数据之间的唯一接口 */
export interface SpecimenDataSource {
  /** 同步初值；没有就返回 null（界面进入加载态） */
  initial(): SpecimenSnapshot | null;
  /** 异步拉取最新快照 */
  load(): Promise<SpecimenSnapshot>;
  /**
   * 订阅「主进程推了新快照」这件事。
   *
   * 主进程每轮后台巡检后会把新快照推过来，界面据此刷新顶部四个数字与清单 ——
   * 这是「常驻」在界面上的样子：人不动它也在更新。
   * 没有订阅能力时返回 undefined（界面只在自己刷新时取数）。
   */
  subscribe?(onChange: () => void): () => void;
}

/** 快照结构不对时的错误码（界面错态显示） */
export const SNAPSHOT_ERROR_CODES = {
  HTTP: 'SNAPSHOT_HTTP_ERROR',
  PARSE: 'SNAPSHOT_PARSE_ERROR',
  SHAPE: 'SNAPSHOT_SHAPE_INVALID',
} as const;

/**
 * 校验并规整一份快照。
 *
 * 快照是**跨进程边界**的数据，不能直接信：
 * 少字段、类型不对、rungs 不是数组，都要在这一层挡住，
 * 界面上才能给出「快照读到了但内容不对」而不是白屏。
 */
export function normalizeSnapshot(payload: unknown): SpecimenSnapshot {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error(SNAPSHOT_ERROR_CODES.SHAPE);
  }
  const body = payload as { at?: unknown; runs?: unknown; attributions?: unknown };
  if (!Array.isArray(body.runs)) {
    throw new Error(SNAPSHOT_ERROR_CODES.SHAPE);
  }

  const runs: RunRecord[] = [];
  for (const item of body.runs) {
    if (typeof item !== 'object' || item === null) continue;
    const run = item as Partial<RunRecord>;
    if (typeof run.run_id !== 'string' || run.run_id.length === 0) continue;
    runs.push({
      ...run,
      run_id: run.run_id,
      specimen_no: typeof run.specimen_no === 'string' ? run.specimen_no : '',
      order_no: typeof run.order_no === 'string' ? run.order_no : '',
      analyzer_id: typeof run.analyzer_id === 'string' ? run.analyzer_id : '',
      test_code: typeof run.test_code === 'string' ? run.test_code : '',
      test_name: typeof run.test_name === 'string' ? run.test_name : '',
      state: (typeof run.state === 'string' ? run.state : '已登记') as RunRecord['state'],
      attempts: typeof run.attempts === 'number' ? run.attempts : 0,
      steps: Array.isArray(run.steps) ? run.steps : [],
    } as RunRecord);
  }

  const attributions: Record<string, AnomalyAttribution> = {};
  if (typeof body.attributions === 'object' && body.attributions !== null) {
    for (const [runId, value] of Object.entries(body.attributions as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const item = value as Partial<AnomalyAttribution>;
      if (typeof item.failure_category !== 'string') continue;
      if (typeof item.source !== 'string') continue;
      if (typeof item.confidence !== 'number') continue;
      attributions[runId] = {
        failure_category: item.failure_category as AnomalyAttribution['failure_category'],
        source: item.source as AnomalyAttribution['source'],
        confidence: item.confidence,
        evidence_span: typeof item.evidence_span === 'string' ? item.evidence_span : '',
      };
    }
  }

  return {
    at: typeof body.at === 'string' ? body.at : new Date().toISOString(),
    runs,
    attributions,
  };
}

/**
 * 快照文件数据源（浏览器 / 开发预览用）。
 *
 * 走 HTTP 读一份静态快照文件：主进程或 CLI 把真实 store 导出成快照，
 * 渲染进程读它。路径相对页面，所以打包后放在 dist 根目录即可。
 */
export function createSnapshotDataSource(url: string): SpecimenDataSource {
  return {
    initial: () => null,
    load: async () => {
      let response: Response;
      try {
        response = await fetch(url, { cache: 'no-store' });
      } catch {
        throw new Error(SNAPSHOT_ERROR_CODES.HTTP);
      }
      if (!response.ok) {
        throw new Error(`${SNAPSHOT_ERROR_CODES.HTTP} ${response.status}`);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new Error(SNAPSHOT_ERROR_CODES.PARSE);
      }
      return normalizeSnapshot(payload);
    },
  };
}

/** 固定快照数据源（测试与离线预览用） */
export function createStaticDataSource(snapshot: SpecimenSnapshot): SpecimenDataSource {
  return {
    initial: () => snapshot,
    load: async () => snapshot,
  };
}

/**
 * Electron preload 注入的桥（window.labBridge）。
 *
 * 形状由主进程决定，渲染进程只认这几样：
 * `initialSnapshot()`（同步）、`loadSnapshot()`（异步）、
 * `submitSignoff()`（写危急值确认记录并解除挂起）。
 */
export interface LabBridge {
  initialSnapshot?: () => SpecimenSnapshot | null;
  loadSnapshot?: () => Promise<SpecimenSnapshot>;
  /**
   * 取运行期实际配置与自检报告。
   *
   * 主进程才是真正持有环境变量与文件系统访问权的那一侧，
   * 所以「连接配置」页的权威数据从主进程来。
   * 返回的配置包**已脱敏** —— 渲染进程拿不到明文凭据。
   */
  getConfig?: () => Promise<ConfigBundle>;
  /**
   * 提交危急值双人核对签字。
   *
   * 渲染进程**不碰事件流** —— 写确认记录、解除挂起、推进状态都在主进程那一侧，
   * 渲染进程只把签字回执递过去，拿回一份结果。
   */
  submitSignoff?: (runId: string, receipt: SignoffReceipt) => Promise<SignoffOutcome>;
  /**
   * 订阅主进程推送的新快照。
   *
   * 主进程每轮后台巡检后推一次；界面收到就重新取数，顶部四个数字随之刷新。
   * 返回取消订阅函数。
   */
  onSnapshot?: (handler: (snapshot: SpecimenSnapshot) => void) => () => void;
  /**
   * 订阅「打开异常清单」指令。
   *
   * 托盘菜单里的「导出异常清单」会走到这里 —— 那是组长不打开窗口也能进清单的入口。
   */
  onOpenAnomaly?: (handler: () => void) => () => void;
}

/** 读取 window 上的桥；没有就返回 null */
export function readLabBridge(): LabBridge | null {
  const host = globalThis as { labBridge?: LabBridge };
  return host.labBridge ?? null;
}

/**
 * 桥数据源：优先用 Electron preload 注入的同步快照，
 * 没有桥时退回复用 HTTP 快照文件。
 */
export function createBridgeDataSource(fallbackUrl: string): SpecimenDataSource {
  const bridge = readLabBridge();
  return {
    initial: () => {
      try {
        return bridge?.initialSnapshot?.() ?? null;
      } catch {
        return null;
      }
    },
    load: async () => {
      if (bridge?.loadSnapshot) {
        return normalizeSnapshot(await bridge.loadSnapshot());
      }
      return createSnapshotDataSource(fallbackUrl).load();
    },
    subscribe: (onChange: () => void) => {
      if (!bridge?.onSnapshot) return () => undefined;
      // 主进程推的是原始载荷；这里只把它当作「该重新取数了」的信号，
      // 真正的快照仍走 load() 统一走 normalizeSnapshot 一道闸。
      return bridge.onSnapshot(() => onChange());
    },
  };
}
