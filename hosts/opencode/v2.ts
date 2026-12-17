// opencode v2 的 provider 注入形状（本机 2.2.7 实测 dump 出来的，见 docs/design.md 的 OpenCode 一节）。
// 与 v1 的差别是这次重写的理由：v2 没有 `capabilities.reasoning`，可选变体挂在 `variants`。
// variants 条目形状取自 opencode 源码 packages/core/src/variant.ts：按 provider package
// 分叉——默认 `@opencode/ai/providers/openai-compatible-responses`（openResponses 协议，variant.ts:117-120），
// 每档 { id, settings: { reasoningEffort, reasoningSummary:"auto", include:["reasoning.encrypted_content"] } }
// （responsesEffort，variant.ts:113-115），off/none 档 id="none" 且不带 reasoningEffort；
//  anthropic 包则回 thinking 形状（adaptive/disabled）。开关（efforts 为空）时：responses 给 none + thinking
// （thinking 档同 responsesEffort("high") 形状），anthropic 保留 adaptive toggle 两条（见 variantsFor 两支注释）。
// 也不 import `@opencode/plugin`：那个包由运行时提供。

import type { AdapterOptions, ModelSpec } from "../../core/types.ts";
import type { FacadeApi } from "../../core/protocol.ts";
import { PROVIDER_ID, PROVIDER_NAME, providerBaseUrl } from "./catalog.ts";

/** 没声明按**支持**（与 pi 的缺省一致）：缺省关掉工具会把模型降级成只会聊天 */
function toolsFor(spec: ModelSpec): boolean {
  return spec.toolCall === null ? true : spec.toolCall;
}

/**
 * 没报模态时退回录制里的常量（`~/.config/opencode/shay-models.jsonc` 的实录制，16 个模型全是这两项）。
 * 退回的是录制里的事实，不是推断：网关报了就以网关为准，连 `input: []` 也照它的来。
 */
const INPUT_MODALITIES = ["text", "image"] as const;
const OUTPUT_MODALITIES = ["text"] as const;

function modalitiesFor(spec: ModelSpec): { input: string[]; output: string[] } {
  if (spec.modalities === null) return { input: [...INPUT_MODALITIES], output: [...OUTPUT_MODALITIES] };
  return { input: [...spec.modalities.input], output: [...spec.modalities.output] };
}

/**
 * 条目形状来自 opencode 2.x 的 packages/core/src/variant.ts，不是猜的：
 * 我们那个 provider package 只产出 disabled 与 summarized adaptive 两种 thinking 设置。
 */
export type OpencodeV2VariantSettings = {
  thinking?:
    | { type: "disabled" }
    | { type: "adaptive"; display: "summarized"; effort?: string };
  reasoningEffort?: string;
  reasoningSummary?: string;
  include?: readonly string[];
};

export type OpencodeV2Variant = {
  id: string;
  settings: OpencodeV2VariantSettings;
};

/**
 * 档位只在 opencode 这边收敛：core 给的 efforts 是网关原样。明确不支持思考就保持空数组，
 * 别把不支持的模型塞进选择器；efforts 为空不是「关掉思考」，那时要给 toggle 那两条。
 * responses 支：每档同 responsesEffort 形状（variant.ts:113-115），off/none 档 id="none" 不带 reasoningEffort
 * （variant.ts:54 的 toggle 里 off 是独立条目、efforts() 外承载的形状）；开关时给 none + thinking
 * （thinking 档 = responsesEffort("high")），与 variant.ts:54 + :117-120 的语义一致。
 * anthropic 支：原 thinking 形状保留（旧包行为不变）。
 */
function variantsFor(spec: ModelSpec, api: OpencodeApi = "openai-responses"): OpencodeV2Variant[] {
  if (!spec.reasoning) return [];
  if (api === "anthropic-messages") {
    if (spec.efforts.length === 0) {
      return [
        { id: "none", settings: { thinking: { type: "disabled" } } },
        { id: "thinking", settings: { thinking: { type: "adaptive", display: "summarized" } } },
      ];
    }
    return spec.efforts.map((effort) =>
      effort === "off" || effort === "none"
        ? { id: "none", settings: { thinking: { type: "disabled" } } }
        : { id: effort, settings: { thinking: { type: "adaptive", display: "summarized", effort } } },
    );
  }
  // responses / chat：responses 形状覆盖两家（chat 的 reasoningEffort 就是 variant.ts:94 那个 openaiChat 形状的超集）
  const effortVariant = (effort: string): OpencodeV2Variant => ({
    id: effort,
    settings: {
      reasoningEffort: effort,
      reasoningSummary: "auto",
      include: ["reasoning.encrypted_content"],
    },
  });
  if (spec.efforts.length === 0) {
    return [{ id: "none", settings: {} }, effortVariant("high")];
  }
  return spec.efforts.map((effort) =>
    effort === "off" || effort === "none" ? { id: "none", settings: {} } : effortVariant(effort),
  );
}

