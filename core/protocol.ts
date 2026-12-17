// 出站协议标识与 base 路径后缀：全仓唯一的事实源。
// 协议选哪个、base 拼什么由这里定；各 agent 拿到的是协议标识 + 名，不各自猜。
// 禁词扫描守则：这里的词是协议名本身，不得带入 宿主字段 / agent 名一类宿主词汇。

/** 协议标识。命名贴齐 pi-ai / llm-pi-ai 的 api 串（宿主直接消费这三个值），core 里只当不透明的词 */
export type FacadeApi = "openai-responses" | "openai-completions" | "anthropic-messages";

/** 本仓支持的三个协议（google 一类没进这张表：插件不承接，要加先扩这里） */
export const FACADE_APIS: readonly FacadeApi[] = ["openai-responses", "openai-completions", "anthropic-messages"];

/** 默认协议：responses。手动覆盖入口排在它前面（见 gateway-config 的 config.json "api" 与各宿主自己的配置面） */
export const DEFAULT_FACADE_API: FacadeApi = "openai-responses";

/** 每种协议的 base 路径后缀：responses/chat 走 openai 家族的 /openai/v1，另一家走 /anthropic/v1 */
const BASE_SUFFIX: Record<FacadeApi, string> = {
  "openai-responses": "/openai/v1",
  "openai-completions": "/openai/v1",
  "anthropic-messages": "/anthropic/v1",
};

/** 某协议的 base 路径后缀（如 "/openai/v1"） */
export function apiBaseSuffix(api: FacadeApi): string {
  return BASE_SUFFIX[api];
}
/**
 * 网关根 + 协议 base 后缀 → 宿主 SDK 的 baseUrl。
 * query 的处理与 gatewayUrl 同口径：带 query 时用 & 接回去，拼出第二个 ? 会让后面的参数被忽略。
 * 末尾斜杠归一；已带版本前缀的根不二次拼（后缀已经接上去时把根视为已拼、原样返回）。
 */
function joinSuffix(gateway: string, suffix: string): string {
  const trimmed = gateway.trim();
  const cut = trimmed.indexOf("?");
  const base = (cut === -1 ? trimmed : trimmed.slice(0, cut)).replace(/\/+$/, "");
  const query = cut === -1 ? "" : trimmed.slice(cut + 1);
  if (base === "" || base.endsWith(suffix)) return query === "" ? base : `${base}?${query}`;
  const joined = query === "" ? "" : `?${query}`;
  return `${base}${suffix}${joined}`;
}

export function apiBaseUrl(gateway: string, api: FacadeApi = DEFAULT_FACADE_API): string {
  return joinSuffix(gateway, BASE_SUFFIX[api]);
}

/**
 * 自带版本前缀的客户端（Anthropic 官方 SDK 在 baseURL 后拼 `/v1/messages`）要的 baseURL：
 * 网关的 anthropic 端点是 `/anthropic/v1/messages`，所以 baseURL 要给到 `/anthropic`，不能再把 `/v1` 带进去，
 * 否则请求会打到 `/anthropic/v1/v1/messages`。OpenAI 官方 SDK 自己拼 `/responses`、`/chat/completions`，
 * 不经手版本前缀，baseURL 就是 apiBaseUrl 的结果。
 * 宿主用自己的协议客户端且不自动加 `/v1` 时（某些宿主的 anthropic 适配器只拼 `/messages`），
 * 直接用 apiBaseUrl —— 这是宿主一侧的方言差异，由宿主决定用哪一个。
 */
export function apiSdkBaseUrl(gateway: string, api: FacadeApi = DEFAULT_FACADE_API): string {
  const suffix = api === "anthropic-messages" ? "/anthropic" : BASE_SUFFIX[api];
  return joinSuffix(gateway, suffix);
}

/** 某个串是不是受支持的协议标识（大小写不敏感地比，宿主传什么进来都先过这道） */
export function isFacadeApi(value: string): value is FacadeApi {
  const v = value.trim().toLowerCase();
  return (FACADE_APIS as readonly string[]).includes(v);
}

/** 协议标识归一：trim + 小写化，只回受支持的值 */
export function normalizeFacadeApi(value: string): FacadeApi | undefined {
  const v = value.trim().toLowerCase();
  return (FACADE_APIS as readonly string[]).includes(v) ? (v as FacadeApi) : undefined;
}

export type ResolveApiResult = { ok: true; api: FacadeApi } | { ok: false; error: string };

/**
 * 把一个候选协议解析出来。空串 = 没配，走默认；写错的值报错不静默降级——
 * 手动切错协议时静默回默认会让人对着「明明改了却不生效」绕很久，这条与地址解析同口径。
 */
export function resolveFacadeApi(raw: string, sourceLabel: string): ResolveApiResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, api: DEFAULT_FACADE_API };
  const api = normalizeFacadeApi(trimmed);
  if (api === undefined) {
    return {
      ok: false,
      error: `${sourceLabel} api ${JSON.stringify(raw)} is not one of ${FACADE_APIS.join(", ")}`,
    };
  }
  return { ok: true, api };
}
