// dsh 插件：启动时从 AgentFacade 网关拉模型清单，写进自己的 llm-pi-ai 配置。
// 只调 ctx.settings（agent 自己的持久化 API）；cordis.patch.yml / settings.yaml 是用户的家产，插件不碰，
// 拿不到可用的写入 API 就报错说明，**不**降级成写文件。每条分叉都留下痕迹：state.writePath、日志、describe()。

import type { FetchOptions } from "../../core/gateway.ts";
import { resolveHostAuthKey } from "../../core/auth.ts";
import { resolveConfiguredApi } from "../../core/gateway-config.ts";
import { resolveFacadeApi } from "../../core/protocol.ts";
import { startCatalogPolling, type CatalogPoller, type PollerTimers } from "../../core/poll.ts";
import { syncCatalog, type SyncDeps, type SyncState } from "../../core/sync.ts";
import { DEFAULT_API_KEY_ENV, DEFAULT_DISPLAY_NAME, toProviderProfile, type PiAiProviderProfile } from "./provider.ts";
import { DEFAULT_TIMEOUT_MS, resolveDshGateway } from "./gateway-source.ts";
import {
  checkProviderWritable,
  describeEntry,
  pickNamespace,
  probeCapabilities,
  writeProvider,
  type Capabilities,
  type SettingsDescriptor,
  type SettingsHost,
} from "./settings-sync.ts";

import { registerSessionHeaders } from "./session-headers.ts";
/** 插件名（cordis 侧显示用） */
import { resolveFeatureToggle } from "../../core/features.ts";
import { createMcpSync, mcpServerUrl, startMcpPolling, type McpPoller, type McpServerSpec, type McpSync } from "../../core/mcp.ts";
import { DEFAULT_WEB_TIMEOUT_MS, fetchWeb, searchWeb } from "../../core/web.ts";
import type { ResolvedGateway } from "../../core/gateway.ts";
export const name = "agentfacade-models";

/**
 * cordis 的服务依赖。不声明就直接读 `ctx.settings` 会抛
 * `cannot get property "settings" without inject`（实测：插件始终不激活）。
 * 只列 settings：写模型必须走它，缺了就该停下来而不是静默降级。
 */
export const inject = ["settings"];

/** provider 路由名：独立名字，不与用户已有的路由（buddy / minimax-code …）撞名 */
export const PROVIDER_NAME = "agentfacade";

/** 日志前缀。dsh 的日志里一眼能捞出来 */
const PREFIX = "[agentfacade-models/dsh]";

/** dsh 的插件并发激活：llm-pi-ai 的 settings 条目要等它的 fiber ACTIVE 才会出现在 describe() 里 */
const DEFAULT_SETTINGS_READY_TIMEOUT_MS = 5000;

/** dsh 传给插件的 context 里本插件用到的部分：只声明用到的成员，形状照已安装包的 `.d.ts` 缩到最小 */
export interface DshPluginContext {
  settings?: SettingsHost;
  /** agent 的日志通道；没有就退到 console */
  logger?: { info?: (message: string) => void; warn?: (message: string) => void; error?: (message: string) => void };
  /**
   * cordis 的事件注册 API（类型包不在依赖里）：本插件既订阅 settings/document-updated 等启动事件，
   * 也注册请求头钩子，回调签名各不相同；没有就跳过需要它的那部分。
   */
  on?: (name: string, listener: (...args: any[]) => unknown, options?: { global?: boolean; prepend?: boolean }) => unknown;
  /** 取服务（如 loader）：显式查服务不需要 inject；没有就返回 undefined */
  get?: (name: string) => unknown;
}

