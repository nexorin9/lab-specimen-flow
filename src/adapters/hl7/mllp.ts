import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import {
  MLLP_ERROR_CODES,
  type MllpErrorCode,
} from '../../core/codes.ts';
import type { SourceRef } from '../../core/types.ts';
import { resolveEnv } from '../../config/env.ts';
import { parseHl7Message, type Hl7IngestResult } from './parser.ts';

/**
 * MLLP 本机监听（适配层 A′ 的收尾）。
 *
 * 现场形态：检验科的一台前置机（或仪器网关）把结果按 HL7 v2.5.1 `ORU^R01`
 * 推到本机的采集端口上。本产品在这条接缝上做三件事：
 *
 * 1. **把字节还原成一条条完整报文**（VT 帧头 + FS/CR 帧尾，半截包跨 TCP 段拼接）；
 * 2. **连接断了不丢标本**：已收到但没推进的标本进待补传队列，恢复后按序补传；
 * 3. **每一步都留痕**：帧截断、端口被占、连不上 —— 各自独立错误码，
 *    《标本流转异常清单》按码聚合时一眼分得清是谁的锅。
 *
 * 源产品侧的对应能力（见 `spec.md` → `## 开源对照`「连接健康与分钟级快照」一行）：
 * 源 Connect Gateway 用**每连接一个 handler + 连接相位状态机**
 * （`pkg/connect/gateway.go` 的 `markHandshaking` → `markReady` → `beginDrain`
 * → `beginDisconnect` → `markClosed`）管长连接，断开时**释放而不是丢弃**待确认的请求
 * （`pendingAcks` / `releasePendingAcks`）；连接健康按**分钟桶**记快照
 * （`pkg/connect/lifecycles/metrics.go:80` 的 `time.Now().Truncate(time.Minute)`）。
 *
 * 医院侧落成：MLLP 连接的相位状态机（已连接 → 已断开 + 断开原因）、
 * **断线期间标本入队不丢、恢复后按序补传**、每分钟一张采集口健康快照。
 *
 * 纪律：
 *
 * 1. **只绑本机**：`MLLP_BIND_HOST` 不是本机地址直接拒绝（采集口开在院内网段
 *    等于把一段端口直接暴露出去），不等运行期才发现；
 * 2. **零原生依赖**：只用 Node 内置 `node:net` —— `better-sqlite3` 那类原生模块
 *    在 Electron 打包时要重编译，装机翻车；`net` 是内置的，零风险；
 * 3. **解不开就说解不开**：字节先按 UTF-8 严格解，解不开再试 GB18030，
 *    两条都解不开就攒着等下一段字节 —— **绝不静默替换成乱码**，
 *    标本名里的生僻字被替换成 `�` 之后，条码还是对的，看板上却对不上人；
 * 4. **坏帧不作数**：帧截断 / 帧头前有噪声 / 报文解析不了，都如实报出来，
 *    **绝不把半条报文当成一条完整结果**；
 * 5. **补传严格按到达顺序**：一条补传失败就停下，后到的标本不许越过先到的标本。
 *
 * 本模块是纯 TS，不 import electron，也不绑存储：留痕走 `onError` / `onConnection` 回调，
 * 需要进 append-only 事件流时由调用方转。
 */

/* ------------------------------------------------------------------ *
 * 帧封装常量
 * ------------------------------------------------------------------ */

/** MLLP 帧头（VT，0x0B） */
export const MLLP_START_BLOCK = '\x0b';
/** MLLP 帧尾（FS，0x1C） */
export const MLLP_END_BLOCK = '\x1c';
/** 帧尾后的回车（CR，0x0D） */
export const MLLP_CARRIAGE_RETURN = '\r';

/** 本机地址白名单：采集口只允许绑这些 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 默认采集口端口（与配置层 `MLLP_BIND_PORT` 的默认值一致） */
export const DEFAULT_MLLP_PORT = 5157;

/** 待补传队列默认上限：断线期间标本入队不丢，但也不能无限堆积把内存吃光 */
export const DEFAULT_MAX_PENDING = 1_000;

/** 字节缓冲上限：攒够这么多字节还解不开，就判这段坏了（防止坏流无限堆积） */
export const MLLP_MAX_BUFFER_BYTES = 1_048_576;

/* ------------------------------------------------------------------ *
 * 错误
 * ------------------------------------------------------------------ */

