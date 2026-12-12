/**
 * 离线自检：构建产物里不许出现公网 CDN / 联网字体。
 *
 * 院内装机是**内网 + 离线**的：机器出不去公网，任何指向 CDN 的引用都会在
 * 现场变成「界面空一半」「字体掉成宋体」「图标一片空白」，而且往往在验收
 * 当天才发现。所以这条检查在打包前跑，命中即失败。
 *
 * 查三类东西：
 *
 * 1. **已知 CDN 域名**——fonts.googleapis.com / fonts.gstatic.com /
 *    cdn.jsdelivr.net / unpkg.com / cdnjs.cloudflare.com / ajax.googleapis.com /
 *    staticfile.org / bootcdn.net；
 * 2. **HTML 里的绝对外链**——`<script src="http…">` / `<link href="http…">`；
 * 3. **CSS 里的联网引用**——`@import url(http…)` 与 `url(http…)` 写的字体。
 *
 * 注意：`https://lis.internal.example` 这类**配置占位地址**不算违规 ——
 * 那是运行时由院内环境变量填的真地址，代码里只有占位符。这里只判「
 * 浏览器会自动去拉的静态资源」。
 *
 * 用法：`node scripts/check-offline.mjs [目录…]`（默认扫 `dist` 与 `release`，
 * 目录不存在就跳过；一个都没扫到时扫 `src/ui` 源码目录）。
 * 退出码：0 = 干净；1 = 有违规（逐条打印 文件:行号）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 已知公网 CDN / 联网字体域名 */
const CDN_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'ajax.googleapis.com',
  'staticfile.org',
  'bootcdn.net',
  'npm.elemecdn.com',
  'cdn.bootcdn.net',
];

/** 扫哪些扩展名 */
const SCAN_EXT = new Set(['.html', '.css', '.js', '.mjs', '.cjs', '.json', '.svg']);

/**
 * Electron 运行时的自带文件（许可证文本里全是外链，但那是**法务文本**，
 * 不是应用会去拉的资源）。跳过它们，否则每个包都会报一堆假阳性。
 */
const RUNTIME_FILE_SKIP = /^(LICENSES|LICENSE|LEGAL|AUTHORS|NOTICE|CHANGELOG)/i;

/** 目录里要跳过的（构建缓存与依赖树，不是本产品产物） */
const SKIP_DIRS = new Set(['node_modules', '.git', '.vite', 'locales', 'swiftshader']);

/** 匹配 HTML 绝对外链 */
const HTML_EXTERNAL = /(?:src|href)\s*=\s*["']https?:\/\/[^"']+["']/gi;
/** 匹配 CSS 联网引用 */
const CSS_EXTERNAL = /@import\s+(?:url\()?["']?https?:\/\/[^"')]+/gi;
const CSS_URL_EXTERNAL = /url\(\s*["']?https?:\/\/[^"')]+/gi;

/**
 * 文件路径展示：项目内显示相对路径，项目外显示绝对路径。
 *
 * @param {string} full 文件绝对路径
 * @returns {string}
 */
function displayPath(full) {
  return full.startsWith(`${projectRoot}/`) ? full.slice(projectRoot.length + 1) : full;
}

/**
 * 扫一个目录，返回违规列表。
 *
 * @param {string} root 目录绝对路径
 * @returns {{file: string, line: number, text: string, kind: string}[]}
 */
export function scanDirectory(root) {
  const violations = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (RUNTIME_FILE_SKIP.test(entry.name)) continue;
      if (extname(entry.name) === '.asar') {
        // app.asar 是应用自己的全部文件拼起来的归档：按字节扫一遍，
        // 里面出现 CDN 域名就是应用代码在往外链
        let buffer;
        try {
          buffer = readFileSync(full);
        } catch {
          continue;
        }
        const haystack = buffer.toString('latin1');
        for (const host of CDN_HOSTS) {
          const at = haystack.indexOf(host);
          if (at >= 0) {
            violations.push({
              file: displayPath(full),
              line: 1,
              text: `归档内含公网域名 ${host}（字节偏移 ${at}）`,
              kind: 'app.asar 内的公网引用',
            });
          }
        }
        continue;
      }
      if (!SCAN_EXT.has(extname(entry.name))) continue;
      let text;
      try {
        text = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        for (const host of CDN_HOSTS) {
          if (line.includes(host)) {
            violations.push({
              file: displayPath(full),
              line: index + 1,
              text: line.trim().slice(0, 160),
              kind: `CDN 域名 ${host}`,
            });
          }
        }
        if (extname(entry.name) === '.html') {
          for (const match of line.matchAll(HTML_EXTERNAL)) {
            violations.push({
              file: displayPath(full),
              line: index + 1,
              text: match[0].slice(0, 160),
              kind: 'HTML 绝对外链',
            });
          }
        }
        if (extname(entry.name) === '.css') {
          for (const pattern of [CSS_EXTERNAL, CSS_URL_EXTERNAL]) {
            for (const match of line.matchAll(pattern)) {
              violations.push({
                file: displayPath(full),
                line: index + 1,
                text: match[0].slice(0, 160),
                kind: 'CSS 联网引用',
              });
            }
          }
        }
      });
    }
  };
  walk(root);
  return violations;
}

/** 默认要扫的目录：产物优先，没有产物就扫源码 */
export function defaultTargets() {
  const preferred = ['dist', 'release'];
  const existing = preferred.filter((dir) => {
    try {
      return statSync(join(projectRoot, dir)).isDirectory();
    } catch {
      return false;
    }
  });
  return existing.length > 0 ? existing : ['src/ui'];
}

export function main(argv) {
  const targets = argv.length > 0 ? argv : defaultTargets();
  const violations = [];
  for (const target of targets) {
    const root = resolve(projectRoot, target);
    violations.push(...scanDirectory(root));
  }
  if (violations.length > 0) {
    console.error(`离线自检不通过：发现 ${violations.length} 处公网引用`);
    for (const item of violations) {
      console.error(`  ${item.file}:${item.line} · ${item.kind} · ${item.text}`);
    }
    return 1;
  }
  console.log(`离线自检通过：${targets.join('、')} 内无公网 CDN / 联网字体引用`);
  return 0;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