/** 插件配置（cordis patch 里 `config:` 那一格）。全部字段都有默认值 */
export interface DshPluginConfig {
  /** provider 路由名，默认 agentfacade */
  providerName?: string;
  /** 上游协议，默认 openai-responses（config.json 的 "api" 排在它前面、手动值排最前） */
  api?: string;
  /** 密钥环境变量名，默认见 DEFAULT_API_KEY_ENV；**不写密钥本身** */
  apiKeyEnv?: string;
  /** provider 展示名 */
  displayName?: string;
  /** 网关地址（最高优先）；不配就按 DSH_FACADE_GATEWAY → FACADE_GATEWAY → 默认地址 */
  gateway?: string;
  /** 读环境变量用的注入点（测试用） */
  env?: NodeJS.ProcessEnv;
  /** 注入 fetch（测试用；生产走全局 fetch） */
  fetchImpl?: typeof fetch;
  /** 启动时等网关的上限（毫秒） */
  timeoutMs?: number;
  /** 启动时等 llm-pi-ai 的 settings 条目变为 ACTIVE 的上限（毫秒），默认 5 秒 */
  settingsReadyTimeoutMs?: number;
  /** 警告通道；默认 console.warn */
  warn?: (message: string) => void;
  /** 轮询间隔（毫秒）；不配就按 DSH_FACADE_REFRESH_MS → FACADE_REFRESH_MS → config.json → 5 分钟 */
  refreshMs?: number;
  /** 读 auth.json 用的 home（测试注入） */
  home?: string;
  /** 轮询器的定时器（测试注入假时钟） */
  timers?: PollerTimers;
  /** MCP 同步开关：优先级高于 config.json 顶层 "mcp"；两者都没写时 dsh 默认关闭（手动设 true 才开启） */
  mcp?: boolean;
  /** Web 工具开关：优先级高于 config.json 顶层 "web"；两者都没写时 dsh 默认关闭 */
  web?: boolean;
  /** Web 工具的超时预算（毫秒）；不给走 core 的 web 默认值 */
  webTimeoutMs?: number;
}

/** 插件的运行时状态。一份插件实例一份；第二次 apply 可以复用（测试与热重载） */
export interface DshState {
  /** 选中的 settings ns；没找到是 null */
  ns: string | null;
  /** 最近一次映射出的 provider profile。拉失败时**保持上一次**，不置空 */
  lastGood: PiAiProviderProfile | null;
  gateway: string;
  from: string;
  lastRefresh: number | null;
  lastError: string | null;
  /** 实际走的分叉（`mutate+revision` / `replace` / …）；空串表示还没写过 */
  writePath: string;
  /** 能力探测只做一次，缓存这里 */
  capabilities: Capabilities | null;
  /** 最近一次的同步报告。cordis 的 apply 不返回它（返回值被当 effect 收集），放这里 */
  report: SyncReport | null;
  /** 定时轮询器；apply 只挂一次，热重载不会叠出第二个 */
  poller: CatalogPoller | null;
  /** apply 返回后仍要完成的持久化写；没有待办（或尚未启动）时为 null */
  ready: Promise<void> | null;
  /** 本插件经 mcpManager 注册的服务器 disposer（按 hostName）；手造 state 可能没有，apply 时补建 */
  mcpDisposers?: Map<string, () => void>;
  /** 已注册 MCP 服务器的清单快照（按 hostName），用来判定「变更」要不要先调旧 disposer */
  mcpServers?: Map<string, { id: string; name: string; endpoint: string; url: string }>;
  /** MCP 同步机与轮询器；apply 只建一次，二次 apply 不重复建 */
  mcpSync?: McpSync | null;
  mcpPoller?: McpPoller | null;
  /** 已注册 web provider 的 disposer；重复 apply 不重复注册 */
  webSearchDisposer?: (() => void) | null;
  webFetchDisposer?: (() => void) | null;
  webProvidersRegistered?: boolean;
}

/** apply 的结果。ok:false 时 error 是给人看的一句话 */
export type SyncReport =
  | { ok: true; ns: string; writePath: string; models: number; gateway: string; from: string }
  | { ok: false; cancelled: boolean; ns: string | null; writePath: string; gateway: string; from: string; error: string };

/** 新状态。测试可以自己造一份传给 apply 复用 */
export function createState(): DshState {
  return { ns: null, lastGood: null, gateway: "", from: "", lastRefresh: null, lastError: null, writePath: "", capabilities: null, report: null, poller: null, ready: null, mcpDisposers: new Map(), mcpServers: new Map(), mcpSync: null, mcpPoller: null, webSearchDisposer: null, webFetchDisposer: null, webProvidersRegistered: false };
}

/** 同步一次的选项 */
export interface SyncNowOptions {
  /** `write: false` 只拉清单、不写配置：轮询用这一档，写配置交给「清单真的变了」那一步 */
  write?: boolean;
  /**
   * 启动路径：先把 provider 写进 llm-pi-ai 的内存 volatile 配置（同步触发
   * loader/volatile-update 注册路由），settings 持久化放到 apply 返回后由 state.ready 等待。
   */
  deferPersist?: boolean;
}

/** 本插件用到的 cordis loader 最小形状（类型包不在依赖里） */
interface LoaderEntryLike {
  options?: { id?: unknown; config?: unknown; name?: unknown };
  update?: (options: Record<string, unknown>) => Promise<void> | void;
}
interface LoaderLike {
  entries?: () => Iterable<LoaderEntryLike>;
}

