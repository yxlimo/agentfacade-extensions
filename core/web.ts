// Web 搜索/抓取：网关路径、报文校验与归一、格式化文本都在这一层。
// hosts 只交请求参数并 consume 归一结果，不认识网关报文形状；超时默认 125 秒是网关侧搜索的实测量级，
// 不是 core 的通用库预算（目录拉取的 5 秒预算不能套到搜索上）。

import { gatewayUrl, type FetchOptions } from "./gateway.ts";

export const DEFAULT_WEB_TIMEOUT_MS = 125000;

export interface WebSearchRequest {
  queries?: readonly string[];
  query?: string;
  numResults?: number;
  includeContent?: boolean;
  recencyFilter?: string;
  domainFilter?: readonly string[];
  category?: string;
  objective?: string;
  model?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchQueryResult {
  query: string;
  answer: string;
  error: string | null;
  providers: string[];
  results: WebSearchResultItem[];
}

export interface WebSearchResponse {
  responseId: string;
  fetchId: null;
  queries: WebSearchQueryResult[];
}

export interface WebFetchRequest {
  urls?: readonly string[];
  url?: string;
  mode?: "readable" | "raw";
  forceClone?: boolean;
}

export interface WebFetchUrlResult {
  url: string;
  title: string;
  content: string;
  error: string | null;
  mimeType?: string;
  status?: number;
  duration?: number;
}

export interface WebFetchResponse {
  responseId: string;
  urls: WebFetchUrlResult[];
}

export type WebApiResult<T> = { ok: true; value: T } | { ok: false; cancelled: boolean; error: string };

export function webSearchUrl(gateway: string): string {
  return gatewayUrl(gateway, "/v1/web/search");
}

export function webFetchUrl(gateway: string): string {
  return gatewayUrl(gateway, "/v1/web/fetch");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string, max = 2048): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** 非 2xx 的错误文案：标准 envelope 能解析就带 url/状态/type/message，解析不到带截断正文 */
async function errorText(response: Response, url: string): Promise<string> {
  let text = "";
  try {
    if (typeof response.text === "function") text = await response.text();
  } catch {
    text = "";
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (payload === undefined && typeof response.json === "function") {
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
  }
  if (isRecord(payload) && isRecord(payload.error)) {
    const type = typeof payload.error.type === "string" ? payload.error.type : String(payload.error.type ?? "error");
    const message = typeof payload.error.message === "string" ? payload.error.message : String(payload.error.message ?? "");
    return `${url} answered HTTP ${response.status} (${type}): ${message}`;
  }
  const body = truncate(text.trim());
  return body === "" ? `${url} answered HTTP ${response.status}` : `${url} answered HTTP ${response.status}: ${body}`;
}


async function postJson<T>(
  url: string,
  body: Record<string, unknown>,
  options: FetchOptions,
  parse: (payload: unknown) => T | null,
  invalidLabel: string,
): Promise<WebApiResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEB_TIMEOUT_MS;
  const run = options.fetchImpl ?? fetch;
  if (options.signal?.aborted) return { ok: false, cancelled: true, error: `${url} cancelled` };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onOuterAbort);
  const fail = (message: string): WebApiResult<T> =>
    timedOut
      ? { ok: false, cancelled: false, error: `${url} timed out after ${timeoutMs}ms` }
      : { ok: false, cancelled: false, error: message };
  try {
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    const response = await run(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return fail(await errorText(response, url));
    const payload: unknown = await response.json().catch(() => undefined);
    const parsed = parse(payload);
    if (parsed === null) return fail(`${url} returned an invalid ${invalidLabel} response`);
    return { ok: true, value: parsed };
  } catch (error) {
    if (timedOut) return fail(`${url} timed out after ${timeoutMs}ms`);
    if (options.signal?.aborted) return { ok: false, cancelled: true, error: `${url} cancelled` };
    return fail(`${url} unreachable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

function parseSearchResponse(payload: unknown): WebSearchResponse | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.responseId !== "string") return null;
  if (payload.fetchId !== null) return null;
  if (!Array.isArray(payload.queries)) return null;
  const queries: WebSearchQueryResult[] = [];
  for (const item of payload.queries) {
    if (!isRecord(item)) return null;
    if (typeof item.query !== "string" || typeof item.answer !== "string") return null;
    if (item.error !== null && typeof item.error !== "string") return null;
    let providers: string[] = [];
    if (item.providers !== undefined) {
      if (!Array.isArray(item.providers) || item.providers.some((p) => typeof p !== "string")) return null;
      providers = [...(item.providers as string[])];
    }
    if (!Array.isArray(item.results)) return null;
    const results: WebSearchResultItem[] = [];
    for (const r of item.results) {
      if (!isRecord(r)) return null;
      if (typeof r.title !== "string" || typeof r.url !== "string" || typeof r.snippet !== "string") return null;
      results.push({ title: r.title, url: r.url, snippet: r.snippet });
    }
    queries.push({ query: item.query, answer: item.answer, error: item.error as string | null, providers, results });
  }
  return { responseId: payload.responseId, fetchId: null, queries };
}

function parseFetchResponse(payload: unknown): WebFetchResponse | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.responseId !== "string") return null;
  if (!Array.isArray(payload.urls)) return null;
  const urls: WebFetchUrlResult[] = [];
  for (const item of payload.urls) {
    if (!isRecord(item)) return null;
    if (typeof item.url !== "string" || typeof item.title !== "string" || typeof item.content !== "string") return null;
    if (item.error !== null && typeof item.error !== "string") return null;
    const out: WebFetchUrlResult = {
      url: item.url,
      title: item.title,
      content: item.content,
      error: item.error as string | null,
    };
    if (typeof item.mimeType === "string") out.mimeType = item.mimeType;
    if (typeof item.status === "number") out.status = item.status;
    if (typeof item.duration === "number") out.duration = item.duration;
    urls.push(out);
  }
  return { responseId: payload.responseId, urls };
}

export function searchWeb(gateway: string, request: WebSearchRequest, options: FetchOptions = {}): Promise<WebApiResult<WebSearchResponse>> {
  const body: Record<string, unknown> = {};
  if (request.queries !== undefined) body.queries = [...request.queries];
  if (request.query !== undefined) body.query = request.query;
  if (request.numResults !== undefined) body.numResults = request.numResults;
  if (request.includeContent !== undefined) body.includeContent = request.includeContent;
  if (request.recencyFilter !== undefined) body.recencyFilter = request.recencyFilter;
  if (request.domainFilter !== undefined) body.domainFilter = [...request.domainFilter];
  if (request.category !== undefined) body.category = request.category;
  if (request.objective !== undefined) body.objective = request.objective;
  if (request.model !== undefined) body.model = request.model;
  return postJson(webSearchUrl(gateway), body, options, parseSearchResponse, "search");
}

export function fetchWeb(gateway: string, request: WebFetchRequest, options: FetchOptions = {}): Promise<WebApiResult<WebFetchResponse>> {
  const body: Record<string, unknown> = {};
  if (request.urls !== undefined) body.urls = [...request.urls];
  if (request.url !== undefined) body.url = request.url;
  if (request.mode !== undefined) body.mode = request.mode;
  if (request.forceClone !== undefined) body.forceClone = request.forceClone;
  return postJson(webFetchUrl(gateway), body, options, parseFetchResponse, "fetch");
}

export function formatWebSearch(result: WebSearchResponse): string {
  if (result.queries.length === 0) return "No search queries were processed.";
  const blocks: string[] = [];
  for (const q of result.queries) {
    const lines: string[] = [`## ${q.query}`];
    if (q.answer !== "") lines.push(q.answer);
    if (q.error !== null) lines.push(`Error: ${q.error}`);
    if (q.results.length > 0) {
      lines.push("Sources:");
      for (const r of q.results) {
        const label = r.title !== "" ? r.title : r.url;
        lines.push(r.snippet !== "" ? `- [${label}](${r.url}) — ${r.snippet}` : `- [${label}](${r.url})`);
      }
    }
    if (q.answer === "" && q.error === null && q.results.length === 0) lines.push("No results found.");
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

export function formatWebFetch(result: WebFetchResponse): string {
  if (result.urls.length === 0) return "No URLs were fetched.";
  const blocks: string[] = [];
  for (const item of result.urls) {
    const heading = item.title !== "" ? item.title : item.url;
    const lines: string[] = [`## ${heading}`, `URL: ${item.url}`];
    if (item.status !== undefined) lines.push(`Status: ${item.status}`);
    if (item.mimeType !== undefined) lines.push(`Type: ${item.mimeType}`);
    if (item.error !== null) {
      lines.push(`Error: ${item.error}`);
    } else {
      lines.push("", item.content);
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}
