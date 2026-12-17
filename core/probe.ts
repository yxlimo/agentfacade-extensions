// 探活：只探网关本身是否存活——GET /health 一次，不逐模型发请求。
// 这个插件只负责同步模型；某个模型此刻能不能用不归它管，探活回答不了也不假装回答。
// 分类、超时、取消都在这一层；agent 只接线与显示，不重新解释状态码。
import { gatewayUrl } from "./gateway.ts";

/**
 * 网关存活探活的状态。只判网关本身活没活，不判某个模型能不能用：
 * ok = /health 回 200 且 status==="ok"；unreachable = 连不上；auth = 401/403（密钥问题）；
 * timeout = 超时；cancelled = 调用方取消；unclassified = 其余（含非 200、非 JSON、status 不是 ok）。
 * 旧的 quota/missing/throttled/upstream 是逐模型分类的词，本插件不再产出，枚举里删掉避免误导（见 docs/design.md）。
 */
export type ProbeStatus = "ok" | "auth" | "unreachable" | "timeout" | "cancelled" | "unclassified";
export interface ProbeResult {
  /** 要展示给用户的模型名；探活只问了网关一次，每条结果里的 latencyMs 是同一次请求的总耗时 */
  model: string;
  status: ProbeStatus;
  /** 拿到了响应才有；fetch 自己抛错时没有 */
  httpStatus?: number;
  /** 一行可读原因，从错误体里取并截断；成功时没有 */
  detail?: string;
  latencyMs: number;
}

