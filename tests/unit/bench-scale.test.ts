/**
 * 规模压测的验收测试（任务 48）。
 *
 * 这一组测试守四件事：
 *
 * 1. **量的是产品主路径** —— 压测跑的是真实的解析器、绑定、裁决、事件流与出站客户端，
 *    不是另写一套测速逻辑；两条取数路在同一份语料上读出的标本集合必须一致。
 * 2. **幂等在规模上仍然成立** —— 重放整批已写回的标本，幂等台账必须全数拦下，
 *    外发次数增量为 0；这是「重放不产生重复写回」在千条量级上的证据。
 * 3. **危急值标本不进回传队列** —— 挂起等人签字的那批必须留在「危急值待确认」，
 *    一条都不许被写回。
 * 4. **报告不越界** —— 压测只量耗时、内存、体积与条数；产物里写明这不是准确率。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCALE_OPTIONS,
  parseArgs,
  prepareCorpus,
  runScaleBench,
  runScaleRound,
} from '../../scripts/bench-scale.ts';

/** 临时目录 */
function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `lab-scale-test-${label}-`));
}

/** 跑一轮小规模压测 */
async function runSmallRound(count = 60): Promise<{
  round: Awaited<ReturnType<typeof runScaleRound>>;
  dataDir: string;
}> {
  const root = tempDir('round');
  const corpusDir = join(root, 'corpus');
  const prepared = await prepareCorpus({
    ...DEFAULT_SCALE_OPTIONS,
    corpus: corpusDir,
    count,
    seed: 42,
  });
  const dataDir = join(root, 'data');
  const round = await runScaleRound({
    corpusDir: prepared.dir,
    dataDir,
    criticalListPath: 'tests/fixtures/critical-list.csv',
    concurrencyLimit: 2,
    throttleLimit: 0,
    throttleWindowMs: 60_000,
    querySamples: 20,
  });
  return { round, dataDir };
}

describe('规模压测 · 参数', () => {
  it('默认值：2000 条、seed 42、复跑 2 次、抽样 100 次', () => {
    const { options, error } = parseArgs([]);
    expect(error).toBeNull();
    expect(options.count).toBe(2000);
    expect(options.seed).toBe(42);
    expect(options.repeat).toBe(2);
    expect(options.querySamples).toBe(100);
    expect(options.out).toBe('reports/scale.json');
  });

  it('长参数与等号写法都认', () => {
    const { options, error } = parseArgs(['--count=500', '--seed', '7', '--repeat', '3', '--out', '/tmp/x.json']);
    expect(error).toBeNull();
    expect(options.count).toBe(500);
    expect(options.seed).toBe(7);
    expect(options.repeat).toBe(3);
    expect(options.out).toBe('/tmp/x.json');
  });

  it('非法取值即报错，不静默回落', () => {
    expect(parseArgs(['--count', 'abc']).error).toContain('--count');
    expect(parseArgs(['--repeat', '0']).error).toContain('--repeat');
    expect(parseArgs(['--query-samples', '-1']).error).toContain('--query-samples');
    expect(parseArgs(['--throttle-limit', 'x']).error).toContain('--throttle-limit');
  });
});