/** MLLP 异常：带错误码，异常清单可按码聚合 */
export class MllpError extends Error {
  readonly error_code: MllpErrorCode;
  /** 中文说明，直接进日志与清单 */
  readonly detail: string;

  constructor(error_code: MllpErrorCode, message: string, detail = '') {
    super(message);
    this.name = 'MllpError';
    this.error_code = error_code;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ *
 * 帧解码
 * ------------------------------------------------------------------ */

/** 一条完整帧 */
export interface MllpFrame {
  /** 帧正文（不含 VT / FS / CR 封装） */
  payload: string;
  /** 该连接内第几条帧（1 基） */
  index: number;
  /** 帧到达时刻 */
  received_at: string;
}

/**
 * MLLP 帧解码器。
 *
 * 只做「字节 → 帧」的还原，**不碰业务**：一条帧就是一段报文正文。
 *
 * 半截包（跨 TCP 段）是常态：一次 `data` 事件里可能只有半条报文，
 * 甚至帧头都还没到。解码器把没收全的部分留在缓冲区里等下一段，
 * **攒齐了才吐一帧** —— 提前吐半条就是「半条结果进了流水线」。
 *
 * 帧头之前有噪声字节（厂商探活文本、非 MLLP 探针）时，噪声丢掉但**计数**，
 * 由调用方记成 `MLLP_FRAME_MALFORMED` —— 静默丢掉会让人以为前置机在好好推数据。
 */
export class MllpFrameDecoder {
  private buffer = '';
  private index = 0;
  private droppedBytes = 0;
  /** 可注入时钟（测试与复现用） */
  private readonly clock: () => string;

  constructor(clock: () => string = () => new Date().toISOString()) {
    this.clock = clock;
  }

  /** 追加一段 TCP 数据，返回其中已成帧的部分 */
  push(chunk: string): MllpFrame[] {
    this.buffer += chunk;
    const frames: MllpFrame[] = [];

    for (;;) {
      const start = this.buffer.indexOf(MLLP_START_BLOCK);
      if (start < 0) {
        // 整段都不是帧内容：噪声（探活文本等），丢掉并计数
        this.droppedBytes += this.buffer.length;
        this.buffer = '';
        break;
      }
      if (start > 0) {
        // 帧头之前有噪声：丢掉并计数，帧本身照收
        this.droppedBytes += start;
        this.buffer = this.buffer.slice(start);
      }

      const end = this.buffer.indexOf(MLLP_END_BLOCK, 1);
      if (end < 0) break; // 半截包：还没见到帧尾，等下一段

      const payload = this.buffer.slice(1, end);
      let consumed = end + 1;
      // 帧尾后的 CR 是规范的一部分，但有些前置机会漏发 —— 兼容两种
      if (this.buffer[consumed] === MLLP_CARRIAGE_RETURN) consumed += 1;
      this.buffer = this.buffer.slice(consumed);

      this.index += 1;
      frames.push({ payload, index: this.index, received_at: this.clock() });
    }

    return frames;
  }

  /**
   * 连接结束时收尾。
   *
   * 缓冲区里还留着帧头却没帧尾 → 这一帧被截断了（连接中途断的）。
   * 返回被截断的正文，调用方据此记 `MLLP_FRAME_TRUNCATED` 并**丢弃这一帧**。
   */
  end(): { truncated: boolean; payload: string } {
    const start = this.buffer.indexOf(MLLP_START_BLOCK);
    if (start < 0) {
      this.droppedBytes += this.buffer.length;
      this.buffer = '';
      return { truncated: false, payload: '' };
    }
    const payload = this.buffer.slice(start + 1);
    this.droppedBytes += start;
    this.buffer = '';
    return { truncated: true, payload };
  }

  /** 缓冲区里还没成帧的字节数 */
  pendingBytes(): number {
    return this.buffer.length;
  }

  /** 累计丢弃的噪声字节数（帧头之前的字节） */
  dropped(): number {
    return this.droppedBytes;
  }
}

/* ------------------------------------------------------------------ *
 * 字节解码
 * ------------------------------------------------------------------ */

/** 字节解码结果 */
export interface MllpDecoded {
  text: string;
  /** 实际用的编码：UTF-8 严格解成功，或退回 GB18030 */
  encoding: 'utf-8' | 'gb18030';
}

/**
 * 字节 → 文本（尽力解）。
 *
 * 先按 **UTF-8 严格解**（`fatal: true`，非法序列直接报错而不是悄悄替换成 `�`）；
 * 解不开再试 **GB18030**（院内老仪器导出与部分前置机还在用 GB 系）。
 *
 * 返回 `null` 表示「这段字节现在还解不开」：
 * 可能是**多字节字符被拆在两段 TCP 里**（还没收全，等下一段），
 * 也可能是真的坏了（攒过上限就报错）。两种都不猜、不替换成乱码。
 */
export function tryDecodeMllpBytes(chunk: Buffer): MllpDecoded | null {
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(chunk),
      encoding: 'utf-8',
    };
  } catch {
    // 继续试 GB 系
  }
  try {
    return {
      text: new TextDecoder('gb18030', { fatal: true }).decode(chunk),
      encoding: 'gb18030',
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 待补传队列
 * ------------------------------------------------------------------ */

/** 一条待补传的标本（已收到、已解析、没推进） */
export interface MllpPendingItem {
  /** 帧正文 */
  payload: string;
  /** 解析结果（含观测与报文级拒判） */
  parsed: Hl7IngestResult;
  /** 来源标记 */
  source: SourceRef;
  /** 收到时刻 */
  received_at: string;
  /** 连接 ID */
  connection_id: string;
  /** 该连接内第几条帧 */
  frame_index: number;
  /** 字节解码用的编码 */
  encoding: 'utf-8' | 'gb18030';
  /** 进队列时刻 */
  queued_at: string;
  /** 排队序号（先进先出） */
  seq: number;
}

/**
 * 待补传队列：断线期间收到的标本进这里，恢复后**按到达顺序**补传。
 *
 * 严格 FIFO，补传时**一条失败就停下** —— 后到的标本不许越过先到的标本，
 * 顺序乱了，LIS 里的结果顺序就和采血顺序对不上，事后没人说得清哪条是哪条。
 */
export class MllpPendingQueue {
  private readonly items: MllpPendingItem[] = [];
  private seq = 0;

  /** 当前排队条数 */
  get size(): number {
    return this.items.length;
  }

  /** 入队（返回带序号的条目） */
  enqueue(item: Omit<MllpPendingItem, 'seq'>): MllpPendingItem {
    this.seq += 1;
    const entry: MllpPendingItem = { ...item, seq: this.seq };
    this.items.push(entry);
    return entry;
  }

  /** 看队首（不取出） */
  peek(): MllpPendingItem | undefined {
    return this.items[0];
  }

  /** 取出队首 */
  shift(): MllpPendingItem | undefined {
    return this.items.shift();
  }

  /** 全部待补传条目（按排队先后） */
  list(): MllpPendingItem[] {
    return [...this.items];
  }
}

/* ------------------------------------------------------------------ *
 * 连接健康快照（分钟桶）
 * ------------------------------------------------------------------ */

/** 一分钟的采集口健康快照 */
export interface MllpHealthSnapshot {
  /** 分钟桶（截断到分钟） */
  minute: string;
  /** 采集口此刻是否连着前置机 */
  connected: boolean;
  /** 当前连接 ID */
  connection_id: string | null;
  /** 对端地址 */
  remote_address: string | null;
  /** 本分钟收到的帧数 */
  frames_received: number;
  /** 本分钟收到的标本条数 */
  observations_received: number;
  /** 本分钟丢弃的帧数（截断 / 解析不了） */
  frames_dropped: number;
  /** 此刻待补传条数 */
  pending_count: number;
  /** 累计连接次数 */
  connection_count: number;
  /** 累计断开次数 */
  disconnect_count: number;
  /** 最近一次断开原因 */
  last_close_reason: string | null;
  /** 最近一次用到的字节编码 */
  last_encoding: 'utf-8' | 'gb18030' | null;
}

/** 截断到分钟（对齐源侧 `time.Now().Truncate(time.Minute)` 的口径） */
export function minuteBucket(at: string): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return at.slice(0, 16);
  return `${new Date(ms).toISOString().slice(0, 16)}:00.000Z`;
}

/**
 * 采集口健康快照器。
 *
 * 按**分钟桶**记：源产品侧连接健康指标也是分钟粒度
 * （`pkg/connect/lifecycles/metrics.go:80` 的 `Truncate(time.Minute)`），
 * 秒级快照只会把看板刷成噪声，分钟级才看得出「这台机器今天掉了几次」。
 */
export class MllpHealthTracker {
  private readonly buckets = new Map<string, MllpHealthSnapshot>();
  private connected = false;
  private connectionId: string | null = null;
  private remoteAddress: string | null = null;
  private connectionCount = 0;
  private disconnectCount = 0;
  private lastCloseReason: string | null = null;
  private lastEncoding: 'utf-8' | 'gb18030' | null = null;
  /** 可注入时钟（测试与复现用） */
  private readonly clock: () => string;

  constructor(clock: () => string = () => new Date().toISOString()) {
    this.clock = clock;
  }

  private bucket(): MllpHealthSnapshot {
    const minute = minuteBucket(this.clock());
    const existing = this.buckets.get(minute);
    if (existing) return existing;
    const created: MllpHealthSnapshot = {
      minute,
      connected: this.connected,
      connection_id: this.connectionId,
      remote_address: this.remoteAddress,
      frames_received: 0,
      observations_received: 0,
      frames_dropped: 0,
      pending_count: 0,
      connection_count: this.connectionCount,
      disconnect_count: this.disconnectCount,
      last_close_reason: this.lastCloseReason,
      last_encoding: this.lastEncoding,
    };
    this.buckets.set(minute, created);
    return created;
  }

  /** 记一次连接建立 */
  recordConnect(connectionId: string, remoteAddress: string | null): void {
    this.connected = true;
    this.connectionId = connectionId;
    this.remoteAddress = remoteAddress;
    this.connectionCount += 1;
    const bucket = this.bucket();
    bucket.connected = true;
    bucket.connection_id = connectionId;
    bucket.remote_address = remoteAddress;
    bucket.connection_count = this.connectionCount;
  }

  /** 记一次断开 */
  recordDisconnect(reason: string, pendingCount: number): void {
    this.connected = false;
    this.disconnectCount += 1;
    this.lastCloseReason = reason;
    const bucket = this.bucket();
    bucket.connected = false;
    bucket.connection_id = this.connectionId;
    bucket.disconnect_count = this.disconnectCount;
    bucket.pending_count = pendingCount;
    bucket.last_close_reason = reason;
  }

  /** 记收到一帧（含标本条数） */
  recordFrame(observationCount: number, encoding: 'utf-8' | 'gb18030'): void {
    this.lastEncoding = encoding;
    const bucket = this.bucket();
    bucket.frames_received += 1;
    bucket.observations_received += observationCount;
    bucket.last_encoding = encoding;
  }

  /** 记丢帧 */
  recordDrop(): void {
    this.bucket().frames_dropped += 1;
  }

  /** 当前分钟快照 */
  snapshot(pendingCount = 0): MllpHealthSnapshot {
    const bucket = this.bucket();
    return { ...bucket, pending_count: pendingCount };
  }

  /** 全部分钟桶（按分钟升序） */
  history(): MllpHealthSnapshot[] {
    return [...this.buckets.values()]
      .sort((a, b) => a.minute.localeCompare(b.minute))
      .map((item) => ({ ...item }));
  }
}

/* ------------------------------------------------------------------ *
 * 监听参数（环境变量位）
 * ------------------------------------------------------------------ */

/** 监听参数 */
export interface MllpBindOptions {
  host: string;
  port: number;
  /** 是否走了默认值兜底 */
  defaulted: boolean;
  /** 配置层给出的提示（非本机地址会被配置层兜底成 127.0.0.1 并留痕） */
  notes: string[];
}

/**
 * 从环境变量取监听参数。
 *
 * 变量位：`MLLP_BIND_HOST`（默认 `127.0.0.1`）、`MLLP_BIND_PORT`（默认 `5157`）——
 * 登记表在 `src/config/env.ts`，这里只做**取值 + 兜底 + 提示**。
 *
 * 注意：配置层会把非本机地址**兜底**成 `127.0.0.1` 并留一条 `CONFIG_VALUE_INVALID`；
 * 监听器本身**再拦一道**（`MLLP_BIND_NOT_LOOPBACK`）—— 两道都要有：
 * 配置层拦的是「填错了」，监听器拦的是「代码里直接传了个外网地址」。
 */
export function mllpBindOptions(
  env: Record<string, string | undefined> = process.env,
): MllpBindOptions {
  const resolved = resolveEnv(env);
  const host = resolved.mllpBindHost || '127.0.0.1';
  const port = resolved.mllpBindPort || DEFAULT_MLLP_PORT;
  const notes = resolved.issues
    .filter((issue) => issue.key === 'MLLP_BIND_HOST' || issue.key === 'MLLP_BIND_PORT')
    .map((issue) => issue.message);
  return {
    host,
    port,
    defaulted: !env.MLLP_BIND_HOST && !env.MLLP_BIND_PORT,
    notes,
  };
}

/* ------------------------------------------------------------------ *
 * 监听器
 * ------------------------------------------------------------------ */

/** 一条已收到的标本（交给流水线推进） */
export interface MllpDelivery {
  /** 帧正文 */
  payload: string;
  /** 来源标记 */
  source: SourceRef;
  /** 收到时刻 */
  received_at: string;
  /** 连接 ID */
  connection_id: string;
  /** 该连接内第几条帧 */
  frame_index: number;
  /** 报文控制号 */
  control_id: string;
  /** 该帧涉及的标本号 */
  specimen_nos: string[];
  /** 该帧解析出的观测条数 */
  observation_count: number;
  /** 字节解码用的编码 */
  encoding: 'utf-8' | 'gb18030';
}

/** 推进回调的入参 */
export interface MllpAdvanceContext {
  delivery: MllpDelivery;
  parsed: Hl7IngestResult;
}

/**
 * 推进回调。
 *
 * 返回 `false` 或抛错 → **这条标本没推进**，进待补传队列等恢复后补传；
 * 返回 `true` / `undefined` → 已推进。
 */
export type MllpAdvance = (context: MllpAdvanceContext) => void | boolean | Promise<void | boolean>;

/** 连接相位事件（对齐源侧的连接相位状态机） */
export interface MllpConnectionEvent {
  type: 'connected' | 'disconnected';
  connection_id: string;
  remote_address: string | null;
  at: string;
  /** 断开原因：client_closed / frame_truncated / server_closed / error */
  close_reason: string | null;
  /** 断开时待补传条数 */
  pending_count: number;
  /** 本次连接收到的帧数 */
  frames_received: number;
}

/** 监听器构造参数 */
export interface MllpServerOptions {
  /** 监听地址（默认取 `MLLP_BIND_HOST`，再默认 127.0.0.1） */
  host?: string;
  /** 监听端口（默认取 `MLLP_BIND_PORT`，再默认 5157；传 0 由系统分配） */
  port?: number;
  /** 推进回调：把收到的标本交给流水线 */
  advance: MllpAdvance;
  /** 错误回调 */
  onError?: (error: MllpError) => void;
  /** 连接相位回调 */
  onConnection?: (event: MllpConnectionEvent) => void;
  /** 可注入时钟 */
  clock?: () => string;
  /** 待补传队列上限 */
  maxPending?: number;
}

/** 监听成功后的实际地址 */
export interface MllpListenAddress {
  host: string;
  port: number;
}

/**
 * MLLP 采集口监听器。
 *
 * 一句话：**收帧 → 解析 → 交给流水线；流水线接不住就先记着，恢复了按序补传。**
 */
export class MllpServer {
  private readonly options: MllpServerOptions;
  private readonly clock: () => string;
  private readonly maxPending: number;
  private readonly pending = new MllpPendingQueue();
  private readonly errors: MllpError[] = [];
  private readonly health: MllpHealthTracker;
  private readonly sockets = new Set<Socket>();

  private server: Server | null = null;
  private connectionSeq = 0;
  private address: MllpListenAddress | null = null;
  /** 推进调用的串行链：保证全站范围内 advance 的顺序 = 到达顺序 */
  private advanceChain: Promise<unknown> = Promise.resolve();
  /** 连接相位：已连接 / 已断开 */
  private connected = false;
  private currentConnectionId: string | null = null;

  constructor(options: MllpServerOptions) {
    this.options = options;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.health = new MllpHealthTracker(this.clock);

    const host = options.host ?? '127.0.0.1';
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new MllpError(
        MLLP_ERROR_CODES.BIND_NOT_LOOPBACK,
        `采集口只允许绑本机地址，收到 ${host}`,
        '前置机投递口开在非本机地址上，等于把院内网的一段直接暴露给谁都能连的端口',
      );
    }
  }

  /** 实际监听地址（未启动时为 null） */
  listenAddress(): MllpListenAddress | null {
    return this.address ? { ...this.address } : null;
  }

  /** 待补传条数 */
  pendingCount(): number {
    return this.pending.size;
  }

  /** 待补传条目（按排队先后） */
  pendingList(): MllpPendingItem[] {
    return this.pending.list();
  }

  /** 已记录的错误（异常清单的来源） */
  recordedErrors(): MllpError[] {
    return [...this.errors];
  }

  /** 当前分钟健康快照 */
  healthSnapshot(): MllpHealthSnapshot {
    return this.health.snapshot(this.pending.size);
  }

  /** 全部分钟桶 */
  healthHistory(): MllpHealthSnapshot[] {
    return this.health.history();
  }

  /** 当前是否连着前置机 */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * 起监听。
   *
   * 端口被占用 → `MLLP_PORT_IN_USE`；其它绑定失败 → `MLLP_BIND_FAILED`。
   * 端口传 `0` 时由系统分配（测试用），实际端口从 `listenAddress()` 取。
   */
  async start(): Promise<MllpListenAddress> {
    if (this.server) return { ...(this.address as MllpListenAddress) };

    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? DEFAULT_MLLP_PORT;
    const server = createServer((socket) => this.handleConnection(socket));

    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.removeListener('error', onError);
        const code =
          error.code === 'EADDRINUSE'
            ? MLLP_ERROR_CODES.PORT_IN_USE
            : MLLP_ERROR_CODES.BIND_FAILED;
        reject(
          new MllpError(
            code,
            code === MLLP_ERROR_CODES.PORT_IN_USE
              ? `采集口端口 ${port} 已被占用（另一个采集口还开着，或上次进程没退干净）`
              : `采集口绑定失败：${error.message}`,
            error.code ?? '',
          ),
        );
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });

    server.on('error', (error: NodeJS.ErrnoException) => {
      this.recordError(
        new MllpError(
          MLLP_ERROR_CODES.BIND_FAILED,
          `采集口运行期报错：${error.message}`,
          error.code ?? '',
        ),
      );
    });

    this.server = server;
    const bound = server.address() as AddressInfo | null;
    this.address = { host, port: bound && typeof bound === 'object' ? bound.port : port };
    return { ...this.address };
  }

  /** 停监听：断开所有连接（待补传队列保留，恢复后仍能补） */
  async stop(): Promise<void> {
    for (const socket of [...this.sockets]) {
      socket.destroy();
    }
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    this.address = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /* ---------------------------------------------------------------- *
   * 内部
   * ---------------------------------------------------------------- */

  private handleConnection(socket: Socket): void {
    this.connectionSeq += 1;
    const connectionId = `MLLP-${this.connectionSeq}`;
    const remoteAddress = normalizeAddress(socket.remoteAddress);
    const decoder = new MllpFrameDecoder(this.clock);
    /** 字节缓冲：多字节字符被拆在两段 TCP 里时，攒齐了再解 */
    let byteBuffer: Buffer = Buffer.alloc(0);
    let framesReceived = 0;

    this.sockets.add(socket);
    this.connected = true;
    this.currentConnectionId = connectionId;
    this.health.recordConnect(connectionId, remoteAddress);
    this.emitConnection({
      type: 'connected',
      connection_id: connectionId,
      remote_address: remoteAddress,
      at: this.clock(),
      close_reason: null,
      pending_count: this.pending.size,
      frames_received: 0,
    });

    // 恢复连接：先把上次没推进完的标本按序补传，再处理新来的帧
    this.scheduleAdvance(async () => {
      await this.drainPending();
    });

    socket.on('data', (chunk: Buffer) => {
      byteBuffer = byteBuffer.length === 0 ? chunk : Buffer.concat([byteBuffer, chunk]);
      if (byteBuffer.length > MLLP_MAX_BUFFER_BYTES) {
        this.recordError(
          new MllpError(
            MLLP_ERROR_CODES.DECODE_FAILED,
            `字节缓冲超过 ${MLLP_MAX_BUFFER_BYTES} 仍解不开，这一段判为坏数据并丢弃`,
          ),
        );
        this.health.recordDrop();
        byteBuffer = Buffer.alloc(0);
        return;
      }

      const decoded = tryDecodeMllpBytes(byteBuffer);
      if (!decoded) {
        // 还没收全（多字节字符被拆开）：等下一段，不猜、不替换成乱码
        return;
      }
      byteBuffer = Buffer.alloc(0);

      const before = decoder.dropped();
      const frames = decoder.push(decoded.text);
      const dropped = decoder.dropped() - before;
      if (dropped > 0) {
        this.recordError(
          new MllpError(
            MLLP_ERROR_CODES.FRAME_MALFORMED,
            `帧头之前有 ${dropped} 字节非 MLLP 内容（多半是前置机探活文本），已丢弃`,
          ),
        );
      }

      for (const frame of frames) {
        framesReceived += 1;
        this.scheduleAdvance(async () => {
          await this.handleFrame(frame, connectionId, remoteAddress, decoded.encoding);
        });
      }
    });

    socket.on('error', (error: NodeJS.ErrnoException) => {
      this.recordError(
        new MllpError(
          MLLP_ERROR_CODES.CONNECTION_REFUSED,
          `采集口连接出错：${error.message}`,
          error.code ?? '',
        ),
      );
    });

    socket.on('close', () => {
      this.sockets.delete(socket);
      const tail = decoder.end();
      let closeReason = 'client_closed';
      if (tail.truncated) {
        closeReason = 'frame_truncated';
        this.recordError(
          new MllpError(
            MLLP_ERROR_CODES.FRAME_TRUNCATED,
            `收到帧头没收到帧尾就断开了，这一帧作废（已收到 ${tail.payload.length} 字节）`,
          ),
        );
        this.health.recordDrop();
      }
      this.connected = false;
      if (this.currentConnectionId === connectionId) this.currentConnectionId = null;
      this.health.recordDisconnect(closeReason, this.pending.size);
      this.emitConnection({
        type: 'disconnected',
        connection_id: connectionId,
        remote_address: remoteAddress,
        at: this.clock(),
        close_reason: closeReason,
        pending_count: this.pending.size,
        frames_received: framesReceived,
      });
    });
  }

  /** 处理一帧：解析 → 推进；推进不了就进待补传队列 */
  private async handleFrame(
    frame: MllpFrame,
    connectionId: string,
    remoteAddress: string | null,
    encoding: 'utf-8' | 'gb18030',
  ): Promise<void> {
    const source: SourceRef = {
      source_kind: 'hl7',
      source_ref: `mllp://${remoteAddress ?? 'unknown'}`,
      source_line_ref: 0,
    };

    let parsed: Hl7IngestResult;
    try {
      parsed = parseHl7Message(frame.payload, source);
    } catch (error) {
      this.recordError(
        new MllpError(
          MLLP_ERROR_CODES.PARSE_FAILED,
          `报文解析失败：${(error as Error).message}`,
          (error as { code?: string }).code ?? '',
        ),
      );
      this.health.recordDrop();
      return;
    }

    const delivery = this.toDelivery(frame, parsed, source, connectionId, encoding);
    this.health.recordFrame(parsed.observations.length, encoding);

    const attempt = await this.tryAdvance({ delivery, parsed });
    if (attempt.advanced) return;

    if (this.pending.size >= this.maxPending) {
      this.recordError(
        new MllpError(
          MLLP_ERROR_CODES.PENDING_OVERFLOW,
          `待补传队列已满（${this.maxPending} 条），这条标本不再收，避免无限堆积`,
        ),
      );
      return;
    }

    this.pending.enqueue({
      payload: frame.payload,
      parsed,
      source,
      received_at: frame.received_at,
      connection_id: connectionId,
      frame_index: frame.index,
      encoding,
      queued_at: this.clock(),
    });
    this.recordError(
      new MllpError(
        MLLP_ERROR_CODES.ADVANCE_DEFERRED,
        `标本未推进，已进待补传队列（当前 ${this.pending.size} 条）${attempt.reason}`,
      ),
    );
  }

  /** 组装投递体 */
  private toDelivery(
    frame: MllpFrame,
    parsed: Hl7IngestResult,
    source: SourceRef,
    connectionId: string,
    encoding: 'utf-8' | 'gb18030',
  ): MllpDelivery {
    return {
      payload: frame.payload,
      source,
      received_at: frame.received_at,
      connection_id: connectionId,
      frame_index: frame.index,
      control_id: parsed.message.controlId,
      specimen_nos: [
        ...new Set(parsed.observations.map((item) => item.specimen_no).filter(Boolean)),
      ],
      observation_count: parsed.observations.length,
      encoding,
    };
  }

  /** 推进一次 */
  private async tryAdvance(context: MllpAdvanceContext): Promise<{ advanced: boolean; reason: string }> {
    try {
      const result = await this.options.advance(context);
      return { advanced: result !== false, reason: '' };
    } catch (error) {
      return { advanced: false, reason: `（${(error as Error).message}）` };
    }
  }

  /**
   * 补传：按到达顺序逐条补。
   *
   * **一条失败就停下** —— 后到的标本不许越过先到的标本；
   * 停下的那一条与它后面的都留在队列里，等下一次恢复再补。
   */
  private async drainPending(): Promise<void> {
    while (this.pending.size > 0) {
      const next = this.pending.peek();
      if (!next) return;
      const attempt = await this.tryAdvance({
        delivery: this.toDelivery(
          { payload: next.payload, index: next.frame_index, received_at: next.received_at },
          next.parsed,
          next.source,
          next.connection_id,
          next.encoding,
        ),
        parsed: next.parsed,
      });
      if (!attempt.advanced) {
        this.recordError(
          new MllpError(
            MLLP_ERROR_CODES.ADVANCE_DEFERRED,
            `补传失败，仍在队列里等下一次${attempt.reason}`,
          ),
        );
        return; // 严格按序：停下，不越过
      }
      this.pending.shift();
    }
  }

  /** 串行化推进调用（保证全站 advance 顺序 = 到达顺序） */
  private scheduleAdvance<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.advanceChain.then(fn, fn);
    this.advanceChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private recordError(error: MllpError): void {
    this.errors.push(error);
    this.options.onError?.(error);
  }

  private emitConnection(event: MllpConnectionEvent): void {
    this.options.onConnection?.(event);
  }
}