export interface ProbeOptions {
  gateway: string;
  apiKey?: string;
  /** 要展示的模型名清单：探活只问网关一次，结果逐条同状态。签名保留，语义从「逐个发请求」变成「展示清单」 */
  models: readonly string[];
  timeoutMs?: number;
  concurrency?: number;
  fetchImpl?: typeof fetch;
  /** 调用方取消（例如宿主的长命令被打断）；与内部超时取先到的一个 */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CONCURRENCY = 4;
const MAX_DETAIL_CHARS = 400;
// 分类只需要错误体里的一小段线索：先截到这个上限再压平/解析，免得几 MB 的正文被复制三份
const MAX_BODY_CHARS = 4096;
const HEALTH_PATH = "/health";

function positiveOr(value: number | undefined, fallback: number): number {
  // 非法值一律回落默认值：尤其 concurrency 不能留 0 —— 零 worker 会让 Promise.all([]) 静默返回空表
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

export interface ProbePlan {
  readonly count: number;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly worstMs: number;
}

/** 兜底与最坏耗时都算在 core：宿主只负责把 count 与秒数印出来，不自己猜默认值 */
export function probePlan(
  modelCount: number,
  options: Pick<ProbeOptions, "timeoutMs" | "concurrency"> = {},
): ProbePlan {
  const timeoutMs = positiveOr(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  // concurrency 0 钳回默认值而不是 1：1 会把全量探活拉成串行，默认值才是设计里的节奏；关键是绝不留零 worker
  // 只发一次请求：并发数只为签名兼容保留口径，不再决定最坏耗时——最坏就是一次超时预算
  const concurrency = positiveOr(options.concurrency, DEFAULT_CONCURRENCY);
  const count = Number.isFinite(modelCount) && modelCount > 0 ? Math.trunc(modelCount) : 0;
  // 只探网关一次：最坏耗时是一次请求预算，与展示几个模型名无关
  return { count, timeoutMs, concurrency, worstMs: timeoutMs };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function flat(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string): string {
  return value.length <= MAX_DETAIL_CHARS ? value : `${value.slice(0, MAX_DETAIL_CHARS - 1)}…`;
}

/** 错误体偶尔会回显请求头里的密钥：显示前再抹一次，别让排障输出变成泄露口 */
function redact(value: string, apiKey: string | undefined): string {
  return apiKey === undefined || apiKey === "" ? value : value.split(apiKey).join("***");
}

function firstString(values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return flat(value);
  }
  return "";
}

interface BodyInfo {
  /** status 字段（网关自己声明的存活标志）；不是字符串就按没声明处理 */
  status: string;
  /** 整个错误体的压平文本，unclassified 时进 detail */
  raw: string;
  /** 错误体里读得出的可读原因（message 优先） */
  message: string;
}

/** 错误体解析必须容错：非 JSON、空体、超长体都只是「没有可读原因」，不能再抛一次错 */
async function readBody(response: Response): Promise<BodyInfo> {
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    // body 读不动就按空体处理：分类还有状态码，不至于整条探活失败
  }
  // 几 MB 的错误体不会抛，但分类只需要开头那点线索：先截断再压平/解析，不留三份整份副本
  if (raw.length > MAX_BODY_CHARS) raw = raw.slice(0, MAX_BODY_CHARS);
  const text = flat(raw);
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { status: "", raw: text, message: "" };
  }
  const root = asRecord(payload);
  const error = asRecord(root.error);
  return {
    status: typeof root.status === "string" ? root.status : "",
    raw: text,
    message: firstString([error.message, root.message, root.error, root.detail]),
  };
}

/** 探活只判网关存活：200 且 status==="ok" → ok；401/403 → auth；其余一律 unclassified（detail 带 HTTP 码与摘要） */
function classify(status: number, body: BodyInfo): ProbeStatus {
  if (status === 200 && body.status === "ok") return "ok";
  if (status === 401 || status === 403) return "auth";
  return "unclassified";
}

function httpDetail(status: number, body: BodyInfo, apiKey: string | undefined): string {
  const detail = body.message || body.raw || `HTTP ${status}`;
  return truncate(redact(`HTTP ${status} ${detail}`, apiKey));
}


function thrownStatus(error: unknown, timedOut: boolean): ProbeStatus {
  if (timedOut || (error instanceof Error && error.name === "AbortError")) return "timeout";
  const cause = asRecord(error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
  const code = typeof cause.code === "string" ? cause.code.toUpperCase() : "";
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ECONNRESET" || code === "EAI_AGAIN") {
    return "unreachable";
  }
  if (error instanceof TypeError) return "unreachable";
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|econnrefused|enotfound|getaddrinfo|network/i.test(message) ? "unreachable" : "unclassified";
}

function thrownDetail(error: unknown, timedOut: boolean, timeoutMs: number, apiKey: string | undefined): string {
  if (timedOut) return `timed out after ${timeoutMs}ms`;
  const message = error instanceof Error ? error.message : String(error);
  const cause = asRecord(error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
  const causeMessage = typeof cause.message === "string" ? cause.message : "";
  const detail = causeMessage && causeMessage !== message ? `${message}: ${causeMessage}` : message;
  return truncate(redact(detail || "request failed", apiKey));
}

/**
 * 只问网关一次：GET <gw>/health。
 * 认的是网关自己的存活标志 `status==="ok"`；不解析 providers 之类的细节字段（Go 口只有这一项，旧口多带字段都无所谓）。
 * 返回单次判定 + 整次耗时，逐模型摊开由 probeModels 做。
 */
async function probeHealth(
  url: string,
  options: ProbeOptions,
  timeoutMs: number,
  run: typeof fetch,
): Promise<{ status: ProbeStatus; httpStatus?: number; detail?: string; latencyMs: number }> {
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let resolveCancel: (() => void) | undefined;
  // 外层信号先到的一个算取消；即便 fetch 不理 signal，这条 promise 也能让本次探活立刻收尾
  const onCancel = new Promise<"cancelled">((resolve) => {
    resolveCancel = () => resolve("cancelled");
  });
  const onOuterAbort = () => {
    if (timedOut) return;
    cancelled = true;
    controller.abort();
    resolveCancel?.();
  };
  if (options.signal?.aborted) onOuterAbort();
  else options.signal?.addEventListener("abort", onOuterAbort);
  const timer = setTimeout(() => {
    if (cancelled) return;
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (cancelled) return { status: "cancelled", detail: "cancelled by caller", latencyMs: Date.now() - started };
  try {
    const response = await Promise.race([run(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
      },
      signal: controller.signal,
    }), onCancel]);
    // 外层取消先到：不读 body，也不把取消洗成任何 HTTP 状态
    if (response === "cancelled") return { status: "cancelled", detail: "cancelled by caller", latencyMs: Date.now() - started };
    // 假 fetch 可以不理 signal：定时器已经响了就按超时算，不让迟到的响应把它洗成 ok
    if (timedOut) {
      return { status: "timeout", detail: `timed out after ${timeoutMs}ms`, latencyMs: Date.now() - started };
    }
    if (cancelled) return { status: "cancelled", detail: "cancelled by caller", latencyMs: Date.now() - started };
    const body = await readBody(response);
    if (cancelled) return { status: "cancelled", detail: "cancelled by caller", latencyMs: Date.now() - started };
    const status = classify(response.status, body);
    return {
      status,
      httpStatus: response.status,
      ...(status === "ok" ? {} : { detail: httpDetail(response.status, body, options.apiKey) }),
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    if (cancelled) return { status: "cancelled", detail: "cancelled by caller", latencyMs: Date.now() - started };
    return {
      status: thrownStatus(error, timedOut),
      detail: thrownDetail(error, timedOut, timeoutMs, options.apiKey),
      latencyMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * 探网关本身：只发一次 GET /health，判定逐条摊到展示清单上（每条同状态、同延迟）。
 * 签名与旧逐模型探活兼容（models 仍是入参），但语义只剩「向用户展示这几条」。
 */
export async function probeModels(options: ProbeOptions): Promise<ProbeResult[]> {
  const unique = [...new Set(options.models)];
  const plan = probePlan(unique.length, options);
  if (plan.count === 0) return [];
  const url = gatewayUrl(options.gateway, HEALTH_PATH);
  const run = options.fetchImpl ?? fetch;
  const verdict = await probeHealth(url, options, plan.timeoutMs, run);
  return unique.map((model) => ({
    model,
    status: verdict.status,
    ...(verdict.httpStatus === undefined ? {} : { httpStatus: verdict.httpStatus }),
    ...(verdict.detail === undefined ? {} : { detail: verdict.detail }),
    latencyMs: verdict.latencyMs,
  }));
}
