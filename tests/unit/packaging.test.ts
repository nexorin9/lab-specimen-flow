/**
 * 打包与装机路径的回归（task 51）。
 *
 * 这一组守的是「**离线包在院内真能装起来**」：
 *
 * - electron-builder 配置齐不齐（两个平台目标、图标、产物目录、默认安装目录）；
 * - 脚本链对不对（渲染 → 主进程 → 离线检查 → 打包）；
 * - 图标资产在不在、尺寸够不够（macOS 要 ≥512）；
 * - `.gitignore` 该挡的挡了、不该挡的（qrcode.jpg / assets）没挡；
 * - **打包态的可写路径**：`.env` 与数据目录不能落在只读的 asar 里；
 * - **离线检查真的会拦人**：塞一个公网 CDN 引用进去必须被抓出来。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findEnvFile, resolveDataDir, resolveEnvFileCandidates } from '../../src/main/paths.ts';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  build: Record<string, unknown> & {
    appId: string;
    productName: string;
    artifactName: string;
    directories: { output: string; buildResources: string };
    files: string[];
    extraResources: { from: string; to: string }[];
    mac: { target: { target: string; arch: string[] }[]; icon: string; identity: null };
    win: { target: { target: string; arch: string[] }[]; icon: string; requestedExecutionLevel: string };
    nsis: {
      oneClick: boolean;
      perMachine: boolean;
      allowToChangeInstallationDirectory: boolean;
      installerLanguages: string[];
    };
  };
};

/** 读 PNG 头部的宽高（不引图像库） */
function pngSize(file: string): { width: number; height: number } {
  const buffer = readFileSync(file);
  // PNG 固定布局：8 字节签名 + 4 长度 + 4 "IHDR" + 4 宽 + 4 高
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

describe('打包配置', () => {
  it('应用标识与产物名可读、产物目录落 release/', () => {
    expect(pkg.build.appId).toMatch(/^[a-z0-9.]+$/);
    expect(pkg.build.productName).toBe('检验标本流转与回传系统');
    expect(pkg.build.directories.output).toBe('release');
    // 产物名用 ASCII：中文文件名在内网共享盘与工单系统里容易出岔子
    expect(pkg.build.artifactName).toMatch(/^[A-Za-z0-9\-.${}_]+$/);
    expect(pkg.build.artifactName).not.toMatch(/[一-龥]/);
  });

  it('macOS 与 Windows 两个平台目标都配了', () => {
    const macTargets = pkg.build.mac.target.map((item) => item.target);
    expect(macTargets).toContain('dmg');
    expect(macTargets).toContain('zip');
    const macArches = pkg.build.mac.target.flatMap((item) => item.arch);
    expect(macArches).toContain('arm64');
    expect(macArches).toContain('x64');

    const winTargets = pkg.build.win.target.map((item) => item.target);
    expect(winTargets).toContain('nsis');
    expect(pkg.build.win.target.flatMap((item) => item.arch)).toContain('x64');
    // 未签名包在院内需要放行，不要要求管理员权限
    expect(pkg.build.win.requestedExecutionLevel).toBe('asInvoker');
    expect(pkg.build.mac.identity).toBeNull();
  });

  it('安装目录可改、逐用户安装、中文安装向导', () => {
    expect(pkg.build.nsis.oneClick).toBe(false);
    expect(pkg.build.nsis.allowToChangeInstallationDirectory).toBe(true);
    expect(pkg.build.nsis.perMachine).toBe(false);
    expect(pkg.build.nsis.installerLanguages).toContain('zh_CN');
  });

  it('只把渲染与主进程产物装进包，图标与托盘图标随包分发', () => {
    expect(pkg.build.files).toContain('dist/**/*');
    expect(pkg.build.files.some((pattern) => pattern.includes('node_modules'))).toBe(false);
    const resources = pkg.build.extraResources.map((item) => item.from);
    expect(resources).toContain('assets/tray-icon.png');
    expect(pkg.build.directories.buildResources).toBe('assets');
  });

  it('图标资产在位，macOS 图标 ≥512px', () => {
    const iconPath = join(projectRoot, 'assets', 'icon.png');
    expect(existsSync(iconPath)).toBe(true);
    const size = pngSize(iconPath);
    expect(size.width).toBeGreaterThanOrEqual(512);
    expect(size.height).toBeGreaterThanOrEqual(512);
    expect(existsSync(join(projectRoot, 'assets', 'icon.ico'))).toBe(true);
    expect(existsSync(join(projectRoot, 'assets', 'tray-icon.png'))).toBe(true);
  });
});

describe('脚本链', () => {
  it('打包脚本按 渲染 → 主进程 → 离线检查 → 打包 的顺序串起来', () => {
    const chain = pkg.scripts.package;
    const rendererAt = chain.indexOf('build:renderer');
    const mainAt = chain.indexOf('build:main');
    const offlineAt = chain.indexOf('check:offline');
    const builderAt = chain.indexOf('scripts/package.mjs');
    expect(rendererAt).toBeGreaterThanOrEqual(0);
    expect(mainAt).toBeGreaterThan(rendererAt);
    expect(offlineAt).toBeGreaterThan(mainAt);
    expect(builderAt).toBeGreaterThan(offlineAt);
    // 内网出包：明确不发到任何发布通道（由出包包装统一加 --publish never）
    const wrapper = readFileSync(join(projectRoot, 'scripts', 'package.mjs'), 'utf8');
    expect(wrapper).toContain("'--publish', 'never'");
  });

  it('两个平台的打包脚本与免打包的开发脚本都在', () => {
    expect(pkg.scripts['package:mac']).toContain('--mac');
    expect(pkg.scripts['package:win']).toContain('--win');
    expect(pkg.scripts['package:mac']).toContain('check:offline');
    expect(pkg.scripts['package:win']).toContain('check:offline');
    // 两个 mac 架构各出一次（同一进程连出两个 dmg 会因挂载点残留而中止）
    expect(pkg.scripts['package:mac']).toContain('--arch=arm64');
    expect(pkg.scripts['package:mac']).toContain('--arch=x64');
    expect(pkg.scripts['package:win']).toContain('--arch=x64');
    expect(pkg.scripts.dev).toContain('scripts/dev.mjs');
    expect(pkg.scripts['check:offline']).toContain('check-offline.mjs');
    // 开发态要一条命令能起全栈，不能只起渲染进程
    expect(pkg.scripts.dev).not.toBe('vite');
  });

  it('.gitignore 挡住运行时产物，但不挡 qrcode.jpg 与图标', () => {
    const gitignore = readFileSync(join(projectRoot, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^release\/$/m);
    expect(gitignore).toMatch(/^dist\/$/m);
    expect(gitignore).toMatch(/^data\/$/m);
    // 真正的忽略规则里不能出现 qrcode.jpg（注释里提一句不算）
    const rules = gitignore
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(rules.some((rule) => rule.includes('qrcode.jpg'))).toBe(false);
    expect(rules.some((rule) => rule === 'assets/' || rule === 'assets')).toBe(false);
  });
});

describe('打包态的可写路径', () => {
  it('.env 候选按 显式 → 可执行文件旁 → userData → 项目根 的顺序', () => {
    const candidates = resolveEnvFileCandidates({
      explicit: '/conf/lab.env',
      exeDir: '/opt/app/bin',
      userDataDir: '/home/lab/.config',
      projectRoot: '/opt/app',
    });
    expect(candidates).toEqual([
      '/conf/lab.env',
      '/opt/app/bin/.env',
      '/home/lab/.config/.env',
      '/opt/app/.env',
    ]);
    // 重复路径只留一份
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('候选里没有可执行文件旁与 userData 时回落到项目根', () => {
    const candidates = resolveEnvFileCandidates({ projectRoot: '/opt/app' });
    expect(candidates).toEqual(['/opt/app/.env']);
  });

  it('findEnvFile 挑第一个真实存在的文件，没有就返回 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-env-'));
    try {
      const real = join(dir, '.env');
      writeFileSync(real, 'LAB_LIS_BASE_URL=\n', 'utf8');
      const found = findEnvFile([join(dir, 'missing.env'), real]);
      expect(found.path).toBe(real);
      const none = findEnvFile([join(dir, 'missing.env')]);
      expect(none.path).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('打包态的数据目录落到 userData，不落只读的 asar', () => {
    const packaged = resolveDataDir({
      packaged: true,
      userDataDir: '/home/lab/.config/app',
      projectRoot: '/opt/app/resources/app.asar',
    });
    expect(packaged).toBe('/home/lab/.config/app/data');
    // 显式指定时一律用它
    expect(
      resolveDataDir({
        fromEnv: '/data/lab',
        packaged: true,
        userDataDir: '/home/lab/.config/app',
        projectRoot: '/opt/app/resources/app.asar',
      }),
    ).toBe('/data/lab');
    // 开发态仍在项目根下
    expect(resolveDataDir({ packaged: false, projectRoot: '/opt/app' })).toBe('/opt/app/data');
  });
});

describe('离线检查', () => {
  it('扫描现有产物与源码：没有公网 CDN / 联网字体引用', () => {
    const output = execFileSync(
      process.execPath,
      [join(projectRoot, 'scripts', 'check-offline.mjs'), 'src/ui', 'dist'],
      { cwd: projectRoot, encoding: 'utf8' },
    );
    expect(output).toContain('离线自检通过');
  });

  it('塞进一个公网字体引用就会被拦下来（退出码 1 + 指到文件行号）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-cdn-'));
    try {
      writeFileSync(
        join(dir, 'app.css'),
        'body { font-family: "Inter", sans-serif; }\n@import url("https://fonts.googleapis.com/css2?family=Inter");\n',
        'utf8',
      );
      let failed = false;
      let stderr = '';
      try {
        execFileSync(process.execPath, [join(projectRoot, 'scripts', 'check-offline.mjs'), dir], {
          cwd: projectRoot,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (error) {
        failed = true;
        stderr = String((error as { stderr?: string }).stderr ?? '');
      }
      expect(failed).toBe(true);
      expect(stderr).toContain('fonts.googleapis.com');
      expect(stderr).toContain('app.css');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HTML 里的绝对外链也算违规', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-cdn-'));
    try {
      writeFileSync(
        join(dir, 'index.html'),
        '<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/x.js"></script></head><body></body></html>\n',
        'utf8',
      );
      let stderr = '';
      let failed = false;
      try {
        execFileSync(process.execPath, [join(projectRoot, 'scripts', 'check-offline.mjs'), dir], {
          cwd: projectRoot,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (error) {
        failed = true;
        stderr = String((error as { stderr?: string }).stderr ?? '');
      }
      expect(failed).toBe(true);
      expect(stderr).toContain('cdn.jsdelivr.net');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('装机文档', () => {
  it('docs/install.md 覆盖了院内装机的六步与离线注意事项', () => {
    const doc = readFileSync(join(projectRoot, 'docs', 'install.md'), 'utf8');
    for (const section of [
      '## 2. 离线包里有什么',
      '## 3. 安装',
      '## 4. 配置环境变量',
      '## 5. 放行采集端口',
      '## 6. 指向仪器导出投递目录',
      '## 7. 启动与自检',
      '## 8. 离线环境的注意事项',
      '## 9. 常见安装问题',
    ]) {
      expect(doc).toContain(section);
    }
    // 自检入口要写清楚怎么跑
    expect(doc).toContain('--doctor');
    // 出包的两条路子：镜像下载 与 完全离线用本地 electron
    expect(doc).toContain('ELECTRON_MIRROR');
    expect(doc).toContain('electronDist=node_modules/electron/dist');
    // 不许把上游开源项目名写进装机文档
    expect(doc).not.toMatch(/tygo|openapi|model-prices/i);
  });
});

describe('出包包装与校验清单', () => {
  it('package.mjs 设了两个镜像环境变量（已设过的不覆盖）', () => {
    const script = readFileSync(join(projectRoot, 'scripts', 'package.mjs'), 'utf8');
    expect(script).toContain('ELECTRON_MIRROR');
    expect(script).toContain('ELECTRON_BUILDER_BINARIES_MIRROR');
    expect(script).toContain("if (!env[key] || env[key].trim() === '') env[key] = value;");
    expect(script).toContain('SHA256SUMS.txt');
  });

  it('产品名同时写在顶层（Electron userData 目录名）与打包配置里', () => {
    const raw = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
      productName: string;
      build: { productName: string; electronDownload: { mirror: string } };
    };
    expect(raw.productName).toBe('检验标本流转与回传系统');
    expect(raw.build.productName).toBe(raw.productName);
    // 下载源指向镜像，避免直连 GitHub 只有十几 KB/s
    expect(raw.build.electronDownload.mirror).toMatch(/^https?:\/\//);
  });

  it('出包后写出的 SHA256SUMS.txt 与实际安装包对得上', () => {
    const sumsPath = join(projectRoot, 'release', 'SHA256SUMS.txt');
    if (!existsSync(sumsPath)) return; // 没出包时跳过
    const lines = readFileSync(sumsPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const [hash, name] = line.split(/\s+/);
      const file = join(projectRoot, 'release', name);
      expect(existsSync(file)).toBe(true);
      expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(hash);
    }
  });
});
