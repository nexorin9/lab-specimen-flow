/**
 * 出包包装（electron-builder 启动器）。
 *
 * 为什么不让 `npm run package` 直接调 electron-builder：出包要下两样东西
 * —— Electron 运行时包（约 100MB/平台）与打包器自身的二进制（NSIS、
 * winCodeSign 等）。默认都从 GitHub Releases 拉，**国内下载只有十几 KB/s**，
 * 一个包要等两小时，验收根本没法做。
 *
 * 所以这里默认指向 npmmirror（国内镜像，实测 1–2 MB/s）：
 *
 * | 环境变量 | 作用 |
 * |----------|------|
 * | `ELECTRON_MIRROR` | Electron 运行时包镜像 |
 * | `ELECTRON_BUILDER_BINARIES_MIRROR` | 打包器二进制（NSIS / winCodeSign）镜像 |
 *
 * 两个变量**都只在没设过时才填默认值** —— 信息科若有自己的内网镜像，
 * 设了环境变量就以他们的为准。
 *
 * **完全离线的机器**（连不上任何镜像）：直接用本地已装好的 Electron，
 * 不下载任何东西：
 *
 * ```bash
 * npm run package -- --config.electronDist=node_modules/electron/dist
 * ```
 *
 * （`node_modules/electron/dist` 里就是本机平台对应的那份 Electron；
 * 跨平台/跨架构出包时不能用这个办法。）
 *
 * 用法：`node scripts/package.mjs [electron-builder 的参数]`
 * 例：`node scripts/package.mjs --mac` / `--win` / `--mac --arm64`
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 默认镜像（环境变量已设则不动） */
const DEFAULT_ENV = {
  ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
};

const env = { ...process.env };
for (const [key, value] of Object.entries(DEFAULT_ENV)) {
  if (!env[key] || env[key].trim() === '') env[key] = value;
}

const builderBin = join(projectRoot, 'node_modules', '.bin', 'electron-builder');
if (!existsSync(builderBin)) {
  console.error('缺少 electron-builder：请先在项目目录执行 npm install');
  process.exit(1);
}

/**
 * 清掉上一次出包留下的 DMG 挂载点残留。
 *
 * macOS 出 dmg 时会把磁盘映像挂到 `/Volumes/<标题>`，做完不一定会把挂载点
 * 目录收干净。残留目录会让**下一个** dmg 构建的 `hdiutil detach` 失败
 * （"resource busy / 不是设备"），于是第二个架构的 dmg 直接中止 ——
 * 表现就是「arm64 出了、x64 没出」。出包前先扫一遍 `/Volumes`，
 * 把本产品的残留挂载点摘掉。
 */
function cleanStaleDmgMounts() {
  const volumesDir = '/Volumes';
  let entries;
  try {
    entries = readdirSync(volumesDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('检验标本流转与回传系统')) continue;
    const mountPath = join(volumesDir, name);
    try {
      execFileSync('hdiutil', ['detach', '-quiet', mountPath], { stdio: 'ignore' });
    } catch {
      /* 没挂着就算了 */
    }
    try {
      rmSync(mountPath, { recursive: true, force: true });
      console.log(`清理残留挂载点：${mountPath}`);
    } catch {
      /* 摘不掉就跳过，不影响出包 */
    }
  }
}

/**
 * 按架构出包：把配置里的目标按架构过滤后写成一份临时配置交给 electron-builder。
 *
 * 为什么不用命令行 `--arm64`：配置里 `mac.target` 已经把架构写死成
 * `["arm64", "x64"]`，命令行架构参数**不会**覆盖它 —— 一次调用仍会连着出两个
 * 架构的包。而 macOS 的 dmg 构建会把磁盘映像挂到 `/Volumes/<标题>`，
 * 同一进程里连着出两个 dmg 时，第二个会因为上一个的挂载点没摘干净而中止
 * （`hdiutil detach` 失败 → 整个构建报错退出）。
 *
 * 所以：**一个架构一次调用**，每个架构独立进程、独立挂载点，
 * 加上开跑前清一次残留，两个架构就能稳定都出得来。
 *
 * @param {string} arch 目标架构（arm64 / x64）
 * @returns {string[]} 要追加给 electron-builder 的参数
 */
function archScopedArgs(arch) {
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  const build = structuredClone(pkg.build ?? {});
  for (const platform of ['mac', 'win']) {
    const targets = build[platform]?.target;
    if (!Array.isArray(targets)) continue;
    build[platform].target = targets
      .map((target) => ({ ...target, arch: (target.arch ?? []).filter((item) => item === arch) }))
      .filter((target) => target.arch.length > 0);
  }
  const outDir = join(projectRoot, 'release');
  mkdirSync(outDir, { recursive: true });
  const configPath = join(outDir, `electron-builder.${arch}.json`);
  writeFileSync(configPath, `${JSON.stringify(build, null, 2)}\n`, 'utf8');
  return ['--config', configPath];
}

const rawArgs = process.argv.slice(2);
const archArg = rawArgs.find((item) => item.startsWith('--arch='));
const arch = archArg ? archArg.slice('--arch='.length) : null;
const args = ['--publish', 'never', ...rawArgs.filter((item) => item !== archArg)];
if (arch) args.push(...archScopedArgs(arch));
console.log(
  `出包：electron-builder ${args.join(' ')}${arch ? `（仅 ${arch}）` : ''}（Electron 镜像 ${env.ELECTRON_MIRROR}）`,
);

cleanStaleDmgMounts();

const child = spawn(builderBin, args, { cwd: projectRoot, stdio: 'inherit', env });

/**
 * 出包成功后写一份 `SHA256SUMS.txt`。
 *
 * 离线包靠 U 盘 / 内网共享盘传，**拷坏了是常事**。装机前对一遍哈希，
 * 对不上就别装 —— 装到一半失败比不装更麻烦。
 */
function writeChecksums() {
  const outDir = join(projectRoot, 'release');
  if (!existsSync(outDir)) return;
  const artifacts = readdirSync(outDir).filter((name) =>
    /\.(dmg|zip|exe)$/i.test(name) && !name.endsWith('.blockmap'),
  );
  if (artifacts.length === 0) return;
  const lines = artifacts
    .sort()
    .map((name) => {
      const buffer = readFileSync(join(outDir, name));
      const hash = createHash('sha256').update(buffer).digest('hex');
      return `${hash}  ${name}`;
    });
  writeFileSync(join(outDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
  console.log(`校验清单：release/SHA256SUMS.txt（${artifacts.length} 个安装包）`);
}

child.on('exit', (code) => {
  if ((code ?? 0) === 0) {
    try {
      writeChecksums();
    } catch (error) {
      console.error(`校验清单写入失败：${error?.message ?? String(error)}`);
    }
  }
  process.exit(code ?? 0);
});
