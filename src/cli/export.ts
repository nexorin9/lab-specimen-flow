#!/usr/bin/env node
/**
 * 导出《标本流转异常清单》（CSV / XLSX）与交接班摘要草稿。
 *
 *   node src/cli/export.ts --format csv,xlsx
 *   node src/cli/export.ts --snapshot data/anomaly-snapshot.json --format xlsx
 *   node src/cli/export.ts --analyzer AU6800-02 --from 2026-12-09T00:00 --to 2026-12-09T12:00
 *   node src/cli/export.ts --handover
 *
 * 这条命令对应质控岗周会前的真实动作：把「哪台机器、哪种错」的那张表导出来，
 * 贴进交班会纪要，或发给厂商工程师。清单每条都带证据句、置信度、重试次数、
 * 等待时长与来源行号 —— 拿到就能问「凭什么这么说」。
 *
 * `--handover` 走另一条路：生成**交接班摘要草稿**（Markdown + 纯文本两版），
 * 供技术组长早交班时对着念。它只列事实与建议动作，不重放、不写回。
 *
 * 逻辑与参数解析都在 `src/cli/export-command.ts`（与 `src/cli/index.ts` 的
 * `export` 子命令共用同一份），这里只是单命令入口。
 */
import {
  exportCommandHelp,
  parseExportArgs,
  printExportResult,
  runExportCommand,
} from './export-command.ts';

function main(): void {
  const argv = process.argv.slice(2);

  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(exportCommandHelp());
    process.exitCode = 0;
    return;
  }

  const { options, error } = parseExportArgs(argv);
  if (error) {
    console.error(error);
    process.exitCode = 1;
    return;
  }

  try {
    printExportResult(runExportCommand(options));
  } catch (error) {
    console.error(`导出失败：${(error as Error).message}`);
    console.error('提示：先跑 npm run seed:anomaly 造一份失败数据，或用 --snapshot 指定快照文件。');
    process.exitCode = 1;
  }
}

main();
