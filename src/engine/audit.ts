import type { RunState } from '../core/types.ts';
import { findTransition } from './state-machine.ts';
import type { RunEvent, RunRepository } from './store.ts';

/**
 * 审计链完整性校验。
 *
 * 事件流是唯一事实来源 —— 那么「这条标本到底被谁、在什么时候、推到了哪一步」
 * 就必须能从事件流**逐条重放**出来。重放不出来就是链断了，重放出来但对不上
 * 就是有人动过手脚或程序写错了。两种情况都得让信息科看得见，而不是等到
 * 飞行检查那天才发现「查不到这条标本怎么变成这样的」。
 *
 * 校验三类问题：
 *
 * | 类别 | 错误码 | 什么意思 |
 * |---|---|---|
 * | 断链 | `AUDIT_CHAIN_BROKEN` | 状态接不上（上一条的终态不是下一条的起点）、跃迁不在迁移表内、缺建运行事件、终态没有归档事件 |
 * | 顺序错乱 | `AUDIT_ORDER_VIOLATION` | 事件时刻倒流或事件序号倒流 |
 * | 缺终态 | `AUDIT_TERMINAL_MISSING` | 链走完了却没到终态「已归档」 |
 *
 * 源产品侧的对应能力（见 `spec.md` → `## 开源对照`）：
 * 源把「一条连接在某个时刻的样子」写成**历史记录**（`pkg/cqrs/connect_history.go`
 * 的 `WorkerConnection`：`Status` + `ConnectedAt` / `LastHeartbeatAt` /
 * `DisconnectedAt` 三态时刻 + `RecordedAt` / `InsertedAt` 两个记录时刻 +
 * `Cursor` 复合游标），并支持**按游标翻页**取历史。
 * 医院侧的落法是把这套「历史记录 + 状态 + 三态时刻 + 复合游标」搬到标本流转上：
 * 每条标本的运行本身就是一段可回放的历史，归档记录是它的终局快照。
 */

/**
 * 审计层错误码。
 *
 * 单独一族的理由：审计发现的不是「标本有问题」，而是**记录本身不可信** ——
 * 处置人不是检验科而是信息科，与判定内核、出站层、步骤层都不是同一件事。
 */
export const AUDIT_ERROR_CODES = {
  /** 断链：状态接不上 / 跃迁非法 / 缺建运行事件 / 终态缺归档事件 */
  CHAIN_BROKEN: 'AUDIT_CHAIN_BROKEN',
  /** 顺序错乱：事件时刻或事件序号倒流 */
  ORDER_VIOLATION: 'AUDIT_ORDER_VIOLATION',
  /** 缺终态：链没走到终态「已归档」 */
  TERMINAL_MISSING: 'AUDIT_TERMINAL_MISSING',
} as const;

export type AuditErrorCode = (typeof AUDIT_ERROR_CODES)[keyof typeof AUDIT_ERROR_CODES];

/** 审计错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const AUDIT_ERROR_CODE_META: Record<AuditErrorCode, { label: string; category: string }> = {
  [AUDIT_ERROR_CODES.CHAIN_BROKEN]: { label: '审计链断链', category: '审计链' },
  [AUDIT_ERROR_CODES.ORDER_VIOLATION]: { label: '审计链顺序错乱', category: '审计链' },
  [AUDIT_ERROR_CODES.TERMINAL_MISSING]: { label: '审计链缺终态', category: '审计链' },
};

/** 一次状态变更（审计链上的一节） */
export interface StateChange {
  /** 事件序号 */
  seq: number;
  /** 事件时刻 */
  at: string;
  /** 从哪一态 */
  from: RunState;
  /** 到哪一态 */
  to: RunState;
  /** 推进者：program / human */
  actor: string;
  /** 迁移原因 */
  reason: string;
  /** 错误码（正常迁移为空串） */
  error_code: string;
}

/** 审计发现的一条问题 */
export interface AuditIssue {
  /** 错误码 */
  code: AuditErrorCode;
  /** 中文标签 */
  label: string;
  /** 中文说明（直接进异常清单） */
  message: string;
  /** 出问题的事件序号；无对应事件为 null */
  seq: number | null;
  /** 出问题的事件时刻；无对应事件为 null */
  at: string | null;
  /** 现场细节（期望态 / 实际态 / 缺失项等） */
  detail: Record<string, unknown>;
}