function loaderOf(ctx: DshPluginContext): LoaderLike | undefined {
  try {
    const service = typeof ctx.get === "function" ? ctx.get("loader") : undefined;
    if (service && typeof (service as LoaderLike).entries === "function") return service as LoaderLike;
  } catch {
    // 没有 loader 服务或读取被代理拒绝：走回原来的同步写路径
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 只改 llm-pi-ai 条目的 volatile config（entry.update 识别为 volatile-only 时直接提交并 emit
 * loader/volatile-update，不触发 loader.await）。返回 false 表示找不到条目/没有 loader，由调用方走原路径。
 */
async function stageProviderVolatile(
  ctx: DshPluginContext,
  ns: string,
  providerName: string,
  value: PiAiProviderProfile,
): Promise<boolean> {
  const loader = loaderOf(ctx);
  if (!loader?.entries) return false;
  let entry: LoaderEntryLike | undefined;
  for (const candidate of loader.entries()) {
    if (candidate.options?.id === ns) {
      entry = candidate;
      break;
    }
  }
  if (entry === undefined || typeof entry.update !== "function") return false;
  const current = isPlainRecord(entry.options?.config) ? structuredClone(entry.options.config) : {};
  const providers = isPlainRecord(current.providers) ? { ...current.providers } : {};
  providers[providerName] = structuredClone(value);
  await entry.update({ config: { ...current, providers } });
  return true;
}

/** apply 返回后持久化：revision 用最新 describe 重读（包含 volatile 提交带来的 bump）。 */
function schedulePersist(
  settings: SettingsHost,
  caps: Capabilities,
  descriptor: SettingsDescriptor,
  providerName: string,
  value: PiAiProviderProfile,
  state: DshState,
  warn: (message: string) => void,
  log: (message: string) => void,
  matchedBy: string,
): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      void (async () => {
        const ns = state.ns ?? descriptor.ns;
        try {
          const current = describeEntry(settings, ns) ?? descriptor;
          const write = await writeProvider({ host: settings, caps, descriptor: current, providerName, value });
          if (!write.ok) {
            const error = write.error ?? "settings write failed";
            state.lastError = error;
            state.report = {
              ok: false,
              cancelled: false,
              ns,
              writePath: state.writePath,
              gateway: state.gateway,
              from: state.from,
              error,
            };
            warn(`${PREFIX} ${error}`);
            return;
          }
          state.writePath = write.path;
          state.lastError = null;
          log(
            `wrote providers.${providerName} ("${matchedBy}" matched) to settings entry "${ns}" via ${write.path}, ` +
              `${value.models.length} model(s), api=${value.api}, baseURL=${value.baseURL}`,
          );
          state.report = {
            ok: true,
            ns,
            writePath: state.writePath,
            models: value.models.length,
            gateway: state.gateway,
            from: state.from,
          };
        } catch (error) {
          const message = messageOf(error);
          state.lastError = message;
          state.report = {
            ok: false,
            cancelled: false,
            ns,
            writePath: state.writePath,
            gateway: state.gateway,
            from: state.from,
            error: message,
          };
          warn(`${PREFIX} ${message}`);
        } finally {
          resolve();
        }
      })();
    }, 0);
  });
}

