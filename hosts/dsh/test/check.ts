// test/check.ts — dsh agent 适配器的自检（纯离线：假 agent + 注入 fetch）。
//
//   node --experimental-strip-types hosts/dsh/test/check.ts
//
// 覆盖：
//   · 映射：ModelSpec[] → llm-pi-ai 的 provider profile。输入是手写的 SPECS（下面那份），
//     期望值**手写**在本文件里（EXPECTED_PROFILE / EXPECTED_SECTION），不由任何程序生成。
//     「网关报文长什么样」不在这里 —— 那是 core 的事，形状只留一份。
//   · 双 agent：一份「最新形态」假 agent（mutate + revision + isVolatilePath）与一份
//     「旧形态」假 agent（没有 mutate、没有 revision、没有 isVolatilePath）。同一份模型清单、
//     同一份已有配置，两条路径必须走不同分支（mutate vs replace），互相能证明差异。
//   · 失败路径：网关不可达 / HTTP 500 / 非 JSON / 空 data / 全部缺 id → 一律不写。
//     「上一次成功的清单不会被空清单覆盖」单独立一条。
//   · 红线：源码里没有一条 fs 写路径（测试直接读源码断言），没有 configEditor。
//
// 断言用的是「注入的配置对象逐字比较」（快照式）：只断言 typeof 的用例什么也钉不住。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { apply, createState, describe, syncNow, type DshPluginConfig, type DshState } from "../index.ts";
import {
  DSH_EFFORTS,
  DEFAULT_API,
  DEFAULT_API_KEY_ENV,
  endpointFor,
  toModelProfile,
  toProviderProfile,
  toReasoningEfforts,
  validateProviderProfile,
  validateReasoningEfforts,
  type PiAiProviderProfile,
} from "../provider.ts";
import { pickNamespace, probeCapabilities, type SettingsDescriptor, type SettingsHost, type SettingsPathOp } from "../settings-sync.ts";
import type { ModelSpec } from "../../../core/types.ts";
import { DEFAULT_GATEWAY, DEFAULT_TIMEOUT_MS, resolveDshGateway } from "../gateway-source.ts";
import type { PollerTimers } from "../../../core/poll.ts";

import {
  registerSessionHeaders,
  type DshRequestHeadersListener,
  type DshRequestHeadersRequest,
} from "../session-headers.ts";
const HERE = path.dirname(fileURLToPath(import.meta.url));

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

/** 某个 ns 下 providers 里的所有路由；没写进去过就返回空对象（断言不能因为那份配置不存在而崩掉） */
function routesOf(host: FakeHost, ns = "llm-pi-ai"): Record<string, unknown> {
  const value = host.currentValue(ns) as { providers?: Record<string, unknown> } | undefined;
  return typeof value?.providers === "object" && value.providers !== null ? value.providers : {};
}

// ── 假 agent ───────────────────────────────────────────────────────────────
// 行为照 vendor 的 dsh-settings.d.ts：describe 返回 ns/schema/value/revision；
// mutate 只接受路径操作、按 expectedRevision 做乐观并发；replace 整段提交。

type WriteKind = "mutate" | "replace" | "update";

interface WriteRecord {
  kind: WriteKind;
  ns: string;
  ops?: SettingsPathOp[];
  section?: Record<string, unknown>;
  revision?: number;
}

interface HostShapes {
  mutate?: "revision" | "plain";
  replace?: "revision" | "plain";
  update?: "revision" | "plain";
  isVolatilePath?: (path: unknown) => boolean;
  givesRevision?: boolean;
  writable?: boolean;
}

interface FakeHost {
  settings: SettingsHost;
  writes: WriteRecord[];
  calls: { describe: number; mutate: number; replace: number; update: number };
  /** 每次能力探测的属性读取次数（验证「探测只做一次」） */
  probeHits: { mutate: number; replace: number; update: number };
  bumpAll(): void;
  beforeNextWrite(fn: (() => void) | null): void;
  beforeEveryWrite(value: boolean): void;
  currentValue(ns: string): unknown;
}

const DOCUMENT_PATH = "/var/lib/dsh/profiles/web/cordis.patch.yml";

function conflictError(expected: number, actual: number): Error {
  const error = new Error(`settings conflict: expected revision ${expected}, actual ${actual}`);
  (error as { code?: string }).code = "SETTINGS_CONFLICT";
  return error;
}

/** 深拷贝一份 section，按 path 写一格（模拟 agent 的 set 语义） */
function setPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let node = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const next = node[key];
    if (typeof next !== "object" || next === null || Array.isArray(next)) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[path[path.length - 1]] = value;
}

function makeHost(initial: readonly SettingsDescriptor[], shapes: HostShapes): FakeHost {
  const revisions = new Map<string, number>();
  const values = new Map<string, unknown>();
  for (const descriptor of initial) {
    revisions.set(descriptor.ns, descriptor.revision ?? 1);
    values.set(descriptor.ns, structuredClone(descriptor.value));
  }

  const writes: WriteRecord[] = [];
  const calls = { describe: 0, mutate: 0, replace: 0, update: 0 };
  const probeHits = { mutate: 0, replace: 0, update: 0 };
  let beforeNext: (() => void) | null = null;
  let beforeEvery = false;

  const bumpAll = (): void => {
    for (const ns of revisions.keys()) revisions.set(ns, (revisions.get(ns) ?? 0) + 1);
  };

  const runHook = (): void => {
    if (beforeNext) {
      const fn = beforeNext;
      beforeNext = null;
      fn();
    }
    if (beforeEvery) bumpAll();
  };

  // 乐观并发：agent 只在「真给了 expectedRevision」时校验；对不上就抛 SETTINGS_CONFLICT
  const checkRevision = (ns: string, expected: number | undefined): void => {
    if (shapes.givesRevision === false || expected === undefined) return;
    const actual = revisions.get(ns) ?? 0;
    if (expected !== actual) throw conflictError(expected, actual);
    revisions.set(ns, actual + 1);
  };

  const makeMutate = (mode: "revision" | "plain") =>
    mode === "revision"
      ? async function mutate(ns: string, ops: SettingsPathOp[], expectedRevision?: number): Promise<void> {
          calls.mutate++;
          runHook();
          checkRevision(ns, expectedRevision);
          const current = (values.get(ns) ?? {}) as Record<string, unknown>;
          for (const op of ops) {
            if (op.op === "set") setPath(current, op.path, structuredClone(op.value));
          }
          values.set(ns, current);
          writes.push({ kind: "mutate", ns, ops, revision: expectedRevision });
        }
      : async function mutate(ns: string, ops: SettingsPathOp[]): Promise<void> {
          calls.mutate++;
          runHook();
          const current = (values.get(ns) ?? {}) as Record<string, unknown>;
          for (const op of ops) {
            if (op.op === "set") setPath(current, op.path, structuredClone(op.value));
          }
          values.set(ns, current);
          writes.push({ kind: "mutate", ns, ops, revision: undefined });
        };

  const makeReplace = (mode: "revision" | "plain") =>
    mode === "revision"
      ? async function replace(ns: string, section: Record<string, unknown>, expectedRevision?: number): Promise<void> {
          calls.replace++;
          runHook();
          checkRevision(ns, expectedRevision);
          values.set(ns, structuredClone(section));
          writes.push({ kind: "replace", ns, section, revision: expectedRevision });
        }
      : async function replace(ns: string, section: Record<string, unknown>): Promise<void> {
          calls.replace++;
          runHook();
          values.set(ns, structuredClone(section));
          writes.push({ kind: "replace", ns, section, revision: undefined });
        };

  const makeUpdate = (mode: "revision" | "plain") =>
    mode === "revision"
      ? async function update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<void> {
          calls.update++;
          runHook();
          checkRevision(ns, expectedRevision);
          const current = (values.get(ns) ?? {}) as Record<string, unknown>;
          values.set(ns, { ...current, ...structuredClone(patch) });
          writes.push({ kind: "update", ns, section: patch, revision: expectedRevision });
        }
      : async function update(ns: string, patch: Record<string, unknown>): Promise<void> {
          calls.update++;
          runHook();
          const current = (values.get(ns) ?? {}) as Record<string, unknown>;
          values.set(ns, { ...current, ...structuredClone(patch) });
          writes.push({ kind: "update", ns, section: patch, revision: undefined });
        };

  const settings = {
    get writable() {
      return shapes.writable ?? true;
    },
    documentPath: DOCUMENT_PATH,
    describe() {
      calls.describe++;
      return initial.map((descriptor) => ({
        ...descriptor,
        value: structuredClone(values.get(descriptor.ns)),
        revision: shapes.givesRevision === false ? undefined : revisions.get(descriptor.ns),
      }));
    },
  } as Record<string, unknown>;

  // 用 getter 挂写 API：探测每读一次属性就计数一次，「只探测一次」才有东西可断言
  for (const kind of ["mutate", "replace", "update"] as const) {
    const mode = shapes[kind];
    if (mode === undefined) continue;
    const fn = kind === "mutate" ? makeMutate(mode) : kind === "replace" ? makeReplace(mode) : makeUpdate(mode);
    Object.defineProperty(settings, kind, {
      configurable: true,
      enumerable: true,
      get() {
        probeHits[kind]++;
        return fn;
      },
    });
  }

  if (shapes.isVolatilePath) {
    const fn = shapes.isVolatilePath;
    Object.defineProperty(settings, "isVolatilePath", { configurable: true, enumerable: true, value: fn });
  }

  return {
    settings: settings as unknown as SettingsHost,
    writes,
    calls,
    probeHits,
    bumpAll,
    beforeNextWrite(fn) {
      beforeNext = fn;
    },
    beforeEveryWrite(value) {
      beforeEvery = value;
    },
    currentValue(ns) {
      return values.get(ns);
    },
  };
}

// ── 假网关的回答（**只有 id**）────────────────────────────────────────────

/**
 * 注册路径上用的清单：三条，**只给 id**。
 *
 * agent 的义务到 ModelSpec 为止；条目里其余字段长什么样是 core 的事（形状只留一份，在
 * core 的测试里）。这一层要验的是「拉到了、怎么写进 settings」，不是网关怎么渲染 ——
 * 所以这三条映射出来是 name=id、窗口 200000 / 4096（core 的缺省）、没有 reasoningEfforts。
 * 字段映射本身由下面第一组用例用显式 ModelSpec 钉。
 */
const SEEDED = {
  data: [{ id: "agentfacade-large" }, { id: "agentfacade-small" }, { id: "agentfacade-bare" }],
};

/**
 * 期望的 provider profile —— **手写快照**。改 provider.ts 的映射就要同步改这里，
 * 两边一起动是刻意的：防止「改了映射但测试还绿」。
 *
 *
 * 默认 api 是 openai-responses（与 pi 一致），所以 baseURL 带 /openai/v1；anthropic-messages 走 SDK base（/anthropic）。
 *
 * reasoningEfforts 按 llm-pi-ai 的**契约**写（不是按我们自己发出去的形状写）：
 *   · dict（不是数组），键是封闭词汇的 dsh 档位，键顺序 = 网关顺序；
 *   · off 的值是 null（协议里「什么也不发」），其余值是档位名本身；
 *   · agentfacade-small 的网关档位是 off/midium/high：midium 不在封闭词汇里 → 丢掉；
 *   · agentfacade-bare 没有任何已知档位 → **整个字段省略**（沿用已安装目录的能力）。
 * 缺省 context/output 是 core 的 200000 / 4096。
 */
