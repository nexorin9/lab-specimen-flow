/**
 * 院内检验项目代码字典。
 *
 * 这一份字典解决的是「回报的项目代码在不在本院字典里」这个问题：
 * 回报项目代码写错（`POT` 写成血钾、`K ` 多个尾随空格）时，
 * 字典说不上话就没法判断，只能等人工核对。
 *
 * **口径说明（重要）**：
 * 本字典是**占位口径**，按金标准样例里出现的常见项目整理，
 * 不是本院真实项目字典（院内真实字典来自 HIS/LIS 维护，见
 * `tests/gold/ANNOTATION.md` §8 待确认口径 #4）。
 * 院内接入后应整体替换本表，或从配置注入 —— 空字典表示**不做该项判定**，
 * 不把「字典没有」误判成「代码非法」。
 */

/** 项目代码 → 院内叫法 */
export type TestCodeDictionary = Readonly<Record<string, string>>;

/** 占位字典：常见生化 / 血液常规项目 */
export const DEFAULT_TEST_CODES: TestCodeDictionary = Object.freeze({
  K: '血钾',
  NA: '血钠',
  CL: '血氯',
  CA: '血钙',
  GLU: '葡萄糖',
  CREA: '肌酐',
  UREA: '尿素',
  UA: '尿酸',
  TBIL: '总胆红素',
  ALT: '丙氨酸氨基转移酶',
  AST: '天门冬氨酸氨基转移酶',
  ALB: '白蛋白',
  WBC: '白细胞',
  RBC: '红细胞',
  HGB: '血红蛋白',
  PLT: '血小板',
  CRP: 'C反应蛋白',
  PCT: '降钙素原',
  AMY: '淀粉酶',
  LIP: '脂肪酶',
  PT: '凝血酶原时间',
  APTT: '活化部分凝血活酶时间',
  TSH: '促甲状腺激素',
  HBA1C: '糖化血红蛋白',
  LAC: '乳酸',
});

/** 字典是否为空（空字典 → 不做「代码是否合法」的判定） */
export function isEmptyDictionary(dictionary: TestCodeDictionary | undefined): boolean {
  if (!dictionary) return true;
  return Object.keys(dictionary).length === 0;
}

/**
 * 代码是否在字典内。
 *
 * 比对的是**原样代码**（不 trim、不做大小写折叠）：
 * 带尾随空格的 `K ` 与 `K` 是两个不同的代码 —— 前者是坏了的写法，
 * 正是要抓出来的那类问题，trim 掉就抓不住了。
 */
export function isKnownTestCode(code: string, dictionary: TestCodeDictionary): boolean {
  if (isEmptyDictionary(dictionary)) return true;
  return Object.prototype.hasOwnProperty.call(dictionary, code);
}

/** 字典里这个代码的院内叫法（没有则回显原值） */
export function testCodeName(code: string, dictionary: TestCodeDictionary): string {
  return dictionary[code] ?? code;
}

/**
 * 找「同一项目的另一种写法」的基准代码。
 *
 * 现场最常见的一种项目写错：`K2` 与 `K` 是同一个项目（血钾），
 * 只是多打了后缀；`POT` 则完全不是本院的写法（血钾在本院是 `K`）。
 * 判据：把代码尾部**连续的字母或数字**去掉后，剩下的前缀命中字典。
 *
 * 尾随空白**不算**后缀 —— `K ` 的毛病正是那个空格，去掉它就等于替它掩盖了问题。
 */
export function findBaseTestCode(code: string, dictionary: TestCodeDictionary): string | null {
  if (isEmptyDictionary(dictionary)) return null;
  for (let length = code.length - 1; length >= 1; length -= 1) {
    const suffix = code.slice(length);
    if (!/^[A-Za-z0-9]+$/.test(suffix)) continue;
    const prefix = code.slice(0, length);
    if (Object.prototype.hasOwnProperty.call(dictionary, prefix)) return prefix;
  }
  return null;
}
