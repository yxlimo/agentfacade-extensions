// pi 侧的 web 工具：通过 pi.registerTool 注册 web_search / web_fetch，执行时经网关完成搜索/抓取。
// 网关路径与报文都在 core/web.ts；这里只做参数校验、当前网关/密钥解析与结果回填。

import { resolveHostAuthKey } from "../../core/auth.ts";
import type { FetchOptions } from "../../core/gateway.ts";
import {
  DEFAULT_WEB_TIMEOUT_MS,
  fetchWeb,
  formatWebFetch,
  formatWebSearch,
  searchWeb,
  type WebFetchRequest,
  type WebSearchRequest,
} from "../../core/web.ts";
import { resolveGateway } from "./gateway-config.ts";

export interface PiToolResult {
  content: { type: "text"; text: string }[];
  details?: unknown;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (...args: any[]) => Promise<PiToolResult>;
}

export interface PiToolApi {
  registerTool?(tool: PiToolDefinition): void;
}

export interface PiWebOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  warn?: (message: string) => void;
  fetchOptions?: FetchOptions;
  webTimeoutMs?: number;
}

function nonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

function parseExecuteArgs(args: unknown[]): { params: Record<string, unknown>; signal?: AbortSignal } {
  // 真 pi 的签名是 execute(toolCallId, params, signal, ...)；宽容地也认 execute(params, signal)
  if (typeof args[0] === "string") {
    const params = args[1];
    return {
      params: typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {},
      signal: args[2] instanceof AbortSignal ? args[2] : undefined,
    };
  }
  const params = args[0];
  return {
    params: typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {},
    signal: args[1] instanceof AbortSignal ? args[1] : undefined,
  };
}

export function registerPiWebTools(pi: PiToolApi, options: PiWebOptions = {}): boolean {
  if (typeof pi.registerTool !== "function") return false;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const env = options.env ?? process.env;

  const callOptions = (signal?: AbortSignal): FetchOptions => {
    const { key } = resolveHostAuthKey({ prefix: "PI", env, home: options.home });
    return {
      ...(options.fetchOptions?.fetchImpl ? { fetchImpl: options.fetchOptions.fetchImpl } : {}),
      timeoutMs: options.webTimeoutMs ?? DEFAULT_WEB_TIMEOUT_MS,
      ...(key !== "" ? { apiKey: key } : {}),
      ...(signal ? { signal } : {}),
    };
  };
  const gateway = (): string => {
    const resolved = resolveGateway(env, options.home);
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.gateway;
  };

  const webSearch: PiToolDefinition = {
    name: "web_search",
    label: "Web Search",
    description: "Search the web through the AgentFacade gateway and return an answer with sources.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        queries: { type: "array", items: { type: "string" } },
        numResults: { type: "integer", minimum: 1, maximum: 20 },
        includeContent: { type: "boolean" },
        recencyFilter: { type: "string", enum: ["day", "week", "month", "year"] },
        domainFilter: { type: "array", items: { type: "string" } },
        category: { type: "string" },
        objective: { type: "string" },
      },
      additionalProperties: false,
    },
    execute: async (...args: unknown[]) => {
      const { params, signal: rawSignal } = parseExecuteArgs(args);
      const queries = nonEmptyStrings(params.queries);
      const query = typeof params.query === "string" && params.query.trim() !== "" ? params.query : undefined;
      if (queries.length === 0 && query === undefined) {
        throw new Error("web_search requires at least one non-empty query or queries entry");
      }
      const request: WebSearchRequest = {
        ...(Array.isArray(params.queries) && params.queries.length > 0 ? { queries: params.queries.filter((v): v is string => typeof v === "string") } : {}),
        ...(typeof params.query === "string" ? { query: params.query } : {}),
        ...(typeof params.numResults === "number" ? { numResults: params.numResults } : {}),
        ...(typeof params.includeContent === "boolean" ? { includeContent: params.includeContent } : {}),
        ...(typeof params.recencyFilter === "string" ? { recencyFilter: params.recencyFilter } : {}),
        ...(Array.isArray(params.domainFilter) ? { domainFilter: params.domainFilter.filter((v) => typeof v === "string") as string[] } : {}),
        ...(typeof params.category === "string" ? { category: params.category } : {}),
        ...(typeof params.objective === "string" ? { objective: params.objective } : {}),
      };
      const outcome = await searchWeb(gateway(), request, callOptions(rawSignal));
      if (!outcome.ok) throw new Error(outcome.error);
      return { content: [{ type: "text" as const, text: formatWebSearch(outcome.value) }], details: outcome.value };
    },
  };

  const webFetch: PiToolDefinition = {
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch one or more URLs through the AgentFacade gateway and return their content.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        urls: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["readable", "raw"] },
        forceClone: { type: "boolean" },
      },
      additionalProperties: false,
    },
    execute: async (...args: unknown[]) => {
      const { params, signal: rawSignal } = parseExecuteArgs(args);
      const urls = nonEmptyStrings(params.urls);
      const url = typeof params.url === "string" && params.url.trim() !== "" ? params.url : undefined;
      if (urls.length === 0 && url === undefined) {
        throw new Error("web_fetch requires at least one non-empty url or urls entry");
      }
      for (const target of [...urls, ...(url !== undefined ? [url] : [])]) {
        let parsed: URL;
        try {
          parsed = new URL(target);
        } catch {
          throw new Error(`web_fetch requires an http(s) URL: ${target}`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error(`web_fetch requires an http(s) URL: ${target}`);
        }
      }
      const request: WebFetchRequest = {
        ...(Array.isArray(params.urls) && params.urls.length > 0 ? { urls: params.urls.filter((v): v is string => typeof v === "string") } : {}),
        ...(typeof params.url === "string" ? { url: params.url } : {}),
        ...(params.mode === "readable" || params.mode === "raw" ? { mode: params.mode } : {}),
        ...(typeof params.forceClone === "boolean" ? { forceClone: params.forceClone } : {}),
      };
      const outcome = await fetchWeb(gateway(), request, callOptions(rawSignal));
      if (!outcome.ok) throw new Error(outcome.error);
      return { content: [{ type: "text" as const, text: formatWebFetch(outcome.value) }], details: outcome.value };
    },
  };

  pi.registerTool(webSearch);
  pi.registerTool(webFetch);
  return true;
}