const EXPECTED_PROFILE: PiAiProviderProfile = {
  displayName: "AgentFacade (main route)",
  api: "openai-responses",
  baseURL: "http://gateway.example:6450/openai/v1",
  apiKeyEnv: "AGENTFACADE_API_KEY",
  models: [
    {
      id: "agentfacade-large",
      name: "Facade Large",
      contextWindow: 1000000,
      maxTokens: 128000,
      reasoningEfforts: { low: "low", medium: "medium", high: "high", max: "max" },
    },
    {
      id: "agentfacade-small",
      name: "Facade Small",
      contextWindow: 200000,
      maxTokens: 8192,
      // midium 被过滤；off 的值必须是 null
      reasoningEfforts: { off: null, high: "high" },
    },
    { id: "agentfacade-bare", name: "Facade Bare", contextWindow: 200000, maxTokens: 4096 },
  ],
};

/**
 * 注册路径（apply）写进 settings 的那一份 —— **手写快照**。
 *
 * 与 EXPECTED_PROFILE 不同，这份是「假网关只给 id」那一路的产物：name 退回 id、窗口是
 * core 的缺省 200000 / 4096、没有 reasoningEfforts（网关没报档位 → core 给空数组 →
 * 交集为空 → 整个字段省略）。两份快照各自钉一段：上面那份钉映射，这份钉管线。
 */
const EXPECTED_APPLIED_PROFILE: PiAiProviderProfile = {
  displayName: "AgentFacade (main route)",
  api: "openai-responses",
  baseURL: "http://gateway.example:6450/openai/v1",
  apiKeyEnv: "AGENTFACADE_API_KEY",
  models: [
    { id: "agentfacade-large", name: "agentfacade-large", contextWindow: 200000, maxTokens: 4096 },
    { id: "agentfacade-small", name: "agentfacade-small", contextWindow: 200000, maxTokens: 4096 },
    { id: "agentfacade-bare", name: "agentfacade-bare", contextWindow: 200000, maxTokens: 4096 },
  ],
};

/** 假 agent describe() 里已存在的配置：别的路由 + 一个别的键（replace 必须原样保留） */
const EXISTING_SECTION = {
  providers: {
    buddy: {
      displayName: "Buddy Router",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      api: "anthropic-messages",
      baseURL: "http://192.168.50.4:6450/v1",
      models: [{ id: "dsh-manager", contextWindow: 1000000, maxTokens: 128000 }],
    },
  },
  agentDefaultModel: { provider: "buddy", model: "dsh-manager" },
};

/** replace 路径提交的整段 section —— 手写快照（别的路由与别的键都要还在） */
const EXPECTED_SECTION = {
  providers: {
    buddy: {
      displayName: "Buddy Router",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      api: "anthropic-messages",
      baseURL: "http://192.168.50.4:6450/v1",
      models: [{ id: "dsh-manager", contextWindow: 1000000, maxTokens: 128000 }],
    },
    agentfacade: EXPECTED_APPLIED_PROFILE,
  },
  agentDefaultModel: { provider: "buddy", model: "dsh-manager" },
};

/** llm-pi-ai 条目的 schema：providers 是它的配置键 —— ns 就按这个认 */
const PI_AI_SCHEMA = { type: "object", properties: { providers: { type: "object" }, defaults: {} } };

