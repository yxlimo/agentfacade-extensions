// test/check.ts — pi-agentfacade 的自检。
//
//   cd hosts/pi && node --experimental-strip-types test/check.ts
//
// 覆盖五块：
//   · 字段映射：ModelSpec[] → pi 的 provider 配置。输入面是下面手写的 SPECS（17 条），
//     期望值写在 fixtures/expected.ts 里 —— 手写快照，不由任何程序生成。
//     网关报文长什么样不在这层：那是 core 的事，形状只留一份。
//   · 网关地址解析：PI_FACADE_GATEWAY > FACADE_GATEWAY > 配置文件
//   · 真实网络：起一个 127.0.0.1 的假网关（startFakeUpstream），走真的 fetch；
//     可达时注册的模型数等于 /v1/models 的 data 长度，不可达时**不注册**且不抛
//   · 刷新与命令：refreshModels 重新拉、拉不到时交回上一次的清单而不是空数组、
//     /facade-models 显示的几个数字
//   · session-affinity 头：真的 pi-ai stream 打本地假上游 —— compat 旗子要真的到得了
//     请求头才算数（配置对象上的断言不是证据）
//
// 全部离线：假网关在本机、清单是手写的 ModelSpec，不碰真网关也不花额度。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import facadeModels, { describe, refresh, type PiExtensionApi, type PluginOptions, type PluginState, type RefreshModels } from "../index.ts";
import {
  effectiveEfforts,
  levelMap,
  toPiModelEntry,
  toProviderConfig,
  type PiModelEntry,
  type PiProviderConfig,
} from "../catalog.ts";
import { fetchModelList, modelsUrl } from "../../../core/gateway.ts";
import type { PollerTimers } from "../../../core/poll.ts";
import type { ModelSpec } from "../../../core/types.ts";
import { resolveGateway } from "../gateway-config.ts";
import { EXPECTED as EXPECTED_SNAPSHOT } from "../fixtures/expected.ts";
import {
	createParentSessionIdResolver,
	readFirstLineSync,
	type AgentStartEvent,
	type HookContextLike,
	type ProviderHeaderEvent,
} from "../session-headers.ts";
import { startFakeUpstream, type CapturedRequest } from "./fake-upstream.ts";

