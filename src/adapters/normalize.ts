import type { NormalizedObservation } from './types.ts';
import type { SpecimenRun } from '../core/types.ts';
import { resultVersion, runId } from '../core/ids.ts';

/**
 * 规范化管道：规范化观测 → 内部运行结构。
 *
 * 四条取数路共用这一段，不允许任何一条路自带字段映射。
 * 这里也是「patient_ref 只在内存」的落点：它进入内存结构，但落盘前会被剥离。
 */
export function toSpecimenRun(observation: NormalizedObservation): SpecimenRun {
  const version = resultVersion({
    specimen_no: observation.specimen_no,
    test_code: observation.test_code,
    result_value: observation.result_value,
    observed_at: observation.observed_at,
  });

  const queuedAt = observation.sampled_at ?? observation.received_at ?? observation.observed_at;

  return {
    run_id: runId(observation.specimen_no, observation.test_code, version),
    specimen_no: observation.specimen_no,
    order_no: observation.order_no,
    patient_ref: observation.patient_ref,
    analyzer_id: observation.analyzer_id,
    test_code: observation.test_code,
    result_value: observation.result_value,
    unit: observation.unit,
    ref_range: observation.ref_range,
    abnormal_flag: observation.abnormal_flag,
    result_status: observation.result_status,
    sampled_at: observation.sampled_at,
    reported_at: observation.reported_at,
    result_version: version,
    state: '已登记',
    attempts: 0,
    timestamps: {
      queued_at: queuedAt,
      started_at: observation.observed_at,
      ended_at: observation.reported_at,
    },
    steps: [],
    source: observation.source,
  };
}