/** 一条运行的审计报告 */
export interface AuditReport {
  run_id: string;
  specimen_no: string;
  /** 是否通过（无任何问题即为通过） */
  ok: boolean;
  /** 参与重放的事件条数 */
  events: number;
  /** 状态变更条数 */
  state_changes: number;
  /** 重放后的终态 */
  final_state: RunState | null;
  /** 是否走到了终态「已归档」 */
  terminal_reached: boolean;
  /** 完整状态序列 */
  state_sequence: StateChange[];
  /** 发现的问题 */
  issues: AuditIssue[];
}

/**
 * 重放状态序列：把 `run.state_changed` 事件逐条还原成状态迁移。
 *
 * 顺序按 `seq` 升序 —— 事件流是 append-only 的，`seq` 是全局单调的，
 * 它排序就等于还原了真实发生顺序。
 */
export function replayStateSequence(events: readonly RunEvent[]): StateChange[] {
  const changes = events
    .filter((event) => event.type === 'run.state_changed')
    .slice()
    .sort((a, b) => a.seq - b.seq);

  return changes.map((event) => {
    const payload = event.payload as Record<string, unknown>;
    const str = (key: string): string => {
      const value = payload[key];
      return typeof value === 'string' ? value : '';
    };
    return {
      seq: event.seq,
      at: event.at,
      from: str('from') as RunState,
      to: str('to') as RunState,
      actor: str('actor'),
      reason: str('reason'),
      error_code: str('error_code'),
    };
  });
}

/** 审计选项 */
export interface AuditOptions {
  /**
   * 是否要求链走到终态。
   *
   * 在途的标本（还没写回、还在等人签字）本来就没有终态，
   * 这时传 `false` —— 否则每条在途标本都会报「缺终态」，告警就废了。
   */
  requireTerminal?: boolean;
  /** 运行 ID（事件里没有时用这个兜底） */
  run_id?: string;
  /** 标本号（事件里没有时用这个兜底） */
  specimen_no?: string;
}

function issue(
  code: AuditErrorCode,
  message: string,
  detail: Record<string, unknown>,
  event?: RunEvent,
): AuditIssue {
  return {
    code,
    label: AUDIT_ERROR_CODE_META[code].label,
    message,
    seq: event?.seq ?? null,
    at: event?.at ?? null,
    detail,
  };
}

/**
 * 校验一条运行的事件链。
 *
 * 只读事件流，不改任何数据 —— 审计是「看」，不是「修」。
 */
