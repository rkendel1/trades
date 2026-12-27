/** Structured logs: one JSON object per line on stdout. Never pass a credential to it. */
type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.GATEWAY_LOG_LEVEL as Level) ?? "info"] ?? 20;

/** Field names whose values are never printed, whatever the caller passes. */
const SECRET = /key|secret|token|authorization|password/i;

let write: (line: string) => void = (line) => void process.stdout.write(line);
/** Send log lines elsewhere (tests, a log shipper). */
export function setLogWriter(w: (line: string) => void) {
  write = w;
}

export function log(level: Level, event: string, fields: Record<string, unknown> = {}) {
  if (order[level] < threshold) return;
  const safe = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, SECRET.test(k) ? "[redacted]" : v]));
  write(`${JSON.stringify({ t: new Date().toISOString(), level, event, ...safe })}\n`);
}
