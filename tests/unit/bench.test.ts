/**
 * 基准对比的验收测试（任务 49）。
 *
 * 这一组测试守四件事：
 *
 * 1. **量的是产品主路径** —— 基准跑的是真实的解析器、绑定、裁决、事件流、
 *    出站客户端与清单导出，不是另写一套测速逻辑。
 * 2. **人工基线是口径、不是伪实测** —— 基线由可核对的分项参数算出，
 *    产物里必须写明它是估计值；参数改了就重算，不写死一个数字。
 * 3. **三个数与四类锚点都在** —— 报告里必须有基线、产品耗时、倍数三个数，
 *    以及报文片段 / 失败证据句 / 重试次数 / 等待时长四类锚点的覆盖与样例。
 * 4. **报告不越界** —— 基准只量耗时与锚点覆盖，不许把耗时说成准确率。
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_BENCH_OPTIONS,
  MANUAL_BASELINE_MODEL,
  estimateManualMinutes,
  parseArgs,
  renderBenchMarkdown,
  runBench,
} from '../../scripts/bench.ts';

/** 临时目录 */
function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `lab-bench-test-${label}-`));
}

/** 跑一轮小规模基准（语料现场生成到临时目录，不动既有语料） */
async function runSmallBench(count = 120): Promise<{
  report: Awaited<ReturnType<typeof runBench>>['report'];
  outFile: string;
  artifactsDir: string;
}> {
  const root = tempDir('run');
  const outFile = join(root, 'bench.md');
  const artifactsDir = join(root, 'artifacts');
  const lines: string[] = [];
  const { report } = await runBench(
    {
      ...DEFAULT_BENCH_OPTIONS,
      corpus: join(root, 'corpus'),
      count,
      seed: 42,
      repeat: 2,
      out: outFile,
      artifactsDir,
    },
    (line) => lines.push(line),
  );
  return { report, outFile, artifactsDir };
}

describe('基准对比 · 参数与人工基线口径', () => {
  it('默认值：720 份（上午高峰一轮）、seed 42、复跑 3 次、门槛 120 秒', () => {
    const { options, error } = parseArgs([]);
    expect(error).toBeNull();
    expect(options.count).toBe(720);
    expect(options.seed).toBe(42);
    expect(options.repeat).toBe(3);
    expect(options.thresholdSeconds).toBe(120);
    expect(options.baselineMinMinutes).toBe(40);
    expect(options.baselineMaxMinutes).toBe(60);
    expect(options.out).toBe('reports/bench.md');
  });

  it('长参数与等号写法都认；非法取值即报错，不静默回落', () => {
    const { options, error } = parseArgs([
      '--count=200',
      '--seed',
      '7',
      '--repeat',
      '4',
      '--out',
      '/tmp/x.md',
    ]);
    expect(error).toBeNull();
    expect(options.count).toBe(200);
    expect(options.seed).toBe(7);
    expect(options.repeat).toBe(4);
    expect(options.out).toBe('/tmp/x.md');

    expect(parseArgs(['--count', 'abc']).error).toContain('--count');
    expect(parseArgs(['--repeat', '0']).error).toContain('--repeat');
    expect(parseArgs(['--threshold-seconds', '-1']).error).toContain('--threshold-seconds');
  });

  it('人工基线由分项参数算出：口径参数下 5–8 台落在 40–60 分钟', () => {
    // 5 台 → 39 分钟；8 台 → 60 分钟（口径记作 40–60 分钟/次）
    expect(estimateManualMinutes(5)).toBe(39);
    expect(estimateManualMinutes(8)).toBe(60);
    // 参数改了就重算，不写死
    expect(
      estimateManualMinutes(8, { ...MANUAL_BASELINE_MODEL, per_instrument_ledger_minutes: 10 }),
    ).toBe(100);
  });
});

describe('基准对比 · 一轮跑的是产品主路径', () => {
  it('投递材料 → 清单全段都跑到了，条数与状态都留痕', async () => {
    const { report } = await runSmallBench();
    const round = report.rounds[0];
    expect(round.observation_count).toBeGreaterThan(0);
    expect(round.specimen_count).toBeGreaterThan(0);
    expect(round.run_count).toBe(round.observation_count);
    expect(round.analyzers.length).toBeGreaterThan(0);
    expect(round.total_ms).toBeGreaterThan(0);
    expect(round.stages.map((stage) => stage.stage)).toEqual([
      'inbound',
      'binding',
      'engine',
      'queue',
      'writeback',
      'export',
    ]);
  });

  it('写回走真实出站客户端：回执号到手才算成功，失败件转待人工处理', async () => {
    const { report } = await runSmallBench();
    const round = report.rounds[0];
    expect(round.writeback.attempted).toBeGreaterThan(0);
    expect(round.writeback.succeeded + round.writeback.failed).toBe(round.writeback.attempted);
    expect(round.writeback.receipts).toBe(round.writeback.succeeded);
    expect(round.writeback.injected_failures).toBeGreaterThan(0);
    expect(round.writeback.endpoint).toContain('本机协议替身');
    // 失败件进了异常清单（不是悄悄丢掉）
    expect(round.anomaly_count).toBeGreaterThanOrEqual(round.writeback.failed);
  });

  it('危急值挂起等人签字的标本不进回传队列', async () => {
    const { report } = await runSmallBench();
    const round = report.rounds[0];
    expect(round.held_count).toBeGreaterThan(0);
    expect(round.writeback.attempted + round.held_count).toBeLessThanOrEqual(round.run_count);
  });
});