/** 同步一次的全流程。启动路径上被 await：第一次请求前 provider 必须就位；state 由调用方给 */
export async function syncNow(
  ctx: DshPluginContext,
  config: DshPluginConfig = {},
  state: DshState,
  options: SyncNowOptions = {},
): Promise<SyncReport> {
  const warn = pickWarn(ctx, config);
  const log = (message: string): void => {
    const line = `${PREFIX} ${message}`;
    if (typeof ctx.logger?.info === "function") ctx.logger.info(line);
    else console.log(line);
  };

  const settings = ctx.settings;
  if (!settings || typeof settings.describe !== "function") {
    return fail(state, warn, "the context has no settings service with describe(); cannot register the agentfacade route", PREFIX);
  }

  let descriptors;
  try {
    descriptors = settings.describe();
  } catch (error) {
    return fail(state, warn, `settings.describe() threw: ${messageOf(error)}`, PREFIX);
  }

  // 能力探测只做一次：结果一次性算好缓存，不要每次调用都判定
  if (state.capabilities === null) state.capabilities = probeCapabilities(settings);
  const caps = state.capabilities;
  if (caps.problems.length > 0) {
    for (const problem of caps.problems) warn(`${PREFIX} ${problem}`);
    return fail(state, warn, caps.problems[0], PREFIX, { silent: true });
  }

  const picked = pickNamespace(descriptors);
  if (!picked.ok) {
    return fail(state, warn, picked.error, PREFIX);
  }
  state.ns = picked.descriptor.ns;

  const providerName = config.providerName ?? PROVIDER_NAME;
  // 协议解析：config.api（手动值）> config.json 的 "api" > 默认 responses；错值不降级，走 fail 出口
  const configuredApi = config.api === undefined ? resolveConfiguredApi(config.home) : resolveFacadeApi(config.api, "plugin config");
  if (!configuredApi.ok) {
    return fail(state, warn, configuredApi.error, PREFIX);
  }
  const api = configuredApi.api;
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
  const displayName = config.displayName ?? DEFAULT_DISPLAY_NAME;

  const resolved = resolveDshGateway({ gateway: config.gateway, env: config.env });
  if (!resolved.ok) {
    // 地址写错时 core 已经带上下文；这里不覆盖 state.gateway/from
    return fail(state, warn, resolved.error, PREFIX);
  }

  const sync: SyncState<PiAiProviderProfile> = {
    gateway: state.gateway,
    from: state.from,
    lastGood: state.lastGood === null ? [] : [state.lastGood],
    lastRefresh: state.lastRefresh,
    lastError: state.lastError,
    registered: false,
  };

  // 密钥只用于拉目录；写进 dsh 配置的那份是环境变量名、不是密钥本身（provider.ts 的校验就是这条）
  const { key: apiKey } = resolveHostAuthKey({
    prefix: "DSH",
    env: config.env,
    home: config.home,
    warn,
  });
  const fetchOptions: FetchOptions = {
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(apiKey === "" ? {} : { apiKey }),
  };


  const deps: SyncDeps<PiAiProviderProfile> = {
    resolve: () => resolved,
    // agent 形状的映射：网关地址由 deps.resolve 给出，映射只换字段（provider.ts）
    toHost: (specs) => [toProviderProfile(specs, { baseUrl: resolved.gateway, api, apiKeyEnv, displayName })],
    fetchOptions,
  };

  const outcome = await syncCatalog(sync, deps);

  // 全部字段回写：core 只改「该改的那几个」，这边保证 state 与它一致
  state.gateway = sync.gateway;
  state.from = sync.from;
  state.lastRefresh = sync.lastRefresh;
  state.lastError = sync.lastError;
  state.lastGood = sync.lastGood.length === 0 ? null : sync.lastGood[0];

  if (!outcome.ok) {
    // 失败与取消分开：取消是 agent 自己的节流（新的刷新会 abort 旧的），不是网关出问题
    if (!outcome.cancelled) {
      warn(`${PREFIX} ${outcome.error} — keeping the last known ${state.lastGood?.models.length ?? 0} model(s); nothing written`);
    }
    return {
      ok: false,
      cancelled: outcome.cancelled,
      ns: state.ns,
      writePath: state.writePath,
      gateway: state.gateway,
      from: state.from,
      error: outcome.error,
    };
  }

  const value = outcome.models[0];
  // 轮询的「只拉不写」走到这里就够：清单已经进 state.lastGood，写配置由 apply 那一步做
  if (options.write === false) {
    state.lastError = null;
    return {
      ok: true,
      ns: state.ns,
      writePath: state.writePath,
      models: value.models.length,
      gateway: state.gateway,
      from: state.from,
    };
  }
  // 启动路径：先只提交 volatile（同步注册路由，不触发 loader.await），持久化挂到 apply 返回后
  if (options.deferPersist === true) {
    const rejection = checkProviderWritable(settings, caps, providerName, value);
    if (rejection !== null) {
      state.lastError = rejection;
      return fail(state, warn, rejection, PREFIX);
    }
    if (await stageProviderVolatile(ctx, state.ns, providerName, value)) {
      state.writePath = "volatile";
      state.lastError = null;
      const report: SyncReport = {
        ok: true,
        ns: state.ns,
        writePath: state.writePath,
        models: value.models.length,
        gateway: state.gateway,
        from: state.from,
      };
      state.ready = schedulePersist(settings, caps, picked.descriptor, providerName, value, state, warn, log, picked.matchedBy);
      return report;
    }
  }
  const write = await writeProvider({ host: settings, caps, descriptor: picked.descriptor, providerName, value });
  if (!write.ok) {
    state.lastError = write.error ?? "settings write failed";
    return fail(state, warn, state.lastError, PREFIX);
  }

  state.writePath = write.path;
  state.lastError = null;
  log(
    `wrote providers.${providerName} ("${picked.matchedBy}" matched) to settings entry "${state.ns}" via ${write.path}, ` +
      `${value.models.length} model(s), api=${value.api}, baseURL=${value.baseURL}`,
  );
  return { ok: true, ns: state.ns, writePath: state.writePath, models: value.models.length, gateway: state.gateway, from: state.from };
}