export function auditChain(
  events: readonly RunEvent[],
  options: AuditOptions = {},
): AuditReport {
  const requireTerminal = options.requireTerminal ?? true;
  const issues: AuditIssue[] = [];

  const ordered = events.slice().sort((a, b) => a.seq - b.seq);
  const stateSequence = replayStateSequence(events);

  // ---- 顺序错乱：时刻倒流 / 序号倒流 ---------------------------------------
  let lastAt = Number.NEGATIVE_INFINITY;
  let lastSeq = Number.NEGATIVE_INFINITY;
  for (const event of ordered) {
    const at = Date.parse(event.at);
    if (!Number.isNaN(at) && at < lastAt) {
      issues.push(
        issue(
          AUDIT_ERROR_CODES.ORDER_VIOLATION,
          `事件时刻倒流：${event.type} 的时刻 ${event.at} 早于前一条事件`,
          { previous_at: new Date(lastAt).toISOString(), current_at: event.at },
          event,
        ),
      );
    }
    if (event.seq <= lastSeq) {
      issues.push(
        issue(
          AUDIT_ERROR_CODES.ORDER_VIOLATION,
          `事件序号倒流：序号 ${event.seq} 不大于前一条的 ${lastSeq}`,
          { previous_seq: lastSeq, current_seq: event.seq },
          event,
        ),
      );
    }
    if (!Number.isNaN(at)) lastAt = at;
    lastSeq = event.seq;
  }

  // ---- 断链：状态接不上 / 跃迁非法 / 缺建运行事件 --------------------------
  const created = ordered.find((event) => event.type === 'run.created');
  let current: RunState | null = null;

  if (!created) {
    issues.push(
      issue(
        AUDIT_ERROR_CODES.CHAIN_BROKEN,
        '断链：事件流里没有建运行事件，这条运行无从追溯起点',
        { missing: 'run.created' },
      ),
    );
  } else {
    const createdState = (created.payload as Record<string, unknown>).state;
    current = (typeof createdState === 'string' && createdState ? createdState : '已登记') as RunState;
  }

  for (const change of stateSequence) {
    const source = ordered.find((event) => event.seq === change.seq);
    if (current === null) {
      // 起点缺失已在上面报过；这里不再重复报「接不上」
      current = change.to;
      continue;
    }
    if (change.from !== current) {
      issues.push(
        issue(
          AUDIT_ERROR_CODES.CHAIN_BROKEN,
          `断链：状态接不上，期望从「${current}」继续，实际记的是从「${change.from}」开始`,
          { expected_from: current, actual_from: change.from, to: change.to },
          source,
        ),
      );
    } else if (!findTransition(change.from, change.to)) {
      issues.push(
        issue(
          AUDIT_ERROR_CODES.CHAIN_BROKEN,
          `断链：跃迁「${change.from} → ${change.to}」不在迁移表内`,
          { from: change.from, to: change.to, reason: 'transition_not_in_table' },
          source,
        ),
      );
    }
    current = change.to;
  }

  const terminalReached = current === '已归档';

  if (terminalReached) {
    const archived = ordered.find((event) => event.type === 'run.archived');
    if (!archived) {
      issues.push(
        issue(
          AUDIT_ERROR_CODES.CHAIN_BROKEN,
          '断链：终态是「已归档」，但事件流里没有归档事件',
          { missing: 'run.archived' },
        ),
      );
    }
  }

  // ---- 缺终态 --------------------------------------------------------------
  if (requireTerminal && !terminalReached) {
    issues.push(
      issue(
        AUDIT_ERROR_CODES.TERMINAL_MISSING,
        `缺终态：链停在「${current ?? '未知'}」，没走到终态「已归档」`,
        { final_state: current, expected: '已归档' },
      ),
    );
  }

  const runId = options.run_id ?? ordered[0]?.run_id ?? '';
  const specimenNo =
    options.specimen_no ??
    (() => {
      const createdEvent = ordered.find((event) => event.type === 'run.created');
      const value = createdEvent
        ? (createdEvent.payload as Record<string, unknown>).specimen_no
        : undefined;
      return typeof value === 'string' ? value : '';
    })();

  return {
    run_id: runId,
    specimen_no: specimenNo,
    ok: issues.length === 0,
    events: ordered.length,
    state_changes: stateSequence.length,
    final_state: current,
    terminal_reached: terminalReached,
    state_sequence: stateSequence,
    issues,
  };
}

/** 全库审计汇总 */
export interface AuditSummary {
  /** 受审运行条数 */
  runs: number;
  /** 通过条数 */
  ok: number;
  /** 有问题条数 */
  failed: number;
  /** 逐条报告 */
  reports: AuditReport[];
  /** 汇总告警（中文，直接进异常清单） */
  warnings: string[];
}

/**
 * 审计全库。
 *
 * 默认 `requireTerminal: false` —— 在途标本没有终态是正常业务状态，
 * 不该当成问题。要按「已归档才算数」的严口径查时传 `requireTerminal: true`。
 */
export function auditStore(
  store: RunRepository,
  options: AuditOptions = {},
): AuditSummary {
  const reports = store
    .list()
    .map((record) =>
      auditChain(store.eventsOf(record.run_id), {
        ...options,
        run_id: record.run_id,
        specimen_no: record.specimen_no,
      }),
    );

  const warnings: string[] = [];
  for (const report of reports) {
    for (const item of report.issues) {
      warnings.push(`${report.specimen_no || report.run_id}：${item.message}`);
    }
  }

  const ok = reports.filter((report) => report.ok).length;
  return {
    runs: reports.length,
    ok,
    failed: reports.length - ok,
    reports,
    warnings,
  };
}
