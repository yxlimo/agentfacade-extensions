// MCP 服务器清单：网关路径、报文校验、宿主名清洗、同步状态机与轮询都在这一层。
// hosts 只拿到归一后的 McpServerSpec[]，不认识网关报文；同步的「变了才 apply」与模型目录同理收在 core，
// 否则每个宿主各写一份，写法一歪就会每轮重复注册。

import { gatewayUrl, DEFAULT_TIMEOUT_MS, type FetchOptions, type ResolvedGateway } from "./gateway.ts";
import { resolveRefreshMs, refreshEnvNames, type PollerTimers } from "./poll.ts";

export interface McpServerSpec {
  readonly id: string;
  readonly name: string;
  readonly endpoint: string;
  readonly transport: "streamable-http";
}

export interface NamedMcpServerSpec extends McpServerSpec {
  readonly hostName: string;
}

export function mcpServersUrl(gateway: string): string {
  return gatewayUrl(gateway, "/v1/mcp/servers");
}

export function mcpServerUrl(gateway: string, server: Pick<McpServerSpec, "endpoint">): string {
  return gatewayUrl(gateway, server.endpoint);
}

export type McpListResult =
  | { ok: true; servers: McpServerSpec[] }
  | { ok: false; cancelled: boolean; error: string };

export async function fetchMcpServers(gateway: string, options: FetchOptions = {}): Promise<McpListResult> {
  const url = mcpServersUrl(gateway);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = options.fetchImpl ?? fetch;
  if (options.signal?.aborted) return { ok: false, cancelled: true, error: `${url} cancelled` };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onOuterAbort);
  const fail = (message: string): McpListResult =>
    timedOut
      ? { ok: false, cancelled: false, error: `${url} timed out after ${timeoutMs}ms` }
      : { ok: false, cancelled: false, error: message };
  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    const response = await run(url, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) return fail(`${url} answered HTTP ${response.status}`);
    const payload: unknown = await response.json().catch(() => undefined);
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return fail(`${url} returned an invalid MCP server list response (not a JSON object)`);
    }
    const data = (payload as Record<string, unknown>).data;
    if (!Array.isArray(data)) return fail(`${url} returned an invalid MCP server list response (no "data" list)`);
    const servers: McpServerSpec[] = [];
    for (let i = 0; i < data.length; i++) {
      const item: unknown = data[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        return fail(`invalid MCP server list: entry ${i} is not an object`);
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || rec.id === "") {
        return fail(`invalid MCP server list: entry ${i} has no non-empty "id"`);
      }
      if (typeof rec.name !== "string") {
        return fail(`invalid MCP server list: entry ${i} ("${rec.id}") has no string "name"`);
      }
      if (typeof rec.endpoint !== "string" || !rec.endpoint.startsWith("/")) {
        return fail(`invalid MCP server list: entry ${i} ("${rec.id}") has an "endpoint" not starting with "/"`);
      }
      if (rec.transport !== "streamable-http") {
        return fail(`invalid MCP server list: entry ${i} ("${rec.id}") has unsupported "transport" ${JSON.stringify(rec.transport)}`);
      }
      servers.push({ id: rec.id, name: rec.name, endpoint: rec.endpoint, transport: "streamable-http" });
    }
    return { ok: true, servers };
  } catch (error) {
    if (timedOut) return fail(`${url} timed out after ${timeoutMs}ms`);
    if (options.signal?.aborted) return { ok: false, cancelled: true, error: `${url} cancelled` };
    return fail(`${url} unreachable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

const MAX_HOST_NAME = 32;

export function assignMcpServerNames(servers: readonly McpServerSpec[]): NamedMcpServerSpec[] {
  const sorted = [...servers].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const used = new Set<string>();
  const keyOf = (name: string): string => name.toLowerCase().replace(/-/g, "_");
  const result: NamedMcpServerSpec[] = [];
  for (const server of sorted) {
    let base = server.name.replace(/[^A-Za-z0-9_-]/g, "_");
    if (base === "") base = "mcp";
    base = base.slice(0, MAX_HOST_NAME);
    let candidate = base;
    let n = 2;
    while (used.has(keyOf(candidate))) {
      const suffix = `_${n}`;
      candidate = `${base.slice(0, MAX_HOST_NAME - suffix.length)}${suffix}`;
      n++;
    }
    used.add(keyOf(candidate));
    result.push({ ...server, hostName: candidate });
  }
  return result;
}

export type McpRefreshResult =
  | { ok: true; changed: boolean; servers: readonly McpServerSpec[] }
  | { ok: false; cancelled: boolean; error: string };

export interface McpSync {
  readonly applied: readonly McpServerSpec[];
  refresh(signal?: AbortSignal): Promise<McpRefreshResult>;
}

export interface CreateMcpSyncOptions {
  resolveGateway(): ResolvedGateway;
  fetchOptions?: Omit<FetchOptions, "signal">;
  apply(servers: readonly NamedMcpServerSpec[]): void | Promise<void>;
  log?(message: string): void;
}

function signature(servers: readonly McpServerSpec[]): string {
  const sorted = [...servers].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify(sorted.map((s) => [s.id, s.name, s.endpoint, s.transport]));
}

export function createMcpSync(options: CreateMcpSyncOptions): McpSync {
  let applied: readonly McpServerSpec[] = [];
  let appliedSig: string | null = null;
  let prevById: ReadonlyMap<string, McpServerSpec> | null = null;
  const sync: McpSync = {
    get applied() {
      return applied;
    },
    async refresh(signal?: AbortSignal): Promise<McpRefreshResult> {
      const resolved = options.resolveGateway();
      if (!resolved.ok) return { ok: false, cancelled: false, error: resolved.error };
      const listed = await fetchMcpServers(resolved.gateway, { ...options.fetchOptions, signal });
      if (!listed.ok) return { ok: false, cancelled: listed.cancelled, error: listed.error };
      const sorted = [...listed.servers].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const sig = signature(sorted);
      const isFirst = appliedSig === null;
      const changed = isFirst || sig !== appliedSig;
      if (!changed) return { ok: true, changed: false, servers: applied };
      const named = assignMcpServerNames(sorted);
      try {
        await options.apply(named);
      } catch (error) {
        return { ok: false, cancelled: false, error: error instanceof Error ? error.message : String(error) };
      }
      const nextById = new Map(sorted.map((s) => [s.id, s]));
      if (isFirst) {
        if (sorted.length > 0) options.log?.(`MCP servers synced: ${sorted.length}`);
      } else if (prevById !== null) {
        const added: string[] = [];
        const removed: string[] = [];
        for (const s of sorted) {
          const before = prevById.get(s.id);
          if (before === undefined || signature([before]) !== signature([s])) added.push(s.id);
        }
        for (const s of prevById.values()) {
          const after = nextById.get(s.id);
          if (after === undefined || signature([after]) !== signature([s])) removed.push(s.id);
        }
        if (added.length > 0 || removed.length > 0) {
          options.log?.(
            `MCP servers changed: added ${added.length > 0 ? added.join(", ") : "none"}; removed ${removed.length > 0 ? removed.join(", ") : "none"}`,
          );
        }
      }
      applied = sorted;
      appliedSig = sig;
      prevById = nextById;
      return { ok: true, changed: true, servers: applied };
    },
  };
  return sync;
}

export interface StartMcpPollingOptions {
  prefix: string;
  sync: McpSync;
  log(message: string): void;
  env?: NodeJS.ProcessEnv;
  home?: string;
  refreshMs?: number;
  timers?: PollerTimers;
}

export interface McpPoller {
  start(): void;
  stop(): void;
  readonly running: boolean;
}

const DEFAULT_TIMERS: PollerTimers = {
  set(handler, ms) {
    return setTimeout(handler, ms);
  },
  clear(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export function startMcpPolling(options: StartMcpPollingOptions): McpPoller {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const intervalMs =
    options.refreshMs ??
    resolveRefreshMs({ envVarNames: refreshEnvNames(options.prefix), env: options.env, home: options.home });
  let timer: unknown = null;
  let stopped = false;
  let lastFailure: string | null = null;
  const schedule = (): void => {
    if (stopped) return;
    const handle = timers.set(() => void tick(), intervalMs);
    handle.unref?.();
    timer = handle;
  };
  const tick = async (): Promise<void> => {
    timer = null;
    if (stopped) return;
    let result: McpRefreshResult | null = null;
    try {
      result = await options.sync.refresh();
    } catch (error) {
      result = { ok: false, cancelled: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!stopped && result !== null) {
      if (result.ok) {
        lastFailure = null;
      } else if (!result.cancelled && result.error !== lastFailure) {
        lastFailure = result.error;
        options.log(`MCP sync failed: ${result.error}`);
      }
    }
    if (!stopped) schedule();
  };
  const poller: McpPoller = {
    start() {
      if (stopped || timer !== null) return;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        timers.clear(timer);
        timer = null;
      }
    },
    get running() {
      return !stopped && timer !== null;
    },
  };
  // 与 startCatalogPolling 同语义：调用即启动；返回的 start() 幂等，重复调不多挂一个定时器。
  poller.start();
  return poller;
}