/** opencode v2 的一条模型定义（`Model.Info` 的运行时形状） */
export interface OpencodeV2Model {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  capabilities: {
    tools: boolean;
    input: string[];
    output: string[];
  };
  /** 可选变体：支持思考的模型按 effort 档位或 toggle 形状生成，不支持思考的恒为空数组 */
  variants: OpencodeV2Variant[];
  time: { released: number };
  cost: unknown[];
  status: "active";
  enabled: boolean;
  limit: { context: number; output: number };
}

/** opencode v2 的一个 provider 定义（`Provider.Info` + 我们写进去的 settings） */
export interface OpencodeV2ProviderInfo {
  id: string;
  name: string;
  /** 显式开启：`Provider.Info.empty()` 的缺省是 `auto` */
  activation: "enabled";
  /** 协议包：决定走哪套方言 */
  package: string;
  settings: { baseURL: string; apiKey: string };
}

/** 一次 `editor.add()` 的完整入参 */
export interface OpencodeV2Payload {
  info: OpencodeV2ProviderInfo;
  models: OpencodeV2Model[];
}

/** `name` 必须覆盖：`Model.Info.default()` 给的 name 是裸 id，选择器里就全是机器名 */
export function toV2Model(spec: ModelSpec, providerID: string = PROVIDER_ID, api: OpencodeApi = "openai-responses"): OpencodeV2Model {
  return {
    id: spec.id,
    modelID: spec.id,
    providerID,
    name: spec.displayName,
    capabilities: {
      tools: toolsFor(spec),
      ...modalitiesFor(spec),
    },
    variants: variantsFor(spec, api),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: spec.contextWindow, output: spec.maxOutputTokens },
  };
}

/** 整份清单 → 一次注入。空清单不该走到这里（core 把空清单判成失败）。 */
export function toV2Payload(
  specs: readonly ModelSpec[],
  opts: AdapterOptions & { pkg?: string; displayName?: string },
): OpencodeV2Payload {
  const pkg = opts.pkg ?? DEFAULT_PACKAGE;
  const api = apiForPackage(pkg);
  return {
    info: {
      id: PROVIDER_ID,
      name: opts.displayName ?? PROVIDER_NAME,
      activation: "enabled",
      package: pkg,
      settings: { baseURL: providerBaseUrl(opts.baseUrl, api), apiKey: opts.apiKey },
    },
    models: specs.map((spec) => toV2Model(spec, PROVIDER_ID, api)),
  };
}

/**
 * 实测结论，不是按名字推断的：`@ai-sdk/anthropic`（v1 写法）在 v2 上直接失败，因为 v2 要求 package 导出
 * `model(modelID, settings)`；`@opencode/ai/providers/anthropic` 可用，真机 `opencode run` 回了 PONG。
 * 另一个候选 `@opencode/ai/providers/openai-compatible` 没有实测。换包就是换方言，换之前先验一次真实请求。
 */
export const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible-responses";

/** 包名 → 协议的映射只在 opencode 这一侧（宿主词汇，不进 core）。未知包按默认协议处理，以便 variants/baseURL 有确定出口 */
export type OpencodeApi = FacadeApi;
export function apiForPackage(pkg: string): OpencodeApi {
  switch (pkg) {
    case "@opencode/ai/providers/openai":
    case "@opencode/ai/providers/openai-compatible-responses":
      return "openai-responses";
    case "@opencode/ai/providers/openai-compatible":
      return "openai-completions";
    case "@opencode/ai/providers/anthropic":
      return "anthropic-messages";
    default:
      return "openai-responses";
  }
}

/** 协议标识 → 本宿主用的协议包（config.json 的 "api" 反查包名时用） */
export function packageForApi(api: FacadeApi): string {
  switch (api) {
    case "openai-completions":
      return "@opencode/ai/providers/openai-compatible";
    case "anthropic-messages":
      return "@opencode/ai/providers/anthropic";
    default:
      return DEFAULT_PACKAGE;
  }
}
