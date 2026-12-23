// opencode 侧的 web 工具：覆盖内置的 websearch/webfetch（同名工具，后注册者胜出），
// 执行时经网关完成搜索/抓取。网关路径与报文都在 core/web.ts；这里管权限断言、参数口径与结果回填。
// 覆盖而非另起新名的原因：内置工具在 pre 阶段先注册、外部插件在后，同名 add 正好替换，
// 模型侧看到的工具名与参数形状保持不变，不需要模型改调用方式。

import { resolveHostAuthKey } from "../../core/auth.ts";
import type { FetchOptions } from "../../core/gateway.ts";
import {
  DEFAULT_WEB_TIMEOUT_MS,
  fetchWeb,
  formatWebFetch,
  formatWebSearch,
  searchWeb,
} from "../../core/web.ts";
import { resolveGateway } from "./gateway-config.ts";

export interface OpencodeToolEditor {
  list(): readonly unknown[];
  get(id: string): unknown;
  add(tool: Record<string, unknown>): void;
  update(id: string, fn: (tool: Record<string, unknown>) => void): void;
  remove(id: string): void;
}

export interface OpencodeToolContextLike {
  mcp?: unknown;
  permission?: { assert(input: Record<string, unknown>): Promise<void> };
  tool?: {
    transform(cb: (editor: OpencodeToolEditor) => void): Promise<unknown>;
  };
}

export interface OpencodeWebOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  warn?: (message: string) => void;
  fetchOptions?: FetchOptions;
  webTimeoutMs?: number;
}

interface ToolContext {
  messageID?: unknown;
  id?: unknown;
  sessionID?: unknown;
  agent?: unknown;
  signal?: AbortSignal;
  getSignal?: () => AbortSignal | undefined;
  [key: string]: unknown;
}

export const WEBSEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
  additionalProperties: false,
};

export const WEBFETCH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string" },
    format: { type: "string", enum: ["text", "markdown", "html"] },
    timeout: { type: "number", exclusiveMinimum: 0, maximum: 120 },
  },
  required: ["url"],
  additionalProperties: false,
};
const WEBFETCH_MAX_TIMEOUT_SECONDS = 120;
function siteResources(url: string): string[] {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0];
  if (origin) return [origin, `${origin}/*`];
  return /[*?]/.test(url) ? [] : [url];
}
export async function registerOpencodeWebTools(ctx: OpencodeToolContextLike, options: OpencodeWebOptions = {}): Promise<boolean> {
  const transform = ctx.tool?.transform;
  if (typeof transform !== "function") return false;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const env = options.env ?? process.env;

  const gateway = (): string => {
    const resolved = resolveGateway(env, options.home);
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.gateway;
  };
  const callOptions = (context: ToolContext, timeoutMs?: number): FetchOptions => {
    const { key } = resolveHostAuthKey({ prefix: "OPENCODE", env, home: options.home });
    const signal = context.signal ?? (typeof context.getSignal === "function" ? context.getSignal() : undefined);
    return {
      ...(options.fetchOptions?.fetchImpl ? { fetchImpl: options.fetchOptions.fetchImpl } : {}),
      timeoutMs: timeoutMs ?? options.webTimeoutMs ?? DEFAULT_WEB_TIMEOUT_MS,
      ...(key !== "" ? { apiKey: key } : {}),
      ...(signal ? { signal } : {}),
    };
  };
  const assertPermission = async (action: string, resource: string, metadata: Record<string, unknown>, save: string[], context: ToolContext): Promise<void> => {
    if (typeof ctx.permission?.assert !== "function") return;
    await ctx.permission.assert({
      action,
      resources: [resource],
      save,
      metadata,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      sessionID: context.sessionID,
      agent: context.agent,
    });
  };

  const websearch = {
    name: "websearch",
    id: "websearch",
    description: "Search the web through the AgentFacade gateway and return an answer with sources.",
    input: WEBSEARCH_INPUT_SCHEMA,
    execute: async (input: { query: string }, context: ToolContext = {}) => {
      await assertPermission("websearch", input.query, { query: input.query }, ["*"], context);
      const outcome = await searchWeb(gateway(), { query: input.query }, callOptions(context));
      if (!outcome.ok) throw new Error(outcome.error);
      return { content: formatWebSearch(outcome.value), metadata: { responseId: outcome.value.responseId } };
    },
  };

  const webfetch = {
    name: "webfetch",
    id: "webfetch",
    description: "Fetch a URL through the AgentFacade gateway and return its content.",
    input: WEBFETCH_INPUT_SCHEMA,
    execute: async (input: { url: string; format?: string; timeout?: number }, context: ToolContext = {}) => {
      const url = input.url.split("#")[0];
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`webfetch requires an http(s) URL: ${input.url}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`webfetch requires an http(s) URL: ${input.url}`);
      }
      let timeoutMs: number | undefined;
      if (typeof input.timeout === "number") {
        if (!Number.isFinite(input.timeout) || input.timeout <= 0 || input.timeout > WEBFETCH_MAX_TIMEOUT_SECONDS) {
          throw new Error(`webfetch timeout must be > 0 and <= ${WEBFETCH_MAX_TIMEOUT_SECONDS} seconds`);
        }
        timeoutMs = input.timeout * 1000;
      }
      await assertPermission("webfetch", url, { ...input, url }, siteResources(url), context);
      const outcome = await fetchWeb(
        gateway(),
        { url, mode: input.format === "html" ? "raw" : "readable" },
        callOptions(context, timeoutMs),
      );
      if (!outcome.ok) throw new Error(outcome.error);
      const item = outcome.value.urls[0];
      if (item === undefined) throw new Error("webfetch returned no results");
      if (item.error !== null) throw new Error(item.error);
      return { content: formatWebFetch(outcome.value), metadata: { responseId: outcome.value.responseId } };
    },
  };

  await transform.call(ctx.tool, (editor) => {
    // 上游 core registry 里同名 add 直接按键覆盖，不需要先 remove；反过来先 remove 再 add
    // 时若 add 抛错会把内置工具删掉，用户直接失去 websearch/webfetch。
    // 保留内置工具的 options（codemode 暴露策略），没有就退回 direct（codemode:false）。
    const addOver = (tool: Record<string, unknown>, fallbackOptions: Record<string, unknown>): void => {
      const existing = typeof editor.get === "function" ? editor.get(String(tool.name)) : undefined;
      const existingOptions = existing !== null && typeof existing === "object" && !Array.isArray(existing)
        ? (existing as Record<string, unknown>).options
        : undefined;
      editor.add({ ...tool, options: existingOptions ?? fallbackOptions });
    };
    addOver(websearch as unknown as Record<string, unknown>, { codemode: false });
    addOver(webfetch as unknown as Record<string, unknown>, { codemode: false });
  });
  return true;
}
