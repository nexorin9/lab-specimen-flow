#!/usr/bin/env node
/**
 * 由 design-system/tokens.css 生成 design-system/tokens.json。
 *
 * 为什么要生成器：tokens.css 是唯一真源，手写一份 JSON 必然漂移。
 * 本脚本解析 `:root` 块里的自定义属性，按小节标题分组输出 W3C 风格的
 * `{ "$value": ..., "$type": ... }` 结构。改令牌只改 CSS，然后跑：
 *
 *   node scripts/build-tokens.mjs            # 生成
 *   node scripts/build-tokens.mjs --check    # 校验 JSON 与 CSS 是否同步（CI 用）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS_PATH = join(ROOT, 'design-system', 'tokens.css');
const JSON_PATH = join(ROOT, 'design-system', 'tokens.json');

/** 推断令牌类型：颜色 / 尺寸 / 时长 / 字符串。 */
function inferType(value) {
  const v = value.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)) return 'color';
  if (/^rgba?\(/i.test(v)) return 'color';
  if (/^[-\d.]+m?s$/.test(v)) return 'duration';
  if (/^[-\d.]+(px|rem|em|vh|vw|%)$/.test(v)) return 'dimension';
  if (/^cubic-bezier\(/.test(v) || /^ease/.test(v)) return 'cubicBezier';
  return 'string';
}

/** 去掉 var() 引用外的包装，得到可读的值。 */
function normalizeValue(value) {
  return value.trim().replace(/\s+/g, ' ');
}

function parseTokens(css) {
  const sections = {};
  let current = 'uncategorized';
  // 按 /* === 标题 === */ 切小节，再在每小节里取 --name: value;
  const sectionRe = /\/\*\s*===\s*(.+?)\s*===\s*\*\//g;
  const marks = [];
  let m;
  while ((m = sectionRe.exec(css)) !== null) marks.push({ title: m[1], start: m.index, end: m.index + m[0].length });
  if (marks.length === 0) marks.push({ title: current, start: 0, end: css.length });

  for (let i = 0; i < marks.length; i += 1) {
    const from = marks[i].end;
    const to = i + 1 < marks.length ? marks[i + 1].start : css.length;
    const body = css.slice(from, to);
    const title = marks[i].title.replace(/\s*·.*$/, '').trim();
    const bucket = (sections[title] ||= {});
    const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let d;
    while ((d = declRe.exec(body)) !== null) {
      bucket[d[1].replace(/^--/, '')] = normalizeValue(d[2]);
    }
  }
  return sections;
}

function toJson(sections) {
  const out = {
    $schema: 'https://design-tokens.org/schema.json',
    $description:
      '检验标本流转与回传系统设计令牌（由 design-system/tokens.css 生成，请勿手改）。',
  };
  for (const [section, tokens] of Object.entries(sections)) {
    const node = {};
    for (const [name, raw] of Object.entries(tokens)) {
      node[name] = { $value: raw, $type: inferType(raw) };
    }
    if (Object.keys(node).length > 0) out[section] = node;
  }
  return out;
}

const css = readFileSync(CSS_PATH, 'utf8');
const sections = parseTokens(css);
const json = `${JSON.stringify(toJson(sections), null, 2)}\n`;
const tokenCount = Object.values(sections).reduce((n, t) => n + Object.keys(t).length, 0);

if (process.argv.includes('--check')) {
  const current = (() => {
    try {
      return readFileSync(JSON_PATH, 'utf8');
    } catch {
      return '';
    }
  })();
  if (current !== json) {
    console.error(`tokens.json 与 tokens.css 不同步（CSS 侧共 ${tokenCount} 个令牌），请跑 node scripts/build-tokens.mjs`);
    process.exit(1);
  }
  console.log(`tokens.json 与 tokens.css 同步，共 ${tokenCount} 个令牌`);
  process.exit(0);
}

writeFileSync(JSON_PATH, json, 'utf8');
console.log(`已生成 design-system/tokens.json：${tokenCount} 个令牌，${Object.keys(sections).length} 个小节`);