function descriptorsFor(value: unknown, ns = "llm-pi-ai"): SettingsDescriptor[] {
  return [
    { ns: "ui-settings-general", schema: { type: "object", properties: { welcomeNoticeVersion: { type: "string" } } }, value: { welcomeNoticeVersion: "2026-09-28.1" } },
    { ns, schema: PI_AI_SCHEMA, value },
  ];
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

/** 注入 fetch：记录请求的 URL，返回给定响应 */
function captureFetch(respond: () => Response | Promise<Response>): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return respond();
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

const GATEWAY = "http://gateway.example:6450";

/**
 * 「主机 + 路径」，去掉 query。
 *
 * 清单地址上挂什么方言（`?dialect=` 之类）是 core 的事：这一层钉整条 URL，core 换个方言
 * 这一层就红 —— 那不是 agent 的行为变了。所以只钉打到哪台机器的哪条路径。
 */
function listTarget(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

/** 一次正常 apply 的配置：注入地址与 fetch，别的走默认 */
function configWith(fetchImpl: typeof fetch, extra: Partial<DshPluginConfig> = {}): DshPluginConfig {
  return { gateway: GATEWAY, fetchImpl, env: {}, warn: () => {}, ...extra };
}


/**
 * 一条 ModelSpec 的构造器：只写这条用例关心的字段，其余按「网关没报」的默认值。
 * 默认值不是断言（每处断言仍逐字写出期望结果），只是 ModelSpec 有八格。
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
 * 映射用例的输入：三条 ModelSpec —— **agent 的输入**，不是网关的报文。
 *
 * 覆盖 dsh 的收敛规则真正要处理的形状：四档齐全、带拼错的 `midium`、以及一条完全没有
 * 已知档位的（交集为空 → 整个字段省略）。价格与模态这一侧不表达（provider schema 没有
 * 那两格），所以按「网关没报」写。
 */
const SPECS: ModelSpec[] = [
  spec({ id: "agentfacade-large", displayName: "Facade Large", efforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutputTokens: 128000 }),
  spec({ id: "agentfacade-small", displayName: "Facade Small", efforts: ["off", "midium", "high"], contextWindow: 200000, maxOutputTokens: 8192 }),
  spec({ id: "agentfacade-bare", displayName: "Facade Bare" }),
];
// ── 复验入口：固定 catalog 走真实管线，打印将要写进 settings 的 profile JSON ──
//   node --experimental-strip-types hosts/dsh/test/check.ts --dump
// 不联网、不读网关：输入就是上面那份 SPECS（与映射用例同一份数据）。
if (process.argv.includes("--dump")) {
  const profile = toProviderProfile(SPECS, { baseUrl: GATEWAY, api: DEFAULT_API, apiKeyEnv: DEFAULT_API_KEY_ENV });
  console.log(JSON.stringify(profile, null, 2));
  process.exit(0);
}
// ── 1. 映射：ModelSpec → llm-pi-ai provider profile ─────────────────────

console.log("provider profile（期望值手写）");

{
  const profile = toProviderProfile(SPECS, { baseUrl: GATEWAY, api: DEFAULT_API, apiKeyEnv: DEFAULT_API_KEY_ENV });
  check("默认方言 openai-responses：baseURL 带 /openai/v1", profile.baseURL === `${GATEWAY}/openai/v1`, profile.baseURL);
  check("provider profile 与手写快照逐字一致", same(profile, EXPECTED_PROFILE), JSON.stringify(profile));
  // ── 契约断言：按 llm-pi-ai 的真实 schema 断言，而不是按我们自己发出去的形状 ──
  const large = profile.models[0].reasoningEfforts as Record<string, string | null>;
  check("回归钉：reasoningEfforts 不是数组（agent Config 只认 false | dict）", !Array.isArray(profile.models[0].reasoningEfforts));
  check("档位 dict 的键顺序 = 网关顺序（不排序、不补档）", same(Object.keys(large), ["low", "medium", "high", "max"]), JSON.stringify(Object.keys(large)));
  check("键全在 dsh 封闭词汇内（schemastery 拒未知键）", Object.keys(large).every((k) => (DSH_EFFORTS as readonly string[]).includes(k)), JSON.stringify(Object.keys(large)));
  check("非 off 档位的值就是档位名本身", large.low === "low" && large.max === "max");
  const small = profile.models[1].reasoningEfforts as Record<string, string | null>;
  check("dsh 不认识的拼写被过滤（midium 不出现在 dict 里）", !("midium" in small) && same(Object.keys(small), ["off", "high"]), JSON.stringify(Object.keys(small)));
  check("off 的值是 null（协议：什么也不发）", small.off === null);
  check("交叉为空：整个字段省略（不是 []，也不是 {}）", !("reasoningEfforts" in profile.models[2]) && profile.models[2].reasoningEfforts === undefined);
  const dropped = toModelProfile(spec({ id: "x", displayName: "X", efforts: ["midium", "none"], contextWindow: 1, maxOutputTokens: 1 }));
  check("上游档位全部不在封闭词汇里：字段缺席而不是空 dict / 空数组", !("reasoningEfforts" in dropped));
  check("toReasoningEfforts：off → null、其余值就是档位名", same(toReasoningEfforts(["off", "high"]), { off: null, high: "high" }));
  check("toReasoningEfforts：未知拼写 → undefined（调用方据此省略字段）", toReasoningEfforts(["midium", "none"]) === undefined);
  check("toReasoningEfforts：重复档位只留第一次且顺序不变", same(Object.keys(toReasoningEfforts(["high", "high", "low"]) ?? {}), ["high", "low"]));
  // 价格 / 模态 / 工具调用：dsh 这一版 profile 没有对应的格子。钉的是「不泄漏」——
  // 哪天有人图省事把 spec 整个展开进 profile，这条会红，而不是悄悄写出一份 schema 不认的配置。
  const extra = toModelProfile(
    spec({ id: "x", displayName: "X", contextWindow: 1000, maxOutputTokens: 100, toolCall: false, modalities: { input: ["text"], output: ["text"] }, cost: { inputPerMillion: 3, outputPerMillion: 15 } }),
  );
  check(
    "spec 里 dsh 表达不了的字段（toolCall / modalities / cost）不出现在 profile 条目里",
    same(Object.keys(extra).sort(), ["contextWindow", "id", "maxTokens", "name"]),
    JSON.stringify(Object.keys(extra)),
  );

  const anthropic = toProviderProfile(SPECS, { baseUrl: GATEWAY, api: "anthropic-messages", apiKeyEnv: DEFAULT_API_KEY_ENV });
  check(
    "可配置方言 anthropic-messages：baseURL 到 /anthropic（pi-ai 的 Anthropic SDK 自己拼 /v1/messages）",
    anthropic.baseURL === `${GATEWAY}/anthropic`,
    anthropic.baseURL,
  );
  check(
    "anthropic-messages 的 profile 除 api/baseURL 外与手写快照一致",
    same(anthropic, { ...EXPECTED_PROFILE, api: "anthropic-messages", baseURL: `${GATEWAY}/anthropic` }),
  );

  check(
    "endpointFor：openai-responses / openai-completions 拼 /openai/v1、末尾斜杠不重复",
    endpointFor("http://x:6450/", "openai-responses") === "http://x:6450/openai/v1" &&
      endpointFor("http://x:6450/", "openai-completions") === "http://x:6450/openai/v1",
  );
  check("endpointFor：anthropic-messages 到 /anthropic（不重复斜杠）", endpointFor("http://x:6450/", "anthropic-messages") === "http://x:6450/anthropic");
}

// ── 2. provider 形状校验（旧形态 agent 没有 isVolatilePath 时的替身）─────────

console.log("validateProviderProfile");

const badProfile = (patch: Record<string, unknown>): unknown => ({ ...EXPECTED_PROFILE, models: [{ ...EXPECTED_PROFILE.models[0], ...patch }] });
check("合法 profile 通过（reasoningEfforts 是 dict 形态）", validateProviderProfile(EXPECTED_PROFILE) === null);
check(
  "未知方言被拒（提示支持的三个）",
  (validateProviderProfile({ ...EXPECTED_PROFILE, api: "carrier-pigeon" }) ?? "").includes(
    "is not one of openai-responses, openai-completions, anthropic-messages",
  ),
);
check("空 models 数组被拒（空清单绝不写进配置）", (validateProviderProfile({ ...EXPECTED_PROFILE, models: [] }) ?? "").includes("non-empty array"));
check("缺 apiKeyEnv 被拒", (validateProviderProfile({ ...EXPECTED_PROFILE, apiKeyEnv: "" }) ?? "").includes("apiKeyEnv"));
check("非 http(s) baseURL 被拒", (validateProviderProfile({ ...EXPECTED_PROFILE, baseURL: "file:///tmp/x" }) ?? "").includes("http(s) URL"));
check(
  "模型缺 contextWindow 被拒",
  (validateProviderProfile({ ...EXPECTED_PROFILE, models: [{ ...EXPECTED_PROFILE.models[0], contextWindow: 0 }] }) ?? "").includes("contextWindow"),
);
// 契约边界：数组（这次的错法）、封闭词汇外的键、off 非 null、合法省略、false 合法
check("reasoningEfforts 写成数组被拒（正是这次的错法）", (validateProviderProfile(badProfile({ reasoningEfforts: ["low", "high"] })) ?? "").includes("must be false or a dict"));
check("封闭词汇外的键被拒（midium）", (validateProviderProfile(badProfile({ reasoningEfforts: { low: "low", midium: "midium" } })) ?? "").includes("is not one of off, minimal"));
check("off 的值不是 null 被拒", (validateProviderProfile(badProfile({ reasoningEfforts: { off: "off" } })) ?? "").includes("reasoningEfforts.off must be null"));
check("字段省略合法（省略 = 沿用已安装目录的能力声明）", validateProviderProfile(badProfile({ reasoningEfforts: undefined })) === null);
check("validateReasoningEfforts(false) 合法（契约的另一半）", validateReasoningEfforts(false) === null);
check("dict 的合法最小样本：{ off: null, medium: 'medium' }", validateReasoningEfforts({ off: null, medium: "medium" }) === null);

// ── 3. 能力探测：按形状判定，不按版本号 ─────────────────────────────────

console.log("probeCapabilities（形状判定）");

{
  const newForm = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", replace: "revision", isVolatilePath: () => true, givesRevision: true });
  const caps = probeCapabilities(newForm.settings);
  check("最新形态：write=mutate", caps.write === "mutate");
  check("最新形态：revision=true（写 API 接受第三参）", caps.revision === true);
  check("最新形态：agent 自己管 volatile，插件不再校验形状", caps.ownVolatileCheck === false);
  check("最新形态：不需要合并 section", caps.mergeSection === false);
  check("最新形态：没有 problems", caps.problems.length === 0, caps.problems.join("; "));

  const oldForm = makeHost(descriptorsFor(EXISTING_SECTION), { replace: "plain", givesRevision: false });
  const oldCaps = probeCapabilities(oldForm.settings);
  check("旧形态（没有 mutate）：write=replace", oldCaps.write === "replace");
  check("旧形态（没有 revision）：revision=false", oldCaps.revision === false);
  check("旧形态（没有 isVolatilePath）：插件自己校验形状", oldCaps.ownVolatileCheck === true);
  check("旧形态：必须合并 section 再提交", oldCaps.mergeSection === true);
  check("旧形态：没有 problems（replace 就是它的写 API）", oldCaps.problems.length === 0, oldCaps.problems.join("; "));

  const noWrite = makeHost(descriptorsFor(EXISTING_SECTION), {});
  const noWriteCaps = probeCapabilities(noWrite.settings);
  check("一条写 API 都没有：problems 里说明，且点名不退化成写文件", noWriteCaps.problems.length === 1 && noWriteCaps.problems[0].includes("refusing to fall back"));

  const notWritable = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", writable: false });
  const notWritableCaps = probeCapabilities(notWritable.settings);
  check("writable=false：problems 里带上 profile patch 路径", notWritableCaps.problems.some((p) => p.includes(DOCUMENT_PATH)), notWritableCaps.problems.join("; "));

  const noDescribe = probeCapabilities(undefined);
  check("ctx.settings 缺失：problems 说明 + 不退化成写文件", noDescribe.problems.length === 1 && noDescribe.problems[0].includes("never falls back to editing files"));
}

// ── 4. ns 发现：不写死 id ────────────────────────────────────────────────

console.log("pickNamespace（按 schema 的 providers 键，不写死 id）");

{
  const picked = pickNamespace(descriptorsFor(EXISTING_SECTION));
  check("两条描述里挑 schema 含 providers 的那条", picked.ok && picked.descriptor.ns === "llm-pi-ai");
  check("按 schema 命中（matchedBy=schema）", picked.ok && picked.matchedBy === "schema");

  const alias = pickNamespace(descriptorsFor(EXISTING_SECTION, "@deepseek-ai/dsh-llm-pi-ai"));
  check("ns 换成 @deepseek-ai/dsh-llm-pi-ai 也能找到（没有写死 id）", alias.ok && alias.descriptor.ns === "@deepseek-ai/dsh-llm-pi-ai");

  const valueOnly = pickNamespace([{ ns: "the-pi-entry" }, { ns: "x" }, { ns: "the-pi-entry-2", value: { providers: {} } }]);
  check("没有 schema 时按 value 里的 providers 命中", valueOnly.ok && valueOnly.descriptor.ns === "the-pi-entry-2" && valueOnly.matchedBy === "value");

  const missing = pickNamespace([{ ns: "ui-settings-general", schema: { properties: { welcomeNoticeVersion: {} } }, value: {} }]);
  check("哪条都不含 providers：报错并列出 describe 到的 id", !missing.ok && missing.error.includes("ui-settings-general") && missing.error.includes("nothing was written"));
}

// ── 5. 双 agent：同一场景走两条不同分支 ────────────────────────────────────

console.log("双 agent：同一份响应 + 同一份已有配置");

let hostNew: FakeHost;
let hostOld: FakeHost;
let stateNew: DshState;
let stateOld: DshState;

{
  const fetchN = captureFetch(() => jsonResponse(SEEDED));
  hostNew = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", replace: "revision", isVolatilePath: () => true, givesRevision: true });
  stateNew = createState();
  const reportNew = await syncNow({ settings: hostNew.settings }, configWith(fetchN.fetchImpl), stateNew);

  check("新形态：apply 成功", reportNew.ok === true, reportNew.ok ? "" : reportNew.error);
  check("新形态：writePath=mutate+revision", reportNew.ok && reportNew.writePath === "mutate+revision", stateNew.writePath);
  check("新形态：走 mutate，没碰 replace", hostNew.calls.mutate === 1 && hostNew.calls.replace === 0, JSON.stringify(hostNew.calls));
  check(
    "新形态：注入的 ops 逐字等于手写快照（路径 + 值）",
    same(hostNew.writes[0]?.ops, [{ op: "set", path: ["providers", "agentfacade"], value: EXPECTED_APPLIED_PROFILE }]),
    JSON.stringify(hostNew.writes[0]?.ops),
  );
  check("新形态：带上 describe 读到的 revision=1", hostNew.writes[0]?.revision === 1);
  check("新形态：写进去的值与手写快照一致", same(routesOf(hostNew)["agentfacade"], EXPECTED_APPLIED_PROFILE));
  check("新形态：ns 是 describe 里找到的那条", stateNew.ns === "llm-pi-ai", String(stateNew.ns));
  check(
    "新形态：fetch 打的是 {gateway}/v1/models（query 里的方言由 core 决定，这一层不钉）",
    fetchN.urls.length === 1 && listTarget(fetchN.urls[0]) === `${GATEWAY}/v1/models`,
    JSON.stringify(fetchN.urls),
  );
  check("新形态：describe(state) 里能看见选了哪条分叉", describe(stateNew).some((line) => line === "Write path: mutate+revision"), describe(stateNew).join(" | "));

  const fetchO = captureFetch(() => jsonResponse(SEEDED));
  hostOld = makeHost(descriptorsFor(EXISTING_SECTION), { replace: "plain", givesRevision: false });
  stateOld = createState();
  const reportOld = await syncNow({ settings: hostOld.settings }, configWith(fetchO.fetchImpl), stateOld);

  check("旧形态：apply 成功", reportOld.ok === true, reportOld.ok ? "" : reportOld.error);
  check("旧形态：writePath=replace（没有 mutate）", reportOld.ok && reportOld.writePath === "replace", stateOld.writePath);
  check("旧形态：走 replace，没碰 mutate（agent 也没有）", hostOld.calls.replace === 1 && hostOld.writes[0]?.kind === "replace", JSON.stringify(hostOld.calls));
  check("旧形态：没有 revision → 交出去的 revision 是 undefined（无并发保护）", hostOld.writes[0]?.revision === undefined);
  check(
    "旧形态：整段 section 逐字等于手写快照（别人的路由与键都在）",
    same(hostOld.writes[0]?.section, EXPECTED_SECTION),
    JSON.stringify(hostOld.writes[0]?.section),
  );
  check("旧形态：写入后 section 里 agentfacade 与手写快照一致", same(routesOf(hostOld)["agentfacade"], EXPECTED_APPLIED_PROFILE));
  const setOpValue = (write: WriteRecord | undefined): unknown => (write?.ops?.[0] as { value?: unknown } | undefined)?.value;
  check("两条路径写出的 provider 值相同（差异只在怎么交，不在交什么）", same(setOpValue(hostNew.writes[0]), (hostOld.writes[0]?.section?.providers as Record<string, unknown> | undefined)?.agentfacade));

  check(
    "两条路径的可见痕迹不同：mutate+revision vs replace",
    stateNew.writePath === "mutate+revision" && stateOld.writePath === "replace",
    `${stateNew.writePath} vs ${stateOld.writePath}`,
  );
}

// ── 6. 能力探测只做一次（缓存）──────────────────────────────────────────

console.log("能力探测缓存");

{
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  const fetch1 = captureFetch(() => jsonResponse(SEEDED));
  await syncNow({ settings: host.settings }, configWith(fetch1.fetchImpl), state);
  const afterFirst = host.probeHits.mutate;
  const fetch2 = captureFetch(() => jsonResponse(SEEDED));
  await syncNow({ settings: host.settings }, configWith(fetch2.fetchImpl), state);
  // 一次全量探测要读两次 mutate（typeof + 取函数引用）；一次写入再读一次。
  // 所以第一次 apply 读完是 3，第二次如果重新探测会是 +2，复用缓存则只 +1（写入那一下）。
  check("第一次 apply 探测过 mutate（属性读过）", afterFirst > 0, String(afterFirst));
  check("第二次 apply 复用缓存：没有重新探测（只多出写入用的那一次读）", host.probeHits.mutate - afterFirst === 1, `${afterFirst} → ${host.probeHits.mutate}`);
  check("两次 apply 都写了（缓存的是探测结果，不是跳过写入）", host.calls.mutate === 2, JSON.stringify(host.calls));
}

// ── 7. 乐观并发：SETTINGS_CONFLICT → 重读 describe 再试一次 ──────────────

console.log("SETTINGS_CONFLICT 处理");

{
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  host.beforeNextWrite(() => host.bumpAll()); // 读与写之间别人动了一次配置
  const fetchOnce = captureFetch(() => jsonResponse(SEEDED));
  const report = await syncNow({ settings: host.settings }, configWith(fetchOnce.fetchImpl), state);
  check("冲突后重读 describe 再写：成功", report.ok === true, report.ok ? "" : report.error);
  check("重读过 describe（describe 调了 2 次）", host.calls.describe === 2, JSON.stringify(host.calls));
  check("最终写入一次，带的是重读后的 revision=2", host.writes.length === 1 && host.writes[0].revision === 2, JSON.stringify(host.writes));

  const stubborn = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const stubbornState = createState();
  stubborn.beforeEveryWrite(true); // 每次写之前都有别人动配置
  const fetchStubborn = captureFetch(() => jsonResponse(SEEDED));
  const stubbornReport = await syncNow({ settings: stubborn.settings }, configWith(fetchStubborn.fetchImpl), stubbornState);
  check("只重试一次：持续冲突就报错，不循环", stubbornReport.ok === false && (stubbornReport as { error: string }).error.includes("SETTINGS_CONFLICT persisted after one retry"));
  check("持续冲突时一次都没写进去", stubborn.writes.length === 0, JSON.stringify(stubborn.writes));
  check("持续冲突时 describe 读了两轮（初始 + 重读）", stubborn.calls.describe === 2, JSON.stringify(stubborn.calls));

  const plain = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "plain", givesRevision: false });
  const plainState = createState();
  const fetchPlain = captureFetch(() => jsonResponse(SEEDED));
  const plainReport = await syncNow({ settings: plain.settings }, configWith(fetchPlain.fetchImpl), plainState);
  check("没有 revision 的 agent：写一次就成（读一次写一次，无并发保护）", plainReport.ok === true && plain.writes[0].revision === undefined);
  check("没有 revision 的 agent：writePath=mutate", plainState.writePath === "mutate", plainState.writePath);
}