// 线上用例的对象：真的 pi-ai（与 pi 同版钉死）。默认走 openai-responses 真流；
// 手动切 anthropic 的两条保留用例走 anthropic-messages 真流。不打桩 fetch，
// 桩只能断言测试自己构造的东西，断言不了 pi-ai 实际发了什么。
import { stream as streamResponses, streamSimple as streamSimpleResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { stream as streamAnthropic, streamSimple as streamSimpleAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Model } from "@earendil-works/pi-ai";
const EXPECTED = EXPECTED_SNAPSHOT;

/**
 * 一条 ModelSpec 的构造器：只写这条用例关心的字段，其余按「网关没报」的默认值。
 *
 * 默认值不是断言（下面每处断言仍然逐字写出期望结果）；它存在的理由只是 ModelSpec 有
 * 八格，而一条用例通常只关心其中两三格。
 */
function spec(fields: Partial<ModelSpec> & { id: string }): ModelSpec {
  return {
    displayName: fields.id,
    reasoning: true,
    efforts: [],
    contextWindow: 200000,
    maxOutputTokens: 4096,
    toolCall: null,
    modalities: null,
    cost: null,
    ...fields,
  };
}

/**
 * 快照用例的输入：17 条 ModelSpec —— **agent 的输入**，不是网关的报文。
 *
 * 为什么不放一份录制：agent 的职责是「ModelSpec → agent 配置」。网关报文的形状只该有一份
 * （在 core 的测试里）；agent 测试再抄一份，网关换个渲染这一层就得跟着改，而它一个字段
 * 都没变。这里要覆盖的是**映射真正处理的形状**：`off` 单独一档、四档齐全、四档齐全但
 * 夹着 `default` 与 `xhigh`、`none`、拼错的 `midium`、以及窗口/输出上限各不相同的那些。
 *
 * 三个新字段按「这一版网关没报」写：`toolCall` 照录制（model-09/10 是 false，pi 不用
 * 它），`modalities` 与 `cost` 是 null。`cost: null` 走「没报价」那条分支，所以快照里的
 * 价格全是 0 —— 有价格的用例单独列在下面。
 */
const SPECS: ModelSpec[] = [
  spec({ id: "model-01", displayName: "Model 01", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 384000 }),
  spec({ id: "model-02", displayName: "Model 02", efforts: ["off", "default", "low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-03", displayName: "Model 03", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-04", displayName: "Model 04", efforts: ["off", "none", "high"], contextWindow: 1048576, maxOutputTokens: 65536 }),
  // "midium" 是上游真实拼写：原样进 levelMap（收敛规则自己决定它映到哪）
  spec({ id: "model-05", displayName: "Model 05", efforts: ["off", "low", "midium", "high"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-06", displayName: "Model 06", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-07", displayName: "Model 07", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 384000 }),
  spec({ id: "model-08", displayName: "Model 08", efforts: ["off", "default", "low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  // toolCall=false 的模型在 pi 侧没有任何差别（pi 这一侧不表达能不能调工具）
  spec({ id: "model-09", displayName: "Model 09", efforts: ["off", "low", "high"], contextWindow: 131072, maxOutputTokens: 32768, toolCall: false }),
  spec({ id: "model-10", displayName: "Model 10", efforts: ["off", "low", "high"], contextWindow: 131072, maxOutputTokens: 65536, toolCall: false }),
  spec({ id: "model-11", displayName: "Model 11", efforts: ["off", "default", "low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-12", displayName: "Model 12", efforts: ["off", "none", "high"], contextWindow: 1048576, maxOutputTokens: 65536 }),
  spec({ id: "model-13", displayName: "Model 13", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-14", displayName: "Model 14", efforts: ["off"], contextWindow: 1000000, maxOutputTokens: 262144 }),
  spec({ id: "model-15", displayName: "Model 15", efforts: ["off", "low", "midium", "high"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-16", displayName: "Model 16", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "model-17", displayName: "Model 17", efforts: ["off", "low", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
];

/**
 * 假网关的响应体：**只有 id**。
 *
 * agent 的义务到 ModelSpec 为止；条目里其余字段长什么样是 core 的事（形状只留一份），
 * 这样网关改渲染时这一层不会被拖下水。这些用例需要的只是「有 N 条能过 core 的清单」。
 */
const LISTED = { data: SPECS.map(({ id }) => ({ id })) };

/**
 * 请求打到的是不是模型清单那一路。
 *
 * 只看路径：清单地址上挂什么方言（`?dialect=` 之类）是 core 的事，agent 这一层不该知道。
 * 写死整条 URL 会让 core 换个方言这一层就红 —— 那不是 agent 的行为变了。
 */
function isModelsPath(url: string): boolean {
  return url.split("?")[0] === "/v1/models";
}

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 临时主目录：配置文件的回落到这里读，绝不读真实 ~/.config */
function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-models-home-"));
}

// ── 档位映射 ─────────────────────────────────────────────────────────────
// 每一条的期望值都手写在这份测试里：改映射就要改它们

console.log("levelMap（期望值手写）");

check(
  "off+low+high+max：往下取，xhigh 映 high",
  same(levelMap(["off", "low", "high", "max"]), {
    off: "off",
    minimal: "low",
    low: "low",
    medium: "low",
    high: "high",
    xhigh: "high",
    max: "max",
  }),
  JSON.stringify(levelMap(["off", "low", "high", "max"])),
);

check(
  "只有 off：每个 pi 档位都映 off（pi 靠 map.off !== null 才允许关思考）",
  same(levelMap(["off"]), {
    off: "off",
    minimal: "off",
    low: "off",
    medium: "off",
    high: "off",
    xhigh: "off",
    max: "off",
  }),
  JSON.stringify(levelMap(["off"])),
);

check(
  "未知档位（none）不掉：max 映到它，低档往上取到 high",
  same(levelMap(["off", "none", "high"]), {
    off: "off",
    minimal: "high",
    low: "high",
    medium: "high",
    high: "high",
    xhigh: "high",
    max: "none",
  }),
  JSON.stringify(levelMap(["off", "none", "high"])),
);

check(
  "拼错的档位（midium，真网关就这么发）照样映到它",
  same(levelMap(["off", "low", "midium", "high"]), {
    off: "off",
    minimal: "low",
    low: "low",
    medium: "low",
    high: "high",
    xhigh: "high",
    max: "midium",
  }),
  JSON.stringify(levelMap(["off", "low", "midium", "high"])),
);

check(
  "四档齐全（low/medium/high/max）走定表：off 与 minimal 是 null",
  same(levelMap(["low", "medium", "high", "max"]), {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "high",
    max: "max",
  }),
  JSON.stringify(levelMap(["low", "medium", "high", "max"])),
);

check(
  "没有档位（空数组）：每一格都是 null，关不掉思考",
  same(levelMap([]), {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  }),
  JSON.stringify(levelMap([])),
);

check(
  "没有 off 的模型 off 那格是 null",
  same(levelMap(["low", "high", "max"]), {
    off: null,
    minimal: "low",
    low: "low",
    medium: "low",
    high: "high",
    xhigh: "high",
    max: "max",
  }),
  JSON.stringify(levelMap(["low", "high", "max"])),
);

check(
  "带 default 的齐全集合：max 映到 default（看着像 bug，别顺手改）",
  levelMap(["off", "default", "low", "medium", "high", "xhigh", "max"]).max === "default",
  JSON.stringify(levelMap(["off", "default", "low", "medium", "high", "xhigh", "max"])),
);

check(
  "xhigh 那格落在 min/high 之间：off+minimal+max → 低档都映 minimal",
  same(levelMap(["off", "minimal", "max"]), {
    off: "off",
    minimal: "minimal",
    low: "minimal",
    medium: "minimal",
    high: "minimal",
    xhigh: "minimal",
    max: "max",
  }),
  JSON.stringify(levelMap(["off", "minimal", "max"])),
);

console.log("");
console.log("effectiveEfforts / toPiModelEntry");

check("没有档位 + reasoning=false → 只有 off", same(effectiveEfforts(null, false), ["off"]));
check("没有档位 + reasoning 不知道 → 什么都不给（关不掉思考）", same(effectiveEfforts(null, null), []));
check("有档位就照网关给的，不看 reasoning", same(effectiveEfforts(["off", "high"], false), ["off", "high"]));

{
  const noThinking = toPiModelEntry(spec({ id: "flat", displayName: "Flat", reasoning: false }));
  check("reasoning=false 的模型 reasoning 写 false", noThinking.reasoning === false, String(noThinking.reasoning));
  check(
    "reasoning=false 且没有档位 → 每个 pi 档位都映 off",
    Object.values(noThinking.thinkingLevelMap).every((v) => v === "off"),
    JSON.stringify(noThinking.thinkingLevelMap),
  );
}

{
  // 档位阶梯是 agent 的事：这里只钉「spec.efforts 真的接到了 levelMap 上」（逐字）
  const mapped = toPiModelEntry(spec({ id: "m", efforts: ["off", "high"] }));
  check(
    "spec.efforts 接到 thinkingLevelMap（收敛规则在这一层）",
    same(mapped.thinkingLevelMap, {
      off: "off",
      minimal: "high",
      low: "high",
      medium: "high",
      high: "high",
      xhigh: "high",
      max: "high",
    }),
    JSON.stringify(mapped.thinkingLevelMap),
  );
}

{
  const entry = toPiModelEntry(spec({ id: "coder-a", displayName: "Coder A", contextWindow: 131072, maxOutputTokens: 32768 }));
  check("name 用 displayName（不是裸 id）", entry.name === "Coder A" && entry.name !== entry.id, `${entry.id} → ${entry.name}`);
  check(
    "窗口与输出上限原样搬（200000 / 4096 的缺省值由 core 补，这里不重算）",
    entry.contextWindow === 131072 && entry.maxTokens === 32768,
    `${entry.contextWindow}/${entry.maxTokens}`,
  );
  check("input 固定 text+image（pi 的模型定义只认这两项）", same(entry.input, ["text", "image"]), JSON.stringify(entry.input));
}

console.log("");
console.log("cost（网关「每百万 token、美元」→ pi 的四格）");

{
  const priced = toPiModelEntry(spec({ id: "priced", cost: { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3 } }));
  check(
    "有报价：三侧原样搬到 cost.input / output / cacheRead",
    same(priced.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }),
    JSON.stringify(priced.cost),
  );
  check("写缓存价恒为 0（网关不报这一项，宁可少算不虚报）", priced.cost.cacheWrite === 0, String(priced.cost.cacheWrite));
}

{
  // 网关没报价 → 全 0。这是 pi 的成本统计口径（它没有「未知价格」这个状态），不是我们的断言
  const unpriced = toPiModelEntry(spec({ id: "unpriced", cost: null }));
  check(
    "cost === null（网关没报价）→ 四格全 0",
    same(unpriced.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(unpriced.cost),
  );
  check(
    "cost 这一格永远存在（pi 的 calculateCost 读 model.cost.tiers，缺了第一个 SSE 事件就抛）",
    Object.hasOwn(unpriced, "cost"),
    JSON.stringify(Object.keys(unpriced)),
  );
}

{
  const outputOnly = toPiModelEntry(spec({ id: "output-only", cost: { outputPerMillion: 15 } }));
  check(
    "只报输出价：那一侧有价，没报的侧是 0（四格必须齐）",
    same(outputOnly.cost, { input: 0, output: 15, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(outputOnly.cost),
  );
}

{
  // 0 元是**有**报价：判断用 ?? 而不是真值，否则「报了 0」与「没报」会走上同一条错路
  const free = toPiModelEntry(spec({ id: "free", cost: { inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 } }));
  check(
    "报 0 元：落到 0（不被当成「没报价」丢掉这一格）",
    same(free.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
    JSON.stringify(free.cost),
  );
}

// ── 整份配置的快照比对 ────────────────────────────────────────────────

console.log("");
console.log("整份 provider 配置");

const fromSpecs = SPECS.map((entry) => toPiModelEntry(entry));
check("快照的输入面是 17 条 ModelSpec", fromSpecs.length === 17, String(fromSpecs.length));
check(
  "provider 配置与 fixtures/expected.ts 手写快照逐字相同",
  same(toProviderConfig("http://gateway.example:6450", "public", fromSpecs), EXPECTED),
  JSON.stringify(toProviderConfig("http://gateway.example:6450", "public", fromSpecs)).slice(0, 200),
);
check(
  "每条模型都带 cost 与 compat（缺任一项 pi 在第一个 SSE 事件上就抛）",
  fromSpecs.every((m) => Object.hasOwn(m, "cost") && same(m.compat, { sessionAffinityFormat: "openai" })),
  JSON.stringify(fromSpecs[0]),
);

// ── 网关地址解析 ─────────────────────────────────────────────────────────

console.log("");
console.log("resolveGateway（优先级：PI_FACADE_GATEWAY → FACADE_GATEWAY → 配置文件 → 旧路径 → 默认）");

const home = tempHome();
fs.mkdirSync(path.join(home, ".config", "agentfacade"), { recursive: true });
fs.writeFileSync(path.join(home, ".config", "agentfacade", "config.json"), '{"gateway":"http://new-config.example:6450"}');
fs.mkdirSync(path.join(home, ".config", "buddy-helper"), { recursive: true });
fs.writeFileSync(path.join(home, ".config", "buddy-helper", "config.json"), '{"gateway":"http://from-config.example:6450/"}');

const both = resolveGateway({ PI_FACADE_GATEWAY: "http://pi.example:6450", FACADE_GATEWAY: "http://facade.example:6450" }, home);
check(
  "PI_FACADE_GATEWAY 赢过其它所有级（值与 from 都能和别的级区分）",
  both.ok && both.gateway === "http://pi.example:6450" && both.from === "PI_FACADE_GATEWAY",
  JSON.stringify(both),
);

const facade = resolveGateway({ FACADE_GATEWAY: "http://facade.example:6450" }, home);
check(
  "没有 PI_FACADE_GATEWAY 时 FACADE_GATEWAY 赢过两级配置文件",
  facade.ok && facade.gateway === "http://facade.example:6450" && facade.from === "FACADE_GATEWAY",
  JSON.stringify(facade),
);

const fromFile = resolveGateway({}, home);
check(
  "环境变量都空 → 读 ~/.config/agentfacade/config.json（三个 agent 共用那份）",
  fromFile.ok && fromFile.gateway === "http://new-config.example:6450" && fromFile.from === "config file",
  JSON.stringify(fromFile),
);

const legacyHome = tempHome();
fs.mkdirSync(path.join(legacyHome, ".config", "buddy-helper"), { recursive: true });
fs.writeFileSync(path.join(legacyHome, ".config", "buddy-helper", "config.json"), '{"gateway":"http://from-config.example:6450/"}');
const fromLegacy = resolveGateway({}, legacyHome);
check(
  "只有旧路径 → 读 buddy-helper，from 是 legacy config file，末尾斜杠去掉",
  fromLegacy.ok && fromLegacy.gateway === "http://from-config.example:6450" && fromLegacy.from === "legacy config file",
  JSON.stringify(fromLegacy),
);

const emptyHome = tempHome();
const nowhere = resolveGateway({}, emptyHome);
check(
  "哪里都没配 → 退到文档写的默认网关，插件开箱能用",
  nowhere.ok && nowhere.gateway === "http://127.0.0.1:6450" && nowhere.from === "default",
  JSON.stringify(nowhere),
);

const badScheme = resolveGateway({ PI_FACADE_GATEWAY: "ftp://nope" }, emptyHome);
check("不是 http(s) 地址 → 报错而不是拿去请求", !badScheme.ok && badScheme.error.includes("http(s)"), JSON.stringify(badScheme));

// 自己的那份严格：坏文件与坏类型都报错；旧文件宽容：坏文件当没配 —— 两条分开钉，别被「顺手统一」
const brokenConfigHome = tempHome();
fs.mkdirSync(path.join(brokenConfigHome, ".config", "agentfacade"), { recursive: true });
fs.writeFileSync(path.join(brokenConfigHome, ".config", "agentfacade", "config.json"), "{ not json");
const broken = resolveGateway({}, brokenConfigHome);
check(
  "自己的配置文件 JSON 坏 → 报错带文件路径与原因，不悄悄退默认",
  !broken.ok && broken.error.includes("agentfacade/config.json") && broken.error.includes("not valid JSON"),
  JSON.stringify(broken),
);

const wrongTypeHome = tempHome();
fs.mkdirSync(path.join(wrongTypeHome, ".config", "agentfacade"), { recursive: true });
fs.writeFileSync(path.join(wrongTypeHome, ".config", "agentfacade", "config.json"), '{"gateway":42}');
const wrongType = resolveGateway({}, wrongTypeHome);
check("gateway 不是字符串 → 报错带实际值", !wrongType.ok && wrongType.error.includes('"gateway"') && wrongType.error.includes("42"), JSON.stringify(wrongType));

const brokenLegacyHome = tempHome();
fs.mkdirSync(path.join(brokenLegacyHome, ".config", "buddy-helper"), { recursive: true });
fs.writeFileSync(path.join(brokenLegacyHome, ".config", "buddy-helper", "config.json"), "{ not json");
check(
  "旧配置文件坏了 → 当成没配，退到默认网关（历史行为，与新文件不同）",
  resolveGateway({}, brokenLegacyHome).ok,
  JSON.stringify(resolveGateway({}, brokenLegacyHome)),
);
// 方言（query）是 core 的事：这里只钉「清单走的是根路径下的 /v1/models」
check(
  "模型清单地址的路径是根路径下的 /v1/models",
  new URL(modelsUrl("http://gw.example:6450")).pathname === "/v1/models" &&
    new URL(modelsUrl("http://gw.example:6450")).origin === "http://gw.example:6450",
  modelsUrl("http://gw.example:6450"),
);

// ── 真实网络：可达与不可达 ──────────────────────────────────────────────

console.log("");
console.log("真实网络（127.0.0.1 的假网关，真的 fetch）");

interface Captured {
  provider: { name: string; config: PiProviderConfig & { refreshModels?: RefreshModels } } | null;
  /** 注册次数：轮询「变了才重新注册」要数它，不能只看最后一份配置 */
  registrations: Array<{ name: string; config: PiProviderConfig & { refreshModels?: RefreshModels } }>;
  command: { name: string; handler: (args: string, ctx: unknown) => Promise<void> } | null;
  /** /agentfacade 与别名 /facade-models 各注册一条；command 保留最后一条，旧用例不用改 */
  commands: Array<{ name: string; handler: (args: string, ctx: unknown) => Promise<void> }>;
  hooks: {
    beforeAgentStart?: (event: AgentStartEvent, ctx: HookContextLike) => void;
    beforeProviderHeaders?: (event: ProviderHeaderEvent, ctx: HookContextLike) => void;
  };
  /** MCP/web 注册面（实现单新增入口）：记录调用供断言，不进 PiExtensionApi 旧形状 */
  mcpServers: Map<string, any>;
  mcpUnregistered: string[];
  tools: Map<string, any>;
  registerMcpServer?: (name: string, config: any) => void;
  unregisterMcpServer?: (name: string) => void;
  registerTool?: (tool: any) => void;
}

function fakePi(): PiExtensionApi & Captured {
  const captured: PiExtensionApi & Captured = {
    provider: null,
    registrations: [],
    command: null,
    commands: [],
    hooks: {},
    mcpServers: new Map(),
    mcpUnregistered: [],
    tools: new Map(),
    registerProvider(name, config) {
      captured.provider = { name, config };
      captured.registrations.push({ name, config });
    },
    registerCommand(name, options) {
      const entry = { name, handler: options.handler as (args: string, ctx: unknown) => Promise<void> };
      captured.commands.push(entry);
      captured.command = entry;
    },
    on(name, handler) {
      if (name === "before_agent_start") captured.hooks.beforeAgentStart = handler as (event: AgentStartEvent, ctx: HookContextLike) => void;
      if (name === "before_provider_headers") captured.hooks.beforeProviderHeaders = handler as (event: ProviderHeaderEvent, ctx: HookContextLike) => void;
    },
    registerMcpServer(name: string, config: any) {
      captured.mcpServers.set(name, config);
    },
    unregisterMcpServer(name: string) {
      captured.mcpServers.delete(name);
      captured.mcpUnregistered.push(name);
    },
    registerTool(tool: any) {
      captured.tools.set(tool.name, tool);
    },
  } as PiExtensionApi & Captured;
  return captured;
}

function runFactory(env: Record<string, string>, home: string, extra: Partial<PluginOptions> = {}) {
  const pi = fakePi();
  const warnings: string[] = [];
  const options: PluginOptions = { env, home, warn: (m) => warnings.push(m), ...extra };
  return { pi, warnings, options };
}

const gateway = await startFakeUpstream((req) =>
  isModelsPath(req.url) ? { body: LISTED } : req.url.includes("/v1/mcp/servers") ? { body: { object: "list", data: [] } } : undefined,
);

{
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: gateway.url }, tempHome());
  await facadeModels(pi, options);

  const expected = EXPECTED.models.length;
  check("可达时注册了 provider agentfacade", pi.provider?.name === "agentfacade", JSON.stringify(pi.provider?.name));
  check(
    `注册的模型数等于 /v1/models 的 data 长度（${LISTED.data.length}）`,
    pi.provider?.config.models.length === LISTED.data.length && LISTED.data.length === expected,
    `${pi.provider?.config.models.length} vs ${LISTED.data.length}`,
  );
  check("baseUrl 是网关根拼 responses 后缀（不带根地址原样）", pi.provider?.config.baseUrl === `${gateway.url}/openai/v1`, String(pi.provider?.config.baseUrl));
  check("方言默认是 openai-responses", pi.provider?.config.api === "openai-responses", String(pi.provider?.config.api));
  // provider 级不写 compat（pi 的扩展注册路径不读它），每条模型上必须有，否则网关
  // 认不出会话（实测 502 MissingSessionID）；responses 形状只有 sessionAffinityFormat 一格。
  check(
    "compat 在每条模型上逐字是 responses 形状（只有 sessionAffinityFormat: openai，没有旧的两个布尔键）",
    pi.provider!.config.models.every(
      (m) => same(m.compat, { sessionAffinityFormat: "openai" }),
    ),
    JSON.stringify(pi.provider!.config.models[0]?.compat),
  );
  check("注册了一个 refreshModels", typeof pi.provider?.config.refreshModels === "function");
  check("注册了 /facade-models 命令", pi.command?.name === "facade-models", String(pi.command?.name));
  check("可达时没有警告", warnings.length === 0, JSON.stringify(warnings));
  check(
    "打的是 /v1/models",
    gateway.requests.filter((r) => isModelsPath(r.url)).length === 1,
    JSON.stringify(gateway.requests.map((r) => r.url)),
  );
}

{
  // 不可达：端口上没人听（fake 已经关掉自己挑的端口，这里换一个肯定空着的）
  const dead = await startFakeUpstream();
  const deadUrl = dead.url;
  await dead.close();

  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: deadUrl }, tempHome());
  let threw = false;
  try {
    await facadeModels(pi, options);
  } catch {
    threw = true;
  }
  check("网关不可达时工厂不抛异常", !threw);
  check("网关不可达时**不注册**（空清单会把用户的模型清空）", pi.provider === null, JSON.stringify(pi.provider));
  check("不可达时仍然注册 /facade-models（让用户能自己刷新）", pi.command?.name === "facade-models");
  check(
    "警告里写明原因与「没注册」",
    warnings.some((w) => w.includes("not registering")),
    JSON.stringify(warnings),
  );
  // 反向：地址是用户显式给的，不该再劝「去设 PI_FACADE_GATEWAY」—— 那句 hint 只对
  // 「踩默认地址」成立。少了这条，守卫去掉以后全套测试仍然全绿
  check(
    "显式设了网关时警告不出现默认地址那句",
    !warnings.some((w) => w.includes("no gateway configured")),
    JSON.stringify(warnings),
  );
}

{
  // 一个 HTTP 200 但 data 是空的清单：同样不能注册
  const empty = await startFakeUpstream(() => ({ body: { data: [] } }));
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: empty.url }, tempHome());
  await facadeModels(pi, options);
  check("清单为空时不注册", pi.provider === null);
  check("清单为空时警告说明是空清单", warnings.some((w) => w.includes("no models")), JSON.stringify(warnings));
  await empty.close();
}

{
  // 网关答的不是 JSON（比如被面板/反向代理顶了一个 HTML 错误页）
  const html = await startFakeUpstream(() => ({ body: "<html>bad gateway</html>", headers: { "content-type": "text/html" } }));
  const listed = await fetchModelList(html.url);
  check("答的不是 JSON 时报「did not answer a JSON object」", !listed.ok && listed.error.includes("did not answer a JSON object"), JSON.stringify(listed));
  await html.close();

  const noData = await startFakeUpstream(() => ({ body: { object: "list" } }));
  const listed2 = await fetchModelList(noData.url);
  check("没有 data 那一格时报「no data list」而不是当成空清单", !listed2.ok && listed2.error.includes('no "data" list'), JSON.stringify(listed2));
  await noData.close();

  const http500 = await startFakeUpstream(() => ({ status: 500, body: { error: "boom" } }));
  const listed3 = await fetchModelList(http500.url);
  check("HTTP 500 报状态码", !listed3.ok && listed3.error.includes("HTTP 500"), JSON.stringify(listed3));
  await http500.close();
}

{
  // 什么都没配：试文档默认的网关。这里用注入的 fetch 让它失败，并记录被请求的
  // 地址 —— 断言不能靠本机恰好有没有跑网关，那会让用例在别人机器上飘
  const seen: string[] = [];
  const failingFetch = (async (input: string | URL | { toString(): string }) => {
    seen.push(String(input));
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  const { pi, warnings, options } = runFactory({}, tempHome(), { fetchOptions: { fetchImpl: failingFetch } });
  await facadeModels(pi, options);
  check(
    "什么都没配时去试默认网关 127.0.0.1:6450",
    seen.filter((s) => isModelsPath(new URL(s).pathname)).length === 1 && seen.filter((s) => isModelsPath(new URL(s).pathname)).every((s) => new URL(s).origin === "http://127.0.0.1:6450"),
    JSON.stringify(seen),
  );
  check("默认网关连不上 → 不注册（models.json 继续生效）", pi.provider === null);
  check(
    "默认地址连不上时，警告里带地址与「怎么改」（环境变量名）",
    warnings.some((w) => w.includes("127.0.0.1:6450") && w.includes("not registering") && w.includes("PI_FACADE_GATEWAY")),
    JSON.stringify(warnings),
  );
}

// ── 超时 ────────────────────────────────────────────────────────────────

console.log("");
console.log("超时（注入一个永不响应的 fetch）");

{
  const hangFetch: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const started = Date.now();
  const result = await fetchModelList("http://gw.example:6450", { timeoutMs: 150, fetchImpl: hangFetch });
  const elapsed = Date.now() - started;
  check("永不响应的网关按超时返回失败", !result.ok && result.error.includes("timed out"), JSON.stringify(result));
  check(`超时时间被遵守（${elapsed}ms，上限 150ms + 余量）`, elapsed >= 140 && elapsed < 800, `${elapsed}ms`);
}

{
  // 外层 signal 取消（pi 刷新目录时会给）
  const hangFetch: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const result = await fetchModelList("http://gw.example:6450", { timeoutMs: 5000, fetchImpl: hangFetch, signal: controller.signal });
  check("pi 给的取消信号能提前结束拉取", !result.ok && result.error.includes("cancelled"), JSON.stringify(result));
  check("取消与失败分开报（cancelled 而不是超时）", !result.ok && result.cancelled === true, JSON.stringify(result));
}

// ── refreshModels 与命令 ────────────────────────────────────────────────

console.log("");
console.log("refreshModels 与 /facade-models");

{
  let body: unknown = LISTED;
  const live = await startFakeUpstream((req) => ({ body: req.url.includes("/v1/mcp/servers") ? { object: "list", data: [] } : body }));
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: live.url }, tempHome());
  await facadeModels(pi, options);

  const refreshModels = pi.provider!.config.refreshModels!;
  body = { data: LISTED.data.slice(0, 3) };
  const after = await refreshModels({});
  check("refreshModels 重新拉网关（清单变短也跟着变）", after.length === 3, String(after.length));
  check(
    "refreshModels 把新清单也写进了 provider 状态",
    after[0]?.id === LISTED.data[0].id && after.every((m) => m.id !== LISTED.data[3].id),
    `${after[0]?.id} … ${after.map((m) => m.id).join(",")}`,
  );

  // 网关这次回空清单：绝不能拿空清单去替换（legacy 形式的返回值是整条替换，
  // 交回 [] 就是把用户的模型清空）。必须退回上一份非空清单
  body = { data: [] };
  const emptied = await refreshModels({});
  check(
    "网关回空清单时交回上一份，而不是空数组",
    emptied.length === 3 && emptied[0]?.id === LISTED.data[0].id,
    `${emptied.length} 条`,
  );
  check(
    "网关回空清单时报告失败原因",
    warnings.some((w) => w.includes("listed no models")),
    JSON.stringify(warnings),
  );

  // 拉不到时交回上一次的清单，而不是空数组
  await live.close();
  const stale = await refreshModels({});
  check("拉不到时交回上一次的清单", stale.length === 3, String(stale.length));
  check(
    "拉不到时留下警告",
    warnings.some((w) => w.includes("refresh failed")),
    JSON.stringify(warnings),
  );
}

{
  // pi 每次注册/凭据变化都会重刷 provider，新的刷新会把旧的那次 abort。
  // 这种取消不能当成「网关出错」，否则每次正常启动都会多一条吓人的警告
  const live = await startFakeUpstream((req) => ({ body: req.url.includes("/v1/mcp/servers") ? { object: "list", data: [] } : LISTED }));
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: live.url }, tempHome());
  await facadeModels(pi, options);
  const before = warnings.length;

  const controller = new AbortController();
  controller.abort();
  const entries = await pi.provider!.config.refreshModels!({ signal: controller.signal });
  check("被 pi 取消的刷新交回上一份清单", entries.length === LISTED.data.length, String(entries.length));
  check("被 pi 取消的刷新不报警告", warnings.length === before, JSON.stringify(warnings.slice(before)));
  await live.close();
}

{
  const live = await startFakeUpstream((req) => (isModelsPath(req.url) ? { body: LISTED } : req.url.includes("/v1/mcp/servers") ? { body: { object: "list", data: [] } } : undefined));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: live.url }, tempHome());
  await facadeModels(pi, options);

  const seen: string[] = [];
  const ctx = { ui: { notify: (text: string) => seen.push(text) } };
  await pi.command!.handler("", ctx);
  const text = seen.join("\n");
  check("命令显示注册了多少条模型", text.includes(`${LISTED.data.length} registered`), text);
  check("命令显示网关地址与来源", text.includes(live.url) && text.includes("PI_FACADE_GATEWAY"), text);
  check("命令显示最后一次刷新时间", /Last refresh: \d{4}-/.test(text), text);
  await live.close();
}

{
  // 启动时拉不到，之后 /facade-models refresh 把 provider 补注册上
  let served: unknown = LISTED;
  const flaky = await startFakeUpstream((req) => (isModelsPath(req.url) ? { body: served } : undefined));
  const dead = await startFakeUpstream();
  const deadUrl = dead.url;
  await dead.close();

  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: deadUrl }, tempHome());
  await facadeModels(pi, options);
  check("（前置）启动时确实没注册", pi.provider === null);

  // 同一个扩展实例，把网关指向活的假上游：refresh 要用同一份 env 对象，
  // 所以这里换 env 而不是换实例
  options.env!.PI_FACADE_GATEWAY = flaky.url;
  const seen: string[] = [];
  await pi.command!.handler("refresh", { ui: { notify: (t: string) => seen.push(t) } });
  check("refresh 之后补注册了 provider", pi.provider?.name === "agentfacade", JSON.stringify(pi.provider?.name));
  check(
    "refresh 之后命令报告已注册",
    seen.join("\n").includes(`${LISTED.data.length} registered`),
    seen.join("\n"),
  );

  // 再刷一次，这次网关回空清单：不许拿空清单重新注册（legacy 的返回值是整条替换）
  served = { data: [] };
  seen.length = 0;
  await pi.command!.handler("refresh", { ui: { notify: (t: string) => seen.push(t) } });
  check(
    "网关回空清单时 refresh 不拿空清单重注册，provider 还是原来那些模型",
    pi.provider?.config.models.length === LISTED.data.length,
    `${pi.provider?.config.models.length} 条`,
  );
  check(
    "网关回空清单时命令把那句失败原因摆出来",
    seen.join("\n").includes("listed no models"),
    seen.join("\n"),
  );
  await flaky.close();
}

// ── 地址非法：工厂不注册、给一条带原因的警告 ────────────────────────────

{
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: "ftp://nope" }, tempHome());
  await facadeModels(pi, options);
  check("地址不是 http(s) 时工厂不注册", pi.provider === null);
  check(
    "地址不是 http(s) 时警告点名是哪个变量写错了",
    warnings.some((w) => w.includes("PI_FACADE_GATEWAY") && w.includes("http(s)")),
    JSON.stringify(warnings),
  );
  check("地址非法时仍然注册了 /facade-models 好让用户能修", pi.command?.name === "facade-models", String(pi.command?.name));
}

// ── state 的显示（未注册那一路） ────────────────────────────────────────

{
  const state = { gateway: "", from: "", models: [], lastRefresh: null, lastError: "boom", registered: false, apiKey: "", api: "openai-responses" as const };
  const lines = describe(state).join("\n");
  check("未注册时 describe 说 NOT registered 并给下一步", lines.includes("NOT registered") && lines.includes("/agentfacade refresh"), lines);

  const okState = { gateway: "http://gw.example:6450", from: "config file", models: [toPiModelEntry(spec({ id: "a" }))], lastRefresh: Date.now(), lastError: null, registered: true, apiKey: "", api: "openai-responses" as const };
  check("已注册时 describe 报模型数与网关", describe(okState).join("\n").includes("1 registered"), describe(okState).join("\n"));
  // describe 若显示协议/baseUrl，必须逐字是默认 responses 那一侧（实现单加显示时这条会跟着钉住）。
  const described = describe(okState).join("\n");
  check(
    "已注册时 describe 不得还显示旧 anthropic 方言作默认（无协议行或显示 openai-responses 都可，显示 anthropic-messages 为默认则红）",
    !described.includes("anthropic-messages") || described.includes("openai-responses"),
    described,
  );
}

// ── refresh() 在成功后会清掉上一次的错误 ────────────────────────────────

{
  const live = await startFakeUpstream((req) => ({ body: req.url.includes("/v1/mcp/servers") ? { object: "list", data: [] } : LISTED }));
  const state = { gateway: "", from: "", models: [] as PiModelEntry[], lastRefresh: null as number | null, lastError: "old failure" as string | null, registered: false, apiKey: "", api: "openai-responses" as const };
  const result = await refresh(state, { env: { PI_FACADE_GATEWAY: live.url }, home: tempHome() });
  check("refresh 成功后清掉 lastError", result.ok && state.lastError === null, JSON.stringify(state.lastError));
  check("refresh 成功后记下时间戳", state.lastRefresh !== null);

  // 取消不应该被记成错误（也不能清掉上一次的真实错误以外的东西）
  const controller = new AbortController();
  controller.abort();
  const cancelled = await refresh(state, { env: { PI_FACADE_GATEWAY: live.url }, home: tempHome() }, controller.signal);
  check("取消时 refresh 报 cancelled 而不是失败", !cancelled.ok && cancelled.cancelled === true, JSON.stringify(cancelled));
  check("取消时不动 lastError", state.lastError === null, JSON.stringify(state.lastError));
  await live.close();
}
// ── /agentfacade 与 /agentfacade connect ────────────────────────────────

console.log("");
console.log("/agentfacade 与 /agentfacade connect");

{
  const live = await startFakeUpstream((req) => (isModelsPath(req.url) ? { body: LISTED } : req.url.includes("/v1/mcp/servers") ? { body: { object: "list", data: [] } } : undefined));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: live.url }, tempHome());
  await facadeModels(pi, options);
  check(
    "注册了 /agentfacade 与别名 /facade-models，同一个 handler",
    same(pi.commands.map((c) => c.name), ["agentfacade", "facade-models"]) && pi.commands[0].handler === pi.commands[1].handler,
    JSON.stringify(pi.commands.map((c) => c.name)),
  );

  // 归一化：不带 scheme 的地址写进配置文件的是补全后的形式
  const home = options.home!;
  const seen: string[] = [];
  await pi.command!.handler("connect 192.168.1.9", { ui: { notify: (t: string) => seen.push(t) } });
  const file = path.join(home, ".config", "agentfacade", "config.json");
  check(
    "connect 把归一化后的地址写进 ~/.config/agentfacade/config.json",
    fs.readFileSync(file, "utf8") === '{\n  "gateway": "http://192.168.1.9:6450"\n}\n',
    JSON.stringify(fs.readFileSync(file, "utf8")),
  );
  check("connect 报告写到了哪个文件", seen.join("\n").includes("gateway written to") && seen.join("\n").includes("config.json"), seen.join("\n"));
  check("connect 报告写到了哪个文件", seen.join("\n").includes("gateway written to") && seen.join("\n").includes("config.json"), seen.join("\n"));
  // env 变量还设着：优先级高于配置文件，所以刷新显示的来源仍是 env 这一级 —— 文件静静等 env 清掉的那天
  check(
    "写完刷新显示当前地址与来源（env 还设着，所以地址与来源都还是 env 那个）",
    seen.join("\n").includes(live.url) && seen.join("\n").includes("(from PI_FACADE_GATEWAY)"),
    seen.join("\n"),
  );
  await live.close();
}

