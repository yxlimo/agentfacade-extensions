// 功能开关：宿主选项 > 共用 config.json 顶层同名布尔字段 > 宿主默认。
// 开关写错必须可见（warn 后禁用单个功能即可），不能静默当没配，也不能把整个插件拖停：
// 调用方拿到 ok:false 时只 warn 并关掉对应功能，模型同步照常。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CONFIG_SEGMENTS } from "./gateway-config.ts";

export type FacadeFeatureName = "mcp" | "web";

export interface ResolveFeatureToggleOptions {
  name: FacadeFeatureName;
  hostValue?: unknown;
  hostLabel: string;
  home?: string;
  defaultEnabled: boolean;
}

export type ResolveFeatureToggleResult =
  | { ok: true; enabled: boolean; source: "host" | "config" | "default" }
  | { ok: false; error: string };

const CONFIG_DISPLAY = "~/.config/agentfacade/config.json";

/**
 * 解析一个功能开关。hostValue 非 undefined 时必须是 boolean，否则错误点名宿主与字段；
 * config 文件缺失或没有该键走默认；JSON 坏或该键不是 boolean 返回 ok:false。
 * 只读共用配置文件，旧名文件不读这两个字段（旧文件是兼容入口，不承载新开关）。
 */
export function resolveFeatureToggle(options: ResolveFeatureToggleOptions): ResolveFeatureToggleResult {
  if (options.hostValue !== undefined) {
    if (typeof options.hostValue !== "boolean") {
      return {
        ok: false,
        error: `${options.hostLabel} "${options.name}" must be a boolean, got ${JSON.stringify(options.hostValue)}`,
      };
    }
    return { ok: true, enabled: options.hostValue, source: "host" };
  }
  const home = options.home ?? os.homedir();
  const file = path.join(home, ...CONFIG_SEGMENTS);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: true, enabled: options.defaultEnabled, source: "default" };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `${CONFIG_DISPLAY} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: true, enabled: options.defaultEnabled, source: "default" };
  }
  const value = (data as Record<string, unknown>)[options.name];
  if (value === undefined) return { ok: true, enabled: options.defaultEnabled, source: "default" };
  if (typeof value !== "boolean") {
    return {
      ok: false,
      error: `${CONFIG_DISPLAY} "${options.name}" must be a boolean, got ${JSON.stringify(value)}`,
    };
  }
  return { ok: true, enabled: value, source: "config" };
}
