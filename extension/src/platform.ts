// Browser namespace shim. Chrome MV3 and Firefox both return promises from the
// extension APIs we use, so we expose one object typed with @types/chrome.
declare const __TARGET__: "chrome" | "firefox";
export const TARGET: "chrome" | "firefox" = __TARGET__;
export const IS_FIREFOX = TARGET === "firefox";

const g = globalThis as unknown as { browser?: typeof chrome; chrome?: typeof chrome };
export const ext: typeof chrome = (g.browser ?? g.chrome)!;

export function browserName(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  return "Browser";
}

export function osName(): string {
  const ua = navigator.userAgent;
  if (/Windows/.test(ua)) return "Windows";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return "unknown OS";
}

export function defaultDeviceName(): string {
  return `${browserName()} on ${osName()}`;
}