/** describe() 里是否已经有那条 llm-pi-ai 的 providers 配置；describe 抛错时按「还没有」处理 */
function namespaceReady(settings: SettingsHost): boolean {
  try {
    return pickNamespace(settings.describe()).ok;
  } catch {
    return false;
  }
}

/** 释放 cordis 事件订阅：新版可能返回 disposer 函数，也可能返回带 dispose 的 Effect */
function disposeSubscription(handle: unknown): void {
  if (typeof handle === "function") {
    try {
      handle();
    } catch {
      // 卸载失败不影响启动
    }
    return;
  }
  if (typeof handle === "object" && handle !== null && "dispose" in handle) {
    const dispose = (handle as { dispose?: unknown }).dispose;
    if (typeof dispose === "function") {
      try {
        dispose.call(handle);
      } catch {
        // 同上
      }
    }
  }
}

/**
 * 等 llm-pi-ai 的 settings 条目出现在 describe() 里再同步。
 * dsh 并发激活所有插件，本插件只 inject ["settings"]，会在 llm-pi-ai（inject ["llm"]）还处于加载态时先跑；
 * settings.describe() 只返回 ACTIVE 条目，此刻看不到 providers，直接失败就永远不会注册路由。
 * 事件驱动等待，超时后仍让 syncNow 给出原来那句「找不到 llm-pi-ai 条目」的错误。
 */
async function waitForSettingsNamespace(ctx: DshPluginContext, settings: SettingsHost, timeoutMs: number): Promise<void> {
  if (namespaceReady(settings)) return;
  const on = ctx.on;
  if (typeof on !== "function") return;
  const budget = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : DEFAULT_SETTINGS_READY_TIMEOUT_MS;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: unknown;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      disposeSubscription(unsubscribe);
      resolve();
    };
    try {
      unsubscribe = on.call(ctx, "settings/document-updated", () => {
        if (namespaceReady(settings)) finish();
      });
    } catch {
      resolve();
      return;
    }
    timer = setTimeout(finish, budget);
    // 初次复查：订阅和第一次 describe 之间条目刚好 ACTIVE 时不再等超时
    if (namespaceReady(settings)) finish();
  });
}

/** 经 ctx.get 取可选服务：显式查服务不需要 inject；代理拒绝或没装都按缺失处理 */
function getOptionalService(ctx: DshPluginContext, name: string): Record<string, unknown> | undefined {
  try {
    const service = typeof ctx.get === "function" ? ctx.get(name) : undefined;
    return isPlainRecord(service) ? service : undefined;
  } catch {
    return undefined;
  }
}

function resolveFeatureGateway(config: DshPluginConfig): ResolvedGateway {
  return resolveDshGateway({ gateway: config.gateway, env: config.env, home: config.home });
}

function resolveFeatureApiKey(config: DshPluginConfig, _warn: (message: string) => void): string {
  // 坏的 auth.json 在宿主启动解析目录那一轮已经 warn 过一次；这里只读不重复报警，避免每次请求/轮询都刷屏。
  return resolveHostAuthKey({ prefix: "DSH", env: config.env, home: config.home }).key;
}

/**
 * MCP 功能初始化：经 mcpManager.register 把网关清单注册进来，disposer 记在 state 上。
 * 变更同名条目先调旧 disposer 再注册新的；register 抛错（多半是与用户已配置的同名服务器撞名）
 * 只 warn 跳过，不动用户条目。启动同步一次（await，错误 warn 不抛），之后同模型目录间隔轮询。
 */
