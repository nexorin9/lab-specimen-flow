/**
 * 主进程的项目根目录解析（纯 TS）。
 *
 * 主进程有三种跑法，根目录各不相同：
 *
 * | 跑法 | 脚本所在目录 | 项目根 |
 * |------|--------------|--------|
 * | 打包后（electron-builder） | `resources/app.asar/dist/main/` | asar 根 |
 * | 开发态（`npm run app`） | `<root>/dist/main/` | `<root>` |
 * | 直接跑源码（少见） | `<root>/src/main/` | `<root>` |
 *
 * `app.getAppPath()` 在「直接跑一个脚本」时给的是**脚本所在目录**，
 * 不是项目根 —— 拿它拼 `dist/main/preload.cjs` 会拼出 `dist/main/dist/main/preload.cjs`，
 * preload 静默不加载（界面还照跑，只是桥没了）。
 *
 * 所以这里按「往上找带 `package.json` 的目录」来定位，认得出三种跑法。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** 判断某个目录是不是项目根（有 package.json） */
function isProjectRoot(candidate: string): boolean {
  try {
    return existsSync(resolve(candidate, 'package.json'));
  } catch {
    return false;
  }
}

/**
 * 解析项目根目录。
 *
 * 优先用 `LAB_APP_ROOT`（现场可以显式指定，排查打包问题时省事），
 * 否则从脚本所在目录往上找 `package.json`。
 */
export function resolveProjectRoot(): string {
  const fromEnv = process.env.LAB_APP_ROOT;
  if (fromEnv && fromEnv.trim() !== '') {
    const candidate = resolve(fromEnv.trim());
    if (isProjectRoot(candidate)) return candidate;
  }

  // `__dirname` 在主进程产物（CommonJS）里存在；源码被 vitest 直接 import 时没有
  const here = typeof __dirname === 'string' ? __dirname : '';
  if (here) {
    const candidates = [resolve(here, '..', '..'), resolve(here, '..'), dirname(resolve(here, '..'))];
    for (const candidate of candidates) {
      if (isProjectRoot(candidate)) return candidate;
    }
    return resolve(here, '..', '..');
  }

  return process.cwd();
}

/**
 * `.env` 候选路径（按优先级）。
 *
 * 打包后项目根是 `app.asar` —— **只读**，配置写不进去；而桌面应用是双击启动的，
 * 现场不会先在终端 export 一堆变量。所以要按「从显式到兜底」找几处可写位置：
 *
 * | 优先级 | 位置 | 适用 |
 * |--------|------|------|
 * | 1 | `LAB_ENV_FILE` 指定的绝对路径 | 现场自定义（U 盘 / 网络盘上的配置） |
 * | 2 | 可执行文件所在目录下的 `.env` | Windows 按用户安装后的默认位置 |
 * | 3 | Electron `userData` 目录下的 `.env` | macOS 的标准每用户配置位置 |
 * | 4 | 项目根下的 `.env` | 开发态（打包态为 asar 根，通常不存在） |
 *
 * 真实环境变量仍然优先于 `.env`（见 `src/config/dotenv.ts`）。
 */
export function resolveEnvFileCandidates(options: {
  /** `LAB_ENV_FILE` 指定的路径 */
  explicit?: string | undefined;
  /** 可执行文件所在目录 */
  exeDir?: string | undefined;
  /** Electron `userData` 目录 */
  userDataDir?: string | undefined;
  /** 项目根 */
  projectRoot: string;
}): string[] {
  const candidates: string[] = [];
  const push = (value: string | undefined): void => {
    if (typeof value === 'string' && value.trim() !== '') candidates.push(resolve(value.trim()));
  };

  push(options.explicit);
  if (options.exeDir && options.exeDir.trim() !== '') {
    candidates.push(join(resolve(options.exeDir.trim()), '.env'));
  }
  if (options.userDataDir && options.userDataDir.trim() !== '') {
    candidates.push(join(resolve(options.userDataDir.trim()), '.env'));
  }
  candidates.push(join(resolve(options.projectRoot), '.env'));

  return [...new Set(candidates)];
}

/** 在候选路径里挑第一个真实存在的 `.env` */
export function findEnvFile(candidates: string[]): { path: string | null; candidates: string[] } {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return { path: candidate, candidates };
    } catch {
      /* 路径不可读就试下一个 */
    }
  }
  return { path: null, candidates };
}

/**
 * 数据目录（事件流、快照、归档的落盘位置）。
 *
 * - `LAB_DATA_DIR` 明确指定时一律用它；
 * - 打包态下项目根是只读的 asar，**必须**落到 Electron `userData` 下的
 *   `data/` —— 否则 append-only 事件流写不进去，重启后索引也重建不了；
 * - 开发态沿用项目根下的 `data/`（已进 `.gitignore`）。
 */
export function resolveDataDir(options: {
  /** `LAB_DATA_DIR` */
  fromEnv?: string | undefined;
  /** 是否为打包后的应用 */
  packaged: boolean;
  /** Electron `userData` 目录 */
  userDataDir?: string | undefined;
  /** 项目根 */
  projectRoot: string;
}): string {
  const fromEnv = options.fromEnv?.trim();
  if (fromEnv) return resolve(fromEnv);
  if (options.packaged) {
    const userData = options.userDataDir?.trim();
    if (userData) return join(resolve(userData), 'data');
  }
  return join(resolve(options.projectRoot), 'data');
}
