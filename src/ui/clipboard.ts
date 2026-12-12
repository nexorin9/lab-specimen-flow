/**
 * 复制到剪贴板。
 *
 * 详情面板里的**失败证据句**是要直接粘给厂商工程师的 ——
 * 「复制」不是装饰，它省掉的是「框选 → 复制 → 粘贴」这三步，
 * 而且最怕的是复制到一半少截一句：证据句少一个字，厂商就得多问一轮。
 *
 * 两条纪律：
 *
 * 1. **复制的是原文，一个字不改** —— 不截断、不加前缀、不换行重排；
 * 2. **剪贴板不可用时不静默失败**：返回 false，由界面给出「复制失败，请手动选中」，
 *    不假装复制成功了。
 */

/** 剪贴板写入器（测试可注入） */
export type ClipboardWriter = (text: string) => void | Promise<void>;

interface ClipboardHost {
  navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } };
}

/**
 * 复制一段文本。
 *
 * 成功返回 true；剪贴板不可用或写入失败返回 false（**不抛错** ——
 * 复制失败不该打断组长看证据的正事）。
 */
export async function copyText(text: string, writer?: ClipboardWriter): Promise<boolean> {
  if (writer) {
    try {
      await writer(text);
      return true;
    } catch {
      return false;
    }
  }

  const host = globalThis as ClipboardHost;
  const write = host.navigator?.clipboard?.writeText;
  if (typeof write !== 'function') return false;

  try {
    await write.call(host.navigator?.clipboard, text);
    return true;
  } catch {
    return false;
  }
}
