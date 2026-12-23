// opencode 插件（v2 API）：`setup` 里拉一次清单 → `editor.add({ info, models })`，之后按间隔轮询，
// 清单真的变了再 add 一次；**不写任何文件**。
// provider id 独立（`agentfacade`，模型引用写成 `agentfacade/<modelID>`），不与用户已有的 provider 撞名。
// 拉不到 / 清单为空 / 答的不是 JSON 时一律不注册：整表注册空值等于把用户手上的模型清空。

import type { FetchOptions } from "../../core/gateway.ts";
import { syncCatalog, type SyncDeps, type SyncState } from "../../core/sync.ts";
import { resolveHostAuthKey } from "../../core/auth.ts";
import { startCatalogPolling, type PollerTimers } from "../../core/poll.ts";
import { API_KEY, PROVIDER_ID } from "./catalog.ts";
import { packageForApi, toV2Payload, type OpencodeV2Payload } from "./v2.ts";
import { resolveConfiguredApi } from "../../core/gateway-config.ts";
import { DEFAULT_TIMEOUT_MS, NO_GATEWAY_HINT, resolveGateway } from "./gateway-config.ts";
import { registerSessionHeaders } from "./session-headers.ts";

import { resolveFeatureToggle } from "../../core/features.ts";
import { startMcpPolling } from "../../core/mcp.ts";
import { createOpencodeMcpSync } from "./mcp.ts";
import { registerOpencodeWebTools } from "./web.ts";
const PREFIX = "[facade-models]";

/** 会出现在 opencode 的插件列表里 */
export const PLUGIN_ID = "agentfacade.models";

/** 状态就是 core 的 SyncState；`registered` 本 agent 没有维护者（没有显示它的界面） */
export type OpencodeState = SyncState<OpencodeV2Payload>;

export function freshState(): OpencodeState {
  return { gateway: "", from: "", lastGood: [], lastRefresh: null, lastError: null, registered: false };
}

/** 工厂的注入点，只有测试会用；生产路径全走默认值 */
export interface OpencodePluginOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  fetchOptions?: FetchOptions;
  /** 警告去哪。opencode 的插件没有 console 面板，写 stderr 最容易被看见 */
  warn?: (message: string) => void;
  /** 协议包覆盖，默认见 v2.ts 的 DEFAULT_PACKAGE */
  pkg?: string;
  /** provider 的显示名覆盖 */
  displayName?: string;
  /** 轮询器的定时器（测试注入假时钟） */
  timers?: PollerTimers;
  /** MCP 同步开关：优先级高于 config.json 顶层 "mcp"；两者都没写时 opencode 默认关闭（手动设 true 才开启） */
  mcp?: boolean;
  /** Web 工具覆盖开关：优先级高于 config.json 顶层 "web"；两者都没写时 opencode 默认关闭 */
  web?: boolean;
  /** Web 工具的超时预算（毫秒）；不给走 core 的 web 默认值 */
  webTimeoutMs?: number;
}

/** cancelled 与失败分开（前者是调用方自己不要了）；成功时把要注册的东西一起交回来 */
export type RefreshResult =
  | { ok: true; payload: OpencodeV2Payload }
  | { ok: false; cancelled: boolean; error: string };

/**
 * 重新解析网关并拉一次清单。失败不改 `lastGood`；被取消时不写 `lastError`（调用方的取消不是网关的错误）。
 */