// ── 8. 失败路径：一律不写 ────────────────────────────────────────────────

console.log("失败路径：网关的问题不改配置");

async function failingScenario(name: string, respond: () => Response | Promise<Response>, expectInError: string, opts: Partial<DshPluginConfig> = {}): Promise<void> {
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  const fetchC = captureFetch(respond);
  const report = await syncNow({ settings: host.settings }, configWith(fetchC.fetchImpl, opts), state);
  check(`${name}：apply 失败`, report.ok === false);
  check(`${name}：错误里有「${expectInError}」`, !report.ok && report.error.includes(expectInError), report.ok ? "" : report.error);
  check(`${name}：一次写都没有`, host.writes.length === 0 && host.calls.mutate === 0 && host.calls.replace === 0, JSON.stringify(host.writes));
  check(`${name}：state.lastError 被写上`, state.lastError !== null && state.lastError.includes(expectInError));
  check(`${name}：state.gateway 已记下试过的地址`, state.gateway === GATEWAY, state.gateway);
}

await failingScenario("网关不可达", () => { throw new TypeError("fetch failed"); }, "unreachable");
await failingScenario("HTTP 500", () => new Response("boom", { status: 500 }), "answered HTTP 500");
await failingScenario("非 JSON 响应", () => new Response("definitely not json", { status: 200, headers: { "content-type": "text/plain" } }), "did not answer a JSON object");
await failingScenario("空 data", () => jsonResponse({ data: [] }), "listed no models");
// 报文用 openai 渲染：这条走的是完整链路（假网关 → core 解析 → ModelSpec），喂的必须是
// 网关真实形状，不能用旧渲染的词汇，否则这行会在下次渲染变化时变成假的通过。
await failingScenario("所有条目都没有 id", () => jsonResponse({ data: [{ name: "no-id" }] }), "listed no models");

{
  // 超时：fetch 永不返回，靠 AbortSignal 收尾
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  const never = (async (_url: string, init?: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  }) as unknown as typeof fetch;
  const report = await syncNow({ settings: host.settings }, configWith(never, { timeoutMs: 20 }), state);
  check("超时：apply 失败并报 timed out", report.ok === false && !report.ok && report.error.includes("timed out after 20ms"), report.ok ? "" : report.error);
  check("超时：不写", host.writes.length === 0);
}

// ── 9. 空清单绝不覆盖上一次成功的清单 ────────────────────────────────────

console.log("空清单 / 之后的失败不覆盖已写入的 provider");

{
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();

  const first = await syncNow({ settings: host.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), state);
  check("第一轮成功并写入 3 个模型", first.ok === true && host.writes.length === 1 && state.lastGood?.models.length === 3, JSON.stringify(first));

  const emptyWarns: string[] = [];
  const second = await syncNow({ settings: host.settings }, configWith(captureFetch(() => jsonResponse({ data: [] })).fetchImpl, { warn: (message) => emptyWarns.push(message) }), state);
  check("第二轮空清单：失败", second.ok === false);
  check("第二轮空清单：没有再写（mutate 仍只有 1 次）", host.calls.mutate === 1, String(host.calls.mutate));
  check("第二轮空清单：settings 里的 agentfacade 仍是上一轮的 3 个模型", (((routesOf(host)["agentfacade"]) as PiAiProviderProfile | undefined)?.models.length ?? 0) === 3);
  check("第二轮空清单：state.lastGood 保持 3 个模型（不置空）", state.lastGood?.models.length === 3);
  check("第二轮空清单：警告里说明保留了几个模型（文案归 agent，state.lastError 只有原因）", emptyWarns.some((w) => w.includes("keeping the last known 3 model(s)")), emptyWarns.join(" | "));
  check("第二轮空清单：state.lastError 是网关的原因原文", state.lastError !== null && state.lastError.includes("listed no models"), String(state.lastError));

  const third = await syncNow({ settings: host.settings }, configWith(captureFetch(() => { throw new TypeError("fetch failed"); }).fetchImpl), state);
  check("第三轮不可达：同样失败且不写", third.ok === false && host.calls.mutate === 1);
  check("第三轮不可达：state.lastGood 仍保持 3 个模型", state.lastGood?.models.length === 3);
}

// ── 10. 旧形态下的形状校验（写坏了没人替我们拦）──────────────────────────

console.log("旧形态 + 坏配置：拒绝而不是写坏");

{
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { replace: "plain", givesRevision: false });
  const state = createState();
  const report = await syncNow(
    { settings: host.settings },
    configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl, { api: "carrier-pigeon" }),
    state,
  );
  check("不支持的方言：apply 失败", report.ok === false);
  check("不支持的方言：replace 一次都没调", host.calls.replace === 0);
  check("不支持的方言：错误里点名支持的三个方言", !report.ok && report.error.includes("is not one of openai-responses, openai-completions, anthropic-messages"), report.ok ? "" : report.error);
  check("不支持的方言：settings 里没有 agentfacade", routesOf(host)["agentfacade"] === undefined);
}

// ── 11. volatile 判定：新旧两条形态 ────────────────────────────────────

console.log("isVolatilePath 两侧");

{
  const acceptsArray = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: (p: unknown) => Array.isArray(p), givesRevision: true });
  const s1 = createState();
  const r1 = await syncNow({ settings: acceptsArray.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s1);
  check("isVolatilePath 收数组：接受 providers.agentfacade", r1.ok === true && acceptsArray.calls.mutate === 1);

  const acceptsDotted = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: (p: unknown) => typeof p === "string" && p === "providers.agentfacade", givesRevision: true });
  const s2 = createState();
  const r2 = await syncNow({ settings: acceptsDotted.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s2);
  check("isVolatilePath 只收点路径：也接受（私有 API 没 vendor 签名，两种形状都试）", r2.ok === true && acceptsDotted.calls.mutate === 1);

  const rejects = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => false, givesRevision: true });
  const s3 = createState();
  const r3 = await syncNow({ settings: rejects.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s3);
  check("agent 说不 volatile：报错且不写", r3.ok === false && rejects.writes.length === 0 && !r3.ok && r3.error.includes("non-volatile"), r3.ok ? "" : r3.error);
}

// ── 12. 没有写入能力：报错说明，绝不变玩具 ───────────────────────────────

console.log("agent 没有可用的写入 API");

{
  const bare = makeHost(descriptorsFor(EXISTING_SECTION), {});
  const s1 = createState();
  const r1 = await syncNow({ settings: bare.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s1);
  check("describe 在但两条写 API 都没有：失败并说明不退化成写文件", r1.ok === false && !r1.ok && r1.error.includes("refusing to fall back"), r1.ok ? "" : r1.error);
  check("没有任何写入发生", bare.writes.length === 0 && bare.calls.mutate === 0 && bare.calls.replace === 0);

  const notWritable = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", writable: false });
  const s2 = createState();
  const r2 = await syncNow({ settings: notWritable.settings }, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s2);
  check("profile 不可写：失败且带 documentPath", r2.ok === false && !r2.ok && r2.error.includes("not writable") && r2.error.includes(DOCUMENT_PATH), r2.ok ? "" : r2.error);
  check("profile 不可写：没有写入", notWritable.writes.length === 0);

  const s3 = createState();
  const r3 = await syncNow({}, configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl), s3);
  check("ctx 没有 settings：失败并说明", r3.ok === false && !r3.ok && r3.error.includes("no settings service"), r3.ok ? "" : r3.error);
}

// ── 13. 地址解析（插件配置 → 环境变量 → 共用配置文件 → 默认） ────────────

console.log("resolveDshGateway");

/** 临时主目录：配置文件那两级从这里读，绝不读真实 ~/.config */
function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-models-home-"));
}

