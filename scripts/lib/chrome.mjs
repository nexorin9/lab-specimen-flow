import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 找一个可用的 Chromium 实现。
 *
 * 查找顺序：CHROME_PATH 环境变量 → Playwright 缓存里的 Chromium →
 * 系统安装的 Chrome / Chromium。找不到就返回 null，由调用方明确报错退出，
 * 不静默跳过（截图是「实测证据」，缺失必须显式暴露）。
 */
export function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;

  const pwRoot = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(pwRoot)) {
    for (const dir of readdirSync(pwRoot)) {
      if (!dir.startsWith('chromium')) continue;
      for (const candidate of [
        join(pwRoot, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        join(pwRoot, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        join(pwRoot, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(pwRoot, dir, 'chrome-linux', 'chrome'),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * 用 headless Chromium 截一张图。
 *
 * 注意：chromium 的 headless 模式在截完图后**不一定自己退出**（尤其是页面
 * 走了本机 http 服务时），所以这里盯住 stderr 里的「bytes written to file」
 * 这一行作为「已写盘」的信号，写完就主动结束进程，而不是干等它退出。
 */
export function captureScreenshot(chromePath, url, outPath, width, height, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      chromePath,
      [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        // 给页面一段虚拟时间：界面要等快照取回来才出清单行，
        // 不给这段时间截到的会是加载态（那也是一个真实状态，但不是主屏）。
        '--virtual-time-budget=4000',
        `--window-size=${width},${height}`,
        `--screenshot=${outPath}`,
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        proc.kill('SIGKILL');
      } catch {
        /* 进程可能已退出 */
      }
      if (error) reject(error);
      else resolve(outPath);
    };

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('bytes written to file')) finish();
    });
    proc.on('error', (err) => finish(err));
    proc.on('exit', (code) => {
      if (settled) return;
      if (code === 0) finish();
      else finish(new Error(`chromium 退出码 ${code}：${stderr.slice(-400)}`));
    });

    timer = setTimeout(
      () => finish(new Error(`截图超时（${width}x${height}）：${stderr.slice(-400)}`)),
      timeoutMs,
    );
  });
}
