import { createHash } from 'node:crypto';

/**
 * 幂等键与运行 ID。
 *
 * 幂等键 = specimen_no + result_version：同一份标本的同一版结果，无论投递几次、
 * 走哪条取数路、进程重启与否，写回 LIS 的次数都只能是 1 次。
 */

function shortHash(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 12);
}

/**
 * 结果版本号：由结果内容确定性地推导。
 *
 * 同一份结果被重复投递 → 版本号相同 → 幂等键相同 → 合并为同一次运行；
 * 仪器复测出不同值 → 版本号不同 → 视为新一版结果，另起运行。
 */
export function resultVersion(input: {
  specimen_no: string;
  test_code: string;
  result_value: string;
  observed_at?: string | null;
}): string {
  const raw = [
    input.specimen_no,
    input.test_code,
    input.result_value,
    input.observed_at ?? '',
  ].join('|');
  return shortHash(raw);
}

/** 幂等键：写回 LIS 时作为 Idempotency-Key 头 */
export function idempotencyKey(specimenNo: string, version: string): string {
  return `${specimenNo}:${version}`;
}

/** 运行 ID：稳定可重放，重启后由同样的入参推导出同一条运行 */
export function runId(specimenNo: string, testCode: string, version: string): string {
  return `run-${shortHash(`${specimenNo}|${testCode}|${version}`)}`;
}