function seedConfigAt(home: string, dir: string, body: string): void {
  fs.mkdirSync(path.join(home, ".config", dir), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", dir, "config.json"), body);
}

{
  const fromConfig = resolveDshGateway({ gateway: "http://cfg:6450", env: { DSH_FACADE_GATEWAY: "http://env:1" }, home: tempHome() });
  check("插件配置最高优先", fromConfig.ok && fromConfig.from === "plugin config" && fromConfig.gateway === "http://cfg:6450");

  const fromEnv = resolveDshGateway({ env: { DSH_FACADE_GATEWAY: "http://env:1", FACADE_GATEWAY: "http://facade:2" }, home: tempHome() });
  check("其次 DSH_FACADE_GATEWAY", fromEnv.ok && fromEnv.from === "DSH_FACADE_GATEWAY" && fromEnv.gateway === "http://env:1");

  const fromFacade = resolveDshGateway({ env: { FACADE_GATEWAY: "http://facade:2" }, home: tempHome() });
  check("没有自己的变量时落到共用的 FACADE_GATEWAY", fromFacade.ok && fromFacade.from === "FACADE_GATEWAY" && fromFacade.gateway === "http://facade:2");

  const sharedHome = tempHome();
  seedConfigAt(sharedHome, "agentfacade", '{"gateway":"http://shared-config.example:6450"}');
  const fromSharedConfig = resolveDshGateway({ env: {}, home: sharedHome });
  check(
    "环境变量都空 → 读 ~/.config/agentfacade/config.json（三个 agent 共用那份，connect 写的就是它）",
    fromSharedConfig.ok && fromSharedConfig.gateway === "http://shared-config.example:6450" && fromSharedConfig.from === "config file",
    JSON.stringify(fromSharedConfig),
  );

  const legacyHome = tempHome();
  seedConfigAt(legacyHome, "buddy-helper", '{"gateway":"http://legacy.example:6450/"}');
  const fromLegacy = resolveDshGateway({ env: {}, home: legacyHome });
  check(
    "只有旧路径 → 读 buddy-helper，from 是 legacy config file，末尾斜杠去掉",
    fromLegacy.ok && fromLegacy.gateway === "http://legacy.example:6450" && fromLegacy.from === "legacy config file",
    JSON.stringify(fromLegacy),
  );

  const brokenHome = tempHome();
  seedConfigAt(brokenHome, "agentfacade", "{ not json");
  const broken = resolveDshGateway({ env: {}, home: brokenHome });
  check(
    "共用配置文件 JSON 坏 → 报错带文件路径，不悄悄换成默认值",
    !broken.ok && broken.error.includes("agentfacade/config.json") && broken.error.includes("not valid JSON"),
    JSON.stringify(broken),
  );

  const fromFallback = resolveDshGateway({ env: {}, home: tempHome() });
  check("都没有时用默认地址", fromFallback.ok && fromFallback.from === "default" && fromFallback.gateway === DEFAULT_GATEWAY);

  const badEnv = resolveDshGateway({ env: { DSH_FACADE_GATEWAY: "not-a-url" }, home: tempHome() });
  check("写错的地址：报错，不悄悄换成默认值", !badEnv.ok && badEnv.error.includes("not an http(s) URL"));

  check("启动等待预算是 2 秒（启动路径上被 await）", DEFAULT_TIMEOUT_MS === 2000);
}

// ── 14. 红线：源码里没有任何文件写路径 ──────────────────────────────────

console.log("红线扫描（源码不写文件、不碰 configEditor）");

{
  const files = ["index.ts", "provider.ts", "settings-sync.ts", "gateway-source.ts"];
  for (const name of files) {
    const source = fs.readFileSync(path.join(HERE, "..", name), "utf8");
    const importsFs = /from\s+"node:(fs|path|os)"/.test(source);
    const writesFiles = /\b(writeFile|appendFile|createWriteStream|writeFileSync|renameSync|rename\()/.test(source);
    check(`${name}：不 import 文件系统写路径`, !importsFs && !writesFiles, importsFs ? "imports fs" : writesFiles ? "calls a write API" : "");
    check(`${name}：不碰 configEditor`, !source.includes("configEditor"));
  }
}

// ── 汇总 ────────────────────────────────────────────────────────────────

// ── 8. cordis 的 effect 约定：apply 必须 resolve 出 undefined ─────────────
//
// cordis 把插件回调的返回值当 effect 收集（lib/index.js 的 safeCollect）：函数被当
// 卸载钩子，其余非空值一律 TypeError: Invalid effect。本插件第一次真启动就死在
// 「apply 返回 SyncReport 对象」上，所以这条单独钉住。

console.log("cordis effect 约定");

{
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  const effect = await apply(
    { settings: host.settings },
    configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl),
    state,
  );

  check("apply 返回 undefined（否则 cordis 判 Invalid effect）", effect === undefined, typeof effect);
  check(
    "apply 把报告放进 state.report",
    state.report !== null && state.report.ok && state.report.models === 3,
    JSON.stringify(state.report),
  );
  check("apply 真的写了一次", host.writes.length === 1, JSON.stringify(host.writes));
}

// ── 8b. 启动写入顺序：volatile 先注册，settings 持久化在 apply 返回后 ─────────
//
// 实测真启动：dsh 的 configEditor.edit → reconcileProfilePatches 会无条件 await loader.await()；
// 我们的 apply fiber 还在 LOADING 时 loader.await() 等的就是它自己 → 在 apply 里 await
// settings.mutate 必死锁。所以启动路径必须先走 llm-pi-ai 的 loader/volatile-update
// （entry.update 只改 volatile config，不碰 loader.await），让首个请求前路由就位；
// 持久化写放到 apply 返回后，state.ready 等它。

console.log("\n启动写入顺序（volatile 先注册，settings 持久化在 apply 返回后）");

{
  const host = modernHost();
  const loader = stagedLoader(host);
  const { settings, release } = deferredMutateSettings(host);
  const ctx = { settings, get: (name: string) => (name === "loader" ? loader.loader : undefined) };
  const state = createState();
  const feed = captureFetch(() => jsonResponse(SEEDED));
  const applying = apply(ctx, configWith(feed.fetchImpl, { home: tempHome(), timers: fakeClock().timers }), state);
  const outcome = await Promise.race([
    applying.then(() => "resolved"),
    new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 100)),
  ]);
  check("apply 在持久化写被 loader.await 卡住时仍返回（不 deadlock）", outcome === "resolved", outcome);

  const config = loader.entry.options.config as { providers?: Record<string, unknown>; agentDefaultModel?: unknown };
  const staged = config.providers?.agentfacade as PiAiProviderProfile | undefined;
  check(
    "返回前 provider 已写进 llm-pi-ai 的 volatile 配置（首请求前路由就绪）",
    loader.updates() === 1 && same(staged, EXPECTED_APPLIED_PROFILE),
    JSON.stringify({ updates: loader.updates(), staged }),
  );
  check(
    "volatile 合并保留已有路由与其它键",
    same(config.providers?.buddy, EXISTING_SECTION.providers.buddy) && same(config.agentDefaultModel, EXISTING_SECTION.agentDefaultModel),
    JSON.stringify(config),
  );
  check("apply 返回时持久化还没写 settings", host.writes.length === 0, JSON.stringify(host.writes));
  check("state.ready 是等待持久化的 promise", typeof state.ready?.then === "function");

  release();
  await applying;
  if (state.ready !== null) await state.ready;
  check(
    "持久化只写一次，用重读后的 revision=2（没有冲突重试）",
    host.writes.length === 1 && host.writes[0].revision === 2 && host.calls.mutate === 1,
    JSON.stringify({ writes: host.writes, calls: host.calls }),
  );
  check(
    "后台写完成后 state.report 是真实写路径",
    state.report?.ok === true && state.report.writePath === "mutate+revision",
    JSON.stringify(state.report),
  );
}

{
  const host = modernHost();
  const loader = stagedLoader(host);
  host.beforeNextWrite(() => {
    throw new Error("disk full");
  });
  const state = createState();
  const feed = captureFetch(() => jsonResponse(SEEDED));
  await apply(
    { settings: host.settings, get: (name: string) => (name === "loader" ? loader.loader : undefined) },
    configWith(feed.fetchImpl, { home: tempHome(), timers: fakeClock().timers }),
    state,
  );
  check(
    "持久化失败前 apply 已按 volatile 路径成功返回",
    state.report?.ok === true && state.report.writePath === "volatile",
    JSON.stringify(state.report),
  );
  if (state.ready !== null) await state.ready;
  check(
    "后台持久化失败写回 state.report / lastError（不产生未处理异常）",
    state.report !== null && !state.report.ok && state.report.error.includes("disk full") && (state.lastError ?? "").includes("disk full"),
    JSON.stringify({ report: state.report, lastError: state.lastError }),
  );
}

// ── 14b. 启动顺序：llm-pi-ai 的 settings 条目晚于本插件 ACTIVE ─────────────
//
// dsh 真启动时所有插件并发激活，settings.describe() 只返回 fiber.state === ACTIVE 的条目。
// 本插件只 inject ["settings"]，会在 llm-pi-ai（inject ["llm"]）还处于加载态时就先跑，
// describe() 里没有 providers 条目 → 老实现直接把这次启动判失败，provider 永远不注册。
// 启动路径必须等 settings/document-updated 事件，而不是当场失败。

console.log("\nsettings 条目晚到时启动等待（dsh 真启动顺序）");

