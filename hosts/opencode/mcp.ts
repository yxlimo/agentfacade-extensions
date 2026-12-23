// opencode 侧的 MCP 注册表：core 的同步状态机决定清单与变化判定，这里只把清单写进
// ctx.mcp.transform 的编辑器。用户自己配置的同名条目不是我们管的：不覆盖、不删除，只 warn 跳过——
// 覆盖用户条目等于替用户改配置，而「我们管过哪些名字」只能由本插件自己记。

import { resolveHostAuthKey } from "../../core/auth.ts";
import { createMcpSync, mcpServerUrl, type McpSync } from "../../core/mcp.ts";
import type { FetchOptions } from "../../core/gateway.ts";
import { DEFAULT_TIMEOUT_MS, resolveGateway } from "./gateway-config.ts";

export interface OpencodeMcpEditor {
  list(): readonly [string, Record<string, unknown>][];
  get(name: string): Record<string, unknown> | undefined;
  set(name: string, config: Record<string, unknown>): void;
  update(name: string, fn: (config: Record<string, unknown>) => void): void;
  remove(name: string): void;
}

export interface OpencodeMcpContextLike {
  mcp?: {
    transform(cb: (editor: OpencodeMcpEditor) => void): Promise<unknown>;
  };
}

export interface OpencodeMcpOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  warn?: (message: string) => void;
  fetchOptions?: FetchOptions;
}

export function createOpencodeMcpSync(ctx: OpencodeMcpContextLike, options: OpencodeMcpOptions = {}): McpSync {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const env = options.env ?? process.env;
  const current = { gateway: "", apiKey: "" };
  const fetchOptions: FetchOptions = {
    ...options.fetchOptions,
    timeoutMs: options.fetchOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const managed = new Set<string>();

  return createMcpSync({
    resolveGateway: () => {
      const resolved = resolveGateway(env, options.home);
      if (resolved.ok) {
        current.gateway = resolved.gateway;
        const { key } = resolveHostAuthKey({ prefix: "OPENCODE", env, home: options.home });
        current.apiKey = key;
        if (key !== "") fetchOptions.apiKey = key;
        else delete fetchOptions.apiKey;
      }
      return resolved;
    },
    fetchOptions,
    log: (message) => warn(message),
    apply: async (servers) => {
      const transform = ctx.mcp?.transform;
      if (typeof transform !== "function") return;
      const desired = new Map<string, Record<string, unknown>>(
        servers.map((s) => [
          s.hostName,
          {
            type: "remote",
            url: mcpServerUrl(current.gateway, s),
            ...(current.apiKey !== "" ? { headers: { Authorization: `Bearer ${current.apiKey}` } } : {}),
          } as Record<string, unknown>,
        ]),
      );
      await transform.call(ctx.mcp, (editor) => {
        for (const name of [...managed]) {
          if (desired.has(name)) continue;
          try {
            editor.remove(name);
            managed.delete(name);
          } catch (error) {
            warn(`MCP server "${name}" could not be removed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        for (const [name, config] of desired) {
          const existing = typeof editor.get === "function" ? editor.get(name) : editor.list().find(([n]) => n === name)?.[1];
          if (existing !== undefined && !managed.has(name)) {
            warn(`MCP server "${name}" already exists in your config — skipping the gateway entry with that name`);
            continue;
          }
          if (existing !== undefined && managed.has(name) && JSON.stringify(existing) === JSON.stringify(config)) continue;
          try {
            editor.set(name, config);
            managed.add(name);
          } catch (error) {
            warn(`MCP server "${name}" could not be registered: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      });
    },
  });
}