{
  // connect 的核心闭环：启动时踩默认地址没注册，connect 到一个活的网关后立即刷新并补注册
  const live = await startFakeUpstream((req) => (isModelsPath(req.url) ? { body: LISTED } : req.url.includes("/v1/mcp/servers") ? { body: { object: "list", data: [] } } : undefined));
  // 路由型假 fetch：打到 connect 写入的那个地址才回清单，其它（默认地址）一律拒绝
  const routed = (async (input: unknown) => {
    const url = String(input);
    if (new URL(url).origin === live.url) {
      return new Response(JSON.stringify(LISTED), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  const { pi, options } = runFactory({}, tempHome(), { fetchOptions: { fetchImpl: routed } });
  await facadeModels(pi, options);
  check("（前置）启动时默认地址不可达，没有注册", pi.provider === null, JSON.stringify(pi.provider));

  const seen: string[] = [];
  await pi.command!.handler(`connect ${live.url}`, { ui: { notify: (t: string) => seen.push(t) } });
  check(
    "connect 写入的文件就是刷新用的地址：立即补注册了 provider",
    pi.provider?.name === "agentfacade" && pi.provider.config.baseUrl === `${live.url}/openai/v1` && pi.provider.config.api === "openai-responses",
    JSON.stringify({ provider: pi.provider?.name, baseUrl: pi.provider?.config.baseUrl }),
  );
  check("补注册后模型数等于 /v1/models 的 data 长度", pi.provider?.config.models.length === LISTED.data.length, String(pi.provider?.config.models.length));
  check("刷新输出说明地址来自 config file 一级", seen.join("\n").includes("(from config file)"), seen.join("\n"));
  await live.close();
}

{
  // 写失败：home 的 .config 被普通文件挡住。报错且内存里的地址原样不动
  const live = await startFakeUpstream((req) => (isModelsPath(req.url) ? { body: LISTED } : req.url.includes("/v1/mcp/servers") ? { body: { object: "list", data: [] } } : undefined));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: live.url }, tempHome());
  await facadeModels(pi, options);
  const home = options.home!;
  fs.writeFileSync(path.join(home, ".config"), "not a directory");

  const seen: string[] = [];
  await pi.command!.handler("connect 192.168.1.9", { ui: { notify: (t: string) => seen.push(t) } });
  check("写失败时报告原因（cannot write）", seen.join("\n").includes("cannot write"), seen.join("\n"));
  check("写失败时不报「written to」", !seen.join("\n").includes("gateway written to"), seen.join("\n"));

  seen.length = 0;
  await pi.command!.handler("", { ui: { notify: (t: string) => seen.push(t) } });
  check(
    "写失败后内存里的地址不变：还是 env 那个（不是 connect 想写的那个）",
    seen.join("\n").includes(live.url) && seen.join("\n").includes("PI_FACADE_GATEWAY") && !seen.join("\n").includes("192.168.1.9"),
    seen.join("\n"),
  );
  await live.close();
}

{
  // 归一化拒绝的地址：报错、不写文件、不刷新
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: "http://ok.example:6450" }, tempHome());
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("connect ftp://nope", { ui: { notify: (t: string) => seen.push(t) } });
  check("非 http(s) → 报错点名原因并说明什么都没写", seen.join("\n").includes("only http(s)") && seen.join("\n").includes("nothing written"), seen.join("\n"));
  check(
    "拒绝时配置文件不存在",
    fs.existsSync(path.join(options.home!, ".config", "agentfacade", "config.json")) === false,
    String(fs.existsSync(path.join(options.home!, ".config", "agentfacade"))),
  );

  seen.length = 0;
  await pi.command!.handler("connect", { ui: { notify: (t: string) => seen.push(t) } });
  check("connect 不带地址 → 提示用法", seen.join("\n").includes("usage:"), seen.join("\n"));
}


