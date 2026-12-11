// Stand-in for the extension's platform.ts in the web client: the shared modules only need
// storage.local, which here is localStorage (one JSON value per key).
export const TARGET = "web" as const;
export const IS_FIREFOX = /Firefox\//.test(navigator.userAgent);

type Listener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;
const listeners = new Set<Listener>();
const PREFIX = "selfpush:";

const local = {
  async get(keys: string | string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const k of typeof keys === "string" ? [keys] : keys) {
      const v = localStorage.getItem(PREFIX + k);
      if (v !== null) out[k] = JSON.parse(v);
    }
    return out;
  },
  async set(items: Record<string, unknown>): Promise<void> {
    const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
    for (const [k, v] of Object.entries(items)) {
      const old = localStorage.getItem(PREFIX + k);
      if (v === undefined) localStorage.removeItem(PREFIX + k);
      else localStorage.setItem(PREFIX + k, JSON.stringify(v));
      changes[k] = { oldValue: old === null ? undefined : JSON.parse(old), newValue: v };
    }
    for (const l of listeners) l(changes, "local");
  },
  async remove(keys: string | string[]): Promise<void> {
    for (const k of typeof keys === "string" ? [keys] : keys) localStorage.removeItem(PREFIX + k);
  },
};

// Other tabs of the web client see changes through the storage event.
if (typeof addEventListener === "function") addEventListener("storage", (e: StorageEvent) => {
  if (!e.key?.startsWith(PREFIX)) return;
  const k = e.key.slice(PREFIX.length);
  const parse = (v: string | null) => (v === null ? undefined : JSON.parse(v));
  for (const l of listeners) l({ [k]: { oldValue: parse(e.oldValue), newValue: parse(e.newValue) } }, "local");
});

export const ext = {
  storage: {
    local,
    onChanged: { addListener: (l: Listener) => listeners.add(l), removeListener: (l: Listener) => listeners.delete(l) },
  },
} as unknown as typeof chrome;

export function browserName(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return "Safari";
  if (/Chrome\//.test(ua)) return "Chrome";
  return "Browser";
}

export function osName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return "iOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return "unknown OS";
}

export function defaultDeviceName(): string {
  return `${browserName()} (web) on ${osName()}`;
}
