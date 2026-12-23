// pi 侧的 MCP 注册表：core 的同步状态机决定「拉什么、何时算变了」，这里只把清单落成
// pi.registerMcpServer/unregisterMcpServer 调用。网关路径与报文形状不出现在这里（core/mcp.ts 的事）。
// 注册/卸载逐条抛错只 warn 跳过：一个坏条目不该连累其它服务器，pi 本身对同名冲突也是逐条抛。

import { resolveHostAuthKey } from "../../core/auth.ts";
import { createMcpSync, mcpServerUrl, type McpSync, type NamedMcpServerSpec } from "../../core/mcp.ts";
import type { FetchOptions } from "../../core/gateway.ts";
import { DEFAULT_TIMEOUT_MS, resolveGateway } from "./gateway-config.ts";

export interface PiMcpServerConfig {
  url: string;
  headers?: Record<string, string>;
  description?: string;
}

export interface PiMcpApi {
  registerMcpServer?(name: string, config: PiMcpServerConfig): void;
  unregisterMcpServer?(name: string): void;
}

export interface PiMcpOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  warn?: (message: string) => void;
  fetchOptions?: FetchOptions;
}

interface Managed {
  id: string;
  name: string;
  endpoint: string;
  url: string;
}

export function createPiMcpSync(pi: PiMcpApi, options: PiMcpOptions = {}): McpSync {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const env = options.env ?? process.env;
  // 当前网关与密钥每次同步解析：connect/key 命令改完后下一次 refresh 自动用新值，不靠重启。
  const current = { gateway: "", apiKey: "" };
  const fetchOptions: FetchOptions = {
    ...options.fetchOptions,
    timeoutMs: options.fetchOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const managed = new Map<string, Managed>();
  const sameManaged = (a: Managed | undefined, server: NamedMcpServerSpec, url: string): boolean =>
    a !== undefined && a.id === server.id && a.name === server.name && a.endpoint === server.endpoint && a.url === url;

  return createMcpSync({
    resolveGateway: () => {
      const resolved = resolveGateway(env, options.home);
      if (resolved.ok) {
        current.gateway = resolved.gateway;
        const { key } = resolveHostAuthKey({ prefix: "PI", env, home: options.home });
        current.apiKey = key;
        if (key !== "") fetchOptions.apiKey = key;
        else delete fetchOptions.apiKey;
      }
      return resolved;
    },
    fetchOptions,
    log: (message) => warn(message),
    apply: (servers) => {
      const desired = new Map(servers.map((s) => [s.hostName, s]));
      for (const [hostName, old] of [...managed.entries()]) {
        if (desired.has(hostName)) continue;
        try {
          pi.unregisterMcpServer?.(hostName);
          managed.delete(hostName);
        } catch (error) {
          warn(`MCP server "${hostName}" (${old.id}) could not be unregistered: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      for (const server of servers) {
        const url = mcpServerUrl(current.gateway, server);
        if (sameManaged(managed.get(server.hostName), server, url)) continue;
        const config: PiMcpServerConfig = {
          url,
          ...(current.apiKey !== "" ? { headers: { Authorization: `Bearer ${current.apiKey}` } } : {}),
          description: server.name,
        };
        try {
          pi.registerMcpServer?.(server.hostName, config);
        } catch (error) {
          warn(`MCP server "${server.hostName}" (${server.id}) could not be registered: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        managed.set(server.hostName, { id: server.id, name: server.name, endpoint: server.endpoint, url });
      }
    },
  });
}