async function initMcpFeature(ctx: DshPluginContext, config: DshPluginConfig, state: DshState, warn: (message: string) => void): Promise<void> {
  if (state.mcpSync) return;
  const manager = getOptionalService(ctx, "mcpManager");
  if (!manager || typeof manager.register !== "function") {
    warn(`${PREFIX} MCP is enabled but the mcpManager service is not available — skipping MCP sync`);
    return;
  }
  if (!state.mcpDisposers) state.mcpDisposers = new Map();
  if (!state.mcpServers) state.mcpServers = new Map();
  const disposers = state.mcpDisposers;
  const known = state.mcpServers;
  const current = { gateway: "", apiKey: "" };
  const fetchOptions: FetchOptions = {
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
  };
  const sync = createMcpSync({
    resolveGateway: () => {
      const resolved = resolveFeatureGateway(config);
      if (resolved.ok) {
        current.gateway = resolved.gateway;
        const key = resolveFeatureApiKey(config, warn);
        current.apiKey = key;
        if (key !== "") fetchOptions.apiKey = key;
        else delete fetchOptions.apiKey;
      }
      return resolved;
    },
    fetchOptions,
    log: (message) => warn(`${PREFIX} ${message}`),
    apply: (servers) => {
      const desired = new Map(servers.map((s) => [s.hostName, s]));
      for (const [hostName, dispose] of [...disposers.entries()]) {
        if (desired.has(hostName)) continue;
        try {
          dispose();
          disposers.delete(hostName);
          known.delete(hostName);
        } catch (error) {
          warn(`${PREFIX} MCP server "${hostName}" could not be unregistered: ${messageOf(error)}`);
        }
      }
      for (const server of servers) {
        const url = mcpServerUrl(current.gateway, server);
        const before = known.get(server.hostName);
        const unchanged = before !== undefined && before.id === server.id && before.name === server.name && before.endpoint === server.endpoint && before.url === url;
        if (unchanged) continue;
        const oldDispose = disposers.get(server.hostName);
        if (oldDispose) {
          try {
            oldDispose();
          } catch (error) {
            warn(`${PREFIX} MCP server "${server.hostName}" could not be unregistered before re-registering: ${messageOf(error)}`);
          }
          disposers.delete(server.hostName);
          known.delete(server.hostName);
        }
        const entry: Record<string, unknown> = {
          transport: "streamable-http",
          url,
          ...(current.apiKey !== "" ? { headers: { Authorization: `Bearer ${current.apiKey}` } } : {}),
        };
        try {
          const disposer: unknown = (manager.register as (name: string, entry: Record<string, unknown>) => unknown)(server.hostName, entry);
          disposers.set(server.hostName, typeof disposer === "function" ? (disposer as () => void) : () => {});
          known.set(server.hostName, { id: server.id, name: server.name, endpoint: server.endpoint, url });
        } catch (error) {
          warn(`${PREFIX} MCP server "${server.hostName}" (${server.id}) could not be registered: ${messageOf(error)}`);
        }
      }
    },
  });
  state.mcpSync = sync;
  try {
    const outcome = await sync.refresh();
    if (!outcome.ok && !outcome.cancelled) warn(`${PREFIX} MCP sync failed: ${outcome.error}`);
  } catch (error) {
    warn(`${PREFIX} MCP sync failed: ${messageOf(error)}`);
  }
  state.mcpPoller = startMcpPolling({
    prefix: "DSH",
    sync,
    log: (message) => warn(`${PREFIX} ${message}`),
    env: config.env,
    home: config.home,
    refreshMs: config.refreshMs,
    timers: config.timers,
  });
}

/**
 * 把 web 条目的 volatile config 钉到本插件的 provider 上（与 stageProviderVolatile 同法）：
 * 找到 dsh-web 那条 loader 条目，保留其 config 其它字段，只改 searchProvider/fetchProvider。
 * 找不到 loader 或条目时只 warn——provider 已经注册成功，钉不上只是选择权没写进配置。
 */
async function pinWebProviders(ctx: DshPluginContext, warn: (message: string) => void): Promise<void> {
  const loader = loaderOf(ctx);
  if (!loader?.entries) {
    warn(`${PREFIX} web providers registered but the loader is not available — not pinning the web entry to provider "agentfacade"`);
    return;
  }
  let entry: LoaderEntryLike | undefined;
  for (const candidate of loader.entries()) {
    if (candidate.options?.id === "web" || candidate.options?.name === "@deepseek-ai/dsh-web") {
      entry = candidate;
      break;
    }
  }
  if (entry === undefined || typeof entry.update !== "function") {
    warn(`${PREFIX} web providers registered but no web loader entry was found — not pinning the web entry to provider "agentfacade"`);
    return;
  }
  const current = isPlainRecord(entry.options?.config) ? structuredClone(entry.options.config) : {};
  await entry.update({ config: { ...current, searchProvider: "agentfacade", fetchProvider: "agentfacade" } });
}

/**
 * Web 功能初始化：注册 id 为 "agentfacade" 的 search/fetch provider 并 pin 到 web 条目。
 * 已经有同 id provider（重复 apply 或别人先注册）时不重复注册；注册过程抛错只 warn。
 */