/** 把 Node 的 IPv6 映射地址（`::ffff:127.0.0.1`）归一成 `127.0.0.1` */
export function normalizeAddress(address: string | undefined | null): string | null {
  if (!address) return null;
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

/* ------------------------------------------------------------------ *
 * 连通性探测
 * ------------------------------------------------------------------ */

/** 探测结果 */
export interface MllpProbeResult {
  ok: boolean;
  host: string;
  port: number;
  /** 失败时的错误码 */
  error_code: MllpErrorCode | null;
  /** 中文说明 */
  message: string;
  /** 探测时刻 */
  at: string;
}

/**
 * 探测采集口是否连得上。
 *
 * 界面「连接配置」页与 CLI `doctor` 用它回答一个问题：
 * **前置机推不推得进来**。
 *
 * 端口没人监听 → `MLLP_CONNECTION_REFUSED`（不是「配置错了」，是「对方还没起」），
 * 连接超时 → `MLLP_CONNECTION_TIMEOUT`。两种都要说清楚，处置完全不同。
 */
export function probeMllpEndpoint(
  host: string,
  port: number,
  options: { timeoutMs?: number; clock?: () => string } = {},
): Promise<MllpProbeResult> {
  const clock = options.clock ?? (() => new Date().toISOString());
  const timeoutMs = options.timeoutMs ?? 2_000;

  return new Promise<MllpProbeResult>((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;

    const finish = (result: MllpProbeResult): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => {
      finish({
        ok: false,
        host,
        port,
        error_code: MLLP_ERROR_CODES.CONNECTION_TIMEOUT,
        message: `连接 ${host}:${port} 超时（${timeoutMs}ms），前置机那边可能没起`,
        at: clock(),
      });
    });

    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        host,
        port,
        error_code: MLLP_ERROR_CODES.CONNECTION_REFUSED,
        message:
          error.code === 'ECONNREFUSED'
            ? `连不上 ${host}:${port}：端口没人监听（前置机还没推，或采集口没起）`
            : `连不上 ${host}:${port}：${error.message}`,
        at: clock(),
      });
    });

    socket.on('connect', () => {
      finish({
        ok: true,
        host,
        port,
        error_code: null,
        message: `${host}:${port} 连得上`,
        at: clock(),
      });
    });
  });
}