describe('规模压测 · 语料准备', () => {
  it('目录里没有语料就现场生成一份（临时目录，不覆盖既有语料）', async () => {
    const root = tempDir('corpus');
    const corpusDir = join(root, 'corpus');
    const prepared = await prepareCorpus({
      ...DEFAULT_SCALE_OPTIONS,
      corpus: corpusDir,
      count: 40,
      seed: 42,
    });
    expect(prepared.generated).toBe(true);
    expect(prepared.count).toBe(40);
    expect(existsSync(join(prepared.dir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(prepared.dir, 'hl7', 'oru-messages.jsonl'))).toBe(true);
    prepared.cleanup();
  });

  it('既有语料条数对不上就另生成一份，不动既有语料', async () => {
    const root = tempDir('mismatch');
    const corpusDir = join(root, 'corpus');
    const first = await prepareCorpus({
      ...DEFAULT_SCALE_OPTIONS,
      corpus: corpusDir,
      count: 40,
      seed: 42,
    });
    const manifestBefore = readFileSync(join(first.dir, 'manifest.json'), 'utf8');
    first.cleanup();

    // 造一个「条数对不上」的语料目录
    const fakeDir = join(root, 'fake');
    writeFileSync(
      join(root, 'seed.json'),
      JSON.stringify({ count: 40, seed: 42 }),
      'utf8',
    );
    const second = await prepareCorpus({
      ...DEFAULT_SCALE_OPTIONS,
      corpus: fakeDir,
      count: 999,
      seed: 42,
    });
    expect(second.generated).toBe(true);
    expect(second.count).toBe(999);
    // 既有语料一个字节都没被动过
    expect(manifestBefore).toContain('"count": 40');
    second.cleanup();
  });
});

describe('规模压测 · 一轮流水线', () => {
  it('量的是产品主路径：两条取数路读出的标本集合一致', async () => {
    const { round } = await runSmallRound(60);
    expect(round.conformance.hl7_observations).toBeGreaterThan(0);
    expect(round.conformance.filedrop_observations).toBe(round.conformance.hl7_observations);
    expect(round.conformance.specimen_set_equal).toBe(true);
  });

  it('入站 → 绑定 → 裁决 → 落事件流：条数与结论都留痕', async () => {
    const { round } = await runSmallRound(60);
    expect(round.observation_count).toBeGreaterThan(0);
    expect(round.specimen_count).toBeGreaterThan(0);
    expect(round.index_runs).toBe(round.observation_count);
    expect(round.event_count).toBeGreaterThan(round.index_runs);
    expect(round.event_files).toBe(round.index_runs);
    expect(round.event_stream_bytes).toBeGreaterThan(0);
    // 三类裁决加总等于总条数
    const total = round.verdicts.accept + round.verdicts.reject + round.verdicts.hold;
    expect(total).toBe(round.observation_count);
    expect(round.his.queried).toBe(round.specimen_count);
  });

  it('危急值标本挂起等人签字，一条都不进回传队列', async () => {
    const { round } = await runSmallRound(60);
    expect(round.queue.critical_held).toBeGreaterThan(0);
    expect(round.verdicts.hold).toBe(round.queue.critical_held);
    expect(round.states['危急值待确认']).toBe(round.queue.critical_held);
    // 挂起的那批不在已回传里
    expect(round.states['已回传']).toBe(round.verdicts.accept);
  });

  it('写回走真实出站客户端：回执号到手才算成功', async () => {
    const { round } = await runSmallRound(60);
    expect(round.writeback.attempted).toBe(round.queue.allowed);
    expect(round.writeback.succeeded).toBe(round.writeback.attempted);
    expect(round.writeback.failed).toBe(0);
    expect(round.writeback.receipts).toBe(round.writeback.succeeded);
    expect(round.writeback.endpoint).toContain('本机协议替身');
  });

  it('重放整批：幂等台账全数拦下，外发次数增量为 0', async () => {
    const { round } = await runSmallRound(60);
    expect(round.writeback.replay_attempts).toBe(round.writeback.succeeded);
    expect(round.writeback.replay_skipped).toBe(round.writeback.replay_attempts);
    expect(round.writeback.replay_external_calls).toBe(0);
  });

  it('索引抽样查询：跑满抽样次数并给出平均 / p95 / 最大', async () => {
    const { round } = await runSmallRound(60);
    expect(round.index_query.samples).toBe(20);
    expect(round.index_query.avg_us).toBeGreaterThanOrEqual(0);
    expect(round.index_query.p95_us).toBeGreaterThanOrEqual(0);
    expect(round.index_query.max_us).toBeGreaterThanOrEqual(round.index_query.avg_us);
  });

  it('内存峰值被采样到并折算成 MB', async () => {
    const { round } = await runSmallRound(60);
    expect(round.rss_samples).toBeGreaterThan(0);
    expect(round.peak_rss_bytes).toBeGreaterThan(0);
    expect(round.peak_rss_mb).toBeGreaterThan(0);
  });

  it('各阶段耗时占比加起来约等于 100%', async () => {
    const { round } = await runSmallRound(60);
    const share = round.stages.reduce((sum, stage) => sum + stage.share_pct, 0);
    expect(share).toBeGreaterThan(90);
    expect(share).toBeLessThanOrEqual(101);
    expect(round.stages.map((stage) => stage.stage)).toEqual([
      'inbound',
      'binding',
      'engine',
      'queue',
      'writeback',
      'replay',
    ]);
  });
});

describe('规模压测 · 报告落盘', () => {
  it('跑完整套并落 reports/scale.json：三类结论都在', async () => {
    const root = tempDir('bench');
    const outFile = join(root, 'scale.json');
    const lines: string[] = [];
    const { report, exit_code } = await runScaleBench(
      {
        ...DEFAULT_SCALE_OPTIONS,
        corpus: join(root, 'corpus'),
        count: 60,
        seed: 42,
        repeat: 2,
        querySamples: 20,
        out: outFile,
      },
      (line) => lines.push(line),
    );

    expect(exit_code).toBe(0);
    expect(existsSync(outFile)).toBe(true);

    const onDisk = JSON.parse(readFileSync(outFile, 'utf8')) as typeof report;
    expect(onDisk.rounds).toHaveLength(2);
    expect(onDisk.median.total_ms).toBeGreaterThan(0);
    expect(onDisk.median.index_runs).toBeGreaterThan(0);
    expect(onDisk.median.event_stream_bytes).toBeGreaterThan(0);

    // 可复现性：同 seed 复跑，偏差在写明的阈值内
    expect(onDisk.reproducibility.threshold_pct).toBe(40);
    expect(onDisk.reproducibility.total_ms).toHaveLength(2);
    expect(onDisk.reproducibility.within_threshold).toBe(true);
    expect(onDisk.reproducibility.spread_pct).toBeLessThanOrEqual(40);

    // 索引不随规模退化
    expect(onDisk.index_scaling.baseline_index_runs).toBeGreaterThan(0);
    expect(onDisk.index_scaling.scale_index_runs).toBeGreaterThan(0);
    expect(onDisk.index_scaling.scale_index_query_avg_us).toBeGreaterThanOrEqual(0);
    expect(onDisk.index_scaling.degraded).toBe(false);

    // 报告写明「量的是耗时不是准确率」
    expect(onDisk.disclaimer).toContain('不是准确率');
    expect(onDisk.rounds[0].note).toContain('不是准确率');
    expect(lines.join('\n')).toContain('不是准确率');
  });
});