async function initWebFeature(ctx: DshPluginContext, config: DshPluginConfig, state: DshState, warn: (message: string) => void): Promise<void> {
  if (state.webProvidersRegistered) return;
  const web = getOptionalService(ctx, "web");
  if (!web) {
    warn(`${PREFIX} Web is enabled but the web service is not available — skipping web providers`);
    return;
  }
  state.webProvidersRegistered = true;
  const callContext = (signal?: AbortSignal): { gateway: string; options: FetchOptions } => {
    const resolved = resolveFeatureGateway(config);
    if (!resolved.ok) throw new Error(resolved.error);
    const key = resolveFeatureApiKey(config, warn);
    return {
      gateway: resolved.gateway,
      options: {
        timeoutMs: config.webTimeoutMs ?? DEFAULT_WEB_TIMEOUT_MS,
        ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
        ...(key !== "" ? { apiKey: key } : {}),
        ...(signal ? { signal } : {}),
      },
    };
  };
  let hasSearch = false;
  let hasFetch = false;
  try {
    const listed: unknown = typeof web.listProviders === "function" ? (web.listProviders as () => unknown)() : undefined;
    if (isPlainRecord(listed)) {
      const searchList = Array.isArray(listed.search) ? listed.search : [];
      const fetchList = Array.isArray(listed.fetch) ? listed.fetch : [];
      hasSearch = searchList.some((p) => isPlainRecord(p) && p.id === "agentfacade");
      hasFetch = fetchList.some((p) => isPlainRecord(p) && p.id === "agentfacade");
    }
  } catch {
    // 列不出来就当没有，注册时撞名会在下面 warn，不会崩
  }
  if (!hasSearch && typeof web.registerSearchProvider === "function") {
    try {
      const searchProvider = {
        id: "agentfacade",
        title: "AgentFacade",
        available: () => true,
        ready: async () => true,
        search: async (request: { query: string; maxResults?: number }, signal?: AbortSignal) => {
          const { gateway, options } = callContext(signal);
          const outcome = await searchWeb(
            gateway,
            { query: request.query, ...(request.maxResults !== undefined ? { numResults: request.maxResults } : {}) },
            options,
          );
          if (!outcome.ok) throw new Error(outcome.error);
          const q = outcome.value.queries[0];
          if (q === undefined) throw new Error("web search returned no query results");
          if (q.error !== null && q.answer === "" && q.results.length === 0) throw new Error(q.error);
          return {
            ...(q.answer !== "" ? { content: q.answer } : {}),
            sources: q.results.map((r) => ({
              url: r.url,
              ...(r.title !== "" ? { title: r.title } : {}),
              ...(r.snippet !== "" ? { snippet: r.snippet } : {}),
            })),
            truncated: false,
          };
        },
      };
      const disposer: unknown = (web.registerSearchProvider as (provider: unknown) => unknown)(searchProvider);
      state.webSearchDisposer = typeof disposer === "function" ? (disposer as () => void) : () => {};
    } catch (error) {
      warn(`${PREFIX} web search provider could not be registered: ${messageOf(error)}`);
    }
  }
  if (!hasFetch && typeof web.registerFetchProvider === "function") {
    try {
      const fetchProvider = {
        id: "agentfacade",
        title: "AgentFacade",
        available: () => true,
        ready: async () => true,
        fetch: async (request: { url: string }, signal?: AbortSignal) => {
          const { gateway, options } = callContext(signal);
          const outcome = await fetchWeb(gateway, { url: request.url }, options);
          if (!outcome.ok) throw new Error(outcome.error);
          const item = outcome.value.urls[0];
          if (item === undefined) throw new Error("web fetch returned no results");
          if (item.error !== null) throw new Error(item.error);
          return {
            url: item.url,
            statusCode: item.status ?? 200,
            body: { kind: "text", content: item.content },
            truncated: false,
          };
        },
      };
      const disposer: unknown = (web.registerFetchProvider as (provider: unknown) => unknown)(fetchProvider);
      state.webFetchDisposer = typeof disposer === "function" ? (disposer as () => void) : () => {};
    } catch (error) {
      warn(`${PREFIX} web fetch provider could not be registered: ${messageOf(error)}`);
    }
  }
  try {
    await pinWebProviders(ctx, warn);
  } catch (error) {
    warn(`${PREFIX} web providers registered but pinning the web entry failed: ${messageOf(error)}`);
  }
}

/** 功能开关（默认都关）+ 两项功能初始化；单项失败只 warn，不影响另一项与模型同步 */
async function initFeatures(ctx: DshPluginContext, config: DshPluginConfig, state: DshState): Promise<void> {
  const warn = pickWarn(ctx, config);
  const mcpToggle = resolveFeatureToggle({ name: "mcp", hostValue: config.mcp, hostLabel: "DshPluginConfig", home: config.home, defaultEnabled: false });
  if (!mcpToggle.ok) warn(`${PREFIX} ${mcpToggle.error}`);
  const webToggle = resolveFeatureToggle({ name: "web", hostValue: config.web, hostLabel: "DshPluginConfig", home: config.home, defaultEnabled: false });
  if (!webToggle.ok) warn(`${PREFIX} ${webToggle.error}`);
  if (mcpToggle.ok && mcpToggle.enabled) {
    try {
      await initMcpFeature(ctx, config, state, warn);
    } catch (error) {
      warn(`${PREFIX} MCP initialization failed: ${messageOf(error)}`);
    }
  }
  if (webToggle.ok && webToggle.enabled) {
    try {
      await initWebFeature(ctx, config, state, warn);
    } catch (error) {
      warn(`${PREFIX} Web initialization failed: ${messageOf(error)}`);
    }
  }
}