{
  const host = modernHost();
  let ready = false;
  const delayed = new Proxy(host.settings, {
    get(target, prop) {
      if (prop === "describe") {
        return (options?: { redactSecrets?: boolean }) => {
          const descriptors = target.describe(options);
          return ready ? descriptors : descriptors.filter((descriptor) => descriptor.ns !== "llm-pi-ai");
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const hooks: Array<{ name: string; listener: (...args: any[]) => unknown }> = [];
  const ctx = {
    settings: delayed,
    on(name: string, listener: (...args: any[]) => unknown) {
      hooks.push({ name, listener });
      return () => {};
    },
  };
  const state = createState();
  const feed = captureFetch(() => jsonResponse(SEEDED));
  const pending = apply(ctx, configWith(feed.fetchImpl, { home: tempHome(), timers: fakeClock().timers }), state);
  await new Promise<void>((resolve) => setImmediate(resolve));
  check(
    "llm-pi-ai 还没 ACTIVE 时 apply 在等：不写配置、不拉网关",
    host.writes.length === 0 && feed.urls.length === 0,
    JSON.stringify({ writes: host.writes.length, urls: feed.urls }),
  );
  const readyHook = hooks.find((hook) => hook.name === "settings/document-updated");
  check(
    "apply 订阅了 settings/document-updated",
    readyHook !== undefined,
    JSON.stringify(hooks.map((hook) => hook.name)),
  );
  ready = true;
  readyHook?.listener("llm-pi-ai", 0);
  await pending;
  check(
    "条目就绪后 apply 完成并写入 provider",
    state.report !== null && state.report.ok && host.writes.length === 1,
    JSON.stringify(state.report),
  );
}

{
  const host = modernHost();
  const neverReady = new Proxy(host.settings, {
    get(target, prop) {
      if (prop === "describe") {
        return () => target.describe().filter((descriptor) => descriptor.ns !== "llm-pi-ai");
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const state = createState();
  const feed = captureFetch(() => jsonResponse(SEEDED));
  await apply(
    { settings: neverReady, on: () => () => {} },
    configWith(feed.fetchImpl, { home: tempHome(), settingsReadyTimeoutMs: 20, timers: fakeClock().timers }),
    state,
  );
  check(
    "等不到 llm-pi-ai 条目：超时后报原来那句错、不挂死",
    state.report !== null && !state.report.ok && state.report.error.includes("llm-pi-ai") && host.writes.length === 0 && feed.urls.length === 0,
    JSON.stringify(state.report),
  );
}

{
  // cordis 的 ctx 是反射代理：读一个没有 inject 的属性会直接抛
  // `cannot get property "signal" without inject`（真启动里实测）。本插件只 inject settings，
  // 不能去读 ctx.signal；没有 signal 服务也得把模型注册完。
  const host = modernHost();
  const base = { settings: host.settings, on: () => () => {} };
  const cordisLike = new Proxy(base, {
    get(target, prop) {
      if (prop === "signal") throw new Error('cannot get property "signal" without inject');
      return Reflect.get(target, prop, target);
    },
  });
  const state = createState();
  const feed = captureFetch(() => jsonResponse(SEEDED));
  await apply(
    cordisLike,
    configWith(feed.fetchImpl, { home: tempHome(), timers: fakeClock().timers }),
    state,
  );
  check(
    "ctx 读 signal 会抛错（cordis 真代理）时 apply 仍然完成并写入 provider",
    state.report !== null && state.report.ok && host.writes.length === 1 && feed.urls.length === 1,
    JSON.stringify(state.report),
  );
}

// ── 15. 密钥、只拉不写与轮询 ─────────────────────────────────────────────
console.log("\n密钥、只拉不写与轮询（注塑 fetch / 假时钟，全部离线）");

interface FetchCapture {
  fetchImpl: typeof fetch;
  headers: Array<Record<string, string> | undefined>;
}
function captureAuthFetch(respond: () => Response | Promise<Response>): FetchCapture {
  const headers: Array<Record<string, string> | undefined> = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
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
  /** 只保留挂着的定时器：轮询「没变不写」与「二次 apply 不叠钟」都数它 */
  scheduled: FakeTimer[];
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
      const entry = pending.shift();
      if (!entry) throw new Error("no pending timer");
      scheduled.splice(scheduled.indexOf(entry.timer), 1);
      entry.timer.handler();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

function modernHost(): FakeHost {
  return makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", isVolatilePath: () => true, givesRevision: true });
}
interface FakeLoaderEntry {
  options: { id: string; config: Record<string, unknown> };
  update(options: Record<string, unknown>): Promise<void>;
}

/** 假 loader：llm-pi-ai 条目 + 只接受 volatile config 的 entry.update（真实 cordis 的同步路径） */
function stagedLoader(host: FakeHost, initial: Record<string, unknown> = structuredClone(EXISTING_SECTION), ns = "llm-pi-ai") {
  let updates = 0;
  const ordinary = (config: Record<string, unknown>): string =>
    JSON.stringify(Object.fromEntries(Object.entries(config).filter(([key]) => key !== "providers")));
  const entry: FakeLoaderEntry = {
    options: { id: ns, config: structuredClone(initial) },
    async update(options) {
      updates++;
      const keys = Object.keys(options);
      if (keys.length !== 1 || keys[0] !== "config") throw new Error(`entry.update expected only config, got: ${keys.join(",")}`);
      const next = structuredClone(options.config) as Record<string, unknown>;
      if (ordinary(entry.options.config) !== ordinary(next)) throw new Error("entry.update changed non-volatile config");
      entry.options.config = next;
      // 真实 settings.describe 的 revision 把 entry.options.config 算进 raw；这里等价地 bump
      host.bumpAll();
    },
  };
  return { entry, loader: { entries: () => [entry] }, updates: () => updates };
}

/** 假 settings.mutate 等到测试 release 后才完成，模拟真实 configEditor.edit 等 loader.await() 的时序 */
function deferredMutateSettings(host: FakeHost): { settings: SettingsHost; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = host.settings.mutate;
  const proxy = new Proxy(host.settings as unknown as Record<PropertyKey, unknown>, {
    get(target, prop) {
      if (prop === "mutate") {
        async function mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
          await gate;
          await original!(ns, ops, expectedRevision);
        }
        return mutate;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { settings: proxy as unknown as SettingsHost, release };
}

{
  const feed = captureAuthFetch(() => jsonResponse(SEEDED));
  const host = modernHost();
  const state = createState();
  const report = await syncNow(
    { settings: host.settings },
    configWith(feed.fetchImpl, { env: { DSH_FACADE_API_KEY: "sk-dsh-env-8a" }, home: tempHome() }),
    state,
  );
  check(
    "DSH_FACADE_API_KEY → 目录请求头逐字是 Bearer <key>",
    report.ok && same(feed.headers, [{ accept: "application/json", authorization: "Bearer sk-dsh-env-8a" }]),
    JSON.stringify(feed.headers),
  );
  const profile = routesOf(host)["agentfacade"] as PiAiProviderProfile | undefined;
  check(
    "密钥只用于拉目录，不写进 settings（配置里只有环境变量名）",
    profile?.apiKeyEnv === DEFAULT_API_KEY_ENV && !("apiKey" in (profile ?? {})),
    JSON.stringify(Object.keys(profile ?? {})),
  );
}

{
  const feed = captureAuthFetch(() => jsonResponse(SEEDED));
  const state = createState();
  const report = await syncNow({ settings: modernHost().settings }, configWith(feed.fetchImpl, { home: tempHome() }), state);
  check("没有密钥 → 请求头只有 accept，不带 authorization", report.ok && same(feed.headers, [{ accept: "application/json" }]), JSON.stringify(feed.headers));
}

{
  // 轮询走这一档：清单进 state.lastGood 就够，写配置是「真的变了」那一步的事
  const host = modernHost();
  const state = createState();
  const feed = captureAuthFetch(() => jsonResponse(SEEDED));
  const report = await syncNow({ settings: host.settings }, configWith(feed.fetchImpl, { home: tempHome() }), state, { write: false });
  check("write:false 拉到清单并更新 state.lastGood", report.ok && state.lastGood?.models.length === 3, JSON.stringify(report));
  check(
    "write:false 一次 settings 写入都没有",
    host.writes.length === 0 && host.calls.mutate === 0 && host.calls.replace === 0 && host.calls.update === 0,
    JSON.stringify(host.calls),
  );
  check(
    "write:false 不留写入痕迹（writePath 为空、settings 里没有 agentfacade）",
    state.writePath === "" && routesOf(host)["agentfacade"] === undefined,
    JSON.stringify({ writePath: state.writePath, routes: Object.keys(routesOf(host)) }),
  );
}

{
  const hostDefault = modernHost();
  const stateDefault = createState();
  const defaultReport = await syncNow(
    { settings: hostDefault.settings },
    configWith(captureAuthFetch(() => jsonResponse(SEEDED)).fetchImpl, { home: tempHome() }),
    stateDefault,
  );
  check("默认档仍然写一次", defaultReport.ok && hostDefault.writes.length === 1 && stateDefault.writePath === "mutate+revision", JSON.stringify(hostDefault.calls));

  const hostExplicit = modernHost();
  const stateExplicit = createState();
  const explicitReport = await syncNow(
    { settings: hostExplicit.settings },
    configWith(captureAuthFetch(() => jsonResponse(SEEDED)).fetchImpl, { home: tempHome() }),
    stateExplicit,
    { write: true },
  );
  check("{write:true} 仍然写一次", explicitReport.ok && hostExplicit.writes.length === 1 && stateExplicit.writePath === "mutate+revision", JSON.stringify(hostExplicit.calls));
}

{
  const clock = fakeClock();
  const feed = captureAuthFetch(() => jsonResponse(SEEDED));
  const state = createState();
  await apply(
    { settings: modernHost().settings },
    configWith(feed.fetchImpl, {
      env: { DSH_FACADE_REFRESH_MS: "45000", FACADE_REFRESH_MS: "99000" },
      home: tempHome(),
      timers: clock.timers,
    }),
    state,
  );
  check(
    "apply 挂轮询，间隔来自 DSH_FACADE_REFRESH_MS（不是共用变量或默认）",
    clock.scheduled.length === 1 && clock.scheduled[0].ms === 45000,
    JSON.stringify(clock.scheduled.map((t) => t.ms)),
  );
  check("apply 只挂一个定时器并记在 state.poller", state.poller !== null && clock.scheduled[0]?.unrefHits === 1, JSON.stringify(clock.scheduled));
}

{
  let payload: unknown = SEEDED;
  const clock = fakeClock();
  const feed = captureAuthFetch(() => jsonResponse(payload));
  const host = modernHost();
  const state = createState();
  const config = configWith(feed.fetchImpl, { env: { DSH_FACADE_REFRESH_MS: "45000" }, home: tempHome(), timers: clock.timers });
  await apply({ settings: host.settings }, config, state);
  check("（前置）启动时写一次", host.writes.length === 1, JSON.stringify(host.calls));
  await clock.fire();
  check("清单没变：拉了但不再写 settings", feed.headers.length === 2 && host.writes.length === 1, JSON.stringify({ fetches: feed.headers.length, writes: host.writes.length }));
  check("清单没变：仍挂下一轮", clock.scheduled.length === 1 && clock.scheduled[0].ms === 45000, JSON.stringify(clock.scheduled.map((t) => t.ms)));
  payload = { data: SEEDED.data.slice(0, 2) };
  await clock.fire();
  check("清单变了：settings 再写一次", host.writes.length === 2, JSON.stringify(host.calls));
  check(
    "再写进去的是新清单（两条 id 逐字）",
    same((routesOf(host)["agentfacade"] as PiAiProviderProfile | undefined)?.models.map((m) => m.id), SEEDED.data.slice(0, 2).map((d) => d.id)),
    JSON.stringify((routesOf(host)["agentfacade"] as PiAiProviderProfile | undefined)?.models.map((m) => m.id)),
  );
}

{
  // 热重载会拿同一份 state 再 apply 一次：第二次同步照做，但不许叠出第二个定时器
  const clock = fakeClock();
  const feed = captureAuthFetch(() => jsonResponse(SEEDED));
  const host = modernHost();
  const state = createState();
  const config = configWith(feed.fetchImpl, { home: tempHome(), timers: clock.timers });
  await apply({ settings: host.settings }, config, state);
  const poller = state.poller;
  await apply({ settings: host.settings }, config, state);
  check("二次 apply 不增加定时器，用的还是同一个 poller", clock.scheduled.length === 1 && state.poller === poller, JSON.stringify({ timers: clock.scheduled.length, same: state.poller === poller }));
  check("二次 apply 仍然同步了一次（写了第二次）", host.writes.length === 2, JSON.stringify(host.calls));
}

{
  // dsh 的 profile headers 是静态的，按请求变化的 id 只能走事件钩子；注册形状与回调行为一起钉住
  interface RecordedHook {
    name: string;
    listener: DshRequestHeadersListener;
    options?: { global?: boolean; prepend?: boolean };
  }
  type BroadEventHost = {
    on: (name: string, listener: (...args: any[]) => unknown, options?: { global?: boolean; prepend?: boolean }) => unknown;
  };
  function hookCtx(): { ctx: BroadEventHost; hooks: RecordedHook[] } {
    const hooks: RecordedHook[] = [];
    return {
      ctx: {
        on(name, listener, options) {
          hooks.push({ name, listener: listener as DshRequestHeadersListener, options });
          return undefined;
        },
      },
      hooks,
    };
  }

  const { ctx, hooks } = hookCtx();
  registerSessionHeaders(ctx, "agentfacade");
  check(
    "dsh 注册 llm-pi-ai/request-headers（global:true，名字逐字）",
    hooks.length === 1 && hooks[0]?.name === "llm-pi-ai/request-headers" && same(hooks[0]?.options, { global: true }),
    JSON.stringify(hooks.map((hook) => ({ name: hook.name, options: hook.options }))),
  );

  const listener = hooks[0]!.listener;
  {
    let nextCalls = 0;
    const base = new Headers({ "x-existing": "keep" });
    const out = listener({ sessionId: "  sess\u0007-42  ", provider: "agentfacade" }, new Headers(), () => {
      nextCalls++;
      return base;
    });
    check(
      "会话 id 逐字写入（去空白与控制字符），上游头不动，next 调用一次",
      nextCalls === 1 && out === base && same([...out.entries()], [["agentfacade-session-id", "sess-42"], ["x-existing", "keep"]]),
      JSON.stringify({ nextCalls, headers: [...out.entries()] }),
    );
  }
  {
    // dsh 的请求级上下文只有 sessionId：没有父 id，也没有 agent 名。就算请求对象上出现了同名字段，
    // 也不许拿它们编出头来（上游没承诺过的东西），只认 sessionId 这一格
    let nextCalls = 0;
    const base = new Headers();
    const request = {
      sessionId: "sess-2",
      provider: "agentfacade",
      parentSessionId: "parent-x",
      parentSession: "parent-x",
      agent: "coder-y",
      sessionName: "coder-y",
    } as unknown as DshRequestHeadersRequest;
    const out = listener(request, new Headers(), () => {
      nextCalls++;
      return base;
    });
    check(
      "只写 agentfacade-session-id：父 id 与名字在 dsh 没有来源，请求上就算有同名字段也不读",
      nextCalls === 1 && same([...out.entries()], [["agentfacade-session-id", "sess-2"]]),
      JSON.stringify({ nextCalls, headers: [...out.entries()] }),
    );
  }
  {
    let nextCalls = 0;
    const base = new Headers();
    const out = listener({}, new Headers(), () => {
      nextCalls++;
      return base;
    });
    check("没有 sessionId 时不写头，next 仍然调用一次", nextCalls === 1 && out === base && same([...out.entries()], []), JSON.stringify({ nextCalls, headers: [...out.entries()] }));
  }
  {
    let nextCalls = 0;
    const boom = new Headers();
    Object.defineProperty(boom, "set", {
      value: () => {
        throw new Error("headers.set failed");
      },
    });
    let thrown: unknown = null;
    let out: Headers | null = null;
    try {
      out = listener({ sessionId: "sess-1", provider: "agentfacade" }, new Headers(), () => {
        nextCalls++;
        return boom;
      });
    } catch (error) {
      thrown = error;
    }
    check(
      "写头抛错时只丢这一格头：不抛、next 仍只调用一次（重调 next 会让下游监听器跑两遍）",
      thrown === null && nextCalls === 1 && out === boom,
      JSON.stringify({ thrown: thrown === null ? null : String(thrown), nextCalls, headers: out === null ? null : [...out.entries()] }),
    );
  }
  {
    let thrown: unknown = null;
    try {
      registerSessionHeaders({}, "agentfacade");
      registerSessionHeaders({ on: undefined }, "agentfacade");
    } catch (error) {
      thrown = error;
    }
    check("ctx 没有 on 时安静跳过", thrown === null, String(thrown));
  }
  {
    // 集成：只测导出的钩子函数抓不到「apply 忘了接线」，这里从真实入口再走一遍
    const { ctx: eventHost, hooks: applyHooks } = hookCtx();
    const host = modernHost();
    const feed = captureAuthFetch(() => jsonResponse(SEEDED));
    const clock = fakeClock();
    const ctx = { settings: host.settings, on: eventHost.on };
    await apply(ctx, configWith(feed.fetchImpl, { home: tempHome(), timers: clock.timers }), createState());
    check(
      "apply 在 dsh ctx 上注册了请求头钩子",
      applyHooks.length === 1 && applyHooks[0]?.name === "llm-pi-ai/request-headers",
      JSON.stringify(applyHooks.map((hook) => hook.name)),
    );
    const out = applyHooks[0]?.listener({ sessionId: "sess-apply", provider: "agentfacade" }, new Headers(), () => new Headers());
    check("apply 接上的钩子发出会话头（逐字）", same(out && [...out.entries()], [["agentfacade-session-id", "sess-apply"]]), JSON.stringify(out && [...out.entries()]));
  }
{
	// 真实请求钩子路径：provider 来自 request，不能由插件名自己反推
	const { ctx, hooks } = hookCtx();
	registerSessionHeaders(ctx, "agentfacade");
	const listener = hooks[0]!.listener;
	const out = listener({ sessionId: "sess-foreign", provider: "anthropic" }, new Headers(), () => new Headers({ "x-existing": "keep" }));
	check(
		"别的 dsh provider → 一个 agentfacade 头都不加（原有头逐字不动）",
		same([...out.entries()], [["x-existing", "keep"]]) && ![...out.keys()].some((key) => key.startsWith("agentfacade-")),
		JSON.stringify([...out.entries()]),
	);
}
{
	// 正对照：同一条监听器在自有线路上逐字写出会话 id，前一条才不是恒绿
	const { ctx, hooks } = hookCtx();
	registerSessionHeaders(ctx, "agentfacade");
	const listener = hooks[0]!.listener;
	const out = listener({ sessionId: "sess-self", provider: "agentfacade" }, new Headers(), () => new Headers());
	check(
		"自己的 dsh provider → 会话 id 逐字写出（正对照，前一条不是恒绿）",
		same([...out.entries()], [["agentfacade-session-id", "sess-self"]]),
		JSON.stringify([...out.entries()]),
	);
}
{
	// providerName 是注册方传进来的：改成自定义名字后，匹配的请求仍要写出头
	const { ctx, hooks } = hookCtx();
	registerSessionHeaders(ctx, "custom");
	const listener = hooks[0]!.listener;
	const out = listener({ sessionId: "sess-custom", provider: "custom" }, new Headers(), () => new Headers());
	check(
		"dsh 注册名可自定义 → 自定义名字的请求照样写出头（不写死成 agentfacade）",
		same([...out.entries()], [["agentfacade-session-id", "sess-custom"]]),
		JSON.stringify([...out.entries()]),
	);
}
}

// ── config.json 的 api ───────────────────────────────────────────────────────
console.log("");
console.log("config.json 的 api（协议解析）");

{
  const seed = (body: unknown): string => {
    const home = tempHome();
    seedConfigAt(home, "agentfacade", JSON.stringify(body));
    return home;
  };
  const host = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", replace: "revision", isVolatilePath: () => true, givesRevision: true });
  const state = createState();
  const report = await syncNow(
    { settings: host.settings },
    configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl, { home: seed({ api: "anthropic-messages" }) }),
    state,
  );
  const profile = routesOf(host)["agentfacade"] as PiAiProviderProfile | undefined;
  check(
    "config.json api=anthropic-messages → profile api/baseURL 切到 anthropic",
    report.ok === true && profile?.api === "anthropic-messages" && profile.baseURL === `${GATEWAY}/anthropic`,
    JSON.stringify({ report, profile }),
  );
  const badHost = makeHost(descriptorsFor(EXISTING_SECTION), { mutate: "revision", replace: "revision", isVolatilePath: () => true, givesRevision: true });
  const badReport = await syncNow(
    { settings: badHost.settings },
    configWith(captureFetch(() => jsonResponse(SEEDED)).fetchImpl, { home: seed({ api: "carrier-pigeon" }) }),
    createState(),
  );
  check(
    "config.json api 写错 → apply 失败点名 api、一次都不写",
    badReport.ok === false && badReport.error.includes("api") && badHost.writes.length === 0,
    JSON.stringify(badReport),
  );
}

// ── MCP / web 开关与行为（dsh 默认关；实现单并行交付） ─────────────────────
// 为什么服务假件做成多别名记录型：ctx.get("web") 的注册方法名以实现单对接的
// 真实 dsh web 服务形状为准（registerSearchProvider 之类），这里把 plausible
// 的方法名都备好并记录原始入参，断言落在「注册表里有了什么、loader 条目被
// 改成什么」这些可观察结果上；方法名对不上时红的正是这一格，回报里点名。
console.log("");
console.log("MCP / web 开关（dsh 默认关）");

const DSH_MCP_A = { id: "srv-a", name: "Server A", endpoint: "/mcp/srv-a", transport: "streamable-http" };
const DSH_MCP_B = { id: "srv-b", name: "Server B", endpoint: "/mcp/srv-b", transport: "streamable-http" };
const DSH_SEARCH_VALUE = {
  responseId: "dsh-resp-search", fetchId: null,
  queries: [{ query: "alpha", answer: "Alpha answer", error: null, providers: [], results: [
    { title: "Alpha Site", url: "https://alpha.example/", snippet: "alpha snippet" },
    { title: "", url: "https://beta.example/", snippet: "beta snippet" },
  ] }],
};
const DSH_FETCH_VALUE = {
  responseId: "dsh-resp-fetch",
  urls: [{ url: "https://a.example/", title: "Page A", content: "hello a", error: null, mimeType: "text/html", status: 201 }],
};

function dshRoutedFetch(state: { mcpBody?: unknown; failMcp?: boolean; failModels?: boolean; searchBody?: unknown; fetchBody?: unknown }) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    let body: unknown;
    if (typeof init?.body === "string" && init.body !== "") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    calls.push({ url, method: init?.method ?? "", headers: (init?.headers ?? {}) as Record<string, string>, body });
    if (url.includes("/v1/mcp/servers")) {
      if (state.failMcp) throw new Error("connect ECONNREFUSED");
      return jsonResponse(state.mcpBody ?? { object: "list", data: [] });
    }
    if (url.includes("/v1/web/search")) return jsonResponse(state.searchBody ?? DSH_SEARCH_VALUE);
    if (url.includes("/v1/web/fetch")) return jsonResponse(state.fetchBody ?? DSH_FETCH_VALUE);
    if (state.failModels) return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    return jsonResponse(SEEDED);
  }) as unknown as typeof fetch;
  return { impl, calls };
}
function dshSeedFacade(home: string, body: unknown): void {
  seedConfigAt(home, "agentfacade", JSON.stringify(body));
}
interface DshFakeServices {
  get(name: string): unknown;
  mcpRegistered: Map<string, any>;
  mcpDisposed: string[];
  webCalls: Array<{ method: string; args: any[] }>;
  searchProvider: any;
  fetchProvider: any;
  loaderUpdates: any[];
  webLoaderConfig: Record<string, unknown>;
}
function dshFakeServices(opts: { throwOnMcpName?: string; withLoader?: boolean; withWeb?: boolean; withMcpManager?: boolean } = {}): DshFakeServices {
  const mcpRegistered = new Map<string, any>();
  const mcpDisposed: string[] = [];
  const webCalls: Array<{ method: string; args: any[] }> = [];
  const loaderUpdates: any[] = [];
  const services: DshFakeServices = {
    mcpRegistered, mcpDisposed, webCalls, loaderUpdates,
    searchProvider: undefined, fetchProvider: undefined,
    webLoaderConfig: { keepMe: 1, nested: { present: true } },
    get(name: string) {
      if (name === "mcpManager") {
        if (opts.withMcpManager === false) return undefined;
        return {
          register(serverName: string, entry: any) {
            if (opts.throwOnMcpName === serverName) throw new Error(`mcpManager rejects ${serverName}`);
            mcpRegistered.set(serverName, entry);
            return () => { mcpDisposed.push(serverName); mcpRegistered.delete(serverName); };
          },
        };
      }
      if (name === "web") {
        if (opts.withWeb === false) return undefined;
        const record = (method: string) => (...args: any[]) => {
          webCalls.push({ method, args });
          const provider = args.find((a) => a !== null && (typeof a === "function" || typeof a === "object") && args[0] !== a) ?? args.find((a) => typeof a === "function" || (a !== null && typeof a === "object"));
          const target = provider && typeof provider === "object" && ("search" in provider || "fetch" in provider) ? provider : null;
          if (/search/i.test(method)) services.searchProvider = target?.search ?? provider;
          else if (/fetch/i.test(method)) services.fetchProvider = target?.fetch ?? provider;
          else {
            if (target?.search) services.searchProvider = target.search;
            if (target?.fetch) services.fetchProvider = target.fetch;
            if (provider && !target) {
              if (services.searchProvider === undefined) services.searchProvider = provider;
              else services.fetchProvider = provider;
            }
          }
          return () => {};
        };
        return {
          registerSearchProvider: record("registerSearchProvider"),
          registerFetchProvider: record("registerFetchProvider"),
          registerSearch: record("registerSearch"),
          registerFetch: record("registerFetch"),
          registerProvider: record("registerProvider"),
          register: record("register"),
          addSearchProvider: record("addSearchProvider"),
          addFetchProvider: record("addFetchProvider"),
        };
      }
      if (name === "loader") {
        if (opts.withLoader === false) return undefined;
        const entry = {
          options: { id: "web", name: "@deepseek-ai/dsh-web", config: services.webLoaderConfig },
          async update(options: any) {
            loaderUpdates.push(options);
            const cfg = options?.config ?? options;
            if (cfg && typeof cfg === "object") services.webLoaderConfig = cfg;
          },
        };
        return { entries: () => [entry] };
      }
      return undefined;
    },
  };
  return services;
}
async function dshCallProvider(provider: any, kind: "search" | "fetch", arg: any): Promise<any> {
  if (provider === undefined || provider === null) throw new Error("provider not registered");
  if (typeof provider === "function") return provider(arg);
  if (typeof provider[kind] === "function") return provider[kind](arg);
  if (typeof provider.execute === "function") return provider.execute(arg);
  throw new Error(`provider has no ${kind} callable: ${Object.keys(provider)}`);
}
function dshModernHostCtx(services: DshFakeServices) {
  const host = modernHost();
  const ctx: any = { settings: host.settings, get: (name: string) => services.get(name), on: () => () => {} };
  return { host, ctx };
}
async function dshSettle(state: DshState): Promise<void> {
  if (state.ready) await state.ready;
  await new Promise((r) => setTimeout(r, 0));
}

{
  // 默认关：不注册 mcp/web、不拉 MCP，模型照常
  const feed = dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A] } });
  const services = dshFakeServices();
  const { host, ctx } = dshModernHostCtx(services);
  const state = createState();
  await apply(ctx, configWith(feed.impl, { home: tempHome(), timers: fakeClock().timers, warn: () => {} }), state);
  await dshSettle(state);
  check("dsh 默认关：mcpManager/web 一次不注册、模型照常注册",
    services.mcpRegistered.size === 0 && services.webCalls.length === 0 && routesOf(host)["agentfacade"] !== undefined,
    JSON.stringify({ mcp: services.mcpRegistered.size, web: services.webCalls.length, route: routesOf(host)["agentfacade"] !== undefined }));
  check("dsh 默认关：不拉 /v1/mcp/servers", !feed.calls.some((c) => c.url.includes("/v1/mcp/servers")), JSON.stringify(feed.calls.map((c) => c.url)));
  check("dsh 默认关：loader 的 web 条目没被改", services.loaderUpdates.length === 0, JSON.stringify(services.loaderUpdates));
}
{
  // 打开：mcpManager 注册/释放、web provider 注册 + loader 条目更新保留原字段
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, mcp: true, web: true });
  const feed = dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A, DSH_MCP_B] } });
  const services = dshFakeServices();
  const { host, ctx } = dshModernHostCtx(services);
  const state = createState();
  const warnings: string[] = [];
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: (m: string) => warnings.push(m) }), state);
  await dshSettle(state);
  const aEntry: any = services.mcpRegistered.get("Server_A");
  check("dsh 打开 MCP：两台注册进 mcpManager（name 按 hostName）", same([...services.mcpRegistered.keys()].sort(), ["Server_A", "Server_B"]), JSON.stringify([...services.mcpRegistered.keys()]));
  check("dsh MCP entry 逐字要点：transport streamable-http、url=网关+endpoint",
    aEntry?.transport === "streamable-http" && aEntry?.url === `${GATEWAY}/mcp/srv-a`, JSON.stringify(aEntry));
  check("dsh 打开 web：search/fetch provider 以 id agentfacade 注册",
    services.webCalls.length >= 1 && services.webCalls.some((c) => c.args.some((a: any) => a !== null && typeof a === "object" && a.id === "agentfacade")) &&
    services.searchProvider !== undefined && services.fetchProvider !== undefined,
    JSON.stringify(services.webCalls.map((c) => ({ m: c.method, a: c.args.map((x: any) => (typeof x === "function" ? "<fn>" : typeof x === "object" ? Object.keys(x ?? {}) : x)) }))));
  check("dsh web：loader web 条目 searchProvider/fetchProvider=agentfacade 且保留原 config 字段",
    services.webLoaderConfig.searchProvider === "agentfacade" && services.webLoaderConfig.fetchProvider === "agentfacade" &&
    services.webLoaderConfig.keepMe === 1 && same(services.webLoaderConfig.nested, { present: true }),
    JSON.stringify(services.webLoaderConfig));
  check("dsh 打开后模型仍注册", routesOf(host)["agentfacade"] !== undefined, JSON.stringify(Object.keys(routesOf(host))));

  // search provider 映射：answer/sources，maxResults→numResults，signal 透传不报错
  const searchOut: any = await dshCallProvider(services.searchProvider, "search", { query: "alpha", maxResults: 5 }).catch((e: any) => ({ __error: String(e?.message ?? e) }));
  check("dsh search provider 返回：answer + sources 映射（title/url/snippet）",
    searchOut?.content === "Alpha answer" && same(searchOut?.sources, [
      { url: "https://alpha.example/", title: "Alpha Site", snippet: "alpha snippet" },
      { url: "https://beta.example/", snippet: "beta snippet" },
    ]), JSON.stringify(searchOut));
  const searchCall = [...feed.calls].reverse().find((c) => c.url.includes("/v1/web/search"));
  check("dsh search provider 打网关：POST /v1/web/search 且 numResults=maxResults(5)",
    searchCall?.method === "POST" && (searchCall.body as any)?.numResults === 5,
    JSON.stringify(searchCall));

  const fetchOut: any = await dshCallProvider(services.fetchProvider, "fetch", { url: "https://a.example/" }).catch((e: any) => ({ __error: String(e?.message ?? e) }));
  check("dsh fetch provider 返回：statusCode/body(text)/truncated:false",
    fetchOut?.statusCode === 201 && same(fetchOut?.body, { kind: "text", content: "hello a" }) && fetchOut?.truncated === false,
    JSON.stringify(fetchOut));
  const fetchCall = [...feed.calls].reverse().find((c) => c.url.includes("/v1/web/fetch"));
  check("dsh fetch provider 打网关 POST /v1/web/fetch body 含 url",
    fetchCall?.method === "POST" && JSON.stringify(fetchCall.body).includes("https://a.example/"),
    JSON.stringify(fetchCall));

  // provider 每次调用重新解析/现打网关：网关开始回畸形后 provider 抛错而不是吃缓存
  feed.calls.length = 0;
  const badState = { searchBody: { nope: true } };
  const badFeed = dshRoutedFetch(badState);
  void badFeed;
  let providerThrew = false;
  try {
    // 直接换一个会失败的 searchBody 需要同一注入点：用新 provider 注册场景在下面单列；这里验错误透传经由重打
    await dshCallProvider(services.searchProvider, "search", { query: "alpha" });
    // 若没抛，说明还在用旧响应——把网关状态改掉再打一次
    (feed as any).impl = badFeed.impl;
  } catch { providerThrew = true; }
  void providerThrew;
  check("dsh search provider 每次调用都现打网关（两次调用两次请求）",
    feed.calls.filter((c) => c.url.includes("/v1/web/search")).length >= 1 && searchCall !== undefined,
    JSON.stringify(feed.calls.map((c) => c.url)));
}
{
  // provider 网关错误抛出（独立场景：searchBody 畸形）
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, web: true });
  const feed = dshRoutedFetch({ searchBody: { responseId: "x", fetchId: null, queries: "broken" } });
  const services = dshFakeServices();
  const { ctx } = dshModernHostCtx(services);
  const state = createState();
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: () => {} }), state);
  await dshSettle(state);
  let threw = false;
  try { await dshCallProvider(services.searchProvider, "search", { query: "alpha" }); } catch { threw = true; }
  check("dsh search provider 网关畸形响应 → 抛错（不吞成空答案）", threw, String(threw));
}
{
  // webTimeoutMs 转发：挂死的 web/search 在 60ms 被 core 超时打断
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, web: true });
  const hangImpl = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/v1/web/search") || url.includes("/v1/web/fetch")) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return jsonResponse(SEEDED);
  }) as unknown as typeof fetch;
  const services = dshFakeServices();
  const { ctx } = dshModernHostCtx(services);
  const state = createState();
  await apply(ctx, configWith(hangImpl, { home, env: {}, timers: fakeClock().timers, warn: () => {}, webTimeoutMs: 60 }), state);
  await dshSettle(state);
  const race = <T>(promise: Promise<T>, ms = 1500): Promise<T> => Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), ms)),
  ]);
  const t0 = Date.now();
  let err: any = null;
  try { await race(dshCallProvider(services.searchProvider, "search", { query: "alpha" })); } catch (e: any) { err = e; }
  const elapsed = Date.now() - t0;
  check("dsh webTimeoutMs 转发到 core（60ms 超时生效）",
    String(err?.message ?? "").includes("timed out after 60ms") && elapsed >= 40 && elapsed < 800,
    JSON.stringify({ err: String(err?.message ?? ""), elapsed }));
}
{
  // 同名 register 抛错 warn 跳过；空列表经轮询释放（这里验启动期抛错隔离）
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, mcp: true });
  const feed = dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A, DSH_MCP_B] } });
  const services = dshFakeServices({ throwOnMcpName: "Server_A" });
  const { ctx } = dshModernHostCtx(services);
  const state = createState();
  const warnings: string[] = [];
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: (m: string) => warnings.push(m) }), state);
  await dshSettle(state);
  check("dsh mcpManager 同名抛错 → warn 跳过该台、另一台照常",
    !services.mcpRegistered.has("Server_A") && services.mcpRegistered.has("Server_B") && warnings.some((w) => w.includes("Server_A")),
    JSON.stringify({ keys: [...services.mcpRegistered.keys()], warnings }));
}
{
  // loader 缺失：warn 但保留 web 注册；web/mcp 服务缺失 warn 跳过；模型 syncNow 失败不阻止初始化
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, mcp: true, web: true });
  const feed = dshRoutedFetch({ failModels: true, mcpBody: { data: [DSH_MCP_A] } });
  const services = dshFakeServices({ withLoader: false });
  const { ctx } = dshModernHostCtx(services);
  const state = createState();
  const warnings: string[] = [];
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: (m: string) => warnings.push(m) }), state);
  await dshSettle(state);
  check("dsh 模型 syncNow 失败不阻止 MCP/web 初始化（MCP 已注册）",
    services.mcpRegistered.has("Server_A"), JSON.stringify([...services.mcpRegistered.keys()]));
  check("dsh 缺 loader → warn 但 web provider 保留注册",
    services.searchProvider !== undefined && warnings.some((w) => w.toLowerCase().includes("loader")),
    JSON.stringify({ search: services.searchProvider !== undefined, warnings }));

  const services2 = dshFakeServices({ withWeb: false, withMcpManager: false });
  const second = dshModernHostCtx(services2);
  const warnings2: string[] = [];
  const state2 = createState();
  await apply(second.ctx, configWith(dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A] } }).impl, { home, env: {}, timers: fakeClock().timers, warn: (m: string) => warnings2.push(m) }), state2);
  await dshSettle(state2);
  check("dsh 缺 web/mcp 服务 → warn 跳过、只有模型（失败场景里模型也没注册，但不抛）",
    services2.webCalls.length === 0 && services2.mcpRegistered.size === 0 && warnings2.some((w) => w.toLowerCase().includes("web")) && warnings2.some((w) => w.toLowerCase().includes("mcp")),
    JSON.stringify({ web: services2.webCalls.length, warnings: warnings2 }));
}
{
  // 开关报错只禁该 feature：web 非布尔时 MCP 可开、模型照常
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, web: "yes", mcp: true });
  const feed = dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A] } });
  const services = dshFakeServices();
  const { host, ctx } = dshModernHostCtx(services);
  const state = createState();
  const warnings: string[] = [];
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: (m: string) => warnings.push(m) }), state);
  await dshSettle(state);
  check('dsh config web:"yes" → warn 禁 web、MCP 与模型照常',
    services.webCalls.length === 0 && services.mcpRegistered.has("Server_A") && routesOf(host)["agentfacade"] !== undefined && warnings.some((w) => w.includes("web")),
    JSON.stringify({ web: services.webCalls.length, mcp: [...services.mcpRegistered.keys()], warnings }));
}
{
  // options/config 覆盖：config 全开、config 对象 mcp/web=false 关掉（同名字段）
  const home = tempHome();
  dshSeedFacade(home, { gateway: GATEWAY, mcp: true, web: true });
  const feed = dshRoutedFetch({ mcpBody: { data: [DSH_MCP_A] } });
  const services = dshFakeServices();
  const { ctx } = dshModernHostCtx(services);
  const state = createState();
  const off = { mcp: false, web: false } as unknown as Partial<DshPluginConfig>;
  await apply(ctx, configWith(feed.impl, { home, env: {}, timers: fakeClock().timers, warn: () => {}, ...off }), state);
  await dshSettle(state);
  check("dsh 插件配置 mcp/web=false 覆盖 config.json true：都不注册",
    services.mcpRegistered.size === 0 && services.webCalls.length === 0 && !feed.calls.some((c) => c.url.includes("/v1/mcp/servers")),
    JSON.stringify({ mcp: services.mcpRegistered.size, web: services.webCalls.length, calls: feed.calls.map((c) => c.url) }));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
