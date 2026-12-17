// 期望值的**手写快照**：由 test/check.ts 里那份 SNAPSHOT_SPECS（6 条显式 ModelSpec）人工推导，
// 不由任何程序生成。
//
// 与测试分开放着，是为了让「改映射」这件事必须同时改两处：v2.ts 与这里。
// 生成式的期望值做不到这一点 —— 实现改成什么样，期望值就跟着变成什么样，永远绿。
//
// 文件名叫 expected 而不是 fixtures.json：这里**没有**网关报文的拷贝。网关报文的形状只留一份
// （在 core 的测试里），agent 这一层只认 ModelSpec。
//
// 默认口径已切到 responses（这一版）：
// 默认口径为 responses：
//   · package 默认 openai-compatible-responses；baseURL 默认 <gw>/openai/v1（pkg=anthropic 时回 <gw>/anthropic/v1）；
//   · variants 默认 responses 形状：每档 { id, settings: { reasoningEffort, reasoningSummary:"auto",
//     include:["reasoning.encrypted_content"] } }，off/none 档 id="none" 且不带 reasoningEffort。
//     reasoning 但 efforts 为空的 toggle 两条见 bare/zeros：{id:"none", settings:{}} 与
//     {id:"high", settings:{reasoningEffort:"high", reasoningSummary:"auto", include:[...]}}。

import type { OpencodeV2Payload } from "../v2.ts";

/**
 * 网关报过这三项时的形状：能调工具、模态 text+image。
 *
 * SNAPSHOT_SPECS 里那 6 条都显式写了 `toolCall: true` 与 `modalities: {input: ["text","image"],
 * output: ["text"]}`，所以快照里这一格是同一个对象 —— 但它**不是**常量回填：v2.ts 从 spec
 * 取值（见 test/check.ts 里 toolCall=false / modalities=[] 那几条用例）。
 */
const CAPABILITIES = {
  tools: true,
  input: ["text", "image"],
  output: ["text"],
};

export const EXPECTED: OpencodeV2Payload = {
  info: {
    id: "agentfacade",
    name: "AgentFacade (main route)",
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible-responses",
    settings: { baseURL: "http://gateway.example:6450/openai/v1", apiKey: "public" },
  },
  models: [
    {
      id: "coder-a",
      modelID: "coder-a",
      providerID: "agentfacade",
      name: "Coder A",
      capabilities: CAPABILITIES,
      // off 落成 none 且不带 reasoningEffort，其余每档一条 responses 形状并带同名 effort —— id 用网关原字符串
      variants: [
        { id: "none", settings: {} },
        { id: "low", settings: { reasoningEffort: "low", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "max", settings: { reasoningEffort: "max", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
      ],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 1000000, output: 384000 },
    },
    {
      id: "dsh-manager",
      modelID: "dsh-manager",
      providerID: "agentfacade",
      name: "Deepseek Harness Manager",
      capabilities: CAPABILITIES,
      variants: [
        { id: "none", settings: {} },
        { id: "default", settings: { reasoningEffort: "default", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "low", settings: { reasoningEffort: "low", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "medium", settings: { reasoningEffort: "medium", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "xhigh", settings: { reasoningEffort: "xhigh", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "max", settings: { reasoningEffort: "max", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
      ],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 1000000, output: 128000 },
    },
    {
      id: "flat",
      modelID: "flat",
      providerID: "agentfacade",
      name: "Flat",
      capabilities: CAPABILITIES,
      variants: [],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 200000, output: 4096 },
    },
    {
      // 名字与 id 一样只是这条输入的事实（displayName === id），不是「缺了才退回」的回填
      id: "bare",
      modelID: "bare",
      providerID: "agentfacade",
      name: "bare",
      capabilities: CAPABILITIES,
      // reasoning 但网关一个档位都没报：responses 口径的 toggle 两条——
      // none 不带任何 reasoning 设置，thinking 只带 reasoningSummary 与 include（没有档位可填 reasoningEffort）
      variants: [
        { id: "none", settings: {} },
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
      ],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 200000, output: 4096 },
    },
    {
      // 窗口是 core 归一后的值（200000/4096）；「0 也算没说」那条规则属于 core 的用例
      id: "zeros",
      modelID: "zeros",
      providerID: "agentfacade",
      name: "zeros",
      capabilities: CAPABILITIES,
      variants: [
        { id: "none", settings: {} },
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
      ],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 200000, output: 4096 },
    },
    {
      // 非默认的窗口值原样搬（归一成数字是 core 的事）
      id: "weird",
      modelID: "weird",
      providerID: "agentfacade",
      name: "Weird",
      capabilities: CAPABILITIES,
      // 网关这份档位既拼错（midium）又重复（high 两次）：照原样搬，不去重不改名
      variants: [
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "none", settings: {} },
        { id: "midium", settings: { reasoningEffort: "midium", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
        { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
      ],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 131072, output: 32768 },
    },
  ],
};