/**
 * cordis 的插件入口。cordis 把 apply 的返回值当 effect 收集：函数会被当作卸载钩子，
 * 其余非空值一律 `TypeError: Invalid effect`（第一次真启动时就是挂在这里）。
 * 所以入口不返回报告——报告放进 state.report，describe(state) 也能读。
 */
export async function apply(ctx: DshPluginContext, config: DshPluginConfig = {}, state: DshState = createState()): Promise<void> {
  if (ctx.settings && typeof ctx.settings.describe === "function") {
    await waitForSettingsNamespace(ctx, ctx.settings, config.settingsReadyTimeoutMs ?? DEFAULT_SETTINGS_READY_TIMEOUT_MS);
  }
  state.report = await syncNow(ctx, config, state, { deferPersist: true });
  if (state.ready === null) state.ready = Promise.resolve();
  // MCP/Web 与模型同步各自独立：模型 syncNow 失败也要把已启用的功能装好，整个过程不抛未捕获异常。
  // dsh 两项默认关（与 pi 默认开相反）：注册 MCP 服务器、替换 web provider 都是改动当前 agent 行为的动作。
  try {
    await initFeatures(ctx, config, state);
  } catch (error) {
    pickWarn(ctx, config)(`${PREFIX} MCP/web initialization failed: ${messageOf(error)}`);
  }
  // 静态 profile headers 装不下按请求变化的会话 id；钩子拿不到父 id，就只写自己这一格
  registerSessionHeaders(ctx, config.providerName ?? PROVIDER_NAME);
  // 二次 apply（热重载、测试复用同一份 state）不挂第二个定时器
  if (state.poller !== null) return;
  const ids = (): readonly string[] => state.lastGood?.models.map((model) => model.id) ?? [];
  state.poller = startCatalogPolling({
    prefix: "DSH",
    initialIds: ids(),
    log: pickWarn(ctx, config),
    env: config.env,
    home: config.home,
    refreshMs: config.refreshMs,
    timers: config.timers,
    // 只拉不写：清单进 state.lastGood 就够，写配置是「真的变了」那一步的事
    refresh: async () => {
      const report = await syncNow(ctx, config, state, { write: false });
      return report.ok ? ids() : null;
    },
    apply: async () => {
      state.report = await syncNow(ctx, config, state, { write: true });
    },
  });
}

/** 给用户看的那几行，文案是 dsh 的说法；排障时能一眼看出走的是哪条分叉 */
export function describe(state: DshState): string[] {
  const when = state.lastRefresh === null ? "never" : new Date(state.lastRefresh).toISOString();
  const lines = [
    state.lastGood === null
      ? "AgentFacade route: NOT registered"
      : `AgentFacade route: ${state.lastGood.models.length} model(s) under provider "${PROVIDER_NAME}"`,
    `Gateway: ${state.gateway || "(none)"}${state.from ? ` (from ${state.from})` : ""}`,
    `Settings entry: ${state.ns ?? "(not found yet)"}`,
    `Write path: ${state.writePath || "(nothing written yet)"}`,
    `Last refresh: ${when}`,
  ];
  if (state.lastError !== null) lines.push(`Last error: ${state.lastError}`);
  return lines;
}

function pickWarn(ctx: DshPluginContext, config: DshPluginConfig): (message: string) => void {
  if (typeof config.warn === "function") return config.warn;
  if (typeof ctx.logger?.warn === "function") return ctx.logger.warn.bind(ctx.logger);
  return (message: string) => console.warn(message);
}

/**
 * 失败出口。`silent` 用于「配置问题已经逐条 warn 过」的情况，避免同一条重复两遍；state.lastError 永远写上。
 */
function fail(state: DshState, warn: (message: string) => void, message: string, prefix: string, options: { silent?: boolean } = {}): SyncReport {
  state.lastError = message;
  if (!options.silent) warn(`${prefix} ${message}`);
  return { ok: false, cancelled: false, ns: state.ns, writePath: state.writePath, gateway: state.gateway, from: state.from, error: message };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
