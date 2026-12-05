export const worldIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export function folderError(name: string) {
  if (!worldIdPattern.test(name)) return "请用小写字母或数字开头，可包含连字符和下划线，最多 64 个字符。";
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(name)) return "这是系统保留的名称，请换一个。";
  return "";
}