// ── 密钥与轮询：pi 侧新行为 ──────────────────────────────────────────────
console.log("");
console.log("密钥与轮询（注塑 fetch / 假时钟，全部离线）");

const MOCK_GATEWAY = "http://pi-gw.example:6450";

const PI_WEB_SEARCH_VALUE = {
  responseId: "pi-resp-search", fetchId: null,
  queries: [{ query: "alpha", answer: "Alpha answer", error: null, providers: ["p1"], results: [{ title: "Alpha Site", url: "https://alpha.example/", snippet: "alpha snippet" }] }],
};
const PI_WEB_FETCH_VALUE = {
  responseId: "pi-resp-fetch",
  urls: [{ url: "https://a.example/", title: "Page A", content: "hello a", error: null, mimeType: "text/html", status: 200 }],
};
const PI_WEB_SEARCH_TEXT = "## alpha\nAlpha answer\nSources:\n- [Alpha Site](https://alpha.example/) — alpha snippet";
const PI_WEB_FETCH_TEXT = "## Page A\nURL: https://a.example/\nStatus: 200\nType: text/html\n\nhello a";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

interface CapturedFetch {
  fetchImpl: typeof fetch;
  headers: Array<Record<string, string> | undefined>;
}
function authFetch(respond: () => Response | Promise<Response>): CapturedFetch {
  const headers: Array<Record<string, string> | undefined> = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    // pi 默认开启 MCP 后启动会多拉一次 /v1/mcp/servers：既有目录用例的 headers 快照只钉模型请求，
    // 所以这里按 URL 路由静默应答空 MCP 列表，不把它的头记进 feed.headers（否则旧断言全红但什么也没钉住）。
    if (url.includes("/v1/mcp/servers")) return jsonResponse({ object: "list", data: [] });
    if (url.includes("/v1/web/search")) return jsonResponse(PI_WEB_SEARCH_VALUE);
    if (url.includes("/v1/web/fetch")) return jsonResponse(PI_WEB_FETCH_VALUE);
    headers.push(init?.headers as Record<string, string> | undefined);
    return respond();
  }) as unknown as typeof fetch;
  return { fetchImpl, headers };
}

interface FakeTimer {
  handler: () => void;
  ms: number;
  unrefHits: number;
}
interface FakeClock {
  timers: PollerTimers;
  scheduled: FakeTimer[];
  /** 触发下一轮；tick 是 async，等一轮宏任务让 refresh/apply 与下一次排钟都落定 */
  fire(): Promise<void>;
}
function fakeClock(): FakeClock {
  const scheduled: FakeTimer[] = [];
  const pending: Array<{ timer: FakeTimer; handle: { unref(): void } }> = [];
  const timers: PollerTimers = {
    set(handler, ms) {
      const timer: FakeTimer = { handler, ms, unrefHits: 0 };
      const handle = {
        unref() {
          timer.unrefHits++;
        },
      };
      scheduled.push(timer);
      pending.push({ timer, handle });
      return handle;
    },
    clear(handle) {
      const index = pending.findIndex((entry) => entry.handle === handle);
      if (index >= 0) {
        scheduled.splice(scheduled.indexOf(pending[index].timer), 1);
        pending.splice(index, 1);
      }
    },
  };
  return {
    timers,
    scheduled,
    async fire() {
      // 默认开启 MCP 后模型轮询与 MCP 轮询各挂一个定时器：fire 一次触发当前全部挂起定时器，
      // 旧用例只关心模型那一轮的结果，多打的那轮 MCP（空列表、无变化）不改变任何旧断言。
      const entries = pending.splice(0, pending.length);
      if (entries.length === 0) throw new Error("no pending timer");
      for (const entry of entries) {
        scheduled.splice(scheduled.indexOf(entry.timer), 1);
        entry.timer.handler();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

function seedAuth(home: string, body: string): void {
  const dir = path.join(home, ".config", "agentfacade");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "auth.json"), body);
}
function runMocked(env: Record<string, string>, home: string, fetchImpl: typeof fetch, extra: Partial<PluginOptions> = {}) {
  return runFactory(env, home, { fetchOptions: { fetchImpl }, ...extra });
}

{
  const token = "sk-pi-env-9f2a";
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_API_KEY: token }, tempHome(), feed.fetchImpl);
  await facadeModels(pi, options);
  check("PI_FACADE_API_KEY → provider 配置的 apiKey 逐字等于它", pi.provider?.config.apiKey === token, JSON.stringify(pi.provider?.config.apiKey));
  check(
    "环境变量密钥 → 目录请求头逐字是 Bearer <key>",
    same(feed.headers, [{ accept: "application/json", authorization: `Bearer ${token}` }]),
    JSON.stringify(feed.headers),
  );
}

{
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), feed.fetchImpl);
  await facadeModels(pi, options);
  check("没有密钥 → provider 配置的 apiKey 是 public", pi.provider?.config.apiKey === "public", JSON.stringify(pi.provider?.config.apiKey));
  check("没有密钥 → 请求头只有 accept，不带 authorization", same(feed.headers, [{ accept: "application/json" }]), JSON.stringify(feed.headers));
  const seen: string[] = [];
  await pi.command!.handler("", { ui: { notify: (t: string) => seen.push(t) } });
  check("describe 明说没密钥是网关 public 模式", seen.join("\n").includes("API key: none (gateway public mode)"), seen.join("\n"));
}

{
  const home = tempHome();
  seedAuth(home, JSON.stringify({ agentfacade: { type: "api_key", key: "sk-pi-file-4b7e" } }));
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, home, feed.fetchImpl);
  await facadeModels(pi, options);
  check("只有 auth.json 有密钥 → 注册配置用的是文件里的值", pi.provider?.config.apiKey === "sk-pi-file-4b7e", JSON.stringify(pi.provider?.config.apiKey));
  check(
    "文件密钥 → 请求头带 Bearer <file key>",
    same(feed.headers, [{ accept: "application/json", authorization: "Bearer sk-pi-file-4b7e" }]),
    JSON.stringify(feed.headers),
  );
}

{
  // 坏文件只报告、不中断：密钥坏了不该连带模型同步一起停
  const home = tempHome();
  seedAuth(home, "{ not json");
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, warnings, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, home, feed.fetchImpl);
  await facadeModels(pi, options);
  check(
    "坏 auth.json → 恰好一条警告说明忽略存下的密钥",
    warnings.length === 1 && warnings[0].includes("ignoring the stored api key"),
    JSON.stringify(warnings),
  );
  check(
    "坏 auth.json → 仍以 public 注册，模型没少",
    pi.provider?.config.apiKey === "public" && pi.provider.config.models.length === LISTED.data.length,
    JSON.stringify({ key: pi.provider?.config.apiKey, models: pi.provider?.config.models.length }),
  );
}

{
  const home = tempHome();
  const token = "sk-pi-command-6d31";
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, warnings, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, home, feed.fetchImpl);
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler(`key ${token}`, { ui: { notify: (t: string) => seen.push(t) } });
  const file = path.join(home, ".config", "agentfacade", "auth.json");
  const content = fs.readFileSync(file, "utf8");
  check(
    "/key 写出的文件内容逐字（形状 + 两格缩进 + 换行）",
    content === `{\n  "agentfacade": {\n    "type": "api_key",\n    "key": "${token}"\n  }\n}\n`,
    JSON.stringify(content),
  );
  check("/key 写出的文件是 0600（明文密钥）", (fs.statSync(file).mode & 0o777) === 0o600, (fs.statSync(file).mode & 0o777).toString(8));
  check(
    "/key 的输出与警告都不含 token",
    seen.join("\n").includes("api key saved") && seen.join("\n").includes("API key: set") && !seen.join("\n").includes(token) && !warnings.join("\n").includes(token),
    seen.join("\n"),
  );
  check(
    "/key 写完立刻用新密钥刷新（第二次请求才带 Bearer）",
    pi.provider?.config.apiKey === token &&
      same(feed.headers, [{ accept: "application/json" }, { accept: "application/json", authorization: `Bearer ${token}` }]),
    JSON.stringify(feed.headers),
  );
  seen.length = 0;
  await pi.command!.handler("key   ", { ui: { notify: (t: string) => seen.push(t) } });
  check(
    "/key 空 token → 用法提示且不改已存密钥",
    seen.join("\n").includes("usage: /agentfacade key <token>") && fs.readFileSync(file, "utf8") === content,
    seen.join("\n"),
  );
}

{
  const clock = fakeClock();
  const feed = authFetch(() => jsonResponse(LISTED));
  const { pi, options } = runMocked(
    { PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_REFRESH_MS: "45000", FACADE_REFRESH_MS: "99000" },
    tempHome(),
    feed.fetchImpl,
    { timers: clock.timers },
  );
  await facadeModels(pi, options);
  check(
    "轮询间隔来自 PI_FACADE_REFRESH_MS（不是共用变量或默认）",
    clock.scheduled.length === 2 && clock.scheduled.every((t) => t.ms === 45000),
    JSON.stringify(clock.scheduled.map((t) => t.ms)),
  );
  check("挂钟时调了 unref（轮询不拦进程退出）", clock.scheduled[0]?.unrefHits === 1, JSON.stringify(clock.scheduled));
}

{
  let body: unknown = LISTED;
  const clock = fakeClock();
  const feed = authFetch(() => jsonResponse(body));
  const { pi, warnings, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_REFRESH_MS: "45000" }, tempHome(), feed.fetchImpl, {
    timers: clock.timers,
  });
  await facadeModels(pi, options);
  check("（前置）启动时注册一次", pi.registrations.length === 1, String(pi.registrations.length));
  await clock.fire();
  check("清单没变：拉了但不重新注册", feed.headers.length === 2 && pi.registrations.length === 1, JSON.stringify({ fetches: feed.headers.length, registrations: pi.registrations.length }));
  check("清单没变：仍挂下一轮", clock.scheduled.length === 2 && clock.scheduled.every((t) => t.ms === 45000), JSON.stringify(clock.scheduled.map((t) => t.ms)));
  body = { data: LISTED.data.slice(0, 2) };
  await clock.fire();
  check("清单变了：重新注册一次", pi.registrations.length === 2, String(pi.registrations.length));
  check(
    "重新注册的配置装的是新清单（逐字两条 id）",
    same(pi.provider?.config.models.map((m) => m.id), LISTED.data.slice(0, 2).map((m) => m.id)),
    JSON.stringify(pi.provider?.config.models.map((m) => m.id)),
  );
  check("变化时有一行日志说明增减", warnings.some((w) => w.includes("model catalog changed")), JSON.stringify(warnings));
}

{
  // 轮询失败 = 保留上一份：失败不会把已注册的模型撤掉，也不停摆
  let reachable = true;
  const clock = fakeClock();
  const feed = authFetch(() => {
    if (!reachable) throw new TypeError("fetch failed");
    return jsonResponse(LISTED);
  });
  const { pi, options } = runMocked({ PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_REFRESH_MS: "45000" }, tempHome(), feed.fetchImpl, {
    timers: clock.timers,
  });
  await facadeModels(pi, options);
  reachable = false;
  await clock.fire();
  check(
    "轮询失败：不重新注册，上一份 provider 原样保留",
    pi.registrations.length === 1 && pi.provider?.config.models.length === LISTED.data.length,
    JSON.stringify({ registrations: pi.registrations.length, models: pi.provider?.config.models.length }),
  );
  check("轮询失败：下一轮照样挂上", clock.scheduled.length === 2, String(clock.scheduled.length));
}

