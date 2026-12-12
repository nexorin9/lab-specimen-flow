/**
 * 自检探测器（Node 侧）—— 真实读文件系统。
 *
 * 与 `doctor.ts` 的关系：核心检查项在核心里，这里只提供「怎么问文件系统」。
 *
 * - CLI `doctor`：用这一份（Node 侧，能读文件系统）；
 * - 渲染进程：用 `UNKNOWN_PROBE`（读不了就报「未核对」，不假装通过）。
 *
 * 编码探测走 `decodeBytes`：院内危急值清单常用 GB18030，
 * 按 UTF-8 硬读会读出一堆乱码，然后被误判成「清单格式不对」。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';

import { decodeBytes } from '../adapters/filedrop/encoding.ts';
import type { DoctorProbe, ProbeResult } from './doctor.ts';

/**
 * Node 侧探测器。
 *
 * 存在性用 `stat` 判断（文件与目录都算存在），
 * 目录语义由 `isDirectory` 单独回答 —— 投递目录要目录，
 * 危急值清单要文件，两者不能混用同一把尺子。
 */
export function nodeProbe(): DoctorProbe {
  return {
    exists(path: string): ProbeResult<boolean> {
      if (!path) return { state: 'known', value: false };
      try {
        return { state: 'known', value: existsSync(path) };
      } catch {
        return { state: 'known', value: false };
      }
    },
    isDirectory(path: string): ProbeResult<boolean> {
      if (!path) return { state: 'known', value: false };
      try {
        return { state: 'known', value: statSync(path).isDirectory() };
      } catch {
        return { state: 'known', value: false };
      }
    },
    readText(path: string): ProbeResult<string | null> {
      if (!path) return { state: 'known', value: null };
      try {
        const bytes = readFileSync(path);
        return { state: 'known', value: decodeBytes(bytes).text };
      } catch {
        return { state: 'known', value: null };
      }
    },
  };
}
