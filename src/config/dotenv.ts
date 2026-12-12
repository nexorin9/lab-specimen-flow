/**
 * `.env` 文件读入（**Node 侧专用**）。
 *
 * 为什么单独一个文件：`src/config/env.ts` 会被渲染进程 import
 * （「连接配置」页要读同一份口径），而渲染进程跑在浏览器里 ——
 * `node:fs` 打进渲染包会直接构建失败。所以**纯解析**留在 `env.ts`，
 * **读文件**放这里，只有主进程与 CLI 会碰。
 *
 * 桌面应用是**双击启动**的，现场不会先在终端里 `export` 一堆变量 ——
 * 院内惯例是把配置写进程序旁边的 `.env`。所以主进程启动时要把它读进来，
 * 否则「复制 .env.example 为 .env，按院内情况填写」这句说明就是空话。
 *
 * 两条纪律：
 * 1. **真实环境变量优先** —— 已经有的键不动（现场用系统环境变量临时覆盖一个值是常见做法）；
 * 2. **只记键名不记值** —— 返回的是键名清单，日志里不会出现任何凭据。
 */
import { readFileSync } from 'node:fs';
import { parseDotEnv } from './env.ts';

/** `.env` 读入结果 */
export interface DotEnvLoadResult {
  /** 实际写进环境变量的键名 */
  loaded: string[];
  /** 因为环境变量里已有值而没动的键名 */
  skipped: string[];
  /** 文件不存在（不是错误，只是没配） */
  missing: boolean;
}

/**
 * 把 `.env` 文件读进环境变量。
 *
 * @param filePath `.env` 文件路径
 * @param env 目标环境变量表（默认 `process.env`）
 */
export function loadDotEnvFile(
  filePath: string,
  env: Record<string, string | undefined> = process.env,
): DotEnvLoadResult {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { loaded: [], skipped: [], missing: true };
  }

  const parsed = parseDotEnv(text);
  const loaded: string[] = [];
  const skipped: string[] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] !== undefined && env[key] !== '') {
      skipped.push(key);
      continue;
    }
    env[key] = value;
    loaded.push(key);
  }

  return { loaded, skipped, missing: false };
}
