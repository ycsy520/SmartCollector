import type { ClipboardReadError } from "./events";

export function clipboardDraftIssue(
  text: string | null,
  readError?: ClipboardReadError,
): string | null {
  if (readError) {
    switch (readError) {
      case "occupied":
        return "剪贴板正被其他程序占用，请稍后重试";
      case "unsupported":
        return "当前系统不支持读取这个剪贴板";
      case "conversion":
      case "unknown":
        return "暂时无法读取剪贴板文本，请重试";
    }
  }
  if (text === null) {
    return "剪贴板里没有可读取的文本；图片请在输入框里 Ctrl+V 收集";
  }
  if (!text.trim()) return "剪贴板是空白的";
  return null;
}
