#!/usr/bin/env node
/**
 * 标本清单快照 —— 把运行引擎里的真实数据交给渲染进程。
 *
 *   node src/cli/snapshot.ts --data-dir data/store --out data/lab-snapshot.json
 *   node src/cli/snapshot.ts --data-dir data/store --out data/lab-snapshot.json \
 *        --seed tests/fixtures/oru-sample.hl7
 *
 * 渲染进程不直接读事件流（那是主进程的事），它只读一份**快照**：
 * 快照 = 事件流重放后的索引投影（`RunStore.list()`），字段已按白名单裁过，
 * 患者标识从来不在里面。
 *
 * `--seed` 走的是**真实主路径**：报文 → 解析 → 绑定 → 裁决 → 状态机 → 事件流。
 * 事件流是真源，删掉数据目录重跑即可重建，快照只是它的一次投影。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadCriticalValueList } from '../critical/list.ts';
import { assertNoPatientIdentifiers } from '../core/allowlist.ts';
import { ingestObservation, seedFromFileDrop, seedFromHl7 } from '../engine/ingest.ts';
import { RunStore } from '../engine/store.ts';
import type { CriticalContext } from '../adjudicate/verdict.ts';
import type { RunRecord } from '../core/types.ts';

interface Options {
  dataDir: string;
  out: string;
  seed: string | null;
  seedFileDrop: string | null;
  /** 院内危急值清单路径；不给则不参与危急值判定 */
  criticalList: string | null;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    dataDir: 'data/store',
    out: 'data/lab-snapshot.json',
    seed: null,
    seedFileDrop: null,
    criticalList: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      options.dataDir = argv[i + 1] ?? options.dataDir;
      i += 1;
    } else if (arg === '--out') {
      options.out = argv[i + 1] ?? options.out;
      i += 1;
    } else if (arg === '--seed') {
      options.seed = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--seed-filedrop') {
      options.seedFileDrop = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--critical-list') {
      options.criticalList = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      options.dataDir = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg.startsWith('--seed=')) {
      options.seed = arg.slice('--seed='.length);
    } else if (arg.startsWith('--seed-filedrop=')) {
      options.seedFileDrop = arg.slice('--seed-filedrop='.length);
    } else if (arg.startsWith('--critical-list=')) {
      options.criticalList = arg.slice('--critical-list='.length);
    }
  }
  return options;
}

/**
 * 落盘前的隐私自检。
 *
 * 直接对运行记录断言会被 `steps[].name`（**步骤**名，如「收样」）误伤 ——
 * 那个键名不在患者标识之列，只是恰好叫 `name`。
 * 这里把步骤名改写成 `step_name` 再断言：键名不再撞禁用词，
 * 嵌在里面的患者标识（姓名 / 住院号 / 身份证）照样拦得住。
 */
function assertSnapshotSafe(run: RunRecord): void {
  const steps = run.steps.map((step) => {
    const copy: Record<string, unknown> = { ...step, step_name: step.name };
    delete copy.name;
    return copy;
  });
  assertNoPatientIdentifiers({ ...run, steps });
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const dataDir = resolve(options.dataDir);
  const outPath = resolve(options.out);

  const store = new RunStore({ rootDir: dataDir });
  store.restore();

  // 院内危急值清单：配了才参与危急值判定（阈值只认本院清单）
  const criticalPath = options.criticalList ?? process.env.LAB_CRITICAL_LIST ?? null;
  let critical: CriticalContext | null = null;
  if (criticalPath) {
    const loaded = loadCriticalValueList({ path: criticalPath });
    critical = {
      list: loaded.list,
      list_error: loaded.ok ? null : { error_code: loaded.error_code ?? 'CRITICAL_LIST_ERROR', reason: loaded.reason },
    };
    console.log(`  危急值清单 ${loaded.ok ? loaded.reason : `读不到（${loaded.reason}）`}`);
  }

  let seeded = 0;
  const seeds: string[] = [];
  if (options.seed) seeds.push(resolve(options.seed));
  if (options.seedFileDrop) seeds.push(resolve(options.seedFileDrop));

  if (seeds.length > 0 && store.list().length === 0) {
    for (const seedPath of seeds) {
      seeded += seedPath.endsWith('.csv') || seedPath.endsWith('.xlsx')
        ? seedFromFileDrop(store, seedPath, critical)
        : seedFromHl7(store, seedPath, readFileSync(seedPath, 'utf8'), critical);
    }
  }

  const runs = store.list();
  for (const run of runs) {
    // 快照要上屏，患者标识绝不能跟进来 —— 落盘前再断言一次
    assertSnapshotSafe(run);
  }

  const snapshot = {
    at: new Date().toISOString(),
    runs,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

  console.log('标本清单快照');
  console.log(`  数据目录  ${dataDir}`);
  console.log(`  运行条数  ${runs.length}`);
  if (seeds.length > 0) {
    console.log(`  播种      ${seeds.join('、')} → ${seeded} 条观测`);
  }
  console.log(`  产物      ${outPath}`);
}

main();