// ── /agentfacade probe：只接线，分类留给 core（新口径只探网关 /health） ──────
console.log("");
console.log("/agentfacade probe（注入 fetch；表格逐字）");

const PROBE_CATALOG = { data: [{ id: "coder-a" }, { id: "coder-b" }] };
// 新语义的免责文案：探活只回答「网关活着吗」，不回答「这个模型能不能用」。
// 文案里必须保留「不代表某个模型此刻能不能用」这层意思：网关活着不保证派单能成。
const PROBE_WARNING = "探活只探网关本身是否存活，不代表某个模型此刻能不能用：网关活着不保证派单能成，网关没答上也不等于模型不可用";

function probeReply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

/** 探活专用假 fetch：记录每次请求的 url/method/headers/body；回答不按模型分发（请求里没有模型）。 */
function probeFeed(respond: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ?? null,
    });
    return respond();
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** 延迟是实测值；快照里只把毫秒数归一，其余逐字 */
function probeLines(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/\d+ms/, "Xms"));
}

{
  // 主钉子（渲染层）：不给参数探 state.models 时只发一次 GET /health（不是两条逐模型 POST），
  // 表格两行同为网关健康状态 ok，末行是新免责文案。
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const feed = probeFeed(() => probeReply({ status: "ok" }));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe", { ui: { notify: (text: string) => seen.push(text) } });

  check(
    "探活只发一次 GET <gw>/health：无 dialect、无 body、不逐模型（新口径主钉子）",
    same(feed.calls, [{ url: `${MOCK_GATEWAY}/health`, method: "GET", headers: { accept: "application/json" }, body: null }]),
    JSON.stringify(feed.calls),
  );
  check(
    "探活表逐字：四列两行同为 ok + 失败原因无 + 末尾新免责文案",
    same(probeLines(seen.join("\n")), [
      "探活网关存活（展示 2 条模型），最坏约 15 秒",
      "模型 | 状态 | HTTP | 延迟",
      "coder-a | ok | 200 | Xms",
      "coder-b | ok | 200 | Xms",
      PROBE_WARNING,
    ]),
    JSON.stringify(probeLines(seen.join("\n"))),
  );
  check("提示是最后一行，且说明不代表某个模型此刻能不能用", probeLines(seen.join("\n")).at(-1) === PROBE_WARNING && PROBE_WARNING.includes("不代表某个模型此刻能不能用"), seen.join("\n"));
}

{
  // 指定名字时展示清单变了，但网关仍只探一次；进度里的条数按去重后的清单算。
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const feed = probeFeed(() => probeReply({ status: "ok" }));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe coder-z coder-a coder-z", { ui: { notify: (text: string) => seen.push(text) } });
  const lines = probeLines(seen.join("\n"));
  check(
    "指定名字只改展示清单：仍只发一次 /health，表格两行是去重后的 coder-z/coder-a",
    feed.calls.length === 1 &&
      feed.calls[0].url === `${MOCK_GATEWAY}/health` &&
      same(lines.slice(2, 4), ["coder-z | ok | 200 | Xms", "coder-a | ok | 200 | Xms"]),
    JSON.stringify({ calls: feed.calls, lines }),
  );
  check("进度提示的模型数按去重后算（3 个名字只报 2 条）", lines[0] === "探活网关存活（展示 2 条模型），最坏约 15 秒", JSON.stringify(lines[0]));
}

{
  // 网关 401 → 两行同为 auth（旧口径里 coder-b 单独 auth、coder-a ok 的逐模型分类已删）。
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const feed = probeFeed(() => probeReply({ error: { message: "invalid api key" } }, 401));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe", { ui: { notify: (text: string) => seen.push(text) } });
  const lines = probeLines(seen.join("\n"));
  check(
    "网关 401 → 两条展示行一致 auth，detail 行逐条带原因，仍只发一次请求",
    feed.calls.length === 1 &&
      same(lines.slice(1, 4), ["模型 | 状态 | HTTP | 延迟", "coder-a | auth | 401 | Xms", "coder-b | auth | 401 | Xms"]) &&
      lines.includes("coder-a: HTTP 401 invalid api key") &&
      lines.includes("coder-b: HTTP 401 invalid api key"),
    JSON.stringify(lines),
  );
}

{
  // 连接失败 → 两行一致 unreachable，且原因行带住底层信息。
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const feed = probeFeed(() => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } });
  });
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe", { ui: { notify: (text: string) => seen.push(text) } });
  const lines = probeLines(seen.join("\n"));
  check(
    "网关不可达 → 两条展示行一致 unreachable，detail 带 ECONNREFUSED",
    feed.calls.length === 1 &&
      same(lines.slice(1, 4), ["模型 | 状态 | HTTP | 延迟", "coder-a | unreachable | - | Xms", "coder-b | unreachable | - | Xms"]) &&
      lines.some((line) => line.includes("ECONNREFUSED")),
    JSON.stringify(lines),
  );
}

{
  const token = "sk-probe-pi-9f2a";
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const feed = probeFeed(() => probeReply({ error: { message: `bad key ${token} accepted` } }, 401));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_API_KEY: token }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe coder-a", { ui: { notify: (text: string) => seen.push(text) } });
  check("探活请求带 Bearer <key>（且仍是那一次 /health）", feed.calls.length === 1 && feed.calls[0].url === `${MOCK_GATEWAY}/health` && feed.calls[0].headers.authorization === `Bearer ${token}`, JSON.stringify(feed.calls));
  check("错误体回显密钥时输出只出现 ***", !seen.join("\n").includes(token) && seen.join("\n").includes("bad key *** accepted"), seen.join("\n"));
}

{
  // 目录拉到空清单 → 不注册；此时探活不该对着空清单发请求，只给下一步。
  const catalog = authFetch(() => jsonResponse({ data: [] }));
  const feed = probeFeed(() => probeReply({ status: "ok" }));
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  const seen: string[] = [];
  await pi.command!.handler("probe", { ui: { notify: (text: string) => seen.push(text) } });
  check("没有已注册模型时提示先 refresh 或给模型名", seen.join("\n").includes("先 /agentfacade refresh"), seen.join("\n"));
  check("没有已注册模型时不发探活请求", feed.calls.length === 0, String(feed.calls.length));
}

{
  const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
  const seen: string[] = [];
  let atFirstFetch: string[] = [];
  const feed = probeFeed(() => {
    atFirstFetch = [...seen];
    return probeReply({ status: "ok" });
  });
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: catalog.fetchImpl },
    probe: { fetchImpl: feed.impl },
  });
  await facadeModels(pi, options);
  await pi.command!.handler("probe coder-a", { ui: { notify: (text: string) => seen.push(text) } });
  check("进度在第一个请求发出前就 notify：逐字", same(atFirstFetch, ["探活网关存活（展示 1 条模型），最坏约 15 秒"]), JSON.stringify(atFirstFetch));
  check("结果在进度之后 notify", seen.length === 2 && seen[1].includes("coder-a | ok"), JSON.stringify(seen));
}

{
  for (const mode of ["signal", "getSignal"] as const) {
    const catalog = authFetch(() => jsonResponse(PROBE_CATALOG));
    const feed = probeFeed(() => probeReply({ status: "ok" }));
    const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
      fetchOptions: { fetchImpl: catalog.fetchImpl },
      probe: { fetchImpl: feed.impl },
    });
    await facadeModels(pi, options);
    const controller = new AbortController();
    controller.abort();
    const seen: string[] = [];
    const ctx =
      mode === "signal"
        ? { ui: { notify: (text: string) => seen.push(text) }, signal: controller.signal }
        : { ui: { notify: (text: string) => seen.push(text) }, getSignal: () => controller.signal };
    await pi.command!.handler("probe coder-a", ctx);
    check(
      `ctx.${mode} 的取消信号透传到 core：不发请求，逐字输出 cancelled`,
      feed.calls.length === 0 &&
        same(probeLines(seen.join("\n")), [
          "探活网关存活（展示 1 条模型），最坏约 15 秒",
          "模型 | 状态 | HTTP | 延迟",
          "coder-a | cancelled | - | Xms",
          "coder-a: cancelled by caller",
          PROBE_WARNING,
        ]),
      JSON.stringify({ calls: feed.calls.length, lines: probeLines(seen.join("\n")) }),
    );
  }
}

// ── 真流：默认 responses（session 头 + prompt_cache_key + reasoning effort） ───
//
// 配置对象里的 compat 旗子不是证据：它只证明适配器把旗子写进了对象，不证明旗子到得了
// 请求。这里起真的本地 node:http 假上游（复用 startFakeUpstream），用真的 pi-ai stream/
// streamSimple 打本地 —— 不打桩 fetch，桩只能断言测试自己构造的东西。
// 假上游一律答 400：流以 error 事件收尾，用例不依赖任何模型输出，也不会 hang（这条打法保留）。
//
// 默认路径走 openai-responses：pi-ai dist/api/openai-responses.js 里，sessionId 存在且
// compat.sessionAffinityFormat === "openai" 时发 session-id + x-client-request-id 两个头，
// body 里带 prompt_cache_key=<sessionId>；reasoningEffort 经 thinkingLevelMap 映射后写进
// body.reasoning.effort（没请求 reasoning 时只剩 off 档的 effort:none 或整段缺失）。
// 手动切 anthropic 的两条保留用例仍走 anthropic-messages 真流：那条路径的
// forceAdaptiveThinking / sendSessionAffinityHeaders 旗子不随默认协议切换而消失。
// 二选一的理由写在这里：删掉 anthropic 真流等于放弃对「手动切协议时旗子真到头上」的钉子，
// 而默认全改 anthropic 会让默认路径一条真流都没有，所以默认四条走 responses、
// 手动两条保留 anthropic。

console.log("");
console.log("真流：默认 openai-responses（真的 pi-ai stream，本地假上游，不桩 fetch）");

const AFFINITY_SESSION_ID = "sess-probe-123";

/** provider 配置条目 → pi-ai 的 Model：api/baseUrl 取自 toProviderConfig 的产物，其余逐字来自条目。
 * compat 是联合形状；pi-ai 的 Model.compat 类型比 PiModelEntry.compat 宽，运行时原样透传即可。 */
function toAiModel(config: PiProviderConfig, entry: PiModelEntry): Model<"openai-responses"> {
  return {
    id: entry.id,
    name: entry.name,
    api: config.api as "openai-responses",
    provider: config.name,
    baseUrl: config.baseUrl,
    input: entry.input,
    cost: entry.cost,
    reasoning: entry.reasoning,
    thinkingLevelMap: entry.thinkingLevelMap,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: entry.compat as Model<"openai-responses">["compat"],
  } as Model<"openai-responses">;
}

/** 手动切协议入口：toProviderConfig 的第 4 个参数（签名以实现单交付为准） */
function manualApiConfig(api: string, gateway: string, entries: PiModelEntry[]): PiProviderConfig {
  return toProviderConfig(gateway, "public", entries, api);
}

/** 走真的 stream/streamSimple 发一条消息，抓回假上游收到的整条请求：头与体都留着；400 让流立刻收尾 */
async function captureResponsesRequest(
  entry: PiModelEntry,
  opts: { reasoning?: "minimal" | "low" | "medium" | "high"; useSimple?: boolean } = {},
): Promise<CapturedRequest> {
  const fake = await startFakeUpstream(() => ({
    status: 400,
    body: { error: { message: "responses probe 到此为止" } },
  }));
  try {
    const config = toProviderConfig(fake.url, "public", [entry]);
    const aiModel = toAiModel(config, config.models[0]);
    const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
    const events = opts.useSimple
      ? streamSimpleResponses(aiModel, context, { apiKey: "public", sessionId: AFFINITY_SESSION_ID, reasoning: opts.reasoning })
      : streamResponses(aiModel, context, { apiKey: "public", sessionId: AFFINITY_SESSION_ID });
    for await (const event of events) {
      if (event.type === "error" || event.type === "done") break;
    }
    const first = fake.last();
    if (!first) throw new Error("假上游没有收到任何请求");
    return first;
  } finally {
    await fake.close();
  }
}

type ResponsesBody = {
  model?: string;
  prompt_cache_key?: string;
  reasoning?: { effort?: string; summary?: string };
  include?: string[];
};

{
  // 正向主钉子：默认配置的 compat.sessionAffinityFormat="openai" 必须让真流发出
  // session-id + x-client-request-id 两个头，body 带 prompt_cache_key，且打到 /openai/v1/responses。
  const req = await captureResponsesRequest(toPiModelEntry(spec({ id: "resp-sess", displayName: "Resp Sess" })));
  const body = req.json<ResponsesBody>();
  check(
    "responses 真流：请求打到 /openai/v1/responses（baseUrl 已经带 /openai/v1，不能再拼一遍）",
    req.url.split("?")[0] === "/openai/v1/responses",
    req.url,
  );
  check(
    `responses 真流：session-id 与 x-client-request-id 头逐字等于 sessionId（观察值: ${req.headers["session-id"] ?? "无"} / ${req.headers["x-client-request-id"] ?? "无"}）`,
    req.headers["session-id"] === AFFINITY_SESSION_ID && req.headers["x-client-request-id"] === AFFINITY_SESSION_ID,
    JSON.stringify(req.headers),
  );
  check(
    "responses 真流：body.prompt_cache_key 逐字等于 sessionId",
    body?.prompt_cache_key === AFFINITY_SESSION_ID,
    req.body.slice(0, 300),
  );
}

{
  // reasoning effort 必须来自请求并经 thinkingLevelMap 映射：spec 的档位是 off/low/high/max，
  // reasoning=high 时 effort 逐字 high、include 带 reasoning.encrypted_content。写死 effort 的实现在这里红。
  const req = await captureResponsesRequest(
    toPiModelEntry(spec({ id: "resp-reason", displayName: "Resp Reason", efforts: ["off", "low", "high", "max"] })),
    { useSimple: true, reasoning: "high" },
  );
  const body = req.json<ResponsesBody>();
  check(
    `responses 真流 + reasoning=high → body.reasoning.effort=high 且 include 带 reasoning.encrypted_content（观察值: ${JSON.stringify(body?.reasoning)} / ${JSON.stringify(body?.include)}）`,
    body?.reasoning?.effort === "high" && same(body?.include, ["reasoning.encrypted_content"]),
    req.body.slice(0, 300),
  );
}