export async function refresh(
  state: OpencodeState,
  options: OpencodePluginOptions = {},
  signal?: AbortSignal,
): Promise<RefreshResult> {
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${PREFIX} ${message}\n`));
  // 协议包：宿主选项 options.pkg > config.json 的 "api" > 默认 responses 包。config.json 写错的值报错不降级
  let pkg = options.pkg;
  if (pkg === undefined) {
    const configured = resolveConfiguredApi(options.home);
    if (!configured.ok) return { ok: false, cancelled: false, error: configured.error };
    pkg = packageForApi(configured.api);
  }
  // 密钥：环境变量名是 opencode 的事实（OPENCODE_FACADE_API_KEY → FACADE_API_KEY），文件是全机一份、由 core 读写。
  // 坏文件只报告、降级成空密钥：密钥坏了不该连带模型同步一起停（core 的约定）。
  const { key: authKey } = resolveHostAuthKey({
    prefix: "OPENCODE",
    env: options.env ?? process.env,
    home: options.home,
    warn,
  });
  const deps: SyncDeps<OpencodeV2Payload> = {
    // 地址优先级是 opencode 的事，core 只拿到排好序的候选
    resolve: () => resolveGateway(options.env ?? process.env, options.home),
    // 清单按 provider 为单位：整份 specs 就是一次注册。`state.gateway` 可以放心读 ——
    // core 在拉清单之前就写回了地址，而 toHost 只在成功那一步被调用。
    toHost: (specs) => [
      toV2Payload(specs, {
        baseUrl: state.gateway,
        // 空串是「没有密钥」（网关 public 模式），不是「不支持」：用 === 判，不靠真值
        apiKey: authKey === "" ? API_KEY : authKey,
        pkg,
        displayName: options.displayName,
      }),
    ],
    // 超时预算也是 opencode 的：启动路径上会 await 这个 hook
    fetchOptions: {
      ...options.fetchOptions,
      timeoutMs: options.fetchOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      // 拉目录也要能过鉴权：有密钥就带上 Authorization，没有就维持 public 模式的原行为
      ...(authKey === "" ? {} : { apiKey: authKey }),
    },
  };

  const outcome = await syncCatalog(state, deps, signal);
  if (!outcome.ok) return { ok: false, cancelled: outcome.cancelled, error: outcome.error };

  const payload = state.lastGood.at(-1);
  if (!payload) {
    // 到不了：core 只在 toHost 交出非空清单时报 ok。留着是因为 `.at()` 的类型就是「可能没有」。
    return { ok: false, cancelled: false, error: "the gateway catalog mapped to no provider" };
  }
  return { ok: true, payload };
}

/**
 * v2 agent 上下文只声明用到的那一格：那个包由 opencode 运行时提供，本仓没有这个依赖。
 * 形状来自官方文档的 `ctx.provider.transform((editor) => editor.add({ info, models }))` 用法。
 */
export interface OpencodeV2Editor {
  add(entry: OpencodeV2Payload): void;
}

export interface OpencodeV2Context {
  provider: {
    transform(callback: (editor: OpencodeV2Editor) => void): Promise<unknown>;
    /** v2 的域刷新；本插件不调它（周期刷新走 core 轮询 + transform 重新 add），声明它只是为了让调用方知道它存在 */
    reload?(): Promise<void>;
  };
  tool?: { transform(cb: (editor: { list(): readonly unknown[]; get(id: string): unknown; add(tool: Record<string, unknown>): void; update(id: string, fn: (tool: Record<string, unknown>) => void): void; remove(id: string): void }) => void): Promise<unknown> };
  mcp?: { transform(cb: (editor: { list(): readonly [string, Record<string, unknown>][]; get(name: string): Record<string, unknown> | undefined; set(name: string, config: Record<string, unknown>): void; update(name: string, fn: (config: Record<string, unknown>) => void): void; remove(name: string): void }) => void): Promise<unknown> };
  permission?: { assert(input: Record<string, unknown>): Promise<void> };
  /**
   * 会话钩子面：由 opencode 运行时注入。它的类型包不在本仓依赖里，这里只声明用到的那一格，
   * 形状照上游运行时（2.2.7 实测）：model.request 事件的 headers 可直接改。opencode 原生就发
   * 会话与父会话头，本插件把这两个 id 镜像成自己的 agentfacade-* 头，原生头一个都不碰。
   */
  session?: {
    hook(
      name: "model.request",
      handler: (event: {
        headers: Record<string, string | null>;
        agent?: unknown;
        sessionID?: unknown;
        /** 本次请求要发的模型；providerID 是 provider 名（不是模型 id），用来判断是不是发往我们这条线路 */
        model?: { id?: unknown; providerID?: unknown };
      }) => void,
    ): Promise<unknown>;
  };
}

/** 失败一律不注册，用户原有 providers 继续生效。没有「已经注册过」这种记忆，所以文案只说这次 */
export async function setup(
  ctx: OpencodeV2Context,
  options: OpencodePluginOptions = {},
): Promise<void> {
  const state = freshState();
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${PREFIX} ${message}\n`));
  // 会话身份头与网关是否可达无关：即使这一轮拉不到清单、provider 没注册，钩子也要在；
  // 钩子注册失败由 session-headers.ts 吞掉，绝不连带 provider 注册。
  await registerSessionHeaders(ctx);
  // 功能开关与 MCP/Web 初始化必须赶在模型刷新失败的早退之前：模型拉不到不该连累已启用的功能，
  // 两条功能各自独立，开关写错只 warn 并关掉对应功能。opencode 两项默认关（与 pi 默认开相反）：
  // 覆盖内置 web 工具和注入 MCP 服务器都是改动用户当前 agent 行为的动作，要用户手动打开。
  const mcpToggle = resolveFeatureToggle({ name: "mcp", hostValue: options.mcp, hostLabel: "OpencodePluginOptions", home: options.home, defaultEnabled: false });
  if (!mcpToggle.ok) warn(mcpToggle.error);
  const webToggle = resolveFeatureToggle({ name: "web", hostValue: options.web, hostLabel: "OpencodePluginOptions", home: options.home, defaultEnabled: false });
  if (!webToggle.ok) warn(webToggle.error);
  if (mcpToggle.ok && mcpToggle.enabled) {
    if (typeof ctx.mcp?.transform !== "function") {
      warn("MCP registration is not available (ctx.mcp missing) — skipping MCP sync");
    } else {
      const mcpSync = createOpencodeMcpSync(ctx, { env: options.env, home: options.home, warn, fetchOptions: options.fetchOptions });
      try {
        const outcome = await mcpSync.refresh();
        if (!outcome.ok && !outcome.cancelled) warn(`MCP sync failed: ${outcome.error}`);
      } catch (error) {
        warn(`MCP sync failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      startMcpPolling({
        prefix: "OPENCODE",
        sync: mcpSync,
        log: warn,
        env: options.env ?? process.env,
        home: options.home,
        timers: options.timers,
      });
    }
  }
  if (webToggle.ok && webToggle.enabled) {
    if (typeof ctx.tool?.transform !== "function") {
      warn("web tools are not available (ctx.tool missing) — skipping websearch/webfetch override");
    } else {
      try {
        const registered = await registerOpencodeWebTools(ctx, { env: options.env, home: options.home, warn, fetchOptions: options.fetchOptions, webTimeoutMs: options.webTimeoutMs });
        if (!registered) warn("web tools are not available (ctx.tool missing) — skipping websearch/webfetch override");
      } catch (error) {
        warn(`web tools could not be registered: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const result = await refresh(state, options);
  if (!result.ok) {
    // 取消是调用方自己的节流，不是网关出问题：安静地什么都不做
    if (result.cancelled) return;
    // 踩的是默认地址时多说一句怎么指别处，否则用户只看到一句 ECONNREFUSED
    const hint = state.from === "default" ? ` ${NO_GATEWAY_HINT}` : "";
    warn(`${result.error} — not registering provider "${PROVIDER_ID}"; the providers in your own config keep working.${hint}`);
    return;
  }

  await ctx.provider.transform((editor) => {
    editor.add(result.payload);
  });

  // 轮询：间隔解析、变化判定、「变了才重新注册」都在 core；这里只交「怎么拉一次」和「怎么生效」。
  // apply 用最近一次拉到的 payload（不重新 fetch）：清单没变时 core 根本不调 apply，editor 一次都不碰。
  let latest: OpencodeV2Payload | null = null;
  startCatalogPolling({
    prefix: "OPENCODE",
    initialIds: result.payload.models.map((model) => model.id),
    log: warn,
    env: options.env ?? process.env,
    home: options.home,
    timers: options.timers,
    refresh: async () => {
      const polled = await refresh(state, options);
      if (!polled.ok) return null;
      latest = polled.payload;
      return polled.payload.models.map((model) => model.id);
    },
    apply: async () => {
      // apply 只在清单真的变了时被 core 调，那时 refresh 必然成功过，latest 一定有值；
      // 空判只是类型上的防御，不是一条会走到的分支
      const payload = latest;
      if (payload === null) return;
      await ctx.provider.transform((editor) => {
        editor.add(payload);
      });
    },
  });
}

/** v2 插件的 default 导出形状：`{ id, setup }`（`Plugin.define()` 是恒等函数，只提供类型） */
export default {
  id: PLUGIN_ID,
  setup,
};