describe('基准对比 · 四类锚点', () => {
  it('四类锚点齐全，且每类都有覆盖数与真实样例', async () => {
    const { report } = await runSmallBench();
    expect(report.anchors.map((anchor) => anchor.key)).toEqual([
      'raw_segment',
      'evidence_span',
      'attempts',
      'waiting',
    ]);
    expect(report.anchors.map((anchor) => anchor.label)).toEqual([
      '报文片段',
      '失败证据句',
      '重试次数',
      '等待时长',
    ]);
    for (const anchor of report.anchors) {
      expect(anchor.total).toBeGreaterThan(0);
      expect(anchor.covered).toBeGreaterThan(0);
      expect(anchor.sample.trim()).not.toBe('');
    }
    // 报文片段与失败证据句是逐条都有的
    const raw = report.anchors.find((anchor) => anchor.key === 'raw_segment');
    const evidence = report.anchors.find((anchor) => anchor.key === 'evidence_span');
    expect(raw?.covered).toBe(raw?.total);
    expect(evidence?.covered).toBe(evidence?.total);
    // 失败件带重试次数
    const attempts = report.anchors.find((anchor) => anchor.key === 'attempts');
    expect(attempts?.covered).toBeGreaterThan(0);
  });

  it('等待时长这一列会随时间走：2 分钟后再导一次就长到 02:00', async () => {
    const { artifactsDir } = await runSmallBench();
    const now = readFileSync(join(artifactsDir, 'anomaly-list.csv'), 'utf8');
    const later = readFileSync(join(artifactsDir, 'anomaly-list-after-stall.csv'), 'utf8');
    expect(now).toContain('00:00');
    expect(later).toContain('02:00');
  });

  it('清单里没有患者可识别明细（产物会进微信群与邮件附件）', async () => {
    const { artifactsDir } = await runSmallBench();
    const csv = readFileSync(join(artifactsDir, 'anomaly-list.csv'), 'utf8');
    expect(csv).not.toContain('TESTP');
    expect(csv).not.toContain('patient_ref');
    expect(csv).not.toMatch(/住院号|身份证/);
  });
});

describe('基准对比 · 报告落盘', () => {
  it('报告里有三个数（基线、产品、倍数）与四类锚点清单', async () => {
    const { report, outFile } = await runSmallBench();
    expect(existsSync(outFile)).toBe(true);
    const markdown = renderBenchMarkdown(report);

    // 三个数
    expect(markdown).toContain('## 一、三个数');
    expect(markdown).toContain('| 人工基线 |');
    expect(markdown).toContain('| 本产品单轮 |');
    expect(markdown).toContain('| 倍数 |');
    expect(markdown).toMatch(/≈\s[\d.]+×/);

    // 四类锚点
    for (const label of ['报文片段', '失败证据句', '重试次数', '等待时长']) {
      expect(markdown).toContain(label);
    }

    // 人工基线写明是估计值，不是秒表实测
    expect(markdown).toContain('估计值');
    expect(markdown).toContain('不是秒表实测');

    // 门槛判定
    expect(markdown).toContain('验收口径');
    expect(markdown).toMatch(/达标|未达标/);

    // 不许把耗时说成准确率
    expect(markdown).toContain('不是准确率');
    expect(report.disclaimer).toContain('不是准确率');
  });

  it('结构化结果落盘：三个数与轮次明细都在', async () => {
    const { artifactsDir } = await runSmallBench();
    const onDisk = JSON.parse(
      readFileSync(join(artifactsDir, 'bench.json'), 'utf8'),
    ) as Awaited<ReturnType<typeof runBench>>['report'];
    expect(onDisk.repeat).toBe(2);
    expect(onDisk.rounds).toHaveLength(2);
    expect(onDisk.product.median_ms).toBeGreaterThan(0);
    expect(onDisk.product.threshold_seconds).toBe(120);
    expect(onDisk.product.met).toBe(true);
    expect(onDisk.product.multiplier).toBeGreaterThan(0);
    expect(onDisk.baseline.min_minutes).toBe(40);
    expect(onDisk.baseline.max_minutes).toBe(60);
    expect(onDisk.baseline.source).toContain('估计值');
    expect(onDisk.rounds[0]?.anchors).toHaveLength(4);
  });
});