{
  // 档位必须跟请求走：reasoning=low 时 effort 逐字 low（不是写死的 high）。
  const req = await captureResponsesRequest(
    toPiModelEntry(spec({ id: "resp-low", displayName: "Resp Low", efforts: ["off", "low", "high", "max"] })),
    { useSimple: true, reasoning: "low" },
  );
  const body = req.json<ResponsesBody>();
  check(
    `responses 真流 + reasoning=low → body.reasoning.effort=low（观察值: ${JSON.stringify(body?.reasoning)}）`,
    body?.reasoning?.effort === "low",
    req.body.slice(0, 300),
  );
}

{
  // 不请求 reasoning 时适配器不许自作主张开思考：body.reasoning 要么没有 effort=high 这类正值。
  // pi-ai 的行为：model.reasoning 为 true 且没给 reasoningEffort 时发 reasoning={effort: thinkingLevelMap.off ?? "none"}；
  // 本条 spec 的 thinkingLevelMap.off 是 "off"，所以期望 effort 逐字 "off"，且没有 include。
  const req = await captureResponsesRequest(
    toPiModelEntry(spec({ id: "resp-none", displayName: "Resp None", efforts: ["off", "low", "high", "max"] })),
    { useSimple: true },
  );
  const body = req.json<ResponsesBody>();
  check(
    `responses 真流不请求 reasoning → 不开正 effort：effort 逐字 off 且无 include（观察值: ${JSON.stringify(body?.reasoning)} / ${JSON.stringify(body?.include)}）`,
    body?.reasoning?.effort === "off" && body?.include === undefined,
    req.body.slice(0, 300),
  );
}

console.log("");
console.log("手动切 anthropic-messages 真流（旗子保留，这是它还存在的理由）");

/** 手动 anthropic 配置的条目 → pi-ai Model：api/baseUrl 必须切到 anthropic 那一侧。 */
function anthropicAiModel(config: PiProviderConfig, entry: PiModelEntry): Model<"anthropic-messages"> {
  return {
    id: entry.id,
    name: entry.name,
    api: "anthropic-messages",
    provider: config.name,
    baseUrl: config.baseUrl,
    input: entry.input,
    cost: entry.cost,
    reasoning: entry.reasoning,
    thinkingLevelMap: entry.thinkingLevelMap,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: entry.compat as Model<"anthropic-messages">["compat"],
  } as Model<"anthropic-messages">;
}

/** 走真的 anthropic streamSimple，抓回整条请求（头与体）。compat 用手动 anthropic 形状原样放进条目。 */
async function captureAnthropicRequest(
  entry: PiModelEntry,
  reasoning?: "minimal" | "low" | "medium" | "high",
): Promise<CapturedRequest> {
  const fake = await startFakeUpstream(() => ({
    status: 400,
    body: { type: "error", error: { type: "invalid_request_error", message: "anthropic probe 到此为止" } },
  }));
  try {
    const config = toProviderConfig(fake.url, "public", [entry], "anthropic-messages");
    const events = streamSimpleAnthropic(
      anthropicAiModel(config, config.models[0]),
      normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
      { apiKey: "public", sessionId: AFFINITY_SESSION_ID, reasoning },
    );
    for await (const event of events) {
      if (event.type === "error" || event.type === "done") break;
    }
    const first = fake.last();
    if (!first) throw new Error("假上游没有收到任何请求");
    return first;
  } finally {
    await fake.close();
  }
}

const ANTHROPIC_COMPAT = { forceAdaptiveThinking: true, sendSessionAffinityHeaders: true };

{
  // 手动 anthropic 时 compat 保留两键、baseUrl 走根、api 是 anthropic-messages——
  // 这条钉的是「默认一切换不能把手动路径的形状也洗掉」。
  const entry = { ...toPiModelEntry(spec({ id: "manual-anth", displayName: "Manual Anth" })), compat: ANTHROPIC_COMPAT };
  const req = await captureAnthropicRequest(entry, "high");
  const body = req.json<{ thinking?: { type?: string }; output_config?: { effort?: string } }>();
  check(
    "手动 anthropic 真流：路径是 /anthropic/v1/messages（baseUrl=<gw>/anthropic，Anthropic SDK 自己拼 /v1/messages）",
    req.url.split("?")[0] === "/anthropic/v1/messages",
    req.url,
  );
  check(
    "手动 anthropic 真流：forceAdaptiveThinking=true + reasoning=high → thinking.type=adaptive 且 output_config.effort=high",
    body?.thinking?.type === "adaptive" && body?.output_config?.effort === "high",
    req.body.slice(0, 300),
  );
  check(
    "手动 anthropic 真流：x-session-affinity 头逐字等于 sessionId",
    req.headers["x-session-affinity"] === AFFINITY_SESSION_ID,
    JSON.stringify(req.headers),
  );
}

{
  // 反向必须真跑：关掉 sendSessionAffinityHeaders 后头里不应再出现 session 字样。
  const entry = {
    ...toPiModelEntry(spec({ id: "manual-anth-off", displayName: "Manual Anth Off" })),
    compat: { forceAdaptiveThinking: true, sendSessionAffinityHeaders: false },
  };
  const req = await captureAnthropicRequest(entry);
  check(
    "手动 anthropic 真流：sendSessionAffinityHeaders=false → 请求头里没有任何 session/affinity 字样",
    Object.entries(req.headers).every(([name, value]) => !/session|affinity/i.test(name) && !/session|affinity/i.test(String(value))),
    JSON.stringify(req.headers),
  );
}

console.log("");
console.log("手动切协议入口（toProviderConfig 第 4 个 api 参数；PluginOptions.api / config.json api 走同一条解析）");

{
  const entries = [toPiModelEntry(spec({ id: "m1" }), "anthropic-messages")];
  const anthropic = manualApiConfig("anthropic-messages", "http://gw.example:6450", entries);
  check(
    "手动切 anthropic-messages：api/baseUrl/compat 逐字（baseUrl=<gw>/anthropic，Anthropic SDK 自己拼 /v1/messages）",
    anthropic.api === "anthropic-messages" &&
      anthropic.baseUrl === "http://gw.example:6450/anthropic" &&
      same(anthropic.models[0]?.compat, { forceAdaptiveThinking: true, sendSessionAffinityHeaders: true }),
    JSON.stringify({ api: anthropic.api, baseUrl: anthropic.baseUrl, compat: anthropic.models[0]?.compat }),
  );
  const completions = manualApiConfig(
    "openai-completions",
    "http://gw.example:6450",
    [toPiModelEntry(spec({ id: "m1" }), "openai-completions")],
  );
  check(
    "手动切 openai-completions：api/baseUrl/compat 逐字（/openai/v1 + sendSessionAffinityHeaders:true）",
    completions.api === "openai-completions" &&
      completions.baseUrl === "http://gw.example:6450/openai/v1" &&
      same(completions.models[0]?.compat, { sendSessionAffinityHeaders: true }),
    JSON.stringify({ api: completions.api, baseUrl: completions.baseUrl, compat: completions.models[0]?.compat }),
  );
}
// ── 子代理会话头：pi 钩子 + 父会话首行 ─────────────────────────────────
//
// 这里的父会话是临时文件，钩子由真正的工厂注册；只读本地文件，不碰用户会话目录。
console.log("");
console.log("子代理会话头（pi 钩子，父会话首行）");

const PARENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-headers-"));
const UUID_PARENT = path.join(PARENT_DIR, "2026-01-01_11111111-2222-3333-4444-555555555555.jsonl");
const BAD_PARENT = path.join(PARENT_DIR, "2026-01-01_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
const PLAIN_PARENT = path.join(PARENT_DIR, "plain.jsonl");
const CACHE_PARENT = path.join(PARENT_DIR, "cache.jsonl");
fs.writeFileSync(UUID_PARENT, '{"id":"parent-first-line","type":"session"}\n{"id":"parent-second-line"}\n');
fs.writeFileSync(BAD_PARENT, "{ not json\n");
fs.writeFileSync(PLAIN_PARENT, "{ not json\n");
fs.writeFileSync(CACHE_PARENT, '{"id":"cached-first"}\n');

check(
	"只读父会话首行（第二行也有 id 时不能覆盖）",
	readFirstLineSync(UUID_PARENT) === '{"id":"parent-first-line","type":"session"}',
	JSON.stringify(readFirstLineSync(UUID_PARENT)),
);
check(
	"父会话路径 → 首行 JSON 的 id 是权威，不是文件名里的 uuid",
	createParentSessionIdResolver().resolve(UUID_PARENT) === "parent-first-line",
	String(createParentSessionIdResolver().resolve(UUID_PARENT)),
);
check(
	"首行坏 JSON → 文件名 uuid（逐字，大小写原样）",
	createParentSessionIdResolver().resolve(BAD_PARENT) === "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	String(createParentSessionIdResolver().resolve(BAD_PARENT)),
);
check(
	"首行坏 JSON 且文件名没有 uuid → 父 id 未解析（null）",
	createParentSessionIdResolver().resolve(PLAIN_PARENT) === null,
	String(createParentSessionIdResolver().resolve(PLAIN_PARENT)),
);
{
	let reads = 0;
	const cached = createParentSessionIdResolver(() => {
		reads++;
		return '{"id":"cached-first"}';
	});
	const first = cached.resolve(CACHE_PARENT);
	fs.writeFileSync(CACHE_PARENT, '{"id":"cached-changed"}\n');
	const second = cached.resolve(CACHE_PARENT);
	check(
		"按路径缓存命中：第二次不读文件，仍返回第一次的 id",
		first === "cached-first" && second === "cached-first" && reads === 1,
		JSON.stringify({ first, second, reads }),
	);
}

const hookPi = fakePi();
const offlineFetch = (async () => {
	throw new Error("offline");
}) as unknown as typeof fetch;
await facadeModels(hookPi, {
	env: {},
	home: tempHome(),
	warn: () => {},
	fetchOptions: { fetchImpl: offlineFetch },
});
check(
	"工厂挂上 before_agent_start 与 before_provider_headers（与网关是否可达无关）",
	typeof hookPi.hooks.beforeAgentStart === "function" && typeof hookPi.hooks.beforeProviderHeaders === "function",
	JSON.stringify(Object.keys(hookPi.hooks)),
);

interface HeaderCtxOptions {
	sessionId?: string;
	sessionName?: string;
	cwd?: string;
	provider?: string | null;
}
function headerCtx(parentSession: string | null, opts: HeaderCtxOptions = {}): HookContextLike {
	const ctx: HookContextLike = {
		sessionManager: {
			getHeader: () => (parentSession === null ? {} : { parentSession }),
			getSessionId: () => opts.sessionId ?? "child-default",
			getSessionFile: () => path.join(PARENT_DIR, "child.jsonl"),
			getSessionName: () => opts.sessionName ?? "",
			getCwd: () => opts.cwd ?? PARENT_DIR,
		},
	};
	// null 代表宿主这次没给 model；不给 provider 时仍走本线路，让既有用例继续绿
	if (opts.provider !== null) ctx.model = { provider: opts.provider ?? "agentfacade" };
	return ctx;
}
function sendHeaders(ctx: HookContextLike, initial: Record<string, string>): Record<string, string> {
	const event: ProviderHeaderEvent = { headers: initial };
	hookPi.hooks.beforeProviderHeaders?.(event, ctx);
	return initial;
}

{
	const ctx = headerCtx(UUID_PARENT, { sessionId: " child-session-id ", sessionName: "not-an-agent" });
	const start: AgentStartEvent = { systemPrompt: 'you are helpful\n<active_agent name="coder-one">\n...' };
	hookPi.hooks.beforeAgentStart?.(start, ctx);
	const reserved = { "x-session-id": "pi-parent-cache", "x-session-affinity": "pi-parent-cache" };
	const headers = sendHeaders(ctx, { ...reserved });
	check(
		"子会话三头逐字；pi / pi-subagents 的路由头保持父会话值（覆盖会破坏 prompt cache）",
		same(headers, {
			...reserved,
			"agentfacade-session-id": "child-session-id",
			"agentfacade-parent-session-id": "parent-first-line",
			"agentfacade-session-name": "coder-one",
		}),
		JSON.stringify(headers),
	);
}
{
	// 根会话没有父 id 这一格，自己的 id 与名字照样发：缺父 id 不是「整批不发」的理由
	const ctx = headerCtx(null, { sessionId: "root-1", sessionName: "coder-root" });
	hookPi.hooks.beforeAgentStart?.({ systemPrompt: '<active_agent name="coder-root">' }, ctx);
	const headers = sendHeaders(ctx, { "x-session-id": "pi-root", "x-session-affinity": "pi-root" });
	check(
		"根会话发自己的 id 与名字，不发父 id",
		same(headers, {
			"x-session-id": "pi-root",
			"x-session-affinity": "pi-root",
			"agentfacade-session-id": "root-1",
			"agentfacade-session-name": "coder-root",
		}) && !Object.hasOwn(headers, "agentfacade-parent-session-id"),
		JSON.stringify(headers),
	);
}
{
	// 名字也解析不到时只少那一格：id 照发，父 id 仍然不编
	const ctx = headerCtx(null, { sessionId: "root-2", sessionName: "" });
	const headers = sendHeaders(ctx, {});
	check(
		"根会话没有名字 → 只发 id，仍不发父 id（也不写空名字头）",
		same(headers, { "agentfacade-session-id": "root-2" }) && !Object.hasOwn(headers, "agentfacade-parent-session-id"),
		JSON.stringify(headers),
	);
}
{
	const ctx = headerCtx(UUID_PARENT, { sessionId: "child-2", sessionName: "coder.two" });
	const headers = sendHeaders(ctx, {});
	check(
		"没有权威标记 → 会话名像 agent 名时逐字写入（两级回退）",
		same(headers, {
			"agentfacade-session-id": "child-2",
			"agentfacade-parent-session-id": "parent-first-line",
			"agentfacade-session-name": "coder.two",
		}),
		JSON.stringify(headers),
	);
}
{
	const ctx = headerCtx(UUID_PARENT, { sessionId: "child-3", sessionName: "会话 名称" });
	const headers = sendHeaders(ctx, {});
	check(
		"会话名不像 agent 名 → 省略 agentfacade-session-name，但子/父 id 照写",
		same(headers, {
			"agentfacade-session-id": "child-3",
			"agentfacade-parent-session-id": "parent-first-line",
		}) && !Object.hasOwn(headers, "agentfacade-session-name"),
		JSON.stringify(headers),
	);
}
{
	const ctx = headerCtx(PLAIN_PARENT, { sessionId: "child-4", sessionName: "coder" });
	const headers = sendHeaders(ctx, {});
	check(
		"父 id 解析失败 → 不写父头，也不把整个子会话头一起丢掉",
		same(headers, { "agentfacade-session-id": "child-4", "agentfacade-session-name": "coder" }),
		JSON.stringify(headers),
	);
}
{
	const ctx = headerCtx(path.basename(UUID_PARENT), { cwd: PARENT_DIR, sessionId: "child-5", sessionName: "coder" });
	const headers = sendHeaders(ctx, {});
	check(
		"parentSession 是相对路径时按 getCwd 解析，仍读到首行 id",
		same(headers, {
			"agentfacade-session-id": "child-5",
			"agentfacade-parent-session-id": "parent-first-line",
			"agentfacade-session-name": "coder",
		}),
		JSON.stringify(headers),
	);
}
{
	const broken: HookContextLike = {
	// 既有异常用例走的是本线路；新 gate 要求显式给出 provider，否则会误变成 fail-closed
	model: { provider: "agentfacade" },
		sessionManager: {
			getHeader() {
				throw new Error("header exploded");
			},
			getSessionId: () => "child-6",
			getSessionName: () => "coder",
		},
	};
	const headers = sendHeaders(broken, { "x-session-id": "keep" });
	check(
		"getHeader 抛错被吞：原有请求头不动、不抛；父 id 那一格少掉，自己的 id 与名字照写",
		same(headers, { "x-session-id": "keep", "agentfacade-session-id": "child-6", "agentfacade-session-name": "coder" }),
		JSON.stringify(headers),
	);
}
{
	// 真实钩子路径：provider 字段来自 ctx.model，不是从 sessionManager 里推出来的
	const ctx = headerCtx(UUID_PARENT, { sessionId: "child-7", sessionName: "coder", provider: "anthropic" });
	const headers = sendHeaders(ctx, { "x-session-id": "keep" });
	check(
		"别的 pi provider → 一个 agentfacade 头都不加（原有头不动）",
		same(headers, { "x-session-id": "keep" }) && !Object.keys(headers).some((key) => key.startsWith("agentfacade-")),
		JSON.stringify(headers),
	);
}
{
	// 宿主没给 model 时 fail closed，不能把「未知」当成「本线路」
	const ctx = headerCtx(UUID_PARENT, { sessionId: "child-8", sessionName: "coder", provider: null });
	const headers = sendHeaders(ctx, { "x-session-id": "keep" });
	check(
		"宿主没给 model → fail closed（不把未知当本线路）",
		same(headers, { "x-session-id": "keep" }) && !Object.keys(headers).some((key) => key.startsWith("agentfacade-")),
		JSON.stringify(headers),
	);
}
{
	// 正对照：前两条不是恒绿，本线路的真实请求头必须逐字带齐三格
	const ctx = headerCtx(UUID_PARENT, { sessionId: "child-9", sessionName: "coder", provider: "agentfacade" });
	const headers = sendHeaders(ctx, { "x-session-id": "keep" });
	check(
		"自己的 pi provider → 三格逐字带齐（正对照）",
		same(headers, {
			"x-session-id": "keep",
			"agentfacade-session-id": "child-9",
			"agentfacade-parent-session-id": "parent-first-line",
			"agentfacade-session-name": "coder",
		}),
		JSON.stringify(headers),
	);
}

// ── 手动切协议：config.json 的 "api" / PluginOptions.api ─────────────────────
console.log("");
console.log("协议解析（config.json api → state.api → provider 配置）");

{
  const seedConfig = (home: string, body: unknown): void => {
    fs.mkdirSync(path.join(home, ".config", "agentfacade"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "agentfacade", "config.json"), JSON.stringify(body));
  };
  const live = await startFakeUpstream((req) => ({ body: req.url.includes("/v1/mcp/servers") ? { object: "list", data: [] } : LISTED }));
  try {
    const home = tempHome();
    seedConfig(home, { api: "anthropic-messages" });
    const state: PluginState = { gateway: "", from: "", models: [], lastRefresh: null, lastError: null, registered: false, apiKey: "", api: "openai-responses" };
    const result = await refresh(state, { env: { PI_FACADE_GATEWAY: live.url }, home });
    const config = toProviderConfig(state.gateway, "public", state.models, state.api);
    check(
      "config.json api=anthropic-messages → state.api 切换、baseUrl 到 /anthropic（SDK 自己拼 /v1/messages）",
      result.ok && state.api === "anthropic-messages" && config.api === "anthropic-messages" && config.baseUrl === `${live.url}/anthropic`,
      JSON.stringify({ result, api: state.api, config }),
    );

    const override = tempHome();
    seedConfig(override, { api: "anthropic-messages" });
    const state2: PluginState = { gateway: "", from: "", models: [], lastRefresh: null, lastError: null, registered: false, apiKey: "", api: "openai-responses" };
    const r2 = await refresh(state2, { env: { PI_FACADE_GATEWAY: live.url }, home: override, api: "openai-completions" });
    check("PluginOptions.api 赢过 config.json 的 api", r2.ok && state2.api === "openai-completions", JSON.stringify({ r2, api: state2.api }));

    const badHome = tempHome();
    seedConfig(badHome, { api: "carrier-pigeon" });
    let calls = 0;
    const counting = (async () => {
      calls++;
      return jsonResponse(LISTED);
    }) as unknown as typeof fetch;
    const badState: PluginState = { gateway: "", from: "", models: [], lastRefresh: null, lastError: null, registered: false, apiKey: "", api: "openai-responses" };
    const bad = await refresh(badState, { env: { PI_FACADE_GATEWAY: live.url }, home: badHome, fetchOptions: { fetchImpl: counting } });
    check(
      "config.json api 写错 → refresh 整轮报错点名 api，不发目录请求、不改上次协议",
      !bad.ok && bad.error.includes("api") && calls === 0 && badState.api === "openai-responses",
      JSON.stringify({ bad, calls, api: badState.api }),
    );
  } finally {
    await live.close();
  }
}
// ── MCP / web 工具（pi 默认开启；实现单并行交付） ─────────────────────────
// 为什么先红：这些断言对着尚未落地的 registerMcpServer/registerTool 路径，
// 实现合入前应当红、合入后逐条转绿；红在「没注册」而不是类型崩溃，方便定位。
console.log("");
console.log("MCP 同步与 web 工具（pi 默认开启）");

function seedFacadeCfg(home: string, body: unknown): void {
  const dir = path.join(home, ".config", "agentfacade");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(body));
}
interface PiRoutedCall { url: string; method: string; headers: Record<string, string>; body?: unknown }
function piRoutedFetch(state: { mcpBody: unknown; failMcp?: boolean; webSearchBody?: unknown; webFetchBody?: unknown }) {
  const calls: PiRoutedCall[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown;
    if (typeof init?.body === "string" && init.body !== "") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    calls.push({ url, method: init?.method ?? "", headers, body });
    if (url.includes("/v1/mcp/servers")) {
      if (state.failMcp) throw new Error("connect ECONNREFUSED");
      return jsonResponse(state.mcpBody);
    }
    if (url.includes("/v1/web/search")) return jsonResponse(state.webSearchBody ?? PI_WEB_SEARCH_VALUE);
    if (url.includes("/v1/web/fetch")) return jsonResponse(state.webFetchBody ?? PI_WEB_FETCH_VALUE);
    return jsonResponse(LISTED);
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const PI_MCP_A = { id: "srv-a", name: "Server A", endpoint: "/mcp/srv-a", transport: "streamable-http" };
const PI_MCP_B = { id: "srv-b", name: "Server B", endpoint: "/mcp/srv-b", transport: "streamable-http" };
async function callPiTool(tool: any, params: unknown): Promise<any> {
  // pi 真实 execute 签名是 (toolCallId, params, signal, onUpdate, ctx)；按它调，不按测试方便调
  return tool.execute("call-1", params, undefined, () => {}, {});
}
function piToolText(result: any): string {
  const content = result?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("");
  return "";
}

{
  // 默认开启：启动同步 MCP + 注册 web 工具，带 key 时两边都带 Bearer
  const home = tempHome();
  const state: { mcpBody: unknown; failMcp?: boolean; webSearchBody?: unknown; webFetchBody?: unknown } = { mcpBody: { object: "list", data: [PI_MCP_B, PI_MCP_A] } };
  const feed = piRoutedFetch(state);
  const clock = fakeClock();
  const { pi, warnings, options } = runFactory(
    { PI_FACADE_GATEWAY: MOCK_GATEWAY, PI_FACADE_API_KEY: "sk-pi-mcp-1" },
    home,
    { fetchOptions: { fetchImpl: feed.impl }, timers: clock.timers },
  );
  await facadeModels(pi, options);
  check("pi 默认开启 MCP：按 id 排序注册两台（hostName 取 name）", same([...pi.mcpServers.keys()], ["Server_A", "Server_B"]), JSON.stringify([...pi.mcpServers.keys()]));
  const aCfg: any = pi.mcpServers.get("Server_A");
  check("pi MCP 注册配置逐字：url=网关根+endpoint、description=name",
    aCfg?.url === `${MOCK_GATEWAY}/mcp/srv-a` && aCfg?.description === "Server A", JSON.stringify(aCfg));
  check("pi MCP 注册带 Bearer key", (aCfg?.headers?.Authorization ?? aCfg?.headers?.authorization) === "Bearer sk-pi-mcp-1", JSON.stringify(aCfg?.headers));
  check("pi MCP 拉取：GET /v1/mcp/servers 带 Bearer",
    feed.calls.some((c) => c.method === "GET" && c.url === `${MOCK_GATEWAY}/v1/mcp/servers` && c.headers.authorization === "Bearer sk-pi-mcp-1"),
    JSON.stringify(feed.calls));
  check("pi 默认注册 web_search/web_fetch 两工具", same([...pi.tools.keys()].sort(), ["web_fetch", "web_search"]), JSON.stringify([...pi.tools.keys()]));
  const searchTool: any = pi.tools.get("web_search");
  const fetchTool: any = pi.tools.get("web_fetch");
  check("pi web_search schema 关键字段：description 非空、parameters.additionalProperties=false、有 query 相关属性",
    typeof searchTool?.description === "string" && searchTool.description.length > 0 &&
    searchTool.parameters?.additionalProperties === false &&
    same(Object.keys(searchTool.parameters?.properties ?? {}).sort(), ["category", "domainFilter", "includeContent", "numResults", "objective", "queries", "query", "recencyFilter"]),
    JSON.stringify({ d: searchTool?.description, p: searchTool?.parameters }));
  check("pi web_fetch schema 关键字段：additionalProperties=false、有 url 相关属性",
    fetchTool?.parameters?.additionalProperties === false &&
    same(Object.keys(fetchTool.parameters?.properties ?? {}).sort(), ["forceClone", "mode", "url", "urls"]),
    JSON.stringify(fetchTool?.parameters));

  const searchResult = await callPiTool(searchTool, { queries: ["alpha"] }).catch(() => null);
  check("pi web_search execute 返回格式化文本", piToolText(searchResult) === PI_WEB_SEARCH_TEXT, piToolText(searchResult));
  check("pi web_search details 是结构化结果", same(searchResult?.details, PI_WEB_SEARCH_VALUE), JSON.stringify(searchResult?.details));
  const searchCall = [...feed.calls].reverse().find((c) => c.url.includes("/v1/web/search"));
  check("pi web_search 请求：POST /v1/web/search、Bearer、body 只含传入字段",
    searchCall?.method === "POST" && searchCall.headers.authorization === "Bearer sk-pi-mcp-1" && same(searchCall.body, { queries: ["alpha"] }),
    JSON.stringify(searchCall));
  const fetchResult = await callPiTool(fetchTool, { urls: ["https://a.example/"] }).catch(() => null);
  check("pi web_fetch execute 返回格式化文本 + details", piToolText(fetchResult) === PI_WEB_FETCH_TEXT && same(fetchResult?.details, PI_WEB_FETCH_VALUE), JSON.stringify(fetchResult));

  let validationThrew = false;
  try { await callPiTool(searchTool, { queries: [] }); } catch { validationThrew = true; }
  check("pi web_search 至少一个 query（空 → 抛错且不打网关）", validationThrew, String(validationThrew));
  let fetchValidationThrew = false;
  try { await callPiTool(fetchTool, { urls: [] }); } catch { fetchValidationThrew = true; }
  check("pi web_fetch 至少一个 url（空 → 抛错）", fetchValidationThrew, String(fetchValidationThrew));
  let schemeValidationThrew = false;
  try { await callPiTool(fetchTool, { url: "ftp://a.example/file" }); } catch { schemeValidationThrew = true; }
  check("pi web_fetch 非 http(s) 校验抛错", schemeValidationThrew, String(schemeValidationThrew));
  let arraySchemeThrew = false;
  try { await callPiTool(fetchTool, { urls: ["https://a.example/", "file:///etc/passwd"] }); } catch { arraySchemeThrew = true; }
  check("pi web_fetch urls 数组中任一非 http(s) 校验抛错", arraySchemeThrew, String(arraySchemeThrew));

  state.webSearchBody = { error: { type: "gateway_error", message: "search backend down" } };
  // 错误 envelope 走 200 包装不了状态：用 status 502 的专用场景在下面单列；这里先验畸形响应抛错
  state.webSearchBody = { nope: true };
  let gatewayThrew = false;
  try { await callPiTool(searchTool, { queries: ["alpha"] }); } catch { gatewayThrew = true; }
  check("pi web_search 网关畸形响应 → execute 抛错（不是拿空文本糊弄）", gatewayThrew, String(gatewayThrew));
  state.webSearchBody = undefined;

  // 轮询：列表变化卸载消失/旧名、注册新增；有效空列表卸载全部；拉取失败保留上次
  state.mcpBody = { object: "list", data: [PI_MCP_B] };
  await clock.fire();
  check("pi MCP 轮询变化：srv-a 被卸载、srv-b 保留", !pi.mcpServers.has("Server_A") && pi.mcpServers.has("Server_B") && pi.mcpUnregistered.includes("Server_A"),
    JSON.stringify({ keys: [...pi.mcpServers.keys()], unregistered: pi.mcpUnregistered }));
  state.mcpBody = { object: "list", data: [] };
  await clock.fire();
  check("pi MCP 有效空列表：卸载全部己管", pi.mcpServers.size === 0, JSON.stringify([...pi.mcpServers.keys()]));
  state.mcpBody = { object: "list", data: [PI_MCP_A] };
  await clock.fire();
  check("pi MCP 空列表后恢复：重新注册", pi.mcpServers.has("Server_A"), JSON.stringify([...pi.mcpServers.keys()]));
  const warnCount = warnings.length;
  state.failMcp = true;
  await clock.fire();
  check("pi MCP 拉取失败：保留上次注册且 warn", pi.mcpServers.has("Server_A") && warnings.length > warnCount,
    JSON.stringify({ keys: [...pi.mcpServers.keys()], warnings }));
  state.failMcp = false;
}

{
  // config.json mcp=false：禁 MCP 但模型与 web 照常
  const home = tempHome();
  seedFacadeCfg(home, { gateway: MOCK_GATEWAY, mcp: false });
  const state = { mcpBody: { object: "list", data: [PI_MCP_A] } };
  const feed = piRoutedFetch(state);
  const { pi, warnings, options } = runFactory({}, home, { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  await facadeModels(pi, options);
  check("pi config mcp=false：不拉 MCP、不注册 MCP，模型照常注册",
    !feed.calls.some((c) => c.url.includes("/v1/mcp/servers")) && pi.mcpServers.size === 0 && pi.provider !== null,
    JSON.stringify({ calls: feed.calls.map((c) => c.url), mcp: pi.mcpServers.size, provider: pi.provider?.name }));
  check("pi config mcp=false：web 工具仍注册", pi.tools.has("web_search") && pi.tools.has("web_fetch"), JSON.stringify([...pi.tools.keys()]));
}

{
  // config 里 web 非布尔 → warn 禁 web，模型仍注册
  const home = tempHome();
  seedFacadeCfg(home, { gateway: MOCK_GATEWAY, web: "yes" });
  const state = { mcpBody: { object: "list", data: [] } };
  const feed = piRoutedFetch(state);
  const { pi, warnings, options } = runFactory({}, home, { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  await facadeModels(pi, options);
  check('pi config web:"yes" 非布尔 → warn 且禁用 web、模型仍注册',
    pi.tools.size === 0 && pi.provider !== null && warnings.some((w) => w.includes("web")),
    JSON.stringify({ tools: [...pi.tools.keys()], provider: pi.provider?.name, warnings }));
}

{
  // options 覆盖 config（字段名按契约预期 mcp/web 顶层；若实现用别的形状，这条红即暴露）
  const home = tempHome();
  seedFacadeCfg(home, { gateway: MOCK_GATEWAY, mcp: false, web: false });
  const state = { mcpBody: { object: "list", data: [PI_MCP_A] } };
  const feed = piRoutedFetch(state);
  const extra = { mcp: true, web: true } as unknown as Partial<PluginOptions>;
  const { pi, options } = runFactory({}, home, { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers, ...extra });
  await facadeModels(pi, options);
  check("pi options.mcp/web=true 覆盖 config false：MCP 与 web 都开",
    pi.mcpServers.has("Server_A") && pi.tools.has("web_search"),
    JSON.stringify({ mcp: [...pi.mcpServers.keys()], tools: [...pi.tools.keys()] }));

  const home2 = tempHome();
  seedFacadeCfg(home2, { gateway: MOCK_GATEWAY, mcp: true, web: true });
  const feed2 = piRoutedFetch(state);
  const extra2 = { mcp: false, web: false } as unknown as Partial<PluginOptions>;
  const run2 = runFactory({}, home2, { fetchOptions: { fetchImpl: feed2.impl }, timers: fakeClock().timers, ...extra2 });
  await facadeModels(run2.pi, run2.options);
  check("pi options.mcp/web=false 覆盖 config true：都不开、模型照常",
    run2.pi.mcpServers.size === 0 && run2.pi.tools.size === 0 && run2.pi.provider !== null,
    JSON.stringify({ mcp: run2.pi.mcpServers.size, tools: run2.pi.tools.size }));
}

{
  // 缺 registerMcpServer/registerTool：warn 跳过对应 feature，模型注册不受影响
  const state = { mcpBody: { object: "list", data: [PI_MCP_A] } };
  const feed = piRoutedFetch(state);
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  delete (pi as any).registerMcpServer;
  delete (pi as any).unregisterMcpServer;
  delete (pi as any).registerTool;
  await facadeModels(pi, options);
  check("pi 缺 registerMcpServer/registerTool → warn 跳过、模型仍注册",
    pi.provider !== null && warnings.some((w) => w.includes("MCP") || w.includes("mcp")) && warnings.some((w) => w.includes("web")),
    JSON.stringify({ provider: pi.provider?.name, warnings }));
  check("pi 缺注册面时不抛异常（工厂正常返回）", pi.command !== null, String(pi.command?.name));
}

{
  // registerMcpServer 逐条抛错：warn 跳过该条，其余照常
  const state = { mcpBody: { object: "list", data: [PI_MCP_A, PI_MCP_B] } };
  const feed = piRoutedFetch(state);
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  const original = pi.registerMcpServer!;
  pi.registerMcpServer = (name: string, config: any) => {
    if (name === "Server_A") throw new Error("host rejects A");
    original(name, config);
  };
  await facadeModels(pi, options);
  check("pi 单台 registerMcpServer 抛错 → warn 跳过该台、另一台照常注册",
    !pi.mcpServers.has("Server_A") && pi.mcpServers.has("Server_B") && warnings.some((w) => w.includes("Server_A") || w.includes("host rejects A")),
    JSON.stringify({ keys: [...pi.mcpServers.keys()], warnings }));
}

{
  // registerTool 整体抛错：warn 并跳过 web，模型仍注册
  const state = { mcpBody: { object: "list", data: [] } };
  const feed = piRoutedFetch(state);
  const { pi, warnings, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  pi.registerTool = () => { throw new Error("host rejects web tool"); };
  let threw = false;
  try { await facadeModels(pi, options); } catch { threw = true; }
  check("pi registerTool 抛错 → 不冒泡、warn、模型照常注册",
    !threw && pi.provider !== null && pi.tools.size === 0 && warnings.some((w) => w.includes("host rejects web tool")),
    JSON.stringify({ threw, provider: pi.provider?.name, tools: [...pi.tools.keys()], warnings }));
}
{
  // webTimeoutMs 转发：挂死的 web/search 在 60ms 被 core 超时打断
  const state = { mcpBody: { object: "list", data: [] } };
  const routed = piRoutedFetch(state);
  const hangImpl = (async (input: any, init?: any) => {
    if (String(input).includes("/v1/web/search")) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return routed.impl(input, init);
  }) as unknown as typeof fetch;
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, tempHome(), {
    fetchOptions: { fetchImpl: hangImpl },
    timers: fakeClock().timers,
    webTimeoutMs: 60,
  });
  await facadeModels(pi, options);
  const searchTool = pi.tools.get("web_search");
  const race = <T>(promise: Promise<T>, ms = 1500): Promise<T> => Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), ms)),
  ]);
  const t0 = Date.now();
  let err: any = null;
  try { await race(callPiTool(searchTool, { queries: ["alpha"] })); } catch (e: any) { err = e; }
  const elapsed = Date.now() - t0;
  check("pi webTimeoutMs 转发到 core（60ms 超时生效）",
    String(err?.message ?? "").includes("timed out after 60ms") && elapsed >= 40 && elapsed < 800,
    JSON.stringify({ err: String(err?.message ?? ""), elapsed, tool: searchTool?.name }));
}

{
  // connect 保留 config 里其他字段（实现走 core writeFacadeConfig，pi 侧钉住闭环）
  const home = tempHome();
  seedFacadeCfg(home, { gateway: "http://old.example:6450", mcp: false, web: true, refreshMs: 60000 });
  const state = { mcpBody: { object: "list", data: [] } };
  const feed = piRoutedFetch(state);
  const { pi, options } = runFactory({ PI_FACADE_GATEWAY: MOCK_GATEWAY }, home, { fetchOptions: { fetchImpl: feed.impl }, timers: fakeClock().timers });
  await facadeModels(pi, options);
  await pi.command!.handler(`connect ${MOCK_GATEWAY}`, { ui: { notify: () => {} } });
  const parsed = JSON.parse(fs.readFileSync(path.join(home, ".config", "agentfacade", "config.json"), "utf8"));
  check("pi connect 后 config.json 保留 mcp/web/refreshMs、只换 gateway",
    parsed.mcp === false && parsed.web === true && parsed.refreshMs === 60000 && parsed.gateway === MOCK_GATEWAY,
    JSON.stringify(parsed));
}

// ── 真实 localhost mock gateway 集成（node:http + 真 fetch，非假 fetch） ─────
console.log("");
console.log("真实 localhost mock gateway 集成（pi 入口，真 HTTP）");
{
  const live = await startFakeUpstream((req) => {
    if (req.url.includes("/v1/mcp/servers")) return { body: { object: "list", data: [PI_MCP_A] } };
    if (req.url.includes("/v1/web/search")) return { body: PI_WEB_SEARCH_VALUE };
    if (req.url.includes("/v1/web/fetch")) return { body: PI_WEB_FETCH_VALUE };
    if (isModelsPath(req.url)) return { body: LISTED };
    return undefined;
  });
  try {
    const { pi, warnings, options } = runFactory(
      { PI_FACADE_GATEWAY: live.url, PI_FACADE_API_KEY: "sk-live-7" },
      tempHome(),
      { timers: fakeClock().timers },
    );
    await facadeModels(pi, options);
    const mcpReq = live.requests.find((r) => r.url.includes("/v1/mcp/servers"));
    check("集成：真实 HTTP GET /v1/mcp/servers（路径逐字、无 query 乱入）",
      mcpReq?.method === "GET" && mcpReq.url === "/v1/mcp/servers", JSON.stringify(mcpReq && { m: mcpReq.method, u: mcpReq.url }));
    check("集成：真实 HTTP 带 Authorization Bearer",
      mcpReq?.headers.authorization === "Bearer sk-live-7", JSON.stringify(mcpReq?.headers));
    const aCfg: any = pi.mcpServers.get("Server_A");
    check("集成：真实同步注册到假 pi（url 拼到 live 网关）",
      aCfg?.url === `${live.url}/mcp/srv-a` && aCfg?.description === "Server A", JSON.stringify(aCfg));
    const searchTool: any = pi.tools.get("web_search");
    const searchResult = await callPiTool(searchTool, { queries: ["alpha"] }).catch(() => null);
    check("集成：web_search 经真实 HTTP 返回格式化文本", piToolText(searchResult) === PI_WEB_SEARCH_TEXT, piToolText(searchResult));
    const searchReq = [...live.requests].reverse().find((r) => r.url.includes("/v1/web/search"));
    check("集成：web search 请求方法/路径/头/body 逐字",
      searchReq?.method === "POST" && searchReq.url === "/v1/web/search" &&
      searchReq.headers.authorization === "Bearer sk-live-7" &&
      searchReq.headers["content-type"]?.includes("application/json") &&
      same(searchReq.json(), { queries: ["alpha"] }),
      JSON.stringify(searchReq && { m: searchReq.method, u: searchReq.url, h: searchReq.headers, b: searchReq.body }));
    const fetchResult = await callPiTool(pi.tools.get("web_fetch"), { urls: ["https://a.example/"] }).catch(() => null);
    check("集成：web_fetch 经真实 HTTP 返回格式化文本", piToolText(fetchResult) === PI_WEB_FETCH_TEXT, piToolText(fetchResult));
    const fetchReq = [...live.requests].reverse().find((r) => r.url.includes("/v1/web/fetch"));
    check("集成：web fetch 请求 body 逐字", fetchReq?.method === "POST" && same(fetchReq.json(), { urls: ["https://a.example/"] }),
      JSON.stringify(fetchReq && { m: fetchReq.method, u: fetchReq.url, b: fetchReq.body }));
    check("集成：除 MCP synced 信息行外无警告", warnings.filter((w) => !w.startsWith("MCP servers synced:")).length === 0, JSON.stringify(warnings));
  } finally {
    await live.close();
  }
}

console.log(fail === 0 ? `全部通过（${pass} 条）` : `${fail} 条失败，${pass} 条通过`);
process.exit(fail === 0 ? 0 : 1);
